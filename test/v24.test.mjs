// v2.4 unified commands + quick menu: one command set for c2c/group,
// same names/semantics/help skeleton; privilege stays scope-bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue } from '../src/queue.mjs';
import { COMMANDS, parseCommand, parseRemind, helpText, quickButtons,
  menuItems, panelItems, suggestItems, usageText } from '../src/commands.mjs';
import { sendPlan } from '../src/wire.mjs';

const APP = 'app1', OWNER = 'owner1';
let seq = 0;
function freshQueue() {
  let t = Date.parse('2026-12-24T10:00:00Z'); // 18:00 Asia/Shanghai
  const q = openQueue(join(mkdtempSync(join(tmpdir(), 'qq24-')), 'q.sqlite'), { now: () => t });
  return { q, tick: ms => { t += ms; }, now: () => t };
}
const ts = t => new Date(t).toISOString();
const c2c = (now, content) => ({ kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE',
  messageId: 'cm' + (++seq), author: { id: OWNER }, content, timestamp: ts(now) });
const group = (now, content, author = 'mem1') => ({ kind: 'group',
  rawEventType: 'GROUP_AT_MESSAGE_CREATE', messageId: 'gm' + (++seq),
  author: { id: author, name: '小明' }, groupOpenid: 'g1', content, timestamp: ts(now) });
const channel = (now, content) => ({ kind: 'guild', rawEventType: 'AT_MESSAGE_CREATE',
  messageId: 'am' + (++seq), author: { id: 'mem1' }, channelId: 'ch1', content, timestamp: ts(now) });
const CH = { channelBindings: [{ channel: 'ch1', member: 'mem1' }] };
function drain(q) { const jobs = []; let j; while ((j = q.next(APP, OWNER))) {
  jobs.push(j); q.finish(APP, OWNER, j, 'sent', { sentId: 's' + j.oid }); } return jobs; }

test('parseCommand: tolerant unified parsing (full-width, @, case, aliases, buttons)', () => {
  assert.equal(parseCommand('/help').command.name, 'help');
  assert.equal(parseCommand('／帮助').command.name, 'help');
  assert.equal(parseCommand('<@!app1> /STATUS').command.name, 'status');
  assert.equal(parseCommand('　/画图　一只猫').args, '一只猫');
  assert.equal(parseCommand('/image a cat').command.name, '画图');
  assert.equal(parseCommand('/remind 10 喝水').command.name, '提醒');
  assert.equal(parseCommand('[按钮] cmd:/投票').command.name, '投票');
  assert.equal(parseCommand('/不存在的').unknown, '不存在的');
  assert.equal(parseCommand('随便聊聊'), null);
  // Panel clicks fill bare names (platform strips slash): same command.
  assert.equal(parseCommand('画图').command.name, '画图');
  assert.equal(parseCommand('画图 一只猫').args, '一只猫');
  assert.equal(parseCommand('提醒 10 喝水').command.name, '提醒');
  assert.equal(parseCommand('状态很好'), null);
  assert.equal(parseCommand('视频真好看'), null);
  assert.equal(parseCommand('/画图').args, '');
  assert.deepEqual(parseRemind('10 喝水'), { minutes: 10, text: '喝水' });
  assert.deepEqual(parseRemind('30分钟后 开会'.replace('后', ' ')), { minutes: 30, text: '开会' });
  assert.equal(parseRemind('喝水'), null);
  assert.equal(parseRemind('99999 太久'), null);
});

test('menu/panel/buttons/suggest share one registry', () => {
  const names = COMMANDS.filter(c => c.menu).map(c => c.name);
  assert.deepEqual(panelItems().map(i => i.name), names.map(n => '/' + n));
  for (const item of menuItems()) {
    assert.equal(item.type, 'send_message');
    assert.ok(names.includes(item.send_message.slice(1)), item.send_message);
    assert.equal(parseCommand(item.send_message).command.name, item.send_message.slice(1));
  }
  const btnData = quickButtons().flat().map(b => b.data);
  for (const d of btnData) assert.ok(parseCommand('[按钮] ' + d).command, d);
  assert.ok(suggestItems().length <= 3 && suggestItems().every(s => s.length <= 20));
  // Platform width limits (CJK=2): panel desc <=30, menu name <=10.
  const width = x => [...x].reduce((n, ch) => n + (ch.codePointAt(0) > 0x2e7f ? 2 : 1), 0);
  assert.ok(panelItems().every(i => width(i.desc) <= 30 && width(i.name) <= 14));
  assert.ok(menuItems().every(i => width(i.name) <= 10));
  // Help skeleton identical: same command lines in c2c and group.
  const cmdLines = scope => helpText(scope).split('\n')
    .filter(l => l.startsWith('· ')).map(l => l.replace('@我 ', ''));
  assert.deepEqual(cmdLines('c2c'), cmdLines('group'));
  assert.match(helpText('group'), /公开场合/);
  assert.match(usageText(COMMANDS.find(c => c.name === '画图'), 'group'), /@我 \/画图/);
});

test('dispatch matrix: help/status/clear/bind-status local in both scopes, with quick buttons', () => {
  const { q, now } = freshQueue();
  for (const make of [c2c, group]) {
    for (const text of ['/help', '/status', '/bind-status', '/clear']) {
      q.enqueue(APP, OWNER, make(now(), text));
      const jobs = drain(q);
      assert.equal(jobs.length, 1, text);
      assert.ok(jobs[0].payload.buttons?.length, text + ' carries quick buttons');
      if (make === c2c) assert.ok(jobs[0].payload.suggest?.length, 'c2c suggest chips');
      else assert.equal(jobs[0].payload.suggest, undefined, 'group: no suggest (platform c2c-only)');
    }
  }
  // Unknown command: local hint, never worker.
  q.enqueue(APP, OWNER, group(now(), '/foobar'));
  const [j] = drain(q);
  assert.match(j.payload.text, /没有「\/foobar」这个指令/);
  assert.equal(q.claim(APP, OWNER), null);
  q.close();
});

test('media commands: bare = usage, with args = generation work; channel degrades', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, c2c(now(), '/画图'));
  assert.match(drain(q)[0].payload.text, /用法：\/画图/);
  q.enqueue(APP, OWNER, group(now(), '/视频'));
  assert.match(drain(q)[0].payload.text, /用法：@我 \/视频/);
  q.enqueue(APP, OWNER, group(now(), '/画图 一只戴墨镜的猫'));
  tick(2000);
  const c = q.claim(APP, OWNER);
  assert.equal(c.scope, 'group');
  assert.match(c.messages[0], /请生成一张图片：一只戴墨镜的猫/);
  assert.deepEqual(c.intentHints, ['media-generation']);
  assert.ok(c.mediaGuide);
  q.reply(APP, OWNER, c.batch, '好的'); drain(q);
  q.enqueue(APP, OWNER, channel(now(), '/画图 猫'), CH);
  assert.match(drain(q)[0].payload.text, /不支持发送本地图片/);
  q.close();
});

test('提醒: c2c schedules proactive reminder; group degrades, never schedules', () => {
  const { q, now } = freshQueue();
  q.enqueue(APP, OWNER, group(now(), '/提醒 10 喝水'));
  assert.match(drain(q)[0].payload.text, /私人功能/);
  assert.equal(q.scheduled(APP).length, 0);
  q.enqueue(APP, OWNER, c2c(now(), '/提醒'));
  assert.match(drain(q)[0].payload.text, /用法：\/提醒/);
  q.enqueue(APP, OWNER, c2c(now(), '/提醒 10 喝水'));
  assert.match(drain(q)[0].payload.text, /10 分钟后.*喝水/);
  const sched = q.scheduled(APP);
  assert.equal(sched.length, 1);
  assert.match(sched[0].preview, /⏰ 提醒：喝水/);
  q.close();
});

test('投票/签到 work in c2c too; channel degrades (no buttons)', () => {
  const { q, now } = freshQueue();
  q.enqueue(APP, OWNER, c2c(now(), '/投票 猫|狗'));
  const [pollJob] = drain(q);
  assert.match(pollJob.payload.text, /投票：猫 0票/);
  const data = pollJob.payload.buttons[0][1].data;
  q.enqueue(APP, OWNER, c2c(now(), '[按钮] ' + data));
  assert.match(drain(q)[0].payload.text, /狗 1票/);
  q.enqueue(APP, OWNER, c2c(now(), '/签到'));
  assert.match(drain(q)[0].payload.text, /签到成功/);
  q.enqueue(APP, OWNER, channel(now(), '/投票 猫|狗'), CH);
  assert.match(drain(q)[0].payload.text, /没有按钮/);
  q.close();
});

test('cancel: group member cancels only own jobs, not others', () => {
  const { q, tick, now } = freshQueue();
  q.enqueue(APP, OWNER, group(now(), '帮我写首诗', 'memA'));
  q.enqueue(APP, OWNER, group(now(), '/cancel', 'memB'));
  assert.match(drain(q)[0].payload.text, /没有尚可取消/);
  q.enqueue(APP, OWNER, group(now(), '/cancel', 'memA'));
  assert.match(drain(q)[0].payload.text, /已取消最近一批（1 条）/);
  tick(2000);
  assert.equal(q.claim(APP, OWNER), null);
  q.close();
});

test('button cmd dispatch equals typed command; wire carries keyboard+suggest', () => {
  const { q, now } = freshQueue();
  q.enqueue(APP, OWNER, group(now(), '[按钮] cmd:/help'));
  const [j] = drain(q);
  assert.equal(j.payload.text, helpText('group'));
  const plan = sendPlan({ scope: 'group', target: 'g1', kind: 'text', seq: 2,
    anchor: 'm1', payload: j.payload });
  assert.ok(plan.body.keyboard.content.rows.length >= 3);
  assert.equal(plan.body.suggest_prompt, undefined);
  q.enqueue(APP, OWNER, c2c(now(), '[按钮] cmd:/status'));
  const [cj] = drain(q);
  const cplan = sendPlan({ scope: 'c2c', target: OWNER, kind: 'text', seq: 2,
    anchor: 'm2', payload: cj.payload });
  assert.ok(cplan.body.keyboard);
  assert.ok(cplan.body.suggest_prompt.length >= 1);
  q.close();
});
