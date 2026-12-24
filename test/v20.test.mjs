import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { openQueue } from '../src/queue.mjs';
import { parseProxyEnv, shouldBypassProxy, createProxyAgent } from '../proxy-agent.mjs';
import { proxyAppliesTo, pinnedRequestOptions } from '../src/attachments.mjs';

const APP = 'app1', OWNER = 'owner1';
function freshQueue() {
  let t = Date.parse('2026-12-22T04:00:00Z');
  const q = openQueue(join(mkdtempSync(join(tmpdir(), 'qq20-')), 'q.sqlite'), { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
let seq = 0;
const groupMsg = (now, content) => ({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
  messageId: 'gm' + (++seq), author: { id: 'mem1', name: '小明' }, groupOpenid: 'g1',
  content, timestamp: ts(now) });
const c2cMsg = (now, content) => ({ kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
  messageId: 'cm' + (++seq), author: { id: OWNER }, content, timestamp: ts(now) });

test('parallel lease: owner c2c claimable while group batch leased (and vice versa)', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, groupMsg(now(), '群问题'));
  tick(2000);
  const g = q.claim(APP, OWNER);
  assert.equal(g.scope, 'group');
  // Owner message arrives while the group worker is still thinking.
  q.enqueue(APP, OWNER, c2cMsg(now(), '主人消息'));
  tick(2000);
  const c = q.claim(APP, OWNER);
  assert.equal(c.scope, 'c2c', 'owner slot free despite group lease');
  assert.deepEqual(c.messages, ['主人消息']);
  // Both slots busy: nothing more, even with more pending.
  q.enqueue(APP, OWNER, groupMsg(now(), '又一条群'));
  q.enqueue(APP, OWNER, c2cMsg(now(), '又一条主人'));
  tick(2000);
  assert.equal(q.claim(APP, OWNER), null);
  // Replies are independent and each batch answers exactly once.
  assert.equal(q.reply(APP, OWNER, c.batch, '主人答复'), true);
  assert.equal(q.reply(APP, OWNER, c.batch, '重复答复'), false);
  const c2 = q.claim(APP, OWNER);
  assert.equal(c2.scope, 'c2c');
  q.reply(APP, OWNER, c2.batch, '主人答复2');
  assert.equal(q.reply(APP, OWNER, g.batch, '群答复'), true);
  const g2 = q.claim(APP, OWNER);
  assert.equal(g2.scope, 'group');
  q.close();
});

test('parallel lease crash: expired group lease reclaimed, stale worker cannot double-reply', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, groupMsg(now(), '群问题'));
  tick(2000);
  const crashed = q.claim(APP, OWNER);
  q.enqueue(APP, OWNER, c2cMsg(now(), '主人消息'));
  tick(2000);
  const owner = q.claim(APP, OWNER); // owner not blocked by crashed group worker
  assert.equal(owner.scope, 'c2c');
  q.reply(APP, OWNER, owner.batch, '主人答复');
  tick(181_000); // group lease expires, sweep returns it to pending
  const recovered = q.claim(APP, OWNER);
  assert.equal(recovered.scope, 'group');
  assert.notEqual(recovered.batch, crashed.batch);
  assert.equal(q.reply(APP, OWNER, recovered.batch, '群答复'), true);
  assert.equal(q.reply(APP, OWNER, crashed.batch, '僵尸答复'), false, 'stale batch rejected');
  q.close();
});

test('wake bypasses throttle when the pending slot is free', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, groupMsg(now(), '群问题'));
  tick(2000);
  assert.equal(q.wake(APP, OWNER), true);
  const g = q.claim(APP, OWNER);
  assert.equal(g.scope, 'group');
  q.enqueue(APP, OWNER, c2cMsg(now(), '主人消息'));
  tick(2000); // still inside the 10s wake throttle window
  assert.equal(q.wake(APP, OWNER), true, 'owner slot free -> wake now');
  const c = q.claim(APP, OWNER);
  assert.equal(c.scope, 'c2c');
  q.enqueue(APP, OWNER, c2cMsg(now(), '再来一条'));
  tick(2000);
  assert.equal(q.wake(APP, OWNER), false, 'both slots busy -> throttled');
  q.close();
});

test('parseProxyEnv: scheme validation, defaults, no-proxy passthrough', () => {
  assert.equal(parseProxyEnv({}), null);
  const p = parseProxyEnv({ HTTPS_PROXY: 'http://user:pass@proxy.local:8080', NO_PROXY: 'localhost' });
  assert.deepEqual([p.scheme, p.hostname, p.port, p.username, p.noProxy],
    ['http', 'proxy.local', 8080, 'user', 'localhost']);
  assert.equal(parseProxyEnv({ HTTPS_PROXY: 'http://proxy.local' }).port, 3128);
  assert.equal(parseProxyEnv({ HTTPS_PROXY: 'https://proxy.local' }).port, 443);
  assert.throws(() => parseProxyEnv({ ALL_PROXY: 'socks5://proxy.local:1080' }), /unsupported proxy scheme/);
  assert.throws(() => parseProxyEnv({ HTTPS_PROXY: 'not a url' }), /not a valid URL/);
});

test('shouldBypassProxy: exact, suffix, wildcard, port, case', () => {
  assert.equal(shouldBypassProxy('localhost', 443, 'localhost,127.0.0.1'), true);
  assert.equal(shouldBypassProxy('api.internal.example', 443, '.internal.example'), true);
  assert.equal(shouldBypassProxy('internal.example', 443, '.internal.example'), true);
  assert.equal(shouldBypassProxy('notinternal.example', 443, '.internal.example'), false);
  assert.equal(shouldBypassProxy('example.com', 443, '*'), true);
  assert.equal(shouldBypassProxy('example.com', 8443, 'example.com:443'), false);
  assert.equal(shouldBypassProxy('EXAMPLE.com', 443, 'example.com'), true);
  assert.equal(shouldBypassProxy('example.com', 443, ''), false);
  assert.equal(shouldBypassProxy('::1', 443, '[::1]'), true);
});

test('proxy agent: stalled CONNECT/TLS handshake times out instead of hanging', async () => {
  // Fake proxy that accepts TCP and never speaks.
  const server = net.createServer(sock => { sock.on('error', () => {}); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const agent = createProxyAgent(
    { scheme: 'http', hostname: '127.0.0.1', port: server.address().port, username: '', password: '', noProxy: '' },
    { timeoutMs: 300 });
  const err = await new Promise(resolve => {
    agent.createConnection({ host: 'example.com', port: 443 }, e => resolve(e));
  });
  assert.match(err.message, /proxy tunnel timeout/);
  server.close();
});

test('proxy agent: non-200 CONNECT rejected with status line', async () => {
  const server = net.createServer(sock => {
    sock.on('error', () => {});
    sock.once('data', () => sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const agent = createProxyAgent(
    { scheme: 'http', hostname: '127.0.0.1', port: server.address().port, username: '', password: '', noProxy: '' },
    { timeoutMs: 2000 });
  const err = await new Promise(resolve => {
    agent.createConnection({ host: 'example.com', port: 443 }, e => resolve(e));
  });
  assert.match(err.message, /proxy CONNECT failed: HTTP\/1\.1 407/);
  server.close();
});

test('DNS pinning helpers: proxy applicability and pinned options keep SNI/Host', () => {
  assert.equal(proxyAppliesTo('cdn.example.com', {}), false);
  assert.equal(proxyAppliesTo('cdn.example.com', { HTTPS_PROXY: 'http://p:1' }), true);
  assert.equal(proxyAppliesTo('cdn.example.com',
    { HTTPS_PROXY: 'http://p:1', NO_PROXY: '.example.com' }), false);
  const opts = pinnedRequestOptions(new URL('https://cdn.example.com:8443/a/b.png?x=1'),
    { address: '203.0.113.7', family: 4 });
  assert.equal(opts.host, '203.0.113.7');
  assert.equal(opts.servername, 'cdn.example.com');
  assert.equal(opts.headers.host, 'cdn.example.com:8443');
  assert.equal(opts.path, '/a/b.png?x=1');
  assert.equal(opts.port, 8443);
});
