import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue, validateSpec, restoreBackup } from '../src/queue.mjs';
import { sendPlan, redactIds } from '../src/wire.mjs';
import { checkBindAttempt, lifecycleAction } from '../src/gateway.mjs';
import { isPrivateIp } from '../src/attachments.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z'); // 12:00 Shanghai
  const file = join(mkdtempSync(join(tmpdir(), 'qq14-')), 'q.sqlite');
  const q = openQueue(file, { now: () => t });
  return { q, file, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
function drain(q, sent = []) {
  for (;;) {
    const job = q.next(APP, OWNER);
    if (!job) return sent;
    sent.push({ kind: job.kind, plan: sendPlan(job), job });
    q.finish(APP, OWNER, job, 'sent', { sentId: 's' + job.oid });
  }
}

test('push carries buttons and ark (previously silently dropped)', () => {
  const { q } = freshQueue();
  const r = q.push(APP, OWNER, { text: '选一个', buttons: [[{ label: '好', data: 'ok' }]],
    ark: { template_id: 23, kv: [] } });
  assert.equal(r.queued, 2);
  assert.equal(r.quotaRemaining, 48);
  const sent = drain(q);
  assert.equal(sent[0].kind, 'ark');
  assert.equal(sent[0].plan.body.msg_type, 8);
  const text = sent.find(s => s.kind === 'text');
  assert.equal(text.plan.body.keyboard.content.rows[0].buttons[0].action.data, 'ok');
  q.close();
});

test('scheduled push list + cancel; fired/retry rows not cancellable', () => {
  const { q, now, tick } = freshQueue();
  q.push(APP, OWNER, { text: '一小时后', at: now() + 3600_000, key: 's1' });
  q.push(APP, OWNER, { text: '马上发', key: 's2' });
  const list = q.scheduled(APP);
  assert.equal(list.length, 1);
  assert.match(list[0].preview, /一小时后/);
  assert.equal(q.cancelScheduled(APP, list[0].oid), true);
  assert.equal(q.scheduled(APP).length, 0);
  assert.equal(q.cancelScheduled(APP, list[0].oid), false);
  tick(2 * 3600_000);
  const sent = drain(q);
  assert.equal(sent.length, 1);
  assert.match(sent[0].plan.body.markdown.content, /马上发/);
  q.close();
});

test('expired event anchor fallback strips eventAnchor (no resend loop)', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'event:INTERACTION_CREATE:ev9', author: { id: OWNER },
    content: '[按钮] x', timestamp: ts(now()) });
  tick(1000);
  const claim = q.claim(APP, OWNER);
  q.reply(APP, OWNER, claim.batch, '收到');
  const job = q.next(APP, OWNER);
  assert.equal(job.payload.eventAnchor, 'INTERACTION_CREATE:ev9');
  assert.equal(q.finish(APP, OWNER, job, 'expired-anchor', { error: 'expired' }), 'proactive-fallback');
  const retry = q.next(APP, OWNER);
  assert.equal(retry.anchor, '');
  assert.equal(retry.payload.eventAnchor, undefined);
  const plan = sendPlan(retry);
  assert.equal(plan.body.event_id, undefined);
  assert.equal(plan.body.msg_id, undefined);
  q.finish(APP, OWNER, retry, 'sent', { sentId: 'x' });
  q.close();
});

test('claim carries protocol, scope hint, quota; spec v validation', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'g1', author: { id: 'mem1' }, groupOpenid: 'grp1',
    content: 'hi', timestamp: ts(now()) }, { groupBindings: [{ group: 'grp1', member: 'mem1' }] });
  tick(1000);
  const claim = q.claim(APP, OWNER);
  assert.equal(claim.protocol, 2);
  assert.match(claim.scopeHint, /公开\+不可信/);
  assert.equal(claim.pushQuotaRemaining, 50);
  assert.equal(validateSpec({ v: 2, text: 'x' }).warnings.length, 0);
  assert.match(validateSpec({ v: 9, text: 'x' }).warnings[0], /unknown-version/);
  q.close();
});

test('bind code attempt limiting', () => {
  const pending = { code: '0123456789abcdef', expires: Date.now() + 600_000 };
  let p = pending;
  for (let i = 0; i < 4; i++) {
    const v = checkBindAttempt(p, 'ffffffffffffffff');
    assert.equal(v.ok, false);
    p = v.pending;
    assert.ok(p);
  }
  const fifth = checkBindAttempt(p, 'ffffffffffffffff');
  assert.equal(fifth.pending, null); // exhausted
  assert.equal(checkBindAttempt(pending, '0123456789abcdef').ok, true);
  assert.equal(checkBindAttempt({ ...pending, expires: 1 }, '0123456789abcdef').ok, false);
});

test('lifecycle actions: flags, unbinds, join request', () => {
  assert.deepEqual(lifecycleAction('C2C_MSG_REJECT'), [{ meta: ['c2c_reject', '1'] }]);
  assert.deepEqual(lifecycleAction('GROUP_DEL_ROBOT', { group_openid: 'g' }), [{ unbindGroup: 'g' }]);
  assert.deepEqual(lifecycleAction('GUILD_DELETE', { id: 'gu' }), [{ unbindGuildChannels: 'gu' }]);
  const jr = lifecycleAction('GROUP_JOIN_REQUEST', { join_request_id: 'r1', username: '某人' });
  assert.match(lifecycleAction('GROUP_JOIN_REQUEST', { join_request_id: 'r1' })[0].joinRequest.key, /^join-[0-9a-f]{16}$/);
  assert.deepEqual(lifecycleAction('MESSAGE_AUDIT_PASS'), []);
});

test('concurrency: two queue instances, one claim, one next, idempotent push', () => {
  const { q, file, tick, now } = freshQueue();
  const q2 = openQueue(file, { now });
  q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'c1', author: { id: OWNER }, content: '并发', timestamp: ts(now()) });
  tick(1000);
  const a = q.claim(APP, OWNER), b = q2.claim(APP, OWNER);
  assert.ok(a && !b, 'exactly one worker claims');
  const j1 = q.next(APP, OWNER), j2 = q2.next(APP, OWNER);
  assert.ok(j1 && !j2, 'typing handed out once');
  const p1 = q.push(APP, OWNER, { text: '幂等', key: 'k1' });
  const p2 = q2.push(APP, OWNER, { text: '幂等', key: 'k1' });
  assert.equal(p1.queued + (p2.queued || 0), 1);
  q.close(); q2.close();
});

test('backup + restore roundtrip; garbage backup refused', () => {
  const { q, file, now } = freshQueue();
  q.push(APP, OWNER, { text: '备份我', key: 'bk1' });
  const backup = file + '.bak';
  q.backup(backup);
  q.clear();
  assert.equal(q.outboxCounts(APP).ready ?? 0, 0);
  q.close();
  assert.equal(restoreBackup(file, backup), true);
  const q2 = openQueue(file, { now });
  assert.equal(q2.outboxCounts(APP).ready, 1);
  q2.close();
  const junk = file + '.junk';
  writeFileSync(junk, 'not a database');
  assert.throws(() => restoreBackup(file, junk));
});

test('redactIds and isPrivateIp', () => {
  assert.equal(redactIds('POST /v2/users/ABC123/messages failed'), 'POST /v2/users/<id>/messages failed');
  assert.equal(redactIds('no ids here'), 'no ids here');
  for (const ip of ['10.0.0.1', '127.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fe80::1'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1'])
    assert.equal(isPrivateIp(ip), false, ip);
});
