import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue, validateSpec } from '../src/queue.mjs';
import { sendPlan, formatWeekly } from '../src/wire.mjs';
import { sniffImage } from '../src/attachments.mjs';
import { parsePoll, pollTally, checkinNext } from '../src/group.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z'); // 12:00 Asia/Shanghai
  const q = openQueue(join(mkdtempSync(join(tmpdir(), 'qq21-')), 'q.sqlite'), { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
let seq = 0;
const groupMsg = (now, content, author = 'mem1') => ({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
  messageId: 'gm' + (++seq), author: { id: author, name: '小明' }, groupOpenid: 'g1',
  content, timestamp: ts(now) });

test('embed: validate scope rules (channel/dm only per official docs)', () => {
  const embed = { title: '标题', prompt: '通知', fields: [{ name: '等级：黄金' }] };
  assert.deepEqual(validateSpec({ embed }, { scope: 'channel' }).errors, []);
  assert.deepEqual(validateSpec({ embed }, { scope: 'dm' }).errors, []);
  assert.match(validateSpec({ embed }, { scope: 'c2c' }).errors[0], /embed-unsupported/);
  assert.match(validateSpec({ embed, text: 'hi' }, { scope: 'group' }).warnings[0], /embed-ignored/);
  assert.match(validateSpec({ embed: { fields: [{ name: 1 }] } }, { scope: 'channel' }).errors[0], /invalid-embed/);
});

test('embed: wire plan for channel carries embed + anchor, no msg_type', () => {
  const plan = sendPlan({ scope: 'channel', target: 'ch1', kind: 'embed', seq: 1,
    anchor: 'm1', payload: { embed: { title: 'T', fields: [{ name: 'a' }] } } });
  assert.equal(plan.path, '/channels/ch1/messages');
  assert.deepEqual(plan.body, { embed: { title: 'T', fields: [{ name: 'a' }] }, msg_id: 'm1' });
});

test('embed: channel reply enqueues embed outbox job', () => {
  const { q, tick, now } = freshQueue();
  const bindings = [{ channel: 'ch1', member: 'mem1' }];
  q.enqueue(APP, OWNER, { kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE', messageId: 'am1',
    author: { id: 'mem1' }, channelId: 'ch1', content: 'hi', timestamp: ts(now()) },
    { channelBindings: bindings });
  tick(2000);
  const c = q.claim(APP, OWNER);
  assert.equal(c.scope, 'channel');
  assert.equal(q.reply(APP, OWNER, c.batch, { embed: { title: 'T', fields: [{ name: 'x' }] } }), true);
  const job = q.next(APP, OWNER);
  assert.equal(job.kind, 'embed');
  assert.equal(sendPlan(job).body.embed.title, 'T');
  q.close();
});

test('sniffImage: png/gif/webp/jpeg headers, garbage rejected', () => {
  const png = Buffer.alloc(24); png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(800, 16); png.writeUInt32BE(600, 20);
  assert.deepEqual(sniffImage(png), { format: 'png', width: 800, height: 600 });
  const gif = Buffer.from('GIF89a', 'ascii'); const g = Buffer.concat([gif, Buffer.from([0x40, 0x01, 0xf0, 0x00])]);
  assert.deepEqual(sniffImage(g), { format: 'gif', width: 320, height: 240 });
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0); webp.write('WEBP', 8); webp.write('VP8X', 12);
  webp.writeUIntLE(1919, 24, 3); webp.writeUIntLE(1079, 27, 3);
  assert.deepEqual(sniffImage(webp), { format: 'webp', width: 1920, height: 1080 });
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80]);
  assert.deepEqual(sniffImage(jpg), { format: 'jpeg', width: 1920, height: 1080 });
  assert.equal(sniffImage(Buffer.from('not an image at all')), null);
  assert.equal(sniffImage(null), null);
});

test('repeat reminder: sent occurrence requeues next, cancel stops series', () => {
  const { q, tick, now } = freshQueue();
  const r = q.push(APP, OWNER, { text: '⏰ 提醒：喝水', at: now() + 60_000, urgent: true, repeat: 'daily' });
  assert.equal(r.ok, true);
  assert.equal(q.scheduled(APP)[0].repeat, 'daily');
  tick(61_000);
  const job = q.next(APP, OWNER);
  assert.equal(job.payload.repeatMs, 86400_000);
  q.finish(APP, OWNER, job, 'sent', { sentId: 's1' });
  const next = q.scheduled(APP);
  assert.equal(next.length, 1, 'next occurrence queued');
  assert.equal(next[0].repeat, 'daily');
  assert.equal(q.cancelScheduled(APP, next[0].oid), true);
  assert.equal(q.scheduled(APP).length, 0);
  q.close();
});

test('repeat validation: bad repeat rejected', () => {
  assert.match(validateSpec({ text: 'x', repeat: 'hourly' }).errors[0], /invalid-repeat/);
  assert.deepEqual(validateSpec({ text: 'x', repeat: 120 }).errors, []);
});

test('weekly report formatter', () => {
  const out = formatWeekly({
    daily: { '2026-12-21': { 'c2c:inbound': 3, 'c2c:sent': 3, 'group:inbound': 10, 'group:sent': 9, 'group:failed': 1 },
             '2026-12-22': { 'c2c:inbound': 1, 'c2c:sent': 1 } },
    latency: { replies: 4, avgMs: 12345 }, quotaRemaining: 47, pushToday: 3 });
  assert.match(out, /周报（近 2 天）/);
  assert.match(out, /group：入站 10，已发 9，失败 1/);
  assert.match(out, /平均 12\.3s/);
  assert.match(out, /最忙一天：2026-12-21/);
  assert.match(formatWeekly({}), /暂无按日统计/);
});

test('group play pure logic: parsePoll / tally / checkin streak', () => {
  assert.deepEqual(parsePoll('/投票 猫|狗|鸟'), { options: ['猫', '狗', '鸟'] });
  assert.equal(parsePoll('/投票 只有一个').malformed, true);
  assert.equal(parsePoll('随便聊聊'), null);
  assert.deepEqual(pollTally({ options: ['a', 'b'], votes: { x: 0, y: 1, z: 1 } }), [1, 2]);
  assert.deepEqual(checkinNext(null, '2026-12-22', '2026-12-21'), { streak: 1, total: 1, already: false });
  const prev = { day: '2026-12-21', streak: 3, total: 9 };
  assert.equal(checkinNext(prev, '2026-12-22', '2026-12-21').streak, 4);
  assert.equal(checkinNext(prev, '2026-12-23', '2026-12-22').streak, 1);
  assert.equal(checkinNext({ day: '2026-12-22', streak: 4, total: 10 }, '2026-12-22', '2026-12-21').already, true);
});

test('group play integration: poll + vote + checkin, on by default (v2.4 unified)', () => {
  const { q, tick, now } = freshQueue();
  // v2.4: unified commands — poll/check-in on by default; QQ_GROUP_PLAY=0 disables.
  process.env.QQ_GROUP_PLAY = '0';
  q.enqueue(APP, OWNER, groupMsg(now(), '/投票 猫|狗'));
  let offJob = q.next(APP, OWNER);
  assert.match(offJob.payload.text, /关掉了/);
  q.finish(APP, OWNER, offJob, 'sent', { sentId: 'off1' });
  delete process.env.QQ_GROUP_PLAY;
  try {
    q.enqueue(APP, OWNER, groupMsg(now(), '/投票 猫|狗'));
    let job = q.next(APP, OWNER);
    assert.match(job.payload.text, /投票：猫 0票/);
    assert.equal(job.payload.buttons[0][0].label, '猫');
    const data = job.payload.buttons[0][0].data;
    q.finish(APP, OWNER, job, 'sent', { sentId: 'p1' });
    q.enqueue(APP, OWNER, groupMsg(now(), '[按钮] ' + data, 'mem2'));
    job = q.next(APP, OWNER);
    assert.match(job.payload.text, /猫 1票（100%）/);
    q.finish(APP, OWNER, job, 'sent', { sentId: 'p2' });
    // Same member re-votes for 狗: vote moves, total stays 1.
    const dogData = data.replace(/:0$/, ':1');
    q.enqueue(APP, OWNER, groupMsg(now(), '[按钮] ' + dogData, 'mem2'));
    job = q.next(APP, OWNER);
    assert.match(job.payload.text, /狗 1票（100%）/);
    assert.match(job.payload.text, /共 1 人/);
    q.finish(APP, OWNER, job, 'sent', { sentId: 'p3' });
    // Check-in twice same day.
    q.enqueue(APP, OWNER, groupMsg(now(), '/签到', 'mem3'));
    job = q.next(APP, OWNER);
    assert.match(job.payload.text, /签到成功/);
    q.finish(APP, OWNER, job, 'sent', { sentId: 'c1' });
    q.enqueue(APP, OWNER, groupMsg(now(), '/签到', 'mem3'));
    job = q.next(APP, OWNER);
    assert.match(job.payload.text, /已经签到/);
  } finally { delete process.env.QQ_GROUP_PLAY; }
  q.close();
});

test('claim styleGuide: language-follow + emoji density env', () => {
  const { q, tick, now } = freshQueue();
  process.env.QQ_EMOJI = 'low';
  try {
    q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', messageId: 'cm1',
      author: { id: OWNER }, content: 'hello', timestamp: ts(now()) });
    tick(2000);
    const c = q.claim(APP, OWNER);
    assert.match(c.styleGuide, /回复语言跟随对方/);
    assert.match(c.styleGuide, /少用 emoji/);
  } finally { delete process.env.QQ_EMOJI; }
  q.close();
});
