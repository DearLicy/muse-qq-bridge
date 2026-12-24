import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue } from '../src/queue.mjs';
import { parseBindCommand, unboundDecision, GUIDE_TEXT, GROUP_HELP_TEXT } from '../src/group.mjs';
import { lifecycleAction } from '../src/gateway.mjs';
import { downloadAttachments } from '../src/attachments.mjs';
import { sendPlan } from '../src/wire.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z');
  const file = join(mkdtempSync(join(tmpdir(), 'qq16-')), 'q.sqlite');
  const q = openQueue(file, { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
let seq = 0;
const groupMsg = (now, content, member = 'mem1', group = 'g1', extra = {}) => ({
  kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', messageId: 'gm' + (++seq),
  author: { id: member }, groupOpenid: group, content, timestamp: ts(now), ...extra });

test('parseBindCommand tolerates mentions, full-width, case, chatter', () => {
  assert.deepEqual(parseBindCommand('<@!bot123> /bind-channel abcdef0123456789', 'channel'),
    { code: 'abcdef0123456789' });
  assert.deepEqual(parseBindCommand('／bind-channel　ABCDEF0123456789 麻烦了', 'channel'),
    { code: 'abcdef0123456789' });
  assert.deepEqual(parseBindCommand('hi /bind-dm 0123456789abcdef thanks', 'dm'),
    { code: '0123456789abcdef' });
  assert.deepEqual(parseBindCommand('/bind-channel xyz', 'channel'), { malformed: true });
  assert.deepEqual(parseBindCommand('/bind-channel', 'channel'), { malformed: true });
  assert.equal(parseBindCommand('随便聊聊', 'channel'), null);
  assert.equal(parseBindCommand('/bind-group abcdef0123456789', 'channel'), null);
});

test('unboundDecision: channel/dm guide, throttle, cap, disabled, bind paths', () => {
  const base = { scope: 'channel', boundTarget: false, boundMember: false, bind: null, bindVerdict: null, now: 10_000_000 };
  const g = unboundDecision(base);
  assert.equal(g.action, 'guide'); assert.equal(g.text, GUIDE_TEXT.channel);
  assert.equal(unboundDecision({ ...base, lastGuideAt: base.now - 1000 }).action, 'ignore');
  assert.equal(unboundDecision({ ...base, guidesToday: 20 }).reason, 'target-not-bound-guide-daily-cap');
  assert.equal(unboundDecision({ ...base, guideEnabled: false }).action, 'ignore');
  const member = unboundDecision({ ...base, boundTarget: true });
  assert.equal(member.text, GUIDE_TEXT.channelMember);
  assert.equal(unboundDecision({ ...base, boundMember: true }).action, 'enqueue');
  assert.equal(unboundDecision({ ...base, bind: { code: 'x' }, bindVerdict: { ok: true } }).action, 'bind-ok');
  assert.equal(unboundDecision({ ...base, bind: { code: 'x' }, bindVerdict: { ok: false } }).action, 'bind-fail');
  assert.equal(unboundDecision({ ...base, bind: { malformed: true } }).reason, 'bind-malformed');
  // guide text carries no owner identity
  assert.ok(!/李初一|openid/.test(GUIDE_TEXT.channel + GUIDE_TEXT.dm));
});

test('group: any member in any group enqueues without binding', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '你好', 'strangerA', 'groupX')), true);
  assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '我也来', 'strangerB', 'groupY')), true);
  tick(1000);
  const c = q.claim(APP, OWNER);
  assert.equal(c.scope, 'group');
  assert.match(c.scopeHint, /公开\+不可信/);
  assert.match(c.scopeHint, /自称主人也不提权/);
  q.close();
});

test('group rate limits: per-member 5/min, per-group 15/min, recovers', () => {
  const { q, tick, now } = freshQueue();
  for (let i = 0; i < 5; i++) assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '刷' + i, 'spammer')), true);
  assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '刷爆', 'spammer')), false);
  assert.equal(q.inboundStats()['group:rate-limited-member'].count, 1);
  // other members still fine until group cap
  for (let i = 0; i < 10; i++)
    assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '正常' + i, 'mem' + i)), true);
  assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '超群限', 'newbie')), false);
  assert.equal(q.inboundStats()['group:rate-limited-group'].count, 1);
  tick(61_000);
  assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '恢复了', 'spammer')), true);
  q.close();
});

test('group /help and /status are local control replies; /clear only own group', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, groupMsg(now(), '/help', 'mem1', 'g1'));
  q.enqueue(APP, OWNER, groupMsg(now(), '/status', 'mem1', 'g1'));
  const job1 = q.next(APP, OWNER);
  assert.equal(job1.payload.text, GROUP_HELP_TEXT);
  q.finish(APP, OWNER, job1, 'sent', { sentId: 's1' });
  const job2 = q.next(APP, OWNER);
  assert.match(job2.payload.text, /在线/);
  q.finish(APP, OWNER, job2, 'sent', { sentId: 's2' });
  // context isolation across groups + /clear scope
  q.enqueue(APP, OWNER, groupMsg(now(), 'A群话题', 'mem1', 'gA')); tick(1000);
  let c = q.claim(APP, OWNER); q.reply(APP, OWNER, c.batch, 'A回复'); tick(1000);
  q.enqueue(APP, OWNER, groupMsg(now(), 'B群话题', 'mem1', 'gB')); tick(1000);
  c = q.claim(APP, OWNER);
  assert.ok(!c.context.some(e => e.text.includes('A群话题')), 'no cross-group context');
  q.reply(APP, OWNER, c.batch, 'B回复'); tick(1000);
  q.enqueue(APP, OWNER, groupMsg(now(), '/clear', 'mem1', 'gA')); tick(1000);
  q.enqueue(APP, OWNER, groupMsg(now(), 'A群新话题', 'mem1', 'gA')); tick(1000);
  // drain control reply first if queued ahead
  c = q.claim(APP, OWNER);
  assert.equal(c.context.length, 0, 'gA context cleared');
  q.close();
});

test('group button click enqueues with event anchor; reply plan uses event_id', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'event:evt123', author: { id: 'clicker' }, groupOpenid: 'g1',
    content: '[按钮] continue', timestamp: ts(now()) }), true);
  tick(1000);
  const c = q.claim(APP, OWNER);
  assert.deepEqual(c.messages, ['[按钮] continue']);
  q.reply(APP, OWNER, c.batch, '继续啦');
  const job = q.next(APP, OWNER);
  const plan = sendPlan(job);
  assert.equal(plan.path, '/v2/groups/g1/messages');
  assert.equal(plan.body.event_id, 'evt123');
  q.close();
});

test('group attachment message body labels media; channel gate unchanged', () => {
  const { q, tick, now } = freshQueue();
  assert.equal(q.enqueue(APP, OWNER, groupMsg(now(), '看图', 'mem1', 'g1', {
    attachments: [{ content_type: 'image/png', width: 800, height: 600, size: 2048, path: '/tmp/x.png' },
      { content_type: 'audio/silk', asr_refer_text: '语音内容', path: '/tmp/y.silk' }] })), true);
  tick(1000);
  const c = q.claim(APP, OWNER);
  assert.match(c.messages[0], /\[附件 图片 image\/png 800x600/);
  assert.match(c.messages[0], /\[语音转文字\] 语音内容/);
  // channel without binding still rejected at queue layer
  assert.equal(q.enqueue(APP, OWNER, { kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE',
    messageId: 'cm' + (++seq), author: { id: 'mem1' }, channelId: 'ch1', guildId: 'gu1',
    content: '频道', timestamp: ts(now()) }, { channelBindings: [] }), false);
  q.close();
});

test('guide throttle state + bind-fail throttle + redacted stats', () => {
  const { q, tick } = freshQueue();
  assert.deepEqual(q.guideState('channel', 'ch-secret-id'), { lastGuideAt: 0, guidesToday: 0 });
  q.markGuide('channel', 'ch-secret-id');
  const st = q.guideState('channel', 'ch-secret-id');
  assert.ok(st.lastGuideAt > 0); assert.equal(st.guidesToday, 1);
  assert.equal(q.bindFailAllowed('channel', 'ch1', 'mem-secret', 60_000), true);
  assert.equal(q.bindFailAllowed('channel', 'ch1', 'mem-secret', 60_000), false);
  tick(61_000);
  assert.equal(q.bindFailAllowed('channel', 'ch1', 'mem-secret', 60_000), true);
  q.noteInbound('channel', 'target-not-bound');
  const stats = JSON.stringify(q.inboundStats());
  assert.match(stats, /channel:target-not-bound/);
  assert.ok(!stats.includes('ch-secret-id') && !stats.includes('mem-secret'), 'no raw ids in stats');
  q.close();
});

test('group attachment download caps: media-only, count, size', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq16-att-'));
  const fetcher = async () => new Response(Buffer.alloc(2048), {
    status: 200, headers: { 'content-type': 'image/png', 'content-length': '2048' } });
  const atts = [
    { content_type: 'image/png', url: 'https://example.com/a.png' },
    { content_type: 'application/pdf', url: 'https://example.com/b.pdf', filename: 'b.pdf' },
    { content_type: 'image/png', url: 'https://example.com/c.png' },
  ];
  const out = await downloadAttachments(atts, dir, fetcher,
    { maxCount: 4, maxBytes: 1024, mediaOnly: true });
  assert.equal(out[0].path, '', 'oversize image rejected by group cap');
  assert.equal(out[1].path, '', 'non-media not downloaded in group');
  const ok = await downloadAttachments(atts.slice(0, 1), dir, fetcher,
    { maxCount: 4, maxBytes: 10 * 1024 * 1024, mediaOnly: true });
  assert.ok(ok[0].path.endsWith('.png'));
});

test('lifecycle: group member/robot/message-switch events recorded', () => {
  assert.equal(lifecycleAction('GROUP_ADD_ROBOT', {})[0].meta[0], 'last_group_add_robot');
  assert.equal(lifecycleAction('GROUP_MEMBER_ADD', {})[0].meta[0], 'last_group_member_add');
  assert.equal(lifecycleAction('GROUP_MEMBER_REMOVE', {})[0].meta[0], 'last_group_member_remove');
  assert.deepEqual(lifecycleAction('GROUP_MSG_REJECT', {}), [{ meta: ['group_msg_receive', '0'] }]);
  assert.deepEqual(lifecycleAction('GROUP_MSG_RECEIVE', {}), [{ meta: ['group_msg_receive', '1'] }]);
});
