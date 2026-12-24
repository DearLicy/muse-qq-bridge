import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue, chunkText } from '../src/queue.mjs';
import { classifyError } from '../src/bridge.mjs';
import { downloadAttachment, mediaTypeFor } from '../src/attachments.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'muse-qq-feat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = Date.now();
  const db = openQueue(join(dir, 'q.sqlite'), { now: () => at });
  t.after(() => db.close());
  const event = (id, content = 'hi', extra = {}) => ({
    kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', author: { id: 'owner' },
    messageId: id, content, timestamp: new Date(at).toISOString(), ...extra,
  });
  const drain = () => { const out = []; let j; while ((j = db.next('app', 'owner'))) { if (j.kind !== 'typing') out.push(j); db.finish('app', 'owner', j, 'sent', { sentId: 's' + j.oid }); } return out; };
  return { dir, db, event, drain, wait: ms => at += ms };
}

test('chunkText splits long replies at paragraph boundaries', () => {
  const text = ('段落内容。'.repeat(200) + '\n\n').repeat(4);
  const chunks = chunkText(text);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every(c => c.length <= 1600));
});

test('long markdown reply with buttons and file allocates anchors and seqs', t => {
  const { dir, db, event, drain, wait } = setup(t);
  db.enqueue('app', 'owner', event('m1!x', '问题'));
  wait(1000);
  const job = db.claim('app', 'owner');
  const long = '答'.repeat(5000);
  const pdf = join(dir, 'report.pdf'); writeFileSync(pdf, '%PDF-1.4 test');
  assert.equal(db.reply('app', 'owner', job.batch, {
    text: long, buttons: [[{ label: '继续', data: 'continue' }]],
    files: [{ path: pdf, caption: '报告' }],
  }), true);
  const out = drain();
  assert.ok(out.length >= 4);
  assert.equal(out[0].kind, 'text');
  assert.equal(out[0].payload.markdown, true);
  assert.ok(out.some(j => j.payload.buttons));
  assert.equal(out.at(-1).kind, 'media');
  assert.ok(out.slice(0,4).every(j => j.id === 'm1!x'));
  assert.equal(out.at(-1).id, ''); // overflow beyond 4 passive replies goes proactive
  const seqs = out.filter(j => j.id).map(j => j.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
});

test('proactive push respects reject flag and daily cap', t => {
  const { db, drain } = setup(t);
  assert.equal(db.push('app', 'owner', { text: '提醒', urgent: true }).ok, true);
  assert.equal(drain()[0].id, '');
  db.setMeta('c2c_reject', '1');
  assert.equal(db.push('app', 'owner', { text: '提醒2', urgent: true }).ok, false);
  assert.equal(db.push('app', 'owner', { text: '召回', wakeup: true, urgent: true }).ok, true);
  db.setMeta('c2c_reject', '0');
  let last;
  for (let i = 0; i < 60; i++) last = db.push('app', 'owner', { text: 'x' + i, urgent: true });
  assert.equal(last.ok, false);
  assert.equal(last.error, 'daily-cap');
});

test('expired passive anchor falls back to proactive', t => {
  const { db, event, wait } = setup(t);
  db.enqueue('app', 'owner', event('m1', 'hi'));
  wait(1000);
  const job = db.claim('app', 'owner');
  db.reply('app', 'owner', job.batch, '迟到的回复');
  let j;
  while ((j = db.next('app', 'owner')) && j.kind === 'typing') db.finish('app', 'owner', j, 'sent');
  assert.equal(db.finish('app', 'owner', j, 'expired-anchor'), 'proactive-fallback');
  const again = db.next('app', 'owner');
  assert.equal(again.id, '');
  assert.equal(again.answer, '迟到的回复');
});

test('any group member @bot is queued with group scope (v1.6 no binding)', t => {
  const { db, event, wait } = setup(t);
  const bindings = [{ group: 'g1', member: 'member1' }];
  const g = (id, member) => event(id, '@bot 你好', {
    kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    author: { id: member }, groupOpenid: 'g1',
  });
  assert.equal(db.enqueue('app', 'owner', g('g-msg-1', 'stranger'), { groupBindings: bindings }), true);
  assert.equal(db.enqueue('app', 'owner', g('g-msg-2', 'member1'), { groupBindings: bindings }), true);
  wait(1000);
  const job = db.claim('app', 'owner');
  assert.equal(job.scope, 'group');
  db.reply('app', 'owner', job.batch, '群里回复');
  let j;
  while ((j = db.next('app', 'owner')) && j.kind === 'typing') db.finish('app', 'owner', j, 'sent');
  assert.equal(j.scope, 'group');
  assert.equal(j.target, 'g1');
});

test('voice ASR and quote context are folded into the body', t => {
  const { db, event, wait } = setup(t);
  db.enqueue('app', 'owner', event('v1', '', {
    attachments: [{ content_type: 'audio/silk', path: '/tmp/v.wav', asr_refer_text: '明天提醒我开会' }],
    msgElements: [{ content: '之前说的话' }],
  }));
  wait(1000);
  const job = db.claim('app', 'owner');
  assert.match(job.messages[0], /引用/);
  assert.match(job.messages[0], /明天提醒我开会/);
});

test('classifyError maps official codes', () => {
  assert.equal(classifyError({ httpStatus: 429 }), 'limited');
  assert.equal(classifyError({ bizCode: 40034100 }), 'limited');
  assert.equal(classifyError({ bizCode: 40034005 }), 'expired-anchor');
  assert.equal(classifyError({ bizCode: 40054005 }), 'expired-anchor');
  assert.equal(classifyError({ httpStatus: 403 }), 'rejected');
  assert.equal(classifyError(new Error('socket hang up')), 'uncertain');
});

test('attachment download rejects non-https and loopback, saves https', async t => {
  const { dir } = setup(t);
  assert.equal((await downloadAttachment({ url: 'http://example.com/a.png', content_type: 'image/png' }, dir)).path, '');
  assert.equal((await downloadAttachment({ url: 'https://127.0.0.1/a.png', content_type: 'image/png' }, dir)).path, '');
  const fakeFetch = async () => new Response(Buffer.from([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
  const saved = await downloadAttachment({ url: 'https://cdn.example.com/a.png', content_type: 'image/png' }, dir, fakeFetch);
  assert.match(saved.path, /\.png$/);
  assert.equal(mediaTypeFor('/x/a.mp3'), 'voice');
  assert.equal(mediaTypeFor('/x/a.pdf'), 'file');
});

test('late reply within grace (not yet reclaimed) is accepted', t => {
  const { db, event, wait, drain } = setup(t);
  db.enqueue('app', 'owner', event('m1', 'hi'));
  wait(1000);
  const job = db.claim('app', 'owner');
  wait(200_000); // lease expired, nobody reclaimed
  assert.equal(db.reply('app', 'owner', job.batch, '迟到但有效'), true);
  assert.equal(drain()[0].answer, '迟到但有效');
});

test('recoverSending marks stuck sends uncertain, typing failed', t => {
  const { db } = setup(t);
  db.push('app', 'owner', { text: '提醒', urgent: true });
  const j = db.next('app', 'owner');
  assert.equal(j.kind, 'text');
  assert.deepEqual(db.recoverSending('app'), { typing: 0, other: 1 });
  assert.equal(db.outboxCounts('app').uncertain, 1);
  assert.equal(db.next('app', 'owner'), null);
});

test('push idempotency key prevents duplicates', t => {
  const { db, drain } = setup(t);
  assert.equal(db.push('app', 'owner', { text: 'a', key: 'cron-1', urgent: true }).queued, 1);
  assert.equal(db.push('app', 'owner', { text: 'a', key: 'cron-1', urgent: true }).duplicate, true);
  assert.equal(drain().length, 1);
});

test('claim carries recent conversation context; /clear wipes it', t => {
  const { db, event, wait, drain } = setup(t);
  db.enqueue('app', 'owner', event('c1', '我叫小明'));
  wait(1000);
  let job = db.claim('app', 'owner');
  assert.deepEqual(job.context, []);
  db.reply('app', 'owner', job.batch, '你好小明');
  drain();
  wait(1000);
  db.enqueue('app', 'owner', event('c2', '我叫什么'));
  wait(1000);
  job = db.claim('app', 'owner');
  assert.equal(job.context.length, 2);
  assert.match(job.context[0].text, /小明/);
  db.reply('app', 'owner', job.batch, '小明');
  drain();
  db.enqueue('app', 'owner', event('c3', '/clear'));
  const out = drain();
  assert.match(out.at(-1).answer, /已清除/);
});

test('scheduled push waits until its time; stale work apologizes once', t => {
  const { db, event, wait } = setup(t);
  const future = Date.now() + 3600_000;
  db.push('app', 'owner', { text: '定时提醒', at: future, urgent: true });
  assert.equal(db.next('app', 'owner'), null);
  db.enqueue('app', 'owner', event('s1', '在吗'));
  wait(11 * 60_000);
  const stale = db.staleWork('app', 'owner');
  assert.equal(stale.id, 's1');
  assert.equal(db.staleWork('app', 'owner'), null);
  db.queueApology('app', stale);
  let j;
  while ((j = db.next('app', 'owner')) && j.kind === 'typing') db.finish('app', 'owner', j, 'sent');
  assert.match(j.answer, /抱歉/);
});

test('group reply mentions sender; latency recorded', t => {
  const { db, event, wait, drain } = setup(t);
  const bindings = [{ group: 'g1', member: 'member1' }];
  db.enqueue('app', 'owner', event('gm1', '@bot 在吗', {
    kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    author: { id: 'member1' }, groupOpenid: 'g1',
  }), { groupBindings: bindings });
  wait(1000);
  const job = db.claim('app', 'owner');
  db.reply('app', 'owner', job.batch, '在的');
  const out = drain();
  assert.equal(out[0].payload.mention, 'member1');
  assert.equal(db.latency().replies, 1);
});

test('bound channel and DM messages queue with their scopes', t => {
  const { db, event, wait, drain } = setup(t);
  const ch = event('ch1', '@bot 你好', { kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE', author: { id: 'u1' }, channelId: 'c1', guildId: 'g9' });
  assert.equal(db.enqueue('app', 'owner', ch, { channelBindings: [] }), false);
  assert.equal(db.enqueue('app', 'owner', ch, { channelBindings: [{ channel: 'c1', member: 'u1' }] }), true);
  wait(1000);
  let job = db.claim('app', 'owner');
  assert.equal(job.scope, 'channel');
  db.reply('app', 'owner', job.batch, '频道回复');
  assert.equal(drain()[0].scope, 'channel');
  const dm = event('dm1', '私信你好', { kind: 'dm', rawEventType: 'DIRECT_MESSAGE_CREATE', author: { id: 'u1' }, guildId: 'g9' });
  assert.equal(db.enqueue('app', 'owner', dm, { dmBindings: [{ guild: 'g9', member: 'u1' }] }), true);
  wait(1000);
  job = db.claim('app', 'owner');
  assert.equal(job.scope, 'dm');
});
