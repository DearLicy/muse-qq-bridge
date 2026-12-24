import { mkdirSync, chmodSync, createWriteStream, renameSync, rmSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import https from 'node:https';

const MAX_BYTES = 50 * 1024 * 1024;
const EXT_BY_TYPE = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mpeg': '.mp3', 'audio/silk': '.silk',
  'video/mp4': '.mp4', 'application/pdf': '.pdf',
};

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224; // CGNAT, multicast, reserved
  }
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7)); // v4-mapped
  if (s === '::' || s === '::1') return true;
  const head = parseInt(s.split(':')[0] || '0', 16);
  return (head >= 0xfe80 && head <= 0xfebf) || // link-local /10
    (head & 0xfe00) === 0xfc00 || // unique-local /7
    (head & 0xff00) === 0xff00; // multicast /8
}
// Fake-IP ranges the egress proxy uses for public names: not a real
// destination, so they don't count as private for hostname checks.
const isFakeIp = ip => /^198\.(18|19)\./.test(ip);
async function resolvePublicHost(hostname) {
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname) && !isFakeIp(hostname)) throw new Error('private-ip');
    return [{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }];
  }
  const addrs = await lookup(hostname, { all: true }).catch(() => []);
  if (addrs.some(x => isPrivateIp(x.address) && !isFakeIp(x.address)))
    throw new Error('private-host');
  return addrs;
}
// DNS-rebinding (TOCTOU) mitigation. assertPublicHost resolves the name,
// then fetch resolves it AGAIN: a hostile authoritative server with TTL 0
// can answer public first, private second. When no egress proxy applies we
// close the window by connecting to the exact validated address ourselves
// (TLS SNI + certificate check still use the hostname, Host header set).
// Behind the env proxy, resolution happens at the proxy and local answers
// are fake-IPs, so pinning is impossible/pointless there; fetch keeps the
// proxy path and the per-hop validation above still applies. Residual risk
// in proxy mode: the proxy resolves once per request, so the classic
// double-resolution window does not exist on our side; a name that simply
// resolves private at the proxy is the proxy egress policy's call.
export function proxyAppliesTo(hostname, env = process.env) {
  const hasProxy = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
  if (!hasProxy) return false;
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  const h = String(hostname).toLowerCase();
  return !noProxy.split(/[,\s]+/).some(raw => {
    const e = raw.trim().toLowerCase().replace(/:\d+$/, '');
    return e === '*' || h === e.replace(/^\./, '') || h.endsWith(e.startsWith('.') ? e : '.' + e);
  });
}

export function pinnedRequestOptions(url, addr) {
  return {
    host: addr.address, family: addr.family, port: Number(url.port || 443),
    path: url.pathname + url.search, method: 'GET',
    servername: net.isIP(url.hostname) ? undefined : url.hostname,
    headers: { host: url.host, 'user-agent': 'muse-qq-bridge' },
    timeout: 60_000,
  };
}

// Minimal fetch-shaped response over a pinned https.request.
function pinnedFetch(url, addr) {
  return new Promise((resolve, reject) => {
    const req = https.request(pinnedRequestOptions(url, addr), res => {
      resolve({
        status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: { get: name => res.headers[String(name).toLowerCase()] ?? null },
        body: res,
      });
    });
    req.once('timeout', () => req.destroy(new Error('pinned-fetch-timeout')));
    req.once('error', reject);
    req.end();
  });
}

// Download one QQ attachment into the private state dir. The URL comes from
// Tencent's gateway event, but we still treat it as untrusted: https only,
// no private/loopback destinations, size and time caps, no redirect chains
// to private hosts (fetch follows redirects; final URL is re-checked).
// Dependency-free image header sniff (PNG/JPEG/GIF/WebP): real format +
// dimensions from the bytes, not the sender-declared content_type. The
// platform sometimes omits width/height; the worker gets them anyway.
export function sniffImage(buf) {
  if (!buf || buf.length < 10) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47)
    return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.toString('ascii', 0, 6).startsWith('GIF8'))
    return { format: 'gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8X' && b.length >= 30)
      return { format: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8L' && b.length >= 25) {
      const v = b.readUInt32LE(21);
      return { format: 'webp', width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) };
    }
    if (kind === 'VP8 ' && b.length >= 30)
      return { format: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    return { format: 'webp', width: 0, height: 0 };
  }
  if (b[0] === 0xff && b[1] === 0xd8) { // JPEG: walk segments to SOF0/1/2
    let i = 2;
    while (i + 9 <= b.length) {
      if (b[i] !== 0xff) break;
      const marker = b[i + 1], len = b.readUInt16BE(i + 2);
      if ([0xc0, 0xc1, 0xc2].includes(marker))
        return { format: 'jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      if (len < 2) break;
      i += 2 + len;
    }
    return { format: 'jpeg', width: 0, height: 0 };
  }
  return null;
}

export async function downloadAttachment(att, dir, fetcher = null, maxBytes = MAX_BYTES) {
  const raw = att.voice_wav_url || att.url;
  if (!raw) return { ...att, path: '' };
  try {
    let url = new URL(raw.startsWith('http') ? raw : 'https://' + raw);
    // Manual redirects, validated per hop BEFORE following: redirect:'follow'
    // would issue the request to an internal target before we could check.
    let res;
    for (let hop = 0; ; hop++) {
      if (url.protocol !== 'https:') throw new Error('not-https');
      const addrs = await resolvePublicHost(url.hostname);
      if (fetcher) {
        res = await fetcher(url, { signal: AbortSignal.timeout(60_000), redirect: 'manual' });
      } else if (!proxyAppliesTo(url.hostname) && addrs.length && !addrs.some(x => isFakeIp(x.address))) {
        // No proxy: connect to the validated address (rebinding-proof).
        // Try each validated address in order on connect failure.
        let lastErr;
        for (const addr of addrs) {
          try { res = await pinnedFetch(url, addr); lastErr = null; break; }
          catch (e) { lastErr = e; }
        }
        if (lastErr) throw lastErr;
      } else {
        res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'manual' });
      }
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      if (hop >= 3) throw new Error('too-many-redirects');
      const loc = res.headers.get('location');
      res.body?.destroy?.(); // pinned sockets: don't leak the redirect body
      if (!loc) break;
      url = new URL(loc, url);
    }
    if (!res.ok) throw new Error('http-' + res.status);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > maxBytes) throw new Error('too-large');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const type = (att.content_type || res.headers.get('content-type') || '').split(';')[0].trim();
    // Extension whitelist only: sender-chosen .html/.svg/.sh must not land
    // on disk as-is (worker/preview XSS or execution risk).
    const SAFE_EXT = new Set(['.png','.jpg','.jpeg','.gif','.webp','.mp3','.wav','.silk','.ogg','.m4a','.mp4','.mov','.webm','.pdf','.txt','.zip']);
    let ext = EXT_BY_TYPE[type] || extname(basename(att.filename || '')).toLowerCase();
    if (!SAFE_EXT.has(ext)) ext = '.bin';
    // Stream to a temp file with an incremental hash: a 50MB attachment
    // must not sit in memory (chunks array + concat doubled it before).
    const tmp = join(dir, '.dl-' + randomUUID());
    const hash = createHash('sha256');
    let total = 0; const head = []; let headLen = 0;
    try {
      const out = createWriteStream(tmp, { mode: 0o600 });
      try {
        for await (const chunk of res.body) {
          total += chunk.length;
          if (total > maxBytes) throw new Error('too-large');
          hash.update(chunk);
          if (headLen < 65536) { head.push(chunk); headLen += chunk.length; }
          if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
        }
      } finally { out.end(); }
      await new Promise((res2, rej) => { out.on('finish', res2); out.on('error', rej); });
      if (!total) throw new Error('bad-size');
      const name = hash.digest('hex').slice(0, 16) + '-' + randomUUID().slice(0, 8) + ext;
      const path = join(dir, name);
      renameSync(tmp, path);
      chmodSync(path, 0o600);
      const sniff = sniffImage(Buffer.concat(head));
      return { ...att, path, size: total,
        ...(sniff ? { format: sniff.format,
          width: att.width || sniff.width, height: att.height || sniff.height } : {}) };
    } catch (e) { try { rmSync(tmp); } catch { /* already gone */ } throw e; }
  } catch {
    return { ...att, path: '' };
  }
}

// Bounded-parallel download (4 at a time), input order preserved so the
// queue body lists attachments as the sender sent them. opts lets public
// group scope use tighter caps (fewer, smaller, media-only) than owner c2c.
export async function downloadAttachments(atts, dir, fetcher, opts = {}) {
  const maxCount = opts.maxCount ?? 8;
  const list = (atts || []).slice(0, maxCount).map(att =>
    opts.mediaOnly && !/^(image|audio|video)\//.test(att.content_type || '')
      ? { ...att, path: '', skipped: true } : att);
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
    while (next < list.length) { const i = next++; out[i] = list[i].path === '' && opts.mediaOnly && !/^(image|audio|video)\//.test(list[i].content_type || '')
      ? list[i] : await downloadAttachment(list[i], dir, fetcher, opts.maxBytes); }
  }));
  return out;
}

export function mediaTypeFor(path, declared) {
  if (declared) return declared;
  const ext = extname(path).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) return 'image';
  if (['.mp4', '.mov', '.webm'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.silk', '.ogg', '.m4a'].includes(ext)) return 'voice';
  return 'file';
}
export const MEDIA_TYPE_CODE = { image: 1, video: 2, voice: 3, file: 4 };
