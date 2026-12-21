import { chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { createStore, validateCredentials } from './state.mjs';
import { openQueue } from './queue.mjs';
import { INTENTS } from './gateway.mjs';

const endpoint='https://api.bot.qq.com';
const dir=resolve(process.env.DOT_QQ_HOME||join(homedir(),'.muse-qq-bridge'));
async function stdinLimited(){
 let n=0;const chunks=[];
 for await(const c of process.stdin){n+=c.length;if(n>6000)throw Error('reply-too-large');chunks.push(c);}
 return Buffer.concat(chunks).toString('utf8');
}
async function main([cmd,...args]){
 if(!['run','claim','reply','wake','status','purge'].includes(cmd) || (cmd==='reply'?args.length!==1:args.length!==0))
  throw Error('用法：node src/bridge.mjs run|claim|reply <batch>|wake|status|purge');
 // 文件及 WAL 均不得对同机其他用户开放。
 process.umask(0o077);
 const store=createStore(dir), cred=store.get('credentials'), owner=store.get('owner');
 const ok=!!(cred&&owner&&owner.appId===cred.appId&&owner.openid);
 if(cmd==='status'&&!ok){console.log(JSON.stringify({qqConfigured:!!cred,ownerBound:false}));return;}
 if(!ok)throw Error('先运行 npm run setup 和 npm run bind');
 const app=cred.appId,p=owner.openid, file=join(dir,'muse-queue.sqlite');
 const unlock=['run','purge'].includes(cmd)?store.lock():null;
 let q;
 try{
 q=openQueue(file);chmodSync(file,0o600);
 if(cmd==='wake'){console.log(q.wake(app,p)?'wake':'silent');return;}
 if(cmd==='status'){console.log(JSON.stringify({qqConfigured:true,ownerBound:true,gateway:q.connection(app,p),queue:q.counts(app,p)}));return;}
 if(cmd==='claim'){console.log(JSON.stringify(q.claim(app,p)));return;}
 if(cmd==='purge'){q.clear();console.log('purged');return;}
 if(cmd==='reply'){if(!q.reply(app,p,args[0],await stdinLimited()))throw Error('答复为空、超限、已使用或认领过期');console.log('queued_for_qq');return;}
 const controller=new AbortController(), stop=()=>controller.abort();
 const bot=new QQBot({...validateCredentials(cred),transport:'websocket',baseUrl:endpoint,tokenBaseUrl:endpoint,intents:INTENTS,
  sessionPersistence:{load:()=>store.get('session'),save:s=>store.put('session',s),clear:()=>store.del('session')}});
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 let online=false,lastTick=0,lastBeat=Date.now(),link='connecting';
 const setLink=s=>{link=s;q.heartbeat(app,p,s);lastBeat=Date.now();};
 setLink(link);
 let flushing=Promise.resolve(), busy=false;
 bot.on('ready',()=>{online=true;setLink('online');console.log('QQ_READY');});
 bot.on('resumed',()=>{online=true;setLink('online');console.log('QQ_RESUMED');});
 bot.on('disconnected',()=>{online=false;setLink('reconnecting');});
 bot.on('message',(_ctx,m)=>{
  try {q.enqueue(app,p,m);}catch{console.error('QQ_QUEUE_WRITE_FAILED');}
 });
 const flush=setInterval(()=>{
  if(busy||controller.signal.aborted)return;
  busy=true;
  flushing=(async()=>{
   if(Date.now()-lastBeat>10_000)setLink(link);
   if(Date.now()-lastTick>60_000){q.maintain(app,p);lastTick=Date.now();}
   if(!online)return;
   const job=q.next(app,p);
   if(!job)return;
   let outcome='uncertain';
   try{
    const r=await bot.api.post('/v2/users/'+encodeURIComponent(p)+'/messages',{msg_type:0,content:job.answer,msg_id:job.id,msg_seq:1});
    if(typeof r?.id==='string'&&r.id.length>0)outcome='sent';
   }catch(e){
    const code=e?.httpStatus;
    if(code===429)outcome='limited';
    else if([400,401,403,404,410,422].includes(code))outcome='rejected';
   }
   const result=q.finish(app,p,job,outcome);
   if(result!=='sent')console.warn('QQ_DELIVERY_'+result.toUpperCase());
  })().catch(()=>console.error('QQ_QUEUE_FLUSH_FAILED')).finally(()=>busy=false);
 },500);
 try{await bot.start(controller.signal);}catch{throw Error('QQ 网关连接失败，请核对机器人授权、网络和订阅权限。');}
 finally{clearInterval(flush);await flushing;setLink('stopped');process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
 } finally {q?.close();unlock?.();}
}
main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1;});
