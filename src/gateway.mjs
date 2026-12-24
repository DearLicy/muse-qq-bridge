import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
export const MAX_AGE = 55 * 60_000;
// GROUP_AND_C2C (1<<25) + INTERACTION (1<<26, button callbacks).
// Group events are filtered in the application layer; only the bound owner
// (c2c) or a bound group member (@bot) ever reaches the queue.
// All public intents. Private-domain bits (GUILD_MESSAGES 1<<9,
// FORUMS_EVENT 1<<28) require platform approval; enable via env once granted.
// GROUP_MEMBER_EVENT (1<<24, member join/leave + GROUP_JOIN_REQUEST) also
// needs the platform to have enabled it for this bot; subscribing without
// permission can get the gateway rejected, so it is opt-in only.
export const INTENTS = (1 << 0) | (1 << 1) | (1 << 10) | (1 << 12) |
  (1 << 25) | (1 << 26) | (1 << 27) | (1 << 29) | (1 << 30) |
  (process.env.QQ_PRIVATE_INTENTS === '1' ? (1 << 9) | (1 << 28) : 0) |
  (process.env.QQ_GROUP_MEMBER_INTENT === '1' ? (1 << 24) : 0);
// Human-readable decode for status/doctor: proves GROUP_AND_C2C (1<<25)
// really is in the identify payload without exposing anything sensitive.
export const INTENT_BITS = { GUILDS:0, GUILD_MEMBERS:1, GUILD_MESSAGES:9,
  GUILD_MESSAGE_REACTIONS:10, DIRECT_MESSAGE:12, GROUP_MEMBER_EVENT:24,
  GROUP_AND_C2C:25, INTERACTION:26, MESSAGE_AUDIT:27, FORUMS_EVENT:28,
  AUDIO_ACTION:29, PUBLIC_GUILD_MESSAGES:30 };
export const decodeIntents = v => Object.entries(INTENT_BITS)
  .filter(([,b]) => (v & (1<<b)) !== 0).map(([n]) => n);
export const createBindCode = () => randomBytes(8).toString('hex');
// Blacklist-style: real QQ ids contain '!' and the format is not guaranteed.
const validId = s => typeof s === 'string' && s.length >= 1 && s.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(s);
const same = (a,b) => a.length === b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
export const commandReply = content => {
  const c = content.trim();
  if (c === '/ping') return 'pong：官方 QQ 网关在线。';
  if (c === '/status') return '主人已绑定，Muse 桥在线。';
  if (c === '/help') return '可用命令：/ping、/status、/help。';
  return 'QQ 私聊收发已连通。可用 /help 查看命令。';
};
export function makeGateway({store, appId, send, bind, now=Date.now, respond=commandReply}) {
  let queue=Promise.resolve();
  function eligible(m) {
    if (m?.kind !== 'c2c' || m.rawEventType !== 'C2C_MESSAGE_CREATE' || m.author?.isBot ||
        !validId(m.author?.id) || !validId(m.messageId) || typeof m.content !== 'string' ||
        m.content.length > 12000 || !m.content.trim()) return false;
    const sent=Date.parse(m.timestamp);
    return Number.isFinite(sent) && sent <= now()+30_000 && now()-sent < MAX_AGE;
  }
  async function handle(m) {
    if (!eligible(m)) return 'ignored';
    const sender=m.author.id, id=m.messageId;
    const owner=store.get('owner');
    if (bind) {
      if (owner || now() > bind.expires || Date.parse(m.timestamp) < bind.started-1000) return 'ignored';
      const match=/^\/bind ([0-9a-f]{16})$/.exec(m.content.trim());
      if (!match || !same(match[1],bind.code)) return 'ignored';
      store.put('owner',{appId,openid:sender});
      try { await send(sender,id,'主人绑定成功。'); } catch { /* 本地绑定结果以状态文件为准 */ }
      return 'bound';
    }
    if (owner?.appId !== appId || owner.openid !== sender) return 'ignored';
    const state=store.get('delivery') ?? {entries:[]};
    const entries=state.entries.filter(row=>now()-row.at<MAX_AGE);
    const key=sender+':'+id;
    if (entries.some(row=>row.key===key)) return 'duplicate';
    if (entries.length>=10000) return 'capacity';
    const content=await respond(m.content);
    if (typeof content!=='string' || !content || content.length>1500) throw new Error('回复无效。');
    const entry={key, at:now(), status:'attempting'};
    entries.push(entry);
    // 预先登记；超时/进程中断时宁可少回，也不盲目重发。
    store.put('delivery',{entries});
    try {
      await send(sender,id,content);
    } catch {
      entry.status='uncertain';
      store.put('delivery',{entries});
      return 'send-uncertain';
    }
    entry.status='sent';
    store.put('delivery',{entries});
    return 'sent';
  }
  let waiting=0;
  let accepting=true;
  const accept=m=>{
    if(!accepting || !eligible(m))return Promise.resolve('ignored');
    if(waiting>=32)return Promise.resolve('capacity');
    waiting++;
    const p=queue.then(()=>handle(m)).finally(()=>waiting--);
    queue=p.catch(()=>{});
    return p;
  };
  accept.drain=()=>{accepting=false;return queue;};
  return accept;
}

// Bind-code attempt limiting: 64-bit code + 10min expiry is strong, but cap
// online guessing anyway. Returns {ok} on match; on mismatch returns the
// pending record to persist (attempts+1) or null when exhausted/expired.
export function checkBindAttempt(pending, code, nowMs = Date.now(), maxAttempts = 5) {
  if (!pending || nowMs >= pending.expires) return { ok: false, pending: null };
  if (typeof code === 'string' && code.length === pending.code.length &&
      timingSafeEqual(Buffer.from(code), Buffer.from(pending.code)))
    return { ok: true, pending: null };
  const attempts = (pending.attempts || 0) + 1;
  return { ok: false, pending: attempts >= maxAttempts ? null : { ...pending, attempts } };
}
// Pure lifecycle-event interpretation: bridge executes the returned actions.
// Keeps rawEvent handling simulation-testable without a live gateway.
export function lifecycleAction(t, d = {}) {
  switch (t) {
    case 'C2C_MSG_REJECT': return [{ meta: ['c2c_reject', '1'] }];
    case 'C2C_MSG_RECEIVE': return [{ meta: ['c2c_reject', '0'] }];
    case 'FRIEND_ADD': return [{ meta: ['friend', '1'] }];
    case 'FRIEND_DEL': return [{ meta: ['friend', '0'] }];
    case 'GROUP_DEL_ROBOT': return [{ unbindGroup: d.group_openid || '' }];
    case 'GROUP_ADD_ROBOT': return [{ meta: ['last_group_add_robot', new Date().toISOString()] }];
    case 'GROUP_MEMBER_ADD': return [{ meta: ['last_group_member_add', new Date().toISOString()] },
      { memberAdd: { group: d.group_openid || '', member: d.member_openid || '' } }];
    case 'GROUP_MEMBER_REMOVE': return [{ meta: ['last_group_member_remove', new Date().toISOString()] }];
    case 'GROUP_MSG_RECEIVE': return [{ meta: ['group_msg_receive', '1'] }];
    case 'GROUP_MSG_REJECT': return [{ meta: ['group_msg_receive', '0'] }];
    case 'GUILD_DELETE': return [{ unbindGuildChannels: d.id || '' }];
    case 'CHANNEL_DELETE': return [{ unbindChannel: d.id || '' }];
    case 'GROUP_JOIN_REQUEST': return [{ joinRequest: {
      username: String(d.username || '').slice(0, 30),
      key: 'join-' + createHash('sha256').update(String(d.join_request_id || ((d.group_openid || '') + '-' + (d.member_openid || '')))).digest('hex').slice(0, 16),
    } }];
    default: return [];
  }
}

// Gateway link state machine (pure): bridge feeds SDK lifecycle events,
// tests simulate ready/disconnect/resume sequences without a live socket.
export function linkReducer(state, event) {
  switch (event) {
    case 'ready': case 'resumed': return { link: 'online', online: true };
    case 'disconnected': return { link: 'reconnecting', online: false };
    case 'error': return state; // transient errors don't drop the link state
    case 'stopped': return { link: 'stopped', online: false };
    default: return state;
  }
}
