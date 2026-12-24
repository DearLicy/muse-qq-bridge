import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue } from '../src/queue.mjs';
import { sendPlan } from '../src/wire.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z'); // 12:00 Shanghai
  const q = openQueue(join(mkdtempSync(join(tmpdir(), 'qq13-')), 'q.sqlite'), { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
// Fake QQ sender: execute a plan, record the wire request, finish the job.
function drain(q, sent = []) {
  for (;;) {
    const job = q.next(APP, OWNER);
    if (!job) return sent;
    const plan = sendPlan(job);
    sent.push({ kind: job.kind, scope: job.scope, plan });
    q.finish(APP, OWNER, job, 'sent', { sentId: 'sent-' + job.oid });
  }
}

test('e2e c2c: inbound -> typing -> claim -> reply with buttons+suggest -> wire', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'm1', author: { id: OWNER }, content: '你好', timestamp: ts(now()) }), true);
  tick(1000);
  const claim = q.claim(APP, OWNER);
  assert.equal(claim.scope, 'c2c');
  assert.deepEqual(claim.messages, ['你好']);
  tick(2000);
  assert.equal(q.reply(APP, OWNER, claim.batch,
    { text: '**你好呀**', buttons: [[{ label: '好', data: 'ok' }]], suggest: ['继续'] }), true);
  const sent = drain(q);
  assert.equal(sent[0].kind, 'typing');
  assert.equal(sent[0].plan.body.msg_type, 6);
  const text = sent.find(s => s.kind === 'text');
  assert.equal(text.plan.path, '/v2/users/' + OWNER + '/messages');
  assert.equal(text.plan.body.msg_type, 2);
  assert.equal(text.plan.body.markdown.content, '**你好呀**');
  assert.equal(text.plan.body.msg_id, 'm1');
  assert.ok(text.plan.body.msg_seq >= 2);
  assert.equal(text.plan.body.keyboard.content.rows[0].buttons[0].action.data, 'ok');
  assert.deepEqual(text.plan.body.suggest_prompt, [{ text: '继续' }]);
  // markdown fallback drops suggest and bumps seq
  assert.equal(text.plan.fallback.body.msg_type, 0);
  assert.equal(text.plan.fallback.body.suggest_prompt, undefined);
  assert.equal(text.plan.fallback.body.msg_seq, text.plan.body.msg_seq + 10);
  const lat = q.latency();
  assert.ok(lat.segments.wait && lat.segments.worker && lat.segments.flush);
  q.close();
});

test('e2e group: any member @ -> reply mentions sender on group path (v1.6)', () => {
  const { q, tick, now } = freshQueue();
  const bindings = [{ group: 'g1', member: 'mem1' }];
  assert.equal(q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'gm1', author: { id: 'mem1' }, groupOpenid: 'g1',
    content: '<@!bot> 在吗', timestamp: ts(now()) }, { groupBindings: bindings }), true);
  // any member may trigger (v1.6); second message joins the same batch
  assert.equal(q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'gm2', author: { id: 'stranger' }, groupOpenid: 'g1',
    content: 'hi', timestamp: ts(now()) }, { groupBindings: bindings }), true);
  tick(1000);
  const claim = q.claim(APP, OWNER);
  assert.equal(claim.scope, 'group');
  assert.deepEqual(claim.messages, ['在吗', 'hi']);
  assert.equal(q.reply(APP, OWNER, claim.batch, '在的'), true);
  const sent = drain(q);
  assert.equal(sent.length, 1); // no typing in groups
  assert.equal(sent[0].plan.path, '/v2/groups/g1/messages');
  assert.equal(sent[0].plan.body.markdown.content, '<@mem1> 在的');
  q.close();
});

test('e2e channel + dm: guild wire format, no msg_seq, markdown fallback', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, { kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE',
    messageId: 'cm1', author: { id: 'mem1' }, channelId: 'ch1', guildId: 'gu1',
    content: '频道问题', timestamp: ts(now()) },
    { channelBindings: [{ channel: 'ch1', member: 'mem1' }] }), true);
  tick(1000);
  let claim = q.claim(APP, OWNER);
  assert.equal(claim.scope, 'channel');
  assert.equal(q.reply(APP, OWNER, claim.batch, { text: '频道答复' }), true);
  let sent = drain(q);
  assert.equal(sent[0].plan.path, '/channels/ch1/messages');
  assert.deepEqual(sent[0].plan.body, { markdown: { content: '频道答复' }, msg_id: 'cm1' });
  assert.deepEqual(sent[0].plan.fallback.body, { content: '频道答复', msg_id: 'cm1' });

  assert.equal(q.enqueue(APP, OWNER, { kind: 'dm', rawEventType: 'DIRECT_MESSAGE_CREATE',
    messageId: 'dm1', author: { id: 'mem1' }, guildId: 'gu1',
    content: '私信问题', timestamp: ts(now()) },
    { dmBindings: [{ guild: 'gu1', member: 'mem1' }] }), true);
  tick(1000);
  claim = q.claim(APP, OWNER);
  assert.equal(claim.scope, 'dm');
  assert.equal(q.reply(APP, OWNER, claim.batch, { text: '私信答复', markdown: false }), true);
  sent = drain(q);
  assert.equal(sent[0].plan.path, '/dms/gu1/messages');
  assert.deepEqual(sent[0].plan.body, { content: '私信答复', msg_id: 'dm1' });
  q.close();
});

test('e2e button interaction anchors on event_id; media/stream/recall plans', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'event:INTERACTION_CREATE:ev1', author: { id: OWNER },
    content: '[按钮] ok', timestamp: ts(now()) }), true);
  tick(1000);
  const claim = q.claim(APP, OWNER);
  assert.equal(q.reply(APP, OWNER, claim.batch, '收到'), true);
  let sent = drain(q);
  assert.equal(sent.length, 1); // no typing for interactions
  assert.equal(sent[0].plan.body.event_id, 'INTERACTION_CREATE:ev1');
  assert.equal(sent[0].plan.body.msg_id, undefined);

  // stream + media + recall plans via push/reply paths
  const streamPlan = sendPlan({ scope: 'c2c', target: OWNER, anchor: 'm9', seq: 2,
    kind: 'stream', payload: { text: '流式文本' } });
  assert.equal(streamPlan.special, 'stream');
  const mediaPlan = sendPlan({ scope: 'group', target: 'g1', anchor: 'gm9', seq: 2,
    kind: 'media', payload: { path: '/tmp/pic.png', caption: '图' } });
  assert.equal(mediaPlan.upload.fileType, 1);
  assert.equal(mediaPlan.body('FI').media.file_info, 'FI');
  assert.equal(mediaPlan.body('FI').content, '图');
  const recallPlan = sendPlan({ scope: 'channel', target: 'ch1', anchor: '', seq: 1,
    kind: 'recall', payload: { messageId: 'x1' } });
  assert.deepEqual(recallPlan, { method: 'DELETE', path: '/channels/ch1/messages/x1' });
  q.close();
});

test('push dedupe window, quota reporting, urgent bypass', () => {
  const { q, tick } = freshQueue();
  const a = q.push(APP, OWNER, { text: '同一条提醒' });
  assert.equal(a.queued, 1);
  assert.equal(a.quotaRemaining, 49);
  const b = q.push(APP, OWNER, { text: '同一条提醒' });
  assert.equal(b.duplicate, true);
  assert.equal(b.queued, 0);
  const c = q.push(APP, OWNER, { text: '同一条提醒', urgent: true });
  assert.equal(c.queued, 1);
  tick(11 * 60_000);
  const d = q.push(APP, OWNER, { text: '同一条提醒' });
  assert.equal(d.queued, 1);
  q.close();
});

test('inbound attachment metadata and voice ASR fallback in body', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'am1', author: { id: OWNER }, content: '', timestamp: ts(now()),
    attachments: [
      { content_type: 'image/png', filename: 'a.png', path: '/tmp/a.png', size: 204800, width: 800, height: 600 },
      { content_type: 'audio/wav', path: '/tmp/v.wav', size: 10240 },
    ] }), true);
  tick(1000);
  const claim = q.claim(APP, OWNER);
  assert.match(claim.messages[0], /附件 图片 image\/png 800x600 200KB/);
  assert.match(claim.messages[0], /语音未能转文字/);
  assert.equal(claim.attachments[0].width, 800);
  q.close();
});
