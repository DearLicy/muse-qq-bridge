import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue, zonedDayHour, quietUntil, isSensitivePath } from '../src/queue.mjs';

function setup(t, start = Date.now()) {
  const dir = mkdtempSync(join(tmpdir(), 'muse-qq-v11-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = start;
  const db = openQueue(join(dir, 'q.sqlite'), { now: () => at });
  t.after(() => db.close());
  const event = (id, content = 'hi', extra = {}) => ({
    kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', author: { id: 'owner' },
    messageId: id, content, timestamp: new Date(at).toISOString(), ...extra,
  });
  const drain = () => { const out = []; let j; while ((j = db.next('app', 'owner'))) { out.push(j); db.finish('app', 'owner', j, 'sent', { sentId: 's' + j.oid }); } return out; };
  return { dir, db, event, drain, wait: ms => at += ms, now: () => at };
}

test('zonedDayHour follows Asia/Shanghai, not UTC', () => {
  // 2026-12-22T02:00Z is 10:00 in Shanghai.
  assert.deepEqual(zonedDayHour(Date.UTC(2026, 11, 22, 2, 0)), { day: '2026-12-22', hour: 10 });
  // 2026-12-21T16:30Z is already 2026-12-22 00:30 in Shanghai.
  assert.deepEqual(zonedDayHour(Date.UTC(2026, 11, 21, 16, 30)), { day: '2026-12-22', hour: 0 });
});

test('quietUntil lands on next 08:00 Shanghai time', () => {
  const t = Date.UTC(2026, 11, 22, 16, 0); // 2026-12-23 00:00 Shanghai
  const until = quietUntil(t, 8);
  assert.equal(zonedDayHour(until).hour, 8);
  assert.equal(until - t, 8 * 3600_000);
});

test('non-urgent push at Shanghai daytime is not deferred by UTC clock', t => {
  // 10:00 Shanghai = 02:00 UTC; old code saw hour 2 and deferred to "08:00".
  const { db, drain } = setup(t, Date.UTC(2026, 11, 22, 2, 0));
  assert.equal(db.push('app', 'owner', { text: '白天提醒' }).ok, true);
  assert.equal(drain().length, 1);
});

test('non-urgent push at Shanghai night defers to morning; urgent does not', t => {
  const { db, drain, wait } = setup(t, Date.UTC(2026, 11, 22, 16, 0)); // 00:00 Shanghai
  db.push('app', 'owner', { text: '夜里提醒' });
  assert.equal(db.next('app', 'owner'), null);
  db.push('app', 'owner', { text: '紧急', urgent: true });
  assert.equal(drain().length, 1);
  wait(8 * 3600_000);
  assert.equal(drain()[0].answer, '夜里提醒');
});

test('claim context excludes the batch itself (no duplication)', t => {
  const { db, event, wait, drain } = setup(t);
  db.enqueue('app', 'owner', event('a1', '第一句'));
  wait(100);
  db.enqueue('app', 'owner', event('a2', '第二句'));
  wait(1000);
  const job = db.claim('app', 'owner');
  assert.deepEqual(job.messages, ['第一句', '第二句']);
  assert.deepEqual(job.context, []);
  db.reply('app', 'owner', job.batch, '收到');
  drain();
  wait(1000);
  db.enqueue('app', 'owner', event('a3', '第三句'));
  wait(1000);
  const job2 = db.claim('app', 'owner');
  assert.deepEqual(job2.context.map(c => c.text), ['第一句', '第二句', '收到']);
});

test('channel scope requires AT_MESSAGE_CREATE, not any guild message', t => {
  const { db, event } = setup(t);
  const bindings = { channelBindings: [{ channel: 'c1', member: 'u1' }] };
  const base = { kind: 'guild', author: { id: 'u1' }, channelId: 'c1', guildId: 'g9' };
  assert.equal(db.enqueue('app', 'owner', event('x1', '没@我', { ...base, rawEventType: 'MESSAGE_CREATE' }), bindings), false);
  assert.equal(db.enqueue('app', 'owner', event('x2', '@我', { ...base, rawEventType: 'AT_MESSAGE_CREATE' }), bindings), true);
});

test('leading @bot mention markers are stripped from content', t => {
  const { db, event, wait } = setup(t);
  const bindings = { groupBindings: [{ group: 'g1', member: 'm1' }] };
  db.enqueue('app', 'owner', event('g1m', '<@!123456> 你好呀', {
    kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', author: { id: 'm1' }, groupOpenid: 'g1',
  }), bindings);
  wait(1000);
  assert.equal(db.claim('app', 'owner').messages[0], '你好呀');
});

test('interaction event anchor: no typing, reply carries eventAnchor', t => {
  const { db, event, wait, drain } = setup(t);
  db.enqueue('app', 'owner', event('event:INTERACTION_CREATE:abc', '[按钮] continue'));
  wait(1000);
  const job = db.claim('app', 'owner');
  db.reply('app', 'owner', job.batch, '继续了');
  const out = drain();
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'text');
  assert.equal(out[0].payload.eventAnchor, 'INTERACTION_CREATE:abc');
});

test('sensitive file paths cannot be sent via reply or push', t => {
  const { db, event, wait } = setup(t);
  assert.equal(isSensitivePath('/home/hatch/.ssh/id_ed25519'), true);
  assert.equal(isSensitivePath('/home/hatch/.muse-qq-bridge/credentials.json'), true);
  assert.equal(isSensitivePath('/home/hatch/workspace/.env'), true);
  assert.equal(isSensitivePath('/home/hatch/workspace/report.pdf'), false);
  assert.equal(db.push('app', 'owner', { files: [{ path: '/home/hatch/.ssh/id_ed25519' }], urgent: true }).error, 'sensitive-path');
  db.enqueue('app', 'owner', event('m1', '发文件'));
  wait(1000);
  const job = db.claim('app', 'owner');
  assert.equal(db.reply('app', 'owner', job.batch, { files: [{ path: '/etc/ssl/private/key.pem' }] }), false);
});

test('sweep never expires an in-flight sending row', t => {
  const { db, event, wait } = setup(t);
  db.enqueue('app', 'owner', event('m1', 'hi'));
  wait(1000);
  const job = db.claim('app', 'owner');
  db.reply('app', 'owner', job.batch, '回复');
  let j;
  while ((j = db.next('app', 'owner')) && j.kind === 'typing') db.finish('app', 'owner', j, 'sent');
  wait(60 * 60_000); // past passive expiry while sending
  db.maintain('app', 'owner');
  assert.equal(db.finish('app', 'owner', j, 'sent', { sentId: 'ok1' }), 'sent');
});

test('outbox order: urgent, then anchored reply, then normal proactive', t => {
  const { db, event, wait, drain } = setup(t, Date.UTC(2026, 11, 22, 2, 0)); // daytime Shanghai
  db.push('app', 'owner', { text: '普通主动' });
  db.enqueue('app', 'owner', event('m1', '问题'));
  wait(1000);
  const job = db.claim('app', 'owner');
  db.reply('app', 'owner', job.batch, '被动回复');
  db.push('app', 'owner', { text: '紧急主动', urgent: true });
  const answers = drain().filter(j => j.kind === 'text').map(j => j.answer);
  assert.deepEqual(answers, ['紧急主动', '被动回复', '普通主动']);
});

test('maintain prunes old idempotency/apology meta keys', t => {
  const { db, wait } = setup(t);
  db.push('app', 'owner', { text: 'a', key: 'old-key', urgent: true });
  wait(8 * 24 * 3600_000);
  db.maintain('app', 'owner');
  // Key pruned: same key can be used again after the retention window.
  assert.equal(db.push('app', 'owner', { text: 'a', key: 'old-key', urgent: true }).duplicate, undefined);
});

test('lastError redacts openids from legacy rows', t => {
  const { db } = setup(t);
  db.push('app', 'owner', { text: 'x', urgent: true });
  const j = db.next('app', 'owner');
  db.finish('app', 'owner', j, 'rejected', { error: '403 /v2/users/SECRETOPENID123/messages bad' });
  const err = db.lastError('app');
  assert.ok(!err.error.includes('SECRETOPENID123'));
  assert.match(err.error, /<id>/);
});

test('backup produces a readable sqlite file via VACUUM INTO', t => {
  const { dir, db } = setup(t);
  db.push('app', 'owner', { text: '备份测试', urgent: true });
  const path = join(dir, 'backup.sqlite');
  db.backup(path);
  assert.equal(existsSync(path), true);
  const restored = openQueue(path);
  assert.equal(restored.outboxCounts('app').ready, 1);
  restored.close();
});

test('apology uses a real next seq instead of colliding 50', t => {
  const { db, event, wait, drain } = setup(t);
  db.enqueue('app', 'owner', event('s1', '在吗'));
  wait(11 * 60_000);
  const stale = db.staleWork('app', 'owner');
  db.queueApology('app', stale);
  const seqs = drain().map(j => j.seq);
  assert.equal(new Set(seqs).size, seqs.length);
});
