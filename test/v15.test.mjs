import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue, validateSpec, chunkText } from '../src/queue.mjs';
import { sendPlan, classifyError, errorDisposition, renderTemplate, apiGuard } from '../src/wire.mjs';
import { linkReducer, lifecycleAction } from '../src/gateway.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z');
  const file = join(mkdtempSync(join(tmpdir(), 'qq15-')), 'q.sqlite');
  const q = openQueue(file, { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
let seq = 0;
function c2c(q, now, content) {
  return q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'm' + (++seq), content, timestamp: ts(now), author: { id: OWNER } });
}
function group(q, now, content) {
  return q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'g' + (++seq), content, timestamp: ts(now), author: { id: 'member1' },
    groupOpenid: 'group1' }, { groupBindings: [{ group: 'group1', member: 'member1' }] });
}

test('/clear only clears its own scope context', () => {
  const { q, tick, now } = freshQueue();
  c2c(q, now(), '私聊秘密'); tick(2000);
  group(q, now(), '群里的话'); tick(2000);
  // claim+reply group batch first (oldest pending is c2c; claim c2c, reply)
  let c = q.claim(APP, OWNER); q.reply(APP, OWNER, c.batch, 'c2c回复'); tick(2000);
  c = q.claim(APP, OWNER); assert.equal(c.scope, 'group');
  q.reply(APP, OWNER, c.batch, '群回复'); tick(2000);
  c2c(q, now(), '/clear'); tick(2000);
  c2c(q, now(), '新话题'); tick(2000);
  c = q.claim(APP, OWNER);
  assert.equal(c.context.length, 0, 'c2c context cleared');
  q.reply(APP, OWNER, c.batch, '好'); tick(2000);
  group(q, now(), '群里继续'); tick(2000);
  c = q.claim(APP, OWNER);
  assert.ok(c.context.some(e => e.text.includes('群里的话')), 'group context survives c2c /clear');
  q.close();
});

test('claim context is char-capped, newest wins, drops noted', () => {
  const { q, tick, now } = freshQueue();
  for (let i = 0; i < 6; i++) { c2c(q, now(), '长'.repeat(3000) + i); tick(2000);
    const c = q.claim(APP, OWNER); q.reply(APP, OWNER, c.batch, '回' + i); tick(2000); }
  c2c(q, now(), '总结一下'); tick(2000);
  const c = q.claim(APP, OWNER);
  const total = c.context.reduce((n, e) => n + e.text.length, 0);
  assert.ok(total <= 6100, 'context capped: ' + total);
  assert.match(c.context[0].text, /已省略/);
  q.close();
});

test('errorDisposition covers every outcome category', () => {
  const base = { attempt: 1, expires: Date.now() + 600_000, scope: 'c2c', kind: 'text' };
  assert.equal(errorDisposition('sent', base), 'sent');
  assert.equal(errorDisposition('limited', base), 'retry');
  assert.equal(errorDisposition('limited', { ...base, attempt: 3 }), 'failed');
  assert.equal(errorDisposition('limited', { ...base, expires: Date.now() }), 'failed');
  assert.equal(errorDisposition('expired-anchor', base), 'proactive-fallback');
  assert.equal(errorDisposition('expired-anchor', { ...base, scope: 'group' }), 'failed');
  assert.equal(errorDisposition('expired-anchor', { ...base, kind: 'ark' }), 'failed');
  assert.equal(errorDisposition('uncertain', base), 'uncertain');
  assert.equal(errorDisposition('rejected', base), 'failed');
  // classify -> disposition chain for known official codes
  assert.equal(errorDisposition(classifyError({ bizCode: 40034100 }), base), 'retry');
  assert.equal(errorDisposition(classifyError({ bizCode: 40034005 }), base), 'proactive-fallback');
  assert.equal(errorDisposition(classifyError({ httpStatus: 403 }), base), 'failed');
  assert.equal(errorDisposition(classifyError(new Error('ECONNRESET')), base), 'uncertain');
});

test('push templates render and validate variables', () => {
  assert.equal(renderTemplate('remind', { text: '开会' }), '⏰ 提醒：开会');
  assert.equal(renderTemplate('alert', { level: '警告', text: '磁盘满' }), '⚠️ 警告：磁盘满');
  assert.throws(() => renderTemplate('alert', { text: 'x' }), /缺少变量 level/);
  assert.throws(() => renderTemplate('nope', {}), /未知模板/);
});

test('apiGuard only blocks writes when confirm mode on', () => {
  assert.equal(apiGuard('DELETE', { confirm: false }), null);
  assert.equal(apiGuard('GET', { confirm: true }), null);
  assert.match(apiGuard('DELETE', { confirm: true }), /--yes/);
  assert.equal(apiGuard('DELETE', { confirm: true, yes: true }), null);
});

test('link state machine simulation', () => {
  let s = { link: 'connecting', online: false };
  s = linkReducer(s, 'ready'); assert.deepEqual(s, { link: 'online', online: true });
  s = linkReducer(s, 'error'); assert.equal(s.online, true, 'transient error keeps link');
  s = linkReducer(s, 'disconnected'); assert.deepEqual(s, { link: 'reconnecting', online: false });
  s = linkReducer(s, 'resumed'); assert.equal(s.online, true);
  s = linkReducer(s, 'stopped'); assert.deepEqual(s, { link: 'stopped', online: false });
  s = linkReducer(s, 'whatever'); assert.equal(s.link, 'stopped');
});

test('ark kv and markdownTemplate validation', () => {
  assert.match(validateSpec({ ark: { template_id: 'x' } }).errors.join(), /invalid-ark/);
  assert.match(validateSpec({ ark: { template_id: 23, kv: [{ nope: 1 }] } }).errors.join(), /invalid-ark/);
  assert.equal(validateSpec({ ark: { template_id: 23, kv: [{ key: '#DESC#', value: 'hi' }] } }).errors.length, 0);
  assert.match(validateSpec({ markdownTemplate: { id: 't1' } }).errors.join(), /invalid-markdown-template/);
  assert.equal(validateSpec({ markdownTemplate: { id: 't1', params: [{ key: 'k', values: ['v'] }] } }).errors.length, 0);
});

test('markdownTemplate wire plan with and without fallback text', () => {
  const job = { scope: 'c2c', target: OWNER, anchor: 'm1', seq: 2, kind: 'text',
    payload: { text: '纯文本兜底', markdownTemplate: { id: 'tpl9', params: [{ key: 'name', values: ['萌萌'] }] } } };
  const plan = sendPlan(job);
  assert.equal(plan.body.markdown.custom_template_id, 'tpl9');
  assert.deepEqual(plan.body.markdown.params, [{ key: 'name', values: ['萌萌'] }]);
  assert.equal(plan.fallback.body.content, '纯文本兜底');
  const bare = sendPlan({ ...job, payload: { text: '', markdownTemplate: job.payload.markdownTemplate } });
  assert.equal(bare.fallback, undefined);
});

test('template-only push queues one unit', () => {
  const { q } = freshQueue();
  const r = q.push(APP, OWNER, { markdownTemplate: { id: 't', params: [] } });
  assert.equal(r.ok, true); assert.equal(r.queued, 1);
  const job = q.next(APP, OWNER);
  assert.equal(sendPlan(job).body.markdown.custom_template_id, 't');
  q.close();
});

// Deterministic PRNG for reproducible fuzz.
function rng(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31; }

test('fuzz: validateSpec never throws on random specs', () => {
  const rand = rng(42);
  const junk = [null, 1, 'x', [], {}, { text: 5 }, { files: 'x' }, { buttons: [null, [{}]] },
    { ark: [] }, { suggest: [{}] }, { markdownTemplate: { params: 'x' } }, { v: 99, wat: 1 }];
  for (let i = 0; i < 500; i++) {
    const spec = junk[Math.floor(rand() * junk.length)];
    const scope = ['c2c', 'group', 'channel', 'dm'][Math.floor(rand() * 4)];
    const v = validateSpec(spec, { scope });
    assert.ok(Array.isArray(v.errors) && Array.isArray(v.warnings));
  }
});

test('fuzz: chunkText invariants on random markdown', () => {
  const rand = rng(7);
  const pieces = ['段落文字。', '```js\ncode();\n```', '| a | b |\n|---|---|', '长'.repeat(300), '\n\n', '~~~py\nx=1\n~~~'];
  for (let i = 0; i < 200; i++) {
    const text = Array.from({ length: 20 }, () => pieces[Math.floor(rand() * pieces.length)]).join('\n');
    for (const c of chunkText(text, 400)) {
      assert.ok(c.length <= 420, 'chunk bounded');
      const fences = c.split('\n').filter(l => /^\s*(```|~~~)/.test(l)).length;
      assert.equal(fences % 2, 0, 'fences balanced per chunk');
    }
  }
});

test('fuzz: lifecycleAction never throws, unknown events are no-ops', () => {
  const rand = rng(99);
  const types = ['C2C_MSG_REJECT', 'GROUP_DEL_ROBOT', 'GUILD_DELETE', 'GROUP_JOIN_REQUEST', '???', ''];
  for (let i = 0; i < 200; i++) {
    const acts = lifecycleAction(types[Math.floor(rand() * types.length)],
      { group_openid: 'g', id: 'x', username: 'u'.repeat(100) });
    assert.ok(Array.isArray(acts));
  }
  assert.deepEqual(lifecycleAction('NOPE', {}), []);
});
