import { randomBytes, timingSafeEqual } from 'node:crypto';
export const MAX_AGE = 55 * 60_000;
export const INTENTS = 1 << 25; // QQ 把私聊和群事件归在同一个订阅位；群事件在应用层直接丢弃。
export const createBindCode = () => randomBytes(8).toString('hex');
const validId = s => typeof s === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(s);
const same = (a,b) => a.length === b.length && timingSafeEqual(Buffer.from(a),Buffer.from(b));
export const commandReply = content => {
  const c = content.trim();
  if (c === '/ping') return 'pong：官方 QQ 网关在线。';
  if (c === '/status') return '主人已绑定，当前为私聊网关。现有 ChatGPT dot 未连接。';
  if (c === '/help') return '可用命令：/ping、/status、/help。当前是网关测试模式，不调用现有 dot。';
  return 'QQ 私聊收发已连通。当前未连接 ChatGPT dot；可用 /help 查看命令。';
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
