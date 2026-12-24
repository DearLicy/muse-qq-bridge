// Route node:https (used by the `ws` gateway client, which ignores
// HTTPS_PROXY) through the environment's HTTP CONNECT proxy, the same egress
// path fetch already uses via NODE_USE_ENV_PROXY. No-op without a proxy env.
//
// Supported proxy schemes: http:// (plain CONNECT) and https:// (TLS to the
// proxy, then CONNECT). Anything else (socks5:, etc.) fails closed with a
// clear error instead of silently speaking CONNECT to a non-HTTP proxy.
// NO_PROXY/no_proxy entries bypass the tunnel (exact host, .suffix, *,
// optional :port), matching fetch's env-proxy behavior.
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export function parseProxyEnv(env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { throw new Error('proxy env is not a valid URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`unsupported proxy scheme "${url.protocol}" (only http:// and https:// CONNECT proxies)`);
  if (!url.hostname) throw new Error('proxy env has no hostname');
  return {
    scheme: url.protocol.slice(0, -1),
    hostname: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 3128)),
    username: url.username ? decodeURIComponent(url.username) : '',
    password: url.password ? decodeURIComponent(url.password) : '',
    noProxy: env.NO_PROXY || env.no_proxy || '',
  };
}

export function shouldBypassProxy(host, port, noProxy) {
  if (!noProxy) return false;
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  for (const rawEntry of String(noProxy).split(/[,\s]+/)) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    // Split optional :port (not for bare IPv6 without brackets).
    let name = entry, entryPort = null;
    const m = entry.match(/^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/);
    if (m) { name = m[1] || m[2]; entryPort = m[3] ? Number(m[3]) : null; }
    if (entryPort !== null && Number(port) !== entryPort) continue;
    if (name.startsWith('.')) { if (h === name.slice(1) || h.endsWith(name)) return true; }
    else if (h === name || h.endsWith('.' + name)) return true;
  }
  return false;
}

const authority = (host, port) =>
  (net.isIPv6(host) ? `[${host}]` : host) + ':' + port;

export function createProxyAgent(proxy, { timeoutMs = 15_000 } = {}) {
  const auth = proxy.username
    ? 'Proxy-Authorization: Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64') + '\r\n'
    : '';
  class ProxyTunnelAgent extends https.Agent {
    createConnection(options, callback) {
      const host = options.host || options.hostname;
      const port = options.port || 443;
      let done = false;
      const fail = err => { if (!done) { done = true; callback(err); } };
      const succeed = socket => { if (!done) { done = true; callback(null, socket); } };

      if (shouldBypassProxy(host, port, proxy.noProxy)) {
        const direct = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host });
        direct.setTimeout(timeoutMs, () => { direct.destroy(); fail(new Error('direct TLS handshake timeout')); });
        direct.once('secureConnect', () => { direct.setTimeout(0); succeed(direct); });
        direct.once('error', fail);
        return;
      }

      // One deadline covers proxy TCP connect, CONNECT exchange, and the
      // TLS handshake to the origin: a peer that stalls any stage must not
      // hang the gateway socket forever.
      const deadline = setTimeout(() => {
        socket.destroy();
        fail(new Error('proxy tunnel timeout (connect/CONNECT/TLS handshake)'));
      }, timeoutMs);
      deadline.unref?.();
      const clearDeadline = () => clearTimeout(deadline);

      const socket = proxy.scheme === 'https'
        ? tls.connect({ host: proxy.hostname, port: proxy.port, servername: net.isIP(proxy.hostname) ? undefined : proxy.hostname })
        : net.connect(proxy.port, proxy.hostname);
      socket.once('error', err => { clearDeadline(); fail(err); });
      const onProxyReady = () => {
        socket.write(`CONNECT ${authority(host, port)} HTTP/1.1\r\nHost: ${authority(host, port)}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`);
      };
      if (proxy.scheme === 'https') socket.once('secureConnect', onProxyReady);
      else socket.once('connect', onProxyReady);

      let buffer = Buffer.alloc(0);
      const onData = chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) {
          if (buffer.length > 16384) { clearDeadline(); socket.destroy(); fail(new Error('proxy CONNECT response too large')); }
          return;
        }
        socket.removeListener('data', onData);
        const statusLine = buffer.subarray(0, buffer.indexOf('\r\n')).toString('latin1');
        if (!/^HTTP\/1\.[01] 200\b/.test(statusLine)) {
          clearDeadline(); socket.destroy();
          fail(new Error('proxy CONNECT failed: ' + statusLine.slice(0, 80)));
          return;
        }
        const rest = buffer.subarray(end + 4);
        if (rest.length) socket.unshift(rest);
        const secure = tls.connect({ socket, servername: net.isIP(host) ? undefined : host });
        secure.once('secureConnect', () => { clearDeadline(); succeed(secure); });
        secure.once('error', err => { clearDeadline(); fail(err); });
      };
      socket.on('data', onData);
    }
  }
  return new ProxyTunnelAgent({ keepAlive: false });
}

const proxy = parseProxyEnv();
if (proxy) {
  https.globalAgent = createProxyAgent(proxy);
  // The QQ SDK's gateway socket is patched (deploy/patch-sdk.mjs) to read this.
  globalThis.__museQqProxyAgent = https.globalAgent;
}
