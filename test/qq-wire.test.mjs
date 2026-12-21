import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { WebSocketServer } from 'ws';
import { INTENTS, makeGateway } from '../src/gateway.mjs';

test('official SDK identifies, dispatches real C2C packet shape, replies over HTTP, and starts a new process with RESUME', {timeout:8000},async t=>{
  const wire=[];
  let port;
  const srv=createServer(async (req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
    wire.push({path:req.url,auth:req.headers.authorization,body});
    res.setHeader('content-type','application/json');
    if(req.url==='/app/getAppAccessToken')res.end(JSON.stringify({access_token:'mock-token',expires_in:'7200'}));
    else if(req.url==='/gateway')res.end(JSON.stringify({url:'ws://127.0.0.1:'+port+'/ws'}));
    else if(req.url==='/v2/users/test-owner/messages')res.end(JSON.stringify({id:'mock-sent'}));
    else {res.statusCode=404;res.end('{}');}
  });
  const wss=new WebSocketServer({server:srv,path:'/ws'});t.after(()=>{for(const c of wss.clients)c.terminate();wss.close();srv.closeAllConnections();srv.close();});
  srv.listen(0,'127.0.0.1');await once(srv,'listening');port=srv.address().port;
  let connections=0;
  const handshake=[];
  wss.on('connection',socket=>{
    connections++;
    socket.send(JSON.stringify({op:10,d:{heartbeat_interval:30000}}));
    socket.on('message',b=>{
      const p=JSON.parse(String(b));
      if(![2,6].includes(p.op))return;
      handshake.push(p);
      const resumed=p.op===6;
      socket.send(JSON.stringify({op:0,t:resumed?'RESUMED':'READY',s:resumed?3:1,d:{session_id:'fixture-session',user:{id:'mock-bot'}}}));
      socket.send(JSON.stringify({op:0,t:'C2C_MESSAGE_CREATE',s:resumed?4:2,d:{id:'event-x',author:{user_openid:'test-owner'},content:'/ping',timestamp:new Date().toISOString()}}));
    });
  });
  const state=new Map([['owner',{openid:'test-owner',appId:'1234'}]]);
  const store={get:k=>state.get(k),put:(k,v)=>state.set(k,v)};
  let session;
  const local='http://127.0.0.1:'+port;
  async function round() {
    const bot=new QQBot({appId:'1234',appSecret:'testing-only',baseUrl:local,tokenBaseUrl:local,intents:INTENTS,
      sessionPersistence:{load:()=>session??null,save:s=>{session=s;},clear:()=>{session=null;}}});
    let finish;
    const outcome=new Promise(resolve=>{finish=resolve;});
    const gw=makeGateway({store,appId:'1234',send:(to,id,content)=>bot.api.post('/v2/users/'+to+'/messages',{msg_type:0,content,msg_id:id,msg_seq:1})});
    bot.on('message',(_ctx,msg)=>{gw(msg).then(finish,finish);});
    const started=bot.start();
    const r=await Promise.race([outcome,started.then(()=>{throw Error('ended before event');})]);
    bot.stop();
    await started;
    return r;
  }
  assert.equal(await round(),'sent');
  assert.equal(await round(),'duplicate');
  assert.equal(connections,2);
  assert.deepEqual(handshake.map(x=>x.op),[2,6]);
  assert.equal(handshake[0].d.intents,INTENTS);
  assert.equal(handshake[1].d.session_id,'fixture-session');
  const responses=wire.filter(x=>x.path==='/v2/users/test-owner/messages');
  assert.equal(responses.length,1);
  assert.equal(responses[0].auth,'QQBot mock-token');
  assert.deepEqual(responses[0].body,{msg_type:0,content:'pong：官方 QQ 网关在线。',msg_id:'event-x',msg_seq:1});
});
