import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue, chunkText, validateSpec } from '../src/queue.mjs';
import { downloadAttachments } from '../src/attachments.mjs';

function setup(t, start = Date.now()) {
  const dir = mkdtempSync(join(tmpdir(), 'muse-qq-v12-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = start;
  const db = openQueue(join(dir, 'q.sqlite'), { now: () => at });
  t.after(() => db.close());
  const event = (id, content = 'hi') => ({
    kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', author: { id: 'owner' },
    messageId: id, content, timestamp: new Date(at).toISOString(),
  });
  return { dir, db, event, wait: ms => at += ms };
}

test('chunkText closes and reopens fenced code blocks across chunks', () => {
  const code = '```js\n' + 'const x = 1; // line\n'.repeat(120) + '```';
  const chunks = chunkText('前言\n\n' + code + '\n\n结尾', 400);
  assert.ok(chunks.length > 2);
  for (const c of chunks) {
    const fences = c.split('\n').filter(l => l.startsWith('```')).length;
    assert.equal(fences % 2, 0, 'each chunk has balanced fences: ' + c.slice(0, 60));
  }
  assert.ok(chunks.some(c => c.startsWith('```js')), 'language tag preserved on reopen');
});

test('chunkText keeps table rows whole', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `| 名称${i} | 数值${i} | 说明文字说明文字 |`).join('\n');
  const chunks = chunkText('| a | b | c |\n|---|---|---|\n' + rows, 300);
  for (const c of chunks) for (const line of c.split('\n'))
    if (line.startsWith('|')) assert.ok(line.endsWith('|'), 'row not cut: ' + line);
});

test('chunkText fuzz: no chunk exceeds size, content preserved', () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let trial = 0; trial < 30; trial++) {
    const words = Array.from({ length: 200 }, () =>
      rnd() < 0.1 ? '\n\n' : rnd() < 0.2 ? '。' : '字'.repeat(1 + Math.floor(rnd() * 8))).join('');
    const chunks = chunkText(words, 200);
    for (const c of chunks) assert.ok(c.length <= 210, 'chunk bounded');
    assert.equal(chunks.join('').replace(/\s/g, ''), words.replace(/\s/g, ''));
  }
});

test('validateSpec reports friendly errors and truncation warnings', () => {
  assert.match(validateSpec({}).errors[0], /empty/);
  assert.match(validateSpec({ text: 'x'.repeat(20001) }).errors[0], /too-large/);
  assert.match(validateSpec({ files: [{ path: '/home/x/.ssh/id_rsa' }] }).errors[0], /sensitive-path/);
  assert.match(validateSpec({ files: [{ path: '/tmp/a.png', type: 'exe' }] }).errors[0], /invalid-file-type/);
  assert.match(validateSpec({ ark: {} }).errors[0], /invalid-ark/);
  assert.match(validateSpec({ text: 'hi', buttons: [[{}]] }).errors[0], /invalid-button/);
  const v = validateSpec({ text: 'hi', suggest: ['a', 'b', 'c', 'd'], bogus: 1 });
  assert.equal(v.errors.length, 0);
  assert.ok(v.warnings.some(w => w.startsWith('suggest-truncated')));
  assert.ok(v.warnings.some(w => w.startsWith('unknown-key')));
  assert.ok(validateSpec({ text: 'hi', suggest: ['a'] }, { scope: 'group' })
    .warnings.some(w => w.startsWith('suggest-ignored')));
  assert.ok(validateSpec({ text: 'hi', stream: true, files: [{ path: '/tmp/a.png' }] })
    .warnings.some(w => w.startsWith('stream-ignored')));
});

test('reply rejects invalid spec without consuming the batch', t => {
  const { db, event, wait } = setup(t);
  db.enqueue('app', 'owner', event('m1'));
  wait(1000);
  const job = db.claim('app', 'owner');
  assert.equal(db.reply('app', 'owner', job.batch, { text: 'hi', buttons: [[{}]] }), false);
  assert.equal(db.reply('app', 'owner', job.batch, '正常回复'), true);
});

test('push surfaces validation detail and warnings', t => {
  const { db } = setup(t);
  const bad = db.push('app', 'owner', { files: [{ path: '/tmp/a', type: 'exe' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-file-type');
  const ok = db.push('app', 'owner', { text: 'hi', suggest: ['1', '2', '3', '4'] });
  assert.equal(ok.ok, true);
  assert.ok(ok.warnings.some(w => w.startsWith('suggest-truncated')));
});

test('diagnostics reports ages, quota, integrity, schema version', t => {
  const { db, event, wait } = setup(t);
  db.enqueue('app', 'owner', event('m1'));
  db.push('app', 'owner', { text: '推送', urgent: true });
  wait(5000);
  const d = db.diagnostics('app', 'owner');
  assert.equal(d.integrity, 'ok');
  assert.equal(d.schemaVersion, 2);
  assert.ok(d.oldestPendingAgeMs >= 5000);
  assert.ok(d.oldestReadyAgeMs >= 5000);
  assert.equal(d.pushQuotaRemaining, 49);
  assert.equal(d.stuckSending, 0);
});

test('schema version persists across reopen', t => {
  const { dir, db } = setup(t);
  assert.equal(db.schemaVersion(), 2);
  db.close();
  const db2 = openQueue(join(dir, 'q.sqlite'));
  t.after(() => db2.close());
  assert.equal(db2.schemaVersion(), 2);
});

test('attachment downloads run in parallel and preserve order', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-qq-att-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let inflight = 0, peak = 0;
  const fetcher = async url => {
    inflight++; peak = Math.max(peak, inflight);
    await new Promise(r => setTimeout(r, 30));
    inflight--;
    return new Response('data-' + url.pathname, { status: 200, headers: { 'content-type': 'image/png' } });
  };
  const atts = Array.from({ length: 6 }, (_, i) => ({
    url: 'https://example.com/' + i + '.png', content_type: 'image/png', filename: i + '.png',
  }));
  const out = await downloadAttachments(atts, dir, fetcher);
  assert.equal(out.length, 6);
  assert.ok(out.every(x => x.path), 'all downloaded');
  assert.ok(peak > 1 && peak <= 4, 'parallel but bounded, peak=' + peak);
});

test('chunkText handles tilde fences and unclosed fence at end', () => {
  const chunks = chunkText('~~~py\n' + 'print(1)\n'.repeat(100), 200);
  for (const c of chunks) {
    const fences = c.split('\n').filter(l => l.startsWith('~~~')).length;
    assert.equal(fences % 2, 0);
  }
});

test('validateSpec fuzz: never throws on junk input', () => {
  const junk = [null, 42, [], { text: 1 }, { files: 'x' }, { buttons: 'x' },
    { suggest: 'x' }, { ark: 'x' }, { files: [null, {}] }, { buttons: [null] }];
  for (const j of junk) {
    const v = validateSpec(j);
    assert.ok(Array.isArray(v.errors) && Array.isArray(v.warnings));
  }
});

test('diagnostics counts uncertain sends', t => {
  const { db } = setup(t);
  db.push('app', 'owner', { text: 'x', urgent: true });
  const job = db.next('app', 'owner');
  db.finish('app', 'owner', job, 'uncertain', { error: 'timeout' });
  assert.equal(db.diagnostics('app', 'owner').uncertain, 1);
});
