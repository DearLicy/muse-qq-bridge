// Local bind with redacted diagnostics and a longer gateway startup window.
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { createStore, validateCredentials } from './src/state.mjs';
import { createBindCode, INTENTS, makeGateway } from './src/gateway.mjs';

const redact = s => String(s)
  .replace(/\b\d{6,}\b/g, '<id>')
  .replace(/[A-Za-z0-9_\-.]{24,}/g, '<redacted>');
const logger = {
  debug: m => { if (!/Body:|Dispatch event/.test(m)) console.log('[debug]', redact(m)); },
  info: m => console.log('[info]', redact(m)),
  warn: m => console.log('[warn]', redact(m)),
  error: m => console.log('[error]', redact(m)),
};

const store = createStore();
const cred = validateCredentials(store.get('credentials'));
if (store.get('owner')) { console.log('ALREADY_BOUND'); process.exit(0); }
const unlock = store.lock();
const controller = new AbortController();
const binding = { code: createBindCode(), started: 0, expires: 0 };
const bot = new QQBot({
  ...cred, transport: 'websocket',
  baseUrl: 'https://api.bot.qq.com', tokenBaseUrl: 'https://api.bot.qq.com',
  intents: INTENTS, markdownSupport: false, logger,
  sessionPersistence: {
    load: () => store.get('session'),
    save: s => store.put('session', s),
    clear: () => store.del('session'),
  },
});
const handle = makeGateway({
  store, appId: cred.appId, bind: binding,
  send: (to, id, content) => bot.api.post('/v2/users/' + encodeURIComponent(to) + '/messages',
    { msg_type: 0, content, msg_id: id, msg_seq: 1 }),
});
let ready = false;
const startupTimeout = setTimeout(() => { console.log('GATEWAY_TIMEOUT'); controller.abort(); }, 120_000);
const onConnected = () => {
  if (ready) return;
  ready = true; clearTimeout(startupTimeout);
  binding.started = Date.now(); binding.expires = binding.started + 300_000;
  console.log('BIND_CODE /bind ' + binding.code);
  setTimeout(() => controller.abort(), 300_000);
};
bot.on('ready', onConnected);
bot.on('resumed', onConnected);
bot.on('message', (_ctx, msg) => {
  const validId = s => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(s);
  console.log('EVENT kind=' + msg?.kind + ' type=' + msg?.rawEventType
    + ' len=' + (msg?.content?.length ?? -1)
    + ' bindLike=' + /\/bind\s+[0-9a-f]{16}/.test(msg?.content || '')
    + ' validAuthor=' + validId(msg?.author?.id)
    + ' authorLen=' + (msg?.author?.id?.length ?? -1)
    + ' validMsgId=' + validId(msg?.messageId)
    + ' msgIdLen=' + (msg?.messageId?.length ?? -1)
    + ' msgIdChars=' + [...new Set((msg?.messageId || '').replace(/[A-Za-z0-9]/g, ''))].join('')
    + ' tsAgeSec=' + Math.round((Date.now() - Date.parse(msg?.timestamp)) / 1000)
    + ' codeMatch=' + ((msg?.content || '').trim() === '/bind ' + binding.code));
  void handle(msg).then(out => {
    if (out === 'bound') { console.log('BOUND_OK'); controller.abort(); }
  }).catch(() => console.log('BIND_HANDLE_FAILED'));
});
try { await bot.start(controller.signal); } catch (e) { console.log('BOT_START_FAILED', redact(e.message)); }
finally { clearTimeout(startupTimeout); await handle.drain(); unlock(); }
console.log(store.get('owner') ? 'OWNER_BOUND' : 'OWNER_NOT_BOUND');
