// Idempotent local patch: the Tencent SDK creates its gateway WebSocket
// without an agent option, so it cannot use this environment's egress proxy.
// Pass the tunnel agent installed by ../proxy-agent.mjs (undefined elsewhere,
// which preserves upstream behaviour). Re-run after `npm ci`.
import { readFileSync, writeFileSync } from 'node:fs';

const file = new URL(
  '../node_modules/@tencent-connect/qqbot-nodejs/dist/protocol/gateway/gateway-connection.js',
  import.meta.url).pathname;
const src = readFileSync(file, 'utf8');
if (src.includes('__museQqProxyAgent')) { console.log('sdk patch already applied'); process.exit(0); }
const anchor = 'handshakeTimeout: this.opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,';
if (!src.includes(anchor)) { console.error('sdk patch anchor not found; SDK layout changed'); process.exit(1); }
writeFileSync(file, src.replace(anchor, anchor + '\n            agent: globalThis.__museQqProxyAgent,'));
console.log('sdk patch applied');
