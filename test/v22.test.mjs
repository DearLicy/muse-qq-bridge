import test from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { openQueue } from '../src/queue.mjs';
import { INTENTS, decodeIntents } from '../src/gateway.mjs';
import { isGroupAtBot } from '../src/group.mjs';
const fresh = () => openQueue(join(mkdtempSync(join(tmpdir(),'qq-')),'q.sqlite'));
test('intents include GROUP_AND_C2C and decode names', () => {
  assert.ok(INTENTS & (1<<25)); assert.ok(decodeIntents(INTENTS).includes('GROUP_AND_C2C'));
  assert.ok(!decodeIntents(INTENTS).includes('GUILD_MESSAGES')); // private stays off
});
test('noteEvent census + last_event excludes READY', () => {
  const q=fresh(); q.noteEvent('READY'); q.noteEvent('C2C_MESSAGE_CREATE'); q.noteEvent('C2C_MESSAGE_CREATE');
  q.noteEvent('bad type!'); const ev=q.eventStats();
  assert.equal(ev.C2C_MESSAGE_CREATE.count,2); assert.equal(ev.READY.count,1);
  assert.match(q.flags().lastEvent,/^C2C_MESSAGE_CREATE@/); q.close();
});
test('GROUP_MESSAGE_CREATE enqueues only on a real @bot (v2.2.1)', () => {
  const q=fresh(); const base={kind:'group',messageId:'m1',content:'hi',timestamp:new Date().toISOString(),
    author:{id:'mem1'},groupOpenid:'g1',attachments:[]};
  // plain chatter and @someone-else must not enqueue
  assert.equal(q.enqueue('app','owner',{...base,rawEventType:'GROUP_MESSAGE_CREATE'}),false);
  assert.equal(q.enqueue('app','owner',{...base,rawEventType:'GROUP_MESSAGE_CREATE',mentions:[{id:'other'}]}),false);
  assert.equal(q.enqueue('app','owner',{...base,rawEventType:'GROUP_MESSAGE_CREATE',content:'<@other> hi'}),false);
  // server-marked mention, and inline @bot marker (full-message mode)
  assert.equal(q.enqueue('app','owner',{...base,rawEventType:'GROUP_MESSAGE_CREATE',mentions:[{id:'app',is_you:true}]}),true);
  assert.equal(q.enqueue('app','owner',{...base,messageId:'m2',rawEventType:'GROUP_MESSAGE_CREATE',content:'<@!app> /help'}),true);
  assert.equal(q.enqueue('app','owner',{...base,messageId:'m3',rawEventType:'GROUP_MESSAGE_CREATE',content:'<@app> hi'}),true);
  q.close();
});
test('isGroupAtBot signals', () => {
  assert.equal(isGroupAtBot({kind:'group',rawEventType:'GROUP_AT_MESSAGE_CREATE'},'app'),true);
  assert.equal(isGroupAtBot({kind:'c2c',rawEventType:'GROUP_AT_MESSAGE_CREATE'},'app'),false);
  assert.equal(isGroupAtBot({kind:'group',rawEventType:'GROUP_MESSAGE_CREATE',content:'hi'},''),false);
  assert.equal(isGroupAtBot(null,'app'),false);
});
