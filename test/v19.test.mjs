import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, chmodSync, readdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openQueue, validateSpec, restoreBackup, zonedDayHour } from '../src/queue.mjs';
import { downloadAttachment } from '../src/attachments.mjs';
import { classifyError, errorDisposition } from '../src/wire.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z'); // 12:00 Shanghai
  const dir = mkdtempSync(join(tmpdir(), 'qq19-'));
  const file = join(dir, 'q.sqlite');
  const q = openQueue(file, { now: () => t });
  return { q, file, dir, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
let seq = 0;

test('rejected push does not consume idempotency key (daily cap)', () => {
  const { q, now } = freshQueue();
  q.setMeta('push_day', zonedDayHour(now()).day);
  q.setMeta('push_count', '50');
  assert.equal(q.push(APP, OWNER, { text: 'hi', key: 'k1' }).error, 'daily-cap');
  q.setMeta('push_count', '0');
  const r = q.push(APP, OWNER, { text: 'hi', key: 'k1' });
  assert.equal(r.ok, true); assert.equal(r.queued, 1); assert.ok(!r.duplicate);
  q.close();
});

test('rejected push does not consume duplicate marker (owner disabled)', () => {
  const { q } = freshQueue();
  q.setMeta('c2c_reject', '1');
  assert.equal(q.push(APP, OWNER, '同一条通知').error, 'owner-disabled-proactive');
  q.setMeta('c2c_reject', '0');
  const r = q.push(APP, OWNER, '同一条通知');
  assert.equal(r.ok, true); assert.ok(!r.duplicate);
  q.close();
});

test('channel long reply truncates explicitly within passive slots', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, { kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE',
    messageId: 'ch' + (++seq), author: { id: 'mem1' }, channelId: 'chan1',
    content: '讲讲', timestamp: ts(now()) },
    { channelBindings: [{ channel: 'chan1', member: 'mem1' }] });
  tick(2000);
  const c = q.claim(APP, OWNER);
  assert.equal(q.reply(APP, OWNER, c.batch, '长'.repeat(15000)), true);
  const jobs = [];
  let j; while ((j = q.next(APP, OWNER))) { jobs.push(j); q.finish(APP, OWNER, j, 'sent', { sentId: 's' + j.oid }); }
  assert.ok(jobs.length <= 4, 'within 4 passive slots, got ' + jobs.length);
  assert.match(jobs.at(-1).payload.text, /已截断/);
  assert.equal(q.inboundStats()['channel:reply-truncated'].count, 1);
  q.close();
});

test('validateSpec warns on over-long channel reply', () => {
  const v = validateSpec({ text: '长'.repeat(7000) }, { scope: 'channel' });
  assert.ok(v.warnings.some(w => w.startsWith('reply-truncated')));
});

test('attachment download streams to disk with incremental hash name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq19-att-'));
  const chunk = Buffer.alloc(1024 * 1024, 7);
  const body = (async function* () { yield chunk; yield chunk; yield chunk; })();
  const fetcher = async () => ({ ok: true, url: 'https://cdn.example.com/a.png',
    headers: new Map([['content-type', 'image/png']]),
    body });
  // headers.get shim
  const f2 = async (...a) => { const r = await fetcher(...a);
    r.headers = { get: k => k === 'content-type' ? 'image/png' : null }; return r; };
  const saved = await downloadAttachment(
    { url: 'https://cdn.example.com/a.png', content_type: 'image/png' }, dir, f2);
  assert.equal(saved.size, 3 * 1024 * 1024);
  const expect = createHash('sha256').update(Buffer.concat([chunk, chunk, chunk])).digest('hex').slice(0, 16);
  assert.ok(saved.path.includes(expect));
  assert.equal(statSync(saved.path).mode & 0o777, 0o600);
  assert.equal(readFileSync(saved.path).length, saved.size);
});

test('oversize attachment mid-stream leaves no temp file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq19-att2-'));
  const body = (async function* () { yield Buffer.alloc(600_000, 1); yield Buffer.alloc(600_000, 2); })();
  const fetcher = async () => ({ ok: true, url: 'https://cdn.example.com/b.bin',
    headers: { get: () => null }, body });
  const saved = await downloadAttachment(
    { url: 'https://cdn.example.com/b.bin', content_type: 'application/octet-stream' },
    dir, fetcher, 1_000_000);
  assert.equal(saved.path, '');
  assert.deepEqual(readdirSync(dir), []);
});

test('old-schema db upgrades in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq19-old-'));
  const file = join(dir, 'q.sqlite');
  const db = new DatabaseSync(file);
  // v0.x-era jobs table: none of the later columns, no history/outbox.
  db.exec(`CREATE TABLE jobs(app TEXT,peer TEXT,id TEXT,body TEXT NOT NULL,
    arrived INTEGER NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL,
    batch TEXT,lease INTEGER NOT NULL DEFAULT 0,answer TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(app,peer,id));`);
  db.close();
  const { q, tick, now } = (() => {
    let t = Date.parse('2026-12-22T04:00:00Z');
    return { q: openQueue(file, { now: () => t }), tick: ms => { t += ms; }, now: () => t };
  })();
  assert.equal(q.schemaVersion(), 2);
  assert.equal(q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'old1', author: { id: OWNER }, content: '升级后还能用', timestamp: ts(now()) }), true);
  tick(2000);
  assert.equal(q.claim(APP, OWNER).messages[0], '升级后还能用');
  q.close();
});

test('schema shape unchanged this round (rollback-compatible)', () => {
  const { q, file } = freshQueue();
  q.close();
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all().map(r => r.name);
  db.close();
  assert.deepEqual(tables, ['gateway', 'history', 'jobs', 'meta', 'outbox', 'sqlite_sequence', 'wakes']);
});

test('backup to unwritable path throws, queue stays usable', () => {
  const { q } = freshQueue();
  assert.throws(() => q.backup('/nonexistent-dir-qq19/backup.sqlite'));
  assert.equal(q.push(APP, OWNER, '备份失败后仍可推送').ok, true);
  q.close();
});

test('read-only db fails loudly on write, not silently', () => {
  const { q, file } = freshQueue();
  q.close();
  // mode=ro URI: permission bits do not stop root, sqlite read-only does.
  const q2 = openQueue('file:' + file + '?mode=ro');
  try { assert.throws(() => q2.push(APP, OWNER, '写不进去'), /readonly/i); }
  finally { q2.close(); }
});

test('fault injection: token 401 rejected, API 500 uncertain (no blind resend)', () => {
  const job = { attempt: 1, scope: 'c2c', kind: 'text', expires: Date.now() + 600_000 };
  assert.equal(classifyError({ httpStatus: 401 }), 'rejected');
  assert.equal(errorDisposition('rejected', job), 'failed');
  assert.equal(classifyError({ httpStatus: 500, message: 'internal' }), 'uncertain');
  assert.equal(errorDisposition('uncertain', job), 'uncertain');
  assert.equal(classifyError(new Error('send-timeout')), 'uncertain');
});

test('restore swaps atomically, 600 perms, no temp left', () => {
  const { q, file, dir } = freshQueue();
  q.push(APP, OWNER, '备份前');
  const backup = join(dir, 'backup.sqlite');
  q.backup(backup); q.close();
  assert.equal(restoreBackup(file, backup), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!existsSync(file + '.restore-tmp'));
  const q2 = openQueue(file);
  assert.equal(q2.diagnostics(APP, OWNER).integrity, 'ok');
  q2.close();
});

test('batchScope enables scope-aware spec warnings', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
    messageId: 'g' + (++seq), author: { id: 'mem1' }, groupOpenid: 'grp1',
    content: 'hi', timestamp: ts(now()) });
  tick(2000);
  const c = q.claim(APP, OWNER);
  assert.equal(q.batchScope(APP, OWNER, c.batch), 'group');
  const v = validateSpec({ text: 'x', files: [{ path: '/tmp/a.png' }] },
    { scope: q.batchScope(APP, OWNER, c.batch) });
  // /tmp is not a generated-media dir: group scope rejects with an error.
  assert.ok(v.errors.some(w => w.startsWith('files-not-allowed')));
  q.close();
});

test('CHANNEL_DELETE lifecycle unbinds channel', async () => {
  const { lifecycleAction } = await import('../src/gateway.mjs');
  assert.deepEqual(lifecycleAction('CHANNEL_DELETE', { id: 'chan9' }),
    [{ unbindChannel: 'chan9' }]);
});

test('SSRF: private ip ranges incl v4-mapped and CGNAT', async () => {
  const { isPrivateIp } = await import('../src/attachments.mjs');
  for (const ip of ['10.0.0.1','172.16.0.1','192.168.1.1','169.254.169.254',
    '100.64.0.1','224.0.0.1','::1','::','::ffff:127.0.0.1','fe90::1','febf::1','ff02::1','fd00::1'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111'])
    assert.equal(isPrivateIp(ip), false, ip);
});

test('redirect to private host is blocked before following', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq19-redir-'));
  let hops = 0;
  const fetcher = async () => { hops++;
    return { ok: false, status: 302, headers: { get: k => k === 'location' ? 'https://127.0.0.1/secret' : null }, body: null }; };
  const saved = await downloadAttachment(
    { url: 'https://cdn.example.com/a.png', content_type: 'image/png' }, dir, fetcher);
  assert.equal(saved.path, '');
  assert.equal(hops, 1); // never fetched the internal target
});

test('sensitive path: id_rsa, symlink laundering, MEMORY.md', async () => {
  const { isSensitivePath } = await import('../src/queue.mjs');
  const { symlinkSync, writeFileSync: wf } = await import('node:fs');
  assert.equal(isSensitivePath('/home/x/.ssh/id_rsa'), true);
  assert.equal(isSensitivePath('/home/x/id_rsa'), true);
  assert.equal(isSensitivePath('/home/x/MEMORY.md'), true);
  const dir = mkdtempSync(join(tmpdir(), 'qq19-sym-'));
  wf(join(dir, 'real.pem'), 'x');
  symlinkSync(join(dir, 'real.pem'), join(dir, 'innocent.png'));
  assert.equal(isSensitivePath(join(dir, 'innocent.png')), true);
  assert.equal(isSensitivePath(join(dir, 'photo.png')), false);
});

test('admit gates downloads by dedupe and rate limit', () => {
  const { q, now } = freshQueue();
  for (let i = 0; i < 5; i++)
    q.enqueue(APP, OWNER, { kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
      messageId: 'ga' + i, author: { id: 'mem1' }, groupOpenid: 'grp1',
      content: 'x', timestamp: ts(now()) });
  assert.equal(q.admit(APP, OWNER, 'group', 'grp1', 'mem1', 'new1'), false);
  assert.equal(q.admit(APP, OWNER, 'group', 'grp1', 'mem2', 'new2'), true);
  assert.equal(q.admit(APP, OWNER, 'group', 'grp1', 'mem2', 'ga0'), false);
  q.close();
});

test('push at beyond retention rejected; cancel refunds quota', () => {
  const { q, now } = freshQueue();
  assert.equal(q.push(APP, OWNER, { text: '远', at: now() + 8 * 24 * 3600_000 }).error, 'at-too-far');
  const r = q.push(APP, OWNER, { text: '定时', at: now() + 3600_000, urgent: true });
  assert.equal(r.ok, true);
  const before = q.pushToday();
  const [item] = q.scheduled(APP);
  assert.equal(q.cancelScheduled(APP, item.oid), true);
  assert.equal(q.pushToday(), before - 1);
  q.close();
});

test('purge clears history and operational meta', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'p1', author: { id: OWNER }, content: '秘密话题', timestamp: ts(now()) });
  tick(2000);
  const c = q.claim(APP, OWNER);
  q.reply(APP, OWNER, c.batch, '回复');
  q.clear();
  q.enqueue(APP, OWNER, { kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
    messageId: 'p2', author: { id: OWNER }, content: '新话题', timestamp: ts(now()) });
  tick(2000);
  const c2 = q.claim(APP, OWNER);
  assert.equal(c2.context.length, 0);
  assert.deepEqual(q.scopeStats(), { 'c2c:inbound': 1 }); // only the post-purge message
  q.close();
});

test('classifyError: generate is not rate-limit; string bizCode works', () => {
  assert.equal(classifyError(new Error('failed to generate reply')), 'uncertain');
  assert.equal(classifyError({ bizCode: '40034100' }), 'limited');
});

test('bind code regex rejects 17-hex strings', async () => {
  const { parseBindCommand } = await import('../src/group.mjs');
  assert.equal(parseBindCommand('/bind-channel a0123456789abcdef0', 'channel')?.malformed, true);
  assert.equal(parseBindCommand('/bind-channel 0123456789abcdef', 'channel')?.code, '0123456789abcdef');
});
