import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
export const MAX_AGE=50*60_000;
const id = x=>typeof x==='string' && /^[a-zA-Z0-9_.:-]{1,256}$/.test(x);
export function openQueue(file,{now=Date.now}={}){
 const db=new DatabaseSync(file);
 db.exec(`PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS jobs(app TEXT,peer TEXT,id TEXT,body TEXT NOT NULL, arrived INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL, batch TEXT, lease INTEGER NOT NULL DEFAULT 0, answer TEXT NOT NULL DEFAULT '', PRIMARY KEY(app,peer,id));
 CREATE INDEX IF NOT EXISTS jobs_scope ON jobs(app,peer,state,arrived);
 CREATE TABLE IF NOT EXISTS wakes(app TEXT,peer TEXT,t INTEGER,PRIMARY KEY(app,peer));`);
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
 tx(()=>{
  const cols=new Set(db.prepare('PRAGMA table_info(jobs)').all().map(c=>c.name));
  for(const [name,def] of [['kind',"TEXT NOT NULL DEFAULT 'work'"],['attempts','INTEGER NOT NULL DEFAULT 0'],['retry_at','INTEGER NOT NULL DEFAULT 0']])
   if(!cols.has(name)) db.exec('ALTER TABLE jobs ADD COLUMN '+name+' '+def);
  db.exec("CREATE TABLE IF NOT EXISTS gateway(app TEXT,peer TEXT,link TEXT,beat INTEGER,PRIMARY KEY(app,peer));");
 });
 const workCounts=(a,p,t)=>Object.fromEntries(db.prepare("SELECT state,count(*) n FROM jobs WHERE app=? AND peer=? AND expires>? AND kind='work' GROUP BY state").all(a,p,t).map(x=>[x.state,x.n]));
 function sweep(a,p,t){
  db.prepare("DELETE FROM jobs WHERE app=? AND peer=? AND expires<=?").run(a,p,t);
  db.prepare("UPDATE jobs SET state='pending',batch=NULL,lease=0 WHERE app=? AND peer=? AND state='leased' AND lease<=?").run(a,p,t);
 }
 return {
  enqueue(a,p,m){
   const t=now(), sent=Date.parse(m?.timestamp);
   if(!id(a)||!id(p)||m?.kind!=='c2c'||m.rawEventType!=='C2C_MESSAGE_CREATE'||m.author?.id!==p||m.author?.isBot||
      !id(m.messageId)||typeof m.content!=='string'||!m.content.trim()||m.content.length>4000||(m.attachments?.length??0)>0||
      !Number.isFinite(sent)||sent>t+30_000||sent+MAX_AGE<=t) return false;
   return tx(()=>{sweep(a,p,t);
    const Count=db.prepare("SELECT count(*) AS n FROM jobs WHERE app=? AND peer=?").get(a,p).n;
    if(Count>=1024)throw Error('queue-full');
    if(db.prepare('SELECT 1 FROM jobs WHERE app=? AND peer=? AND id=?').get(a,p,m.messageId))return false;
    const content=m.content.trim();
    const add=db.prepare("INSERT INTO jobs(app,peer,id,body,arrived,expires,state,kind,answer) VALUES(?,?,?,?,?,?,?,?,?)");
    if(content==='/cancel'){
     const target=db.prepare("SELECT id,batch,state FROM jobs WHERE app=? AND peer=? AND kind='work' AND state IN ('pending','leased','ready') ORDER BY arrived DESC,rowid DESC LIMIT 1").get(a,p);
     let reply='没有尚可取消的 Muse 任务。已发出或正在发送的消息不会撤回。';
     if(target){
      const n=target.batch ? db.prepare("UPDATE jobs SET state='cancelled',body='',answer='',lease=0 WHERE app=? AND peer=? AND batch=? AND state IN ('leased','merged','ready')").run(a,p,target.batch).changes
       : db.prepare("UPDATE jobs SET state='cancelled',body='',answer='',lease=0 WHERE app=? AND peer=? AND id=?").run(a,p,target.id).changes;
      reply='已取消最近一批（'+n+' 条），不会把该批回复发到 QQ。';
     }
     add.run(a,p,m.messageId,'',t,sent+MAX_AGE,'ready','control',reply);
    } else if(content==='/status'){
     const n=workCounts(a,p,t);
     const reply='QQ 已连通。待 Muse 领取 '+(n.pending??0)+'；Muse 正处理 '+(n.leased??0)+'；待发 '+(n.ready??0)+'；腾讯已确认 '+(n.sent??0)+'；发送结果未确认 '+((n.sending??0)+(n.uncertain??0))+'；发送失败 '+(n.failed??0)+'；已取消 '+(n.cancelled??0)+'。';
     add.run(a,p,m.messageId,'',t,sent+MAX_AGE,'ready','control',reply);
    } else add.run(a,p,m.messageId,content,t,sent+MAX_AGE,'pending','work','');
    return true;
   });
  },
  wake(a,p){
   return tx(()=>{const t=now();sweep(a,p,t);
    if(!db.prepare("SELECT 1 FROM jobs WHERE app=? AND peer=? AND state='pending' AND arrived<=? LIMIT 1").get(a,p,t-900))return false;
    const prev=db.prepare('SELECT t FROM wakes WHERE app=? AND peer=?').get(a,p);
    if(prev && prev.t>t-30000)return false;
    db.prepare('INSERT OR REPLACE INTO wakes VALUES(?,?,?)').run(a,p,t);
    return true;
   });
  },
  claim(a,p){
   return tx(()=>{const t=now();sweep(a,p,t);
    if(db.prepare("SELECT 1 FROM jobs WHERE app=? AND peer=? AND state='leased' LIMIT 1").get(a,p))return null;
    const rows=db.prepare("SELECT id,body,expires FROM jobs WHERE app=? AND peer=? AND state='pending' AND arrived<=? ORDER BY arrived,rowid LIMIT 6").all(a,p,t-900);
    if(!rows.length)return null;
    const batch=randomUUID(), lease=Math.min(t+180_000,...rows.map(x=>x.expires));
    const u=db.prepare("UPDATE jobs SET state='leased',batch=?,lease=? WHERE app=? AND peer=? AND id=?");
    for(const r of rows)u.run(batch,lease,a,p,r.id);
    return {batch,leaseUntil:new Date(lease).toISOString(),messages:rows.map(r=>r.body)};
   });
  },
  reply(a,p,batch,text){
   const t=now();
   if(!/^[a-f0-9-]{36}$/.test(batch)||typeof text!=='string'||!text.trim()||text.trim().length>1300)return false;
   return tx(()=>{sweep(a,p,t);
    const rows=db.prepare("SELECT id FROM jobs WHERE app=? AND peer=? AND batch=? AND state='leased' AND lease>? ORDER BY arrived,rowid").all(a,p,batch,t);
    if(!rows.length)return false;
    db.prepare("UPDATE jobs SET state='merged',body='',lease=0 WHERE app=? AND peer=? AND batch=?").run(a,p,batch);
    db.prepare("UPDATE jobs SET state='ready',answer=? WHERE app=? AND peer=? AND id=?").run(text.trim(),a,p,rows.at(-1).id);
    return true;
   });
  },
  next(a,p){
   return tx(()=>{const t=now();sweep(a,p,t);
    const r=db.prepare("SELECT id,answer,attempts,expires FROM jobs WHERE app=? AND peer=? AND state='ready' AND retry_at<=? ORDER BY CASE kind WHEN 'control' THEN 0 ELSE 1 END,arrived,rowid LIMIT 1").get(a,p,t);
    if(!r)return null;
    db.prepare("UPDATE jobs SET state='sending',answer='',attempts=attempts+1 WHERE app=? AND peer=? AND id=?").run(a,p,r.id);
    return {id:r.id,answer:r.answer,attempt:r.attempts+1,expires:r.expires};
   });
  },
  finish(a,p,job,outcome){
   const t=now(), backoff=Math.min(30_000,5000*2**(job.attempt-1));
   if(outcome==='limited' && job.attempt<3 && t+backoff<job.expires){
    db.prepare("UPDATE jobs SET state='ready',answer=?,retry_at=? WHERE app=? AND peer=? AND id=? AND state='sending'").run(job.answer,t+backoff,a,p,job.id);
    return 'retry';
   }
   const state=outcome==='sent'?'sent':outcome==='uncertain'?'uncertain':'failed';
   db.prepare("UPDATE jobs SET state=? WHERE app=? AND peer=? AND id=? AND state='sending'").run(state,a,p,job.id);
   return state;
  },
  heartbeat(a,p,link){db.prepare("INSERT OR REPLACE INTO gateway VALUES(?,?,?,?)").run(a,p,link,now());},
  connection(a,p){
   const x=db.prepare("SELECT link,beat FROM gateway WHERE app=? AND peer=?").get(a,p);
   return !x||now()-x.beat>30_000 ? 'not_running_or_stale' : x.link;
  },
  maintain(a,p){tx(()=>sweep(a,p,now()));},
  clear(){db.exec('DELETE FROM jobs; DELETE FROM wakes; DELETE FROM gateway; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');},
  counts(a,p){return Object.fromEntries(db.prepare('SELECT state,count(*) n FROM jobs WHERE app=? AND peer=? AND expires>? GROUP BY state').all(a,p,now()).map(x=>[x.state,x.n]));},
  close(){db.close();}
 };
}
