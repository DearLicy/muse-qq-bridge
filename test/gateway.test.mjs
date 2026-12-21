import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/state.mjs';
import { makeGateway } from '../src/gateway.mjs';
import { saveSetup } from '../src/cli.mjs';
const now=Date.parse('2026-12-20T00:00:00Z');
const dm=(o={})=>({kind:'c2c',rawEventType:'C2C_MESSAGE_CREATE',author:{id:'abc'},messageId:'msg.1',content:'/ping',timestamp:new Date(now).toISOString(),...o});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dotqq-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {store:createStore(dir),dir};
}
test('owner pairing needs a code, fresh c2c, correct bot scope, and single use',async t=>{
  const {store}=fixture(t), sent=[];
  const bind={started:now-1000,expires:now+1000,code:'0123456789abcdef'};
  const gw=makeGateway({store,appId:'1234',now:()=>now,bind,send:(...a)=>sent.push(a)});
  assert.equal(await gw(dm({content:'/bind 0123456789abcdea'})),'ignored');
  assert.equal(await gw(dm({kind:'group',content:'/bind '+bind.code})),'ignored');
  assert.equal(await gw(dm({timestamp:new Date(now-10_000).toISOString(),content:'/bind '+bind.code})),'ignored');
  assert.equal(await gw(dm({content:'/bind '+bind.code})),'bound');
  assert.equal(await gw(dm({author:{id:'other'},content:'/bind '+bind.code})),'ignored');
  assert.equal(sent.length,1);
  assert.deepEqual(store.get('owner'),{appId:'1234',openid:'abc'});
});
test('expired pairing does not bind',async t=>{
  const {store}=fixture(t);
  const gw=makeGateway({store,appId:'1234',now:()=>now,bind:{started:now-3000,expires:now-1,code:'0123456789abcdef'},send:()=>assert.fail()});
  assert.equal(await gw(dm({content:'/bind 0123456789abcdef'})),'ignored');
  assert.equal(store.get('owner'),null);
});
test('default denies; filters scopes, bot authors and other users; serializes and restores dedupe',async t=>{
  const {store,dir}=fixture(t), sent=[];
  const props={appId:'1234',now:()=>now,send:(...a)=>sent.push(a)};
  const gw=makeGateway({...props,store});
  assert.equal(await gw(dm()),'ignored');
  store.put('owner',{appId:'1234',openid:'abc'});
  assert.equal(await gw(dm({author:{id:'nope'}})),'ignored');
  assert.equal(await gw(dm({author:{id:'abc',isBot:true}})),'ignored');
  assert.equal(await gw(dm({kind:'group'})),'ignored');
  assert.equal(await gw(dm({timestamp:'invalid'})),'ignored');
  assert.deepEqual(await Promise.all([gw(dm()),gw(dm())]),['sent','duplicate']);
  assert.equal(await makeGateway({...props,store:createStore(dir)})(dm()),'duplicate');
  assert.equal(await makeGateway({...props,appId:'4567',store})(dm()),'ignored');
  assert.equal(sent.length,1);
  assert.match(sent[0][2],/pong/);
  assert.equal(statSync(join(dir,'owner.json')).mode&0o077,0);
});
test('uncertain result is recorded without retry; drain rejects later input',async t=>{
  const {store}=fixture(t);let calls=0;
  store.put('owner',{appId:'1234',openid:'abc'});
  const opts={appId:'1234',now:()=>now,store,send(){calls++;throw Error('timeout');}};
  const gw=makeGateway(opts);
  const pending=gw(dm());
  await gw.drain();
  assert.equal(await pending,'send-uncertain');
  assert.equal(await gw(dm({messageId:'msg.2'})),'ignored');
  assert.equal(await makeGateway(opts)(dm()),'duplicate');
  assert.equal(calls,1);
});
test('both setup modes use official endpoint with no redirects, persistent local permissions, and never overwrite',async t=>{
  const {store,dir}=fixture(t);
  const cred={appId:'12345678',appSecret:'unit-test-only'};
  await assert.rejects(saveSetup(store,cred,async()=>new Response('{}')),/未保存/);
  assert.equal(store.get('credentials'),null);
  await saveSetup(store,cred,async(url,opt)=>{
    assert.equal(url,'https://api.bot.qq.com/app/getAppAccessToken');
    assert.equal(opt.redirect,'error');
    assert.deepEqual(JSON.parse(opt.body),{appId:cred.appId,clientSecret:cred.appSecret});
    return new Response(JSON.stringify({access_token:'fixture-token'}));
  });
  assert.equal(statSync(join(dir,'credentials.json')).mode&0o077,0);
  assert.deepEqual(store.get('credentials'),cred);
  assert.equal(Object.values(store.get('credentials')).includes('fixture-token'),false);
  await assert.rejects(saveSetup(store,cred,()=>assert.fail()),/已存在/);
});
test('exclusive service lock blocks a second process path',t=>{
  const {store}=fixture(t);
  const stop=store.lock();
  assert.throws(()=>store.lock(),/已有实例/);
  stop();
  store.lock()();
});
