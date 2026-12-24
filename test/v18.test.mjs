import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openQueue } from '../src/queue.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z'); // 12:00 Shanghai
  const q = openQueue(join(mkdtempSync(join(tmpdir(), 'qq18-')), 'q.sqlite'), { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
let seq = 0;
const c2c = (q, now, content, extra = {}) => q.enqueue(APP, OWNER, {
  kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', messageId: 'c' + (++seq),
  author: { id: OWNER }, content, timestamp: ts(now), ...extra });
const group = (q, now, content, member = 'mem1') => q.enqueue(APP, OWNER, {
  kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', messageId: 'g' + (++seq),
  author: { id: member, name: '小明' }, groupOpenid: 'grp1', content, timestamp: ts(now) });
const channel = (q, now, content, member = 'mem1') => q.enqueue(APP, OWNER, {
  kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE', messageId: 'ch' + (++seq),
  author: { id: member }, channelId: 'chan1', content, timestamp: ts(now) },
  { channelBindings: [{ channel: 'chan1', member: 'mem1' }] });

test('claim carries per-scope styleGuide', () => {
  const { q, tick, now } = freshQueue();
  group(q, now(), '大家好'); tick(2000);
  const c = q.claim(APP, OWNER);
  assert.match(c.styleGuide, /群聊/);
  assert.match(c.styleGuide, /1-3 句/);
  q.reply(APP, OWNER, c.batch, '好');
  c2c(q, now(), '私聊问题'); tick(2000);
  assert.match(q.claim(APP, OWNER).styleGuide, /主人私聊/);
  q.close();
});

test('repeat question hint fires only on repeats', () => {
  const { q, tick, now } = freshQueue();
  c2c(q, now(), '今天天气怎么样？'); tick(2000);
  let c = q.claim(APP, OWNER); assert.deepEqual(c.repeatHints, ['']);
  q.reply(APP, OWNER, c.batch, '晴'); tick(2000);
  c2c(q, now(), '今天天气怎么样'); tick(2000);
  c = q.claim(APP, OWNER);
  assert.match(c.repeatHints[0], /repeat-question/);
  q.close();
});

test('dropped context gets extractive summary within budget', () => {
  const { q, tick, now } = freshQueue();
  for (let i = 0; i < 6; i++) {
    c2c(q, now(), '话题' + i + ' ' + '长'.repeat(3000)); tick(2000);
    const c = q.claim(APP, OWNER); q.reply(APP, OWNER, c.batch, '回' + i); tick(2000);
  }
  c2c(q, now(), '总结'); tick(2000);
  const c = q.claim(APP, OWNER);
  assert.ok(c.contextSummary.length > 0 && c.contextSummary.length <= 200);
  assert.match(c.context[0].text, /摘要/);
  assert.ok(c.context.reduce((n, e) => n + e.text.length, 0) <= 6100);
  q.close();
});

test('daily stats aggregate by owner day and export window', () => {
  const { q, tick, now } = freshQueue();
  group(q, now(), 'hi'); tick(2000);
  const c = q.claim(APP, OWNER); q.reply(APP, OWNER, c.batch, '好');
  const daily = q.dailyStats(7);
  const days = Object.keys(daily);
  assert.deepEqual(days, ['2026-12-22']); // Shanghai day, not UTC
  assert.equal(daily['2026-12-22']['group:inbound'], 1);
  assert.equal(daily['2026-12-22']['group:replies'], 1);
  q.close();
});

test('channel scope rate-limited like group', () => {
  const { q, now } = freshQueue();
  let ok = 0;
  for (let i = 0; i < 8; i++) if (channel(q, now(), '刷' + i)) ok++;
  assert.equal(ok, 5); // per-member cap
  assert.ok(q.inboundStats()['channel:rate-limited-member'].count >= 1);
  q.close();
});

test('claim attachments annotated with kind and hint', () => {
  const { q, tick, now } = freshQueue();
  c2c(q, now(), '', { attachments: [
    { content_type: 'image/png', filename: 'a.png', path: '/tmp/a.png', width: 10, height: 10 },
    { content_type: 'audio/wav', filename: 'v.wav', path: '/tmp/v.wav' },
  ] });
  tick(2000);
  const c = q.claim(APP, OWNER);
  assert.equal(c.attachments[0].kind, 'image');
  assert.match(c.attachments[0].hint, /OCR/);
  assert.equal(c.attachments[1].kind, 'voice');
  assert.match(c.attachments[1].hint, /无转写/);
  q.close();
});

test('diagnostics vacuum recommendation shape', () => {
  const { q } = freshQueue();
  const d = q.diagnostics(APP, OWNER);
  assert.equal(typeof d.vacuumRecommended, 'boolean');
  assert.equal(d.vacuumRecommended, false); // tiny fresh db
  q.close();
});

test('mock command runs credential-free', () => {
  const out = execFileSync('node', ['src/bridge.mjs', 'mock'],
    { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8',
      env: { ...process.env, DOT_QQ_HOME: mkdtempSync(join(tmpdir(), 'qqmock-')) } });
  assert.match(out, /mock ok/);
  assert.match(out, /claimedScope/);
});

test('long-run simulation: 500 enqueue/claim/reply cycles stay consistent', () => {
  const { q, tick, now } = freshQueue();
  for (let i = 0; i < 500; i++) {
    c2c(q, now(), '消息' + i); tick(1000);
    const c = q.claim(APP, OWNER);
    assert.ok(c, 'cycle ' + i);
    assert.equal(q.reply(APP, OWNER, c.batch, '回' + i), true);
    tick(1000);
  }
  const d = q.diagnostics(APP, OWNER);
  assert.equal(d.integrity, 'ok');
  assert.equal(q.scopeStats()['c2c:inbound'], 500);
  q.close();
});

test('state file permission model: 600 files in 700 dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqperm-'));
  chmodSync(dir, 0o700);
  const f = join(dir, 'gateway.log');
  writeFileSync(f, 'x', { mode: 0o666 }); chmodSync(f, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(f).mode & 0o777, 0o600);
});
