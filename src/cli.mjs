import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { createStore, validateCredentials } from './state.mjs';
import { createBindCode, INTENTS, makeGateway } from './gateway.mjs';
import { pathToFileURL } from 'node:url';

const official='https://api.bot.qq.com';
function signal() {
  const c=new AbortController(), stop=()=>c.abort();
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  return {c,close(){process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}};
}
export async function saveSetup(store, candidate, fetcher=fetch) {
  if(store.get('credentials')) throw new Error('已存在连接配置。要更换机器人，先本地 disconnect。');
  const c=validateCredentials(candidate);
  let response;
  try {
    response=await fetcher(official+'/app/getAppAccessToken',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({appId:c.appId,clientSecret:c.appSecret}),signal:AbortSignal.timeout(12_000),redirect:'error'});
    const body=await response.json();
    if(!response.ok || typeof body.access_token !== 'string' || !body.access_token) throw new Error();
  } catch { throw new Error('腾讯官方凭据校验失败。检查网络、机器人 AppID 和 AppSecret；未保存。'); }
  store.put('credentials',c);
}
async function manual() {
  let mute=false;
  const output=new Writable({write(chunk,enc,done){if(!mute)process.stdout.write(chunk,enc);done();}});
  output.columns=process.stdout.columns;
  const rl=createInterface({input:process.stdin,output,terminal:true});
  rl.on('SIGINT',()=>rl.close());
  const timeout=AbortSignal.timeout(120_000);
  try {
    const appId=(await rl.question('AppID: ', {signal:timeout})).trim();
    process.stdout.write('AppSecret（隐藏）: '); mute=true;
    const appSecret=(await rl.question('', {signal:timeout})).trim();
    return {appId,appSecret};
  } finally { process.stdout.write('\n'); rl.close(); }
}
async function scan() {
  const {c,close}=signal(), timer=setTimeout(()=>c.abort(),180_000);
  try {
    const {qrConnect}=await import('@tencent-connect/qqbot-connector').catch(()=>{throw new Error('未安装腾讯扫码 Connector；可改用 setup --manual。');});
    let list;
    try { list=await qrConnect({signal:c.signal,source:''}); }
    catch { throw new Error('腾讯扫码未完成、已超时或已取消，未保存凭据。'); }
    if(list.length!==1)throw new Error('仅支持一次接入一个机器人。');
    return list[0];
  } finally {clearTimeout(timer);close();}
}
export async function main(args=process.argv.slice(2)) {
  const [cmd,opt,...rest]=args;
  if(!cmd || cmd==='--help'){console.log('setup --qr | setup --manual | bind | status | disconnect --yes  (常驻网关: node src/bridge.mjs run)');return;}
  if(rest.length || !['setup','bind','run','status','disconnect'].includes(cmd) ||
      (cmd==='setup' ? !['--qr','--manual'].includes(opt) : cmd==='disconnect' ? opt!=='--yes' : opt!==undefined)) throw new Error('命令参数无效。请运行 --help。');
  const store=createStore();
  if(cmd==='status'){
    const c=store.get('credentials'), o=store.get('owner');
    console.log(JSON.stringify({qqConfigured:!!c,ownerBound:!!o && o.appId===c?.appId}));
    return;
  }
  const unlock=store.lock();
  try {
    if(cmd==='disconnect'){
      for(const k of ['credentials','owner','session','delivery','groups','group-bind','channels','dms','channel-bind','dm-bind'])store.del(k);
      const {rmSync,readdirSync}=await import('node:fs');const {join}=await import('node:path');const {homedir}=await import('node:os');
      const stateDir=process.env.DOT_QQ_HOME||join(homedir(),'.muse-qq-bridge');
      for(const f of ['muse-queue.sqlite','muse-queue.sqlite-wal','muse-queue.sqlite-shm','attachments','audit.log','audit.log.1','gateway.log'])
        rmSync(join(stateDir,f),{recursive:true,force:true});
      for(const f of readdirSync(stateDir))
        if(f.startsWith('muse-queue-backup-'))rmSync(join(stateDir,f),{force:true});
      console.log('本地配置与队列已移除。若需使腾讯凭据失效，请在 QQ 开放平台轮换密钥。');return;
    }
    if(cmd==='setup'){
      if(!process.stdin.isTTY || !process.stdout.isTTY)throw new Error('扫码及手动录入只允许在私有交互式终端进行。');
      if(store.get('credentials'))throw new Error('已有连接配置，先本地 disconnect 才能更换。');
      await saveSetup(store, opt==='--manual'?await manual():await scan());
      console.log('腾讯凭据已验证并保存在私有状态目录。下一步：npm run bind');return;
    }
    if(cmd==='bind' && (!process.stdin.isTTY || !process.stdout.isTTY))throw new Error('主人绑定仅允许在私有交互式终端。');
    const cred=validateCredentials(store.get('credentials'));
    const owner=store.get('owner');
    if(cmd==='run')throw new Error('常驻网关已迁移：node --import ./proxy-agent.mjs src/bridge.mjs run');
    if(cmd==='bind' && owner)throw new Error('已有主人。若要更换，需在本地断开后重新配置和绑定。');
    const {c,close}=signal(), binding=cmd==='bind'?{code:createBindCode(),started:0,expires:0}:null;
    const bot=new QQBot({...cred,transport:'websocket',baseUrl:official,tokenBaseUrl:official,
      intents:INTENTS,markdownSupport:false,
      sessionPersistence:{load:()=>store.get('session'),save:s=>store.put('session',s),clear:()=>store.del('session')}});
    const handle=makeGateway({store, appId:cred.appId,bind:binding,
      send:(to,id,content)=>bot.api.post('/v2/users/'+encodeURIComponent(to)+'/messages',{msg_type:0,content,msg_id:id,msg_seq:1})});
    let ready=false, bindingTimeout=null;
    const startupTimeout=setTimeout(()=>{console.error('尚未连接 QQ 网关。');c.abort();},45_000);
    const onConnected=()=>{
      if(ready)return;
      ready=true; clearTimeout(startupTimeout);
      if(binding){
        binding.started=Date.now();binding.expires=binding.started+180_000;
        console.log('请在 3 分钟内私聊机器人：/bind '+binding.code);
        bindingTimeout=setTimeout(()=>c.abort(),180_000);
      } else console.log('已连接 QQ；仅接受已绑定主人的私聊。不接入现有 dot。');
    };
    bot.on('ready',onConnected);
    bot.on('resumed',onConnected);
    bot.on('message',(_ctx,msg)=>{void handle(msg).then(out=>{
      if(out==='bound'){console.log('已绑定。运行 npm start 启动常驻模式。');c.abort();}
      if(out==='send-uncertain')console.warn('QQ 未确认回复送达，已登记且未盲目重发。');
    }).catch(()=>console.error('处理或保存状态失败，消息未自动重试。'));});
    try { await bot.start(c.signal); }
    catch { throw new Error('QQ 网关启动或运行失败：核对凭据、网络和私聊事件权限。'); }
    finally { clearTimeout(startupTimeout);clearTimeout(bindingTimeout);await handle.drain();close(); }
    if(binding && !store.get('owner'))throw new Error('主人绑定未完成。');
  } finally { unlock(); }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
