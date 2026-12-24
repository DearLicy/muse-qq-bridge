import { chmodSync, existsSync, appendFileSync, statSync, renameSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { createStore, validateCredentials } from './state.mjs';
import { openQueue, validateSpec, restoreBackup, PROACTIVE_DAILY_CAP } from './queue.mjs';
import { INTENTS, decodeIntents, checkBindAttempt, lifecycleAction, linkReducer } from './gateway.mjs';
import { downloadAttachments } from './attachments.mjs';
import { sendPlan, classifyError, redactIds, renderTemplate, apiGuard, formatWeekly } from './wire.mjs';
import { menuItems, panelItems } from './commands.mjs';
import { parseBindCommand, unboundDecision, BIND_FAIL_TEXT, WELCOME_TEXT, BIND_FAIL_INTERVAL_MS, welcomeDecision, idHash, safeFilename, isGroupAtBot, classifyNoMention } from './group.mjs';
export { classifyError };

const endpoint = 'https://api.bot.qq.com';
const dir = resolve(process.env.DOT_QQ_HOME || join(homedir(), '.muse-qq-bridge'));

async function stdinLimited(limit = 120_000) {
  let n = 0; const chunks = [];
  for await (const c of process.stdin) { n += c.length; if (n > limit) throw Error('input-too-large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
function parseSpec(raw) {
  const s = raw.trim();
  if (s.startsWith('{')) { try { return JSON.parse(s); } catch { throw Error('invalid-json-spec'); } }
  return s;
}
// Audit trail for write operations (api passthrough + typed admin writes).
// Method + redacted path + outcome only; never bodies, ids, or credentials.
function audit(dirPath, method, path, ok, detail = '') {
  try {
    const file = join(dirPath, 'audit.log');
    try { if (statSync(file).size > 1_048_576) renameSync(file, file + '.1'); } catch { /* first write */ }
    const safe = String(path).replace(/\/(users|groups|channels|dms|guilds|panels|members|roles)\/[^/\s?]+/g, '/$1/<id>');
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), method, path: safe, ok, detail }) + '\n', { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch { /* audit must never break the operation */ }
}
async function main([cmd, ...args]) {
  const commands = ['run', 'claim', 'reply', 'wake', 'status', 'purge', 'push', 'push-file', 'recall',
    'group-bind', 'groups', 'group-unbind', 'menu', 'panel', 'share', 'info', 'group-info', 'remind',
    'api', 'channel-bind', 'dm-bind', 'bindings', 'channel-unbind', 'dm-unbind',
    'group-members', 'join-requests', 'join-approve', 'group-blacklist', 'group-mute-state',
    'doctor', 'guilds', 'channels', 'help', 'scheduled', 'scheduled-cancel', 'restore', 'stats', 'mock', 'weekly', 'push-voice'];
  if (!commands.includes(cmd)) throw Error('用法：node src/bridge.mjs ' + commands.join('|'));
  if (cmd === 'help') {
    console.log([
      '用法：node src/bridge.mjs <命令>',
      '  run                 启动网关（常驻）',
      '  status              队列/网关/配额状态（JSON）',
      '  doctor [--online] [--quiet]  一键自检；--quiet 只输出问题（cron 用）',
      '  claim / reply <batch>  worker 领取与回填（spec 走 stdin）',
      '  push [--urgent] [--at ISO] [--wakeup] [--template remind|alert|daily|done]  主动推送（stdin 文本或 JSON，模板变量走 JSON）',
      '  push-file <path> [说明] / remind <分钟> [--daily|--weekly] <内容> / recall',
      '  weekly [--push]                周报（默认只打印，--push 才推给主人）',
      '  push-voice <文本>              文本转语音推送（需 QQ_TTS_CMD，见 README）',
      '  group-bind（群聊已无需绑定，仅兼容）/ channel-bind / dm-bind   生成绑定码',
      '  bindings / groups / group-unbind|channel-unbind|dm-unbind <序号>',
      '  group-info / group-members|join-requests|group-blacklist|group-mute-state <群序号>',
      '  join-approve <群序号> <member_openid> [申请ID] [--reject] [理由]',
      '  guilds / channels <guild_id>   频道与子频道列表',
      '  menu / panel / share / info    菜单、指令面板、分享链接、资料',
      '  api <METHOD> <path> [json] [--yes]  官方接口通用透传（QQ_API_CONFIRM=1 时写操作需 --yes）',
      '  scheduled / scheduled-cancel <oid>  定时推送列表 / 取消',
      '  restore <备份文件>             恢复队列备份（网关须停止）',
      '  stats [--csv] [--days N]       按日运营数据导出（JSON/CSV）',
      '  mock                           无凭据本地仿真（内存队列跑通 claim/reply）',
      '  wake / purge                   Hook 唤醒判断 / 清空队列',
    ].join('\n'));
    return;
  }
  process.umask(0o077);
  if (cmd === 'mock') {
    // Credential-free simulation: in-memory queue, fake group + c2c events,
    // claim/reply round-trip. For local dev and smoke checks only.
    let clock = Date.now();
    const q = openQueue(':memory:', { now: () => clock });
    const now = clock;
    const mk = (kind, id, content, extra = {}) => ({ kind, messageId: id, content,
      timestamp: new Date(now).toISOString(), author: { id: 'mock-user', name: 'Mock' }, attachments: [], ...extra });
    q.enqueue('mock-app', 'mock-owner', mk('c2c', 'm1', '你好', { author: { id: 'mock-owner', name: 'Owner' }, rawEventType: 'C2C_MESSAGE_CREATE' }));
    q.enqueue('mock-app', 'mock-owner', mk('group', 'm2', '群里有人吗', { groupOpenid: 'mock-group', rawEventType: 'GROUP_AT_MESSAGE_CREATE' }));
    clock += 2000; // pass the 900ms claim debounce
    const c1 = q.claim('mock-app', 'mock-owner');
    console.log(JSON.stringify({ claimedScope: c1.scope, messages: c1.messages, styleGuide: c1.styleGuide }, null, 2));
    console.log('reply:', q.reply('mock-app', 'mock-owner', c1.batch, 'mock 回复'));
    const c2 = q.claim('mock-app', 'mock-owner');
    console.log(JSON.stringify({ claimedScope: c2.scope, messages: c2.messages, scopeHint: c2.scopeHint }, null, 2));
    console.log('reply:', q.reply('mock-app', 'mock-owner', c2.batch, '群聊 mock 回复'));
    console.log('mock ok'); q.close(); return;
  }
  const store = createStore(dir), cred = store.get('credentials'), owner = store.get('owner');
  const ok = !!(cred && owner && owner.appId === cred.appId && owner.openid);
  if (cmd === 'status' && !ok) { console.log(JSON.stringify({ qqConfigured: !!cred, ownerBound: false })); return; }
  if (!ok) throw Error('先运行 npm run setup 和 npm run bind');
  const app = cred.appId, p = owner.openid, file = join(dir, 'muse-queue.sqlite');
  // State-dir permission hygiene: dir 700, known state files 600 (gateway.log
  // historically landed 660 via shell redirection before umask was set).
  try { chmodSync(dir, 0o700); } catch { /* store already validated */ }
  for (const f of ['gateway.log', 'audit.log', 'muse-queue.sqlite']) {
    try { chmodSync(join(dir, f), 0o600); } catch { /* absent is fine */ }
  }

  // Generic official-API passthrough: covers every documented endpoint.
  // Usage: api <GET|POST|PUT|PATCH|DELETE> <path> [json-body]
  if (cmd === 'api') {
    const [method, path] = args;
    const bodyJson = args.slice(2).find(x => x !== '--yes');
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !path?.startsWith('/') ||
        path.startsWith('//') || path.includes('\\') || /\s/.test(path))
      throw Error('用法：api <GET|POST|PUT|PATCH|DELETE> </path> [json]');
    const guard = apiGuard(method, { yes: args.includes('--yes') });
    if (guard) throw Error(guard);
    const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
    const body = bodyJson ? JSON.parse(bodyJson) : undefined;
    let r;
    try { r = await bot.api[method.toLowerCase()](path, body); }
    catch (e) { if (method !== 'GET') audit(dir, method, path, false, String(e?.bizCode ?? e?.code ?? e?.httpStatus ?? '')); throw e; }
    if (method !== 'GET') audit(dir, method, path, true);
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (cmd === 'channel-bind' || cmd === 'dm-bind') {
    const code = randomBytes(8).toString('hex');
    const isChannel = cmd === 'channel-bind';
    store.put(isChannel ? 'channel-bind' : 'dm-bind', { code, expires: Date.now() + 600_000 });
    console.log(isChannel
      ? '请在目标子频道里 @机器人 并发送：/bind-channel ' + code + '（10 分钟内有效）'
      : '请在频道私信里发送：/bind-dm ' + code + '（10 分钟内有效）');
    return;
  }
  if (cmd === 'bindings') {
    // Indexes + names only: never print openids.
    const list = key => (store.get(key) || []).map((g, i) => ({ index: i, name: g.name || '', boundAt: g.boundAt }));
    console.log(JSON.stringify({ groups: list('groups'), channels: list('channels'), dms: list('dms') }, null, 2));
    return;
  }
  if (cmd === 'channel-unbind' || cmd === 'dm-unbind') {
    const key = cmd === 'channel-unbind' ? 'channels' : 'dms';
    const list = store.get(key) || [];
    const i = Number(args[0]);
    if (!Number.isInteger(i) || !list[i]) throw Error('无效的序号，先运行 bindings 查看');
    list.splice(i, 1); store.put(key, list); console.log('已解绑'); return;
  }
  // Typed group-admin commands over bound groups (index from `groups`).
  // Read-only ones are safe to probe; join-approve is the only write and
  // needs explicit member/request ids from join-requests output.
  if (['group-members', 'join-requests', 'join-approve', 'group-blacklist', 'group-mute-state'].includes(cmd)) {
    const groups = store.get('groups') || [];
    const g = groups[Number(args[0])];
    if (!g) throw Error('无效的群序号，先运行 groups 查看（需先 group-bind）');
    const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
    const base = '/v2/groups/' + encodeURIComponent(g.group);
    let r;
    if (cmd === 'group-members') r = await bot.api.get(base + '/members?limit=' + Math.min(100, Math.max(1, Number(args[1]) || 50)));
    else if (cmd === 'join-requests') r = await bot.api.get(base + '/join_request_list?limit=50');
    else if (cmd === 'group-blacklist') r = await bot.api.get(base + '/member_blacklist');
    else if (cmd === 'group-mute-state') r = await bot.api.get(base + '/restrict_chat_setting');
    else {
      const [, member, requestId, ...rest] = args;
      if (!member) throw Error('用法：join-approve <群序号> <member_openid> [join_request_id] [--reject] [拒绝理由]');
      const reject = rest.includes('--reject');
      const reason = rest.filter(x => x !== '--reject').join(' ');
      try {
        r = await bot.api.post(base + '/approval_join_request/' + encodeURIComponent(member), {
          op: reject ? 'decline' : 'approve',
          ...(requestId && requestId !== '--reject' ? { join_request_id: requestId } : {}),
          ...(reject && reason ? { reject_reason: reason } : {}),
        });
        audit(dir, 'POST', base + '/approval_join_request/<id>', true, reject ? 'decline' : 'approve');
      } catch (e) {
        audit(dir, 'POST', base + '/approval_join_request/<id>', false, String(e?.bizCode ?? e?.code ?? e?.httpStatus ?? ''));
        throw e;
      }
    }
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (cmd === 'guilds' || cmd === 'channels') {
    const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
    if (cmd === 'guilds') {
      const list = await bot.api.get('/users/@me/guilds');
      console.log(JSON.stringify((Array.isArray(list) ? list : []).map(g => ({ id: g.id, name: g.name })), null, 2));
    } else {
      if (!args[0]) throw Error('用法：channels <guild_id>（先运行 guilds）');
      const list = await bot.api.get('/guilds/' + encodeURIComponent(args[0]) + '/channels');
      console.log(JSON.stringify((Array.isArray(list) ? list : []).map(c => ({ id: c.id, name: c.name, type: c.type })), null, 2));
    }
    return;
  }
  if (cmd === 'scheduled' || cmd === 'scheduled-cancel') {
    const q = openQueue(file);
    if (cmd === 'scheduled') console.log(JSON.stringify(q.scheduled(app), null, 2));
    else console.log(q.cancelScheduled(app, args[0]) ? '已取消' : '无此定时推送（已发出或不存在）');
    q.close(); return;
  }
  if (cmd === 'restore') {
    if (!args[0]) throw Error('用法：restore <备份文件>（先停网关）');
    if (existsSync(join(dir, 'gateway.lock'))) throw Error('网关运行中，先停网关再恢复');
    restoreBackup(file, resolve(args[0]));
    console.log('已恢复队列备份'); return;
  }
  if (cmd === 'weekly') {
    const q = openQueue(file);
    const report = formatWeekly({ daily: q.dailyStats(7), latency: q.latency(),
      quotaRemaining: Math.max(0, PROACTIVE_DAILY_CAP - q.pushToday()), pushToday: q.pushToday() });
    if (args.includes('--push')) {
      const r = q.push(app, p, { text: report });
      console.log(report + '\n' + (r.ok ? 'queued_for_qq ' + r.queued : 'push rejected: ' + r.error));
    } else console.log(report);
    q.close(); return;
  }
  if (cmd === 'push-voice') {
    // No TTS engine ships with the bridge (none on this host: no espeak/
    // festival/piper). Owner-configured hook: QQ_TTS_CMD is a shell command
    // run with QQ_TTS_TEXT / QQ_TTS_OUT env vars; it must write an audio
    // file (mp3/wav/ogg) to $QQ_TTS_OUT. Owner CLI only, never QQ-triggered.
    const text = args.join(' ').trim();
    if (!text) throw Error('用法：push-voice <文本>');
    if (!process.env.QQ_TTS_CMD)
      throw Error('未配置 TTS：本机无内置语音引擎。设置 QQ_TTS_CMD（命令需把音频写到 $QQ_TTS_OUT，文本在 $QQ_TTS_TEXT）后重试');
    const { spawnSync } = await import('node:child_process');
    const out = join(dir, 'tts-' + Date.now() + '.mp3');
    const r = spawnSync(process.env.QQ_TTS_CMD, { shell: true, timeout: 60_000,
      env: { ...process.env, QQ_TTS_TEXT: text, QQ_TTS_OUT: out } });
    if (r.status !== 0 || !existsSync(out)) throw Error('TTS 命令失败（退出码 ' + r.status + '）');
    const q = openQueue(file);
    const pushed = q.push(app, p, { files: [{ path: out, type: 'voice', caption: '🔊 ' + text.slice(0, 60) }] });
    q.close();
    console.log(JSON.stringify(pushed)); return;
  }
  if (cmd === 'stats') {
    const q = openQueue(file);
    const days = Number(args[args.indexOf('--days') + 1]) || 7;
    const daily = q.dailyStats(days);
    const out = { generatedAt: new Date().toISOString(), pushToday: q.pushToday(),
      pushQuotaRemaining: Math.max(0, PROACTIVE_DAILY_CAP - q.pushToday()), scopeStats: q.scopeStats(), daily };
    q.close();
    if (args.includes('--csv')) {
      console.log('day,metric,count');
      for (const [day, m] of Object.entries(daily))
        for (const [k, v] of Object.entries(m)) console.log(`${day},${k},${v}`);
    } else console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'doctor') {
    // One-shot self-check. Offline by default; --online also probes the
    // official API read-only (bot profile + guild count) to prove token+net.
    const q = openQueue(join(dir, 'muse-queue.sqlite'));
    const diag = q.diagnostics(app, p);
    const gw = q.gatewayInfo(app, p);
    const checks = {
      configured: true, ownerBound: true,
      gateway: q.connection(app, p),
      heartbeatAgeMs: gw?.heartbeatAgeMs ?? null,
      queue: q.counts(app, p), outbox: q.outboxCounts(app),
      pushToday: q.pushToday(), ...diag,
      bindings: { groups: (store.get('groups') || []).length,
        channels: (store.get('channels') || []).length, dms: (store.get('dms') || []).length },
      flags: q.flags(), lastError: q.lastError(app), inboundStats: q.inboundStats(), scopeStats: q.scopeStats(),
      intents: INTENTS, intentNames: decodeIntents(INTENTS), eventStats: q.eventStats(),
      attachments: (() => { try {
        const files = readdirSync(join(dir, 'attachments'));
        return { files: files.length, bytes: files.reduce((n, f) => {
          try { return n + statSync(join(dir, 'attachments', f)).size; } catch { return n; } }, 0) };
      } catch { return { files: 0, bytes: 0 }; } })(),
    };
    q.close();
    const problems = [];
    if (checks.gateway !== 'online') problems.push('gateway-not-online');
    if (diag.integrity !== 'ok') problems.push('db-integrity');
    if (diag.stuckSending > 0) problems.push('stuck-sending');
    if ((diag.oldestPendingAgeMs ?? 0) > 600_000) problems.push('pending-over-10m');
    if (checks.flags.proactiveRejected) problems.push('proactive-rejected-by-owner');
    if (diag.uncertain > 3) problems.push('uncertain-over-3');
    if ((checks.outbox.failed ?? 0) > 5) problems.push('outbox-failed-over-5');
    const rl = Object.entries(checks.inboundStats).filter(([k]) => k.includes('rate-limited'))
      .reduce((n, [, v]) => n + (v.count || 0), 0);
    if (rl > 100) problems.push('group-rate-limit-spike');
    if (checks.attachments.bytes > 500 * 1024 * 1024) problems.push('attachments-over-500mb');
    if (diag.vacuumRecommended) problems.push('db-vacuum-recommended');
    const warnings = [];
    const ev = checks.eventStats || {};
    if (!ev.GROUP_AT_MESSAGE_CREATE && ev.GROUP_MESSAGE_CREATE)
      warnings.push({ code: 'group-full-message-but-no-at',
        hint: '全量群消息在进来（机器人已在群里、群聊能力已开通），但从未收到 @机器人的信号。看 inboundStats 的 group/no-mention:* 子计数：plain=普通群聊；mentions-bot/inline-at-other=有 @ 标记但形状未识别，需查桥。' });
    else if (!ev.GROUP_AT_MESSAGE_CREATE && !ev.GROUP_ADD_ROBOT)
      warnings.push({ code: 'group-event-never-received',
        hint: '桥从未收到任何群事件（连机器人进群事件都没有）。按 docs/group-troubleshoot.md 排查：机器人是否真在群成员列表、@是否点选、群机器人接收消息开关、开放平台群聊能力是否开通。' });
    else if (!ev.GROUP_AT_MESSAGE_CREATE)
      warnings.push({ code: 'group-at-never-received',
        hint: '收到过群生命周期事件但从未收到群@消息：多半是@方式不对（需点选成员）或群消息接收被关（GROUP_MSG_REJECT）。' });
    if (checks.flags.groupMsgReceive === '0') warnings.push({ code: 'group-msg-rejected', hint: '群消息接收开关为关（GROUP_MSG_REJECT），在群机器人设置里打开。' });
    checks.warnings = warnings;
    if (args.includes('--online')) {
      const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
      try {
        const me = await bot.api.get('/users/@me');
        const guilds = await bot.api.get('/users/@me/guilds').catch(() => null);
        checks.online = { bot: me.username || me.id ? 'ok' : 'unknown', guilds: Array.isArray(guilds) ? guilds.length : null };
      } catch (e) {
        checks.online = { error: redactIds(e?.message || e).slice(0, 160) };
        problems.push('online-probe-failed');
      }
    }
    if (args.includes('--quiet')) {
      if (problems.length) console.log(JSON.stringify({ ok: false, problems }));
    } else console.log(JSON.stringify({ ok: problems.length === 0, problems, ...checks }, null, 2));
    if (problems.length) process.exitCode = 2;
    return;
  }
  if (cmd === 'group-bind') {
    const code = randomBytes(8).toString('hex');
    store.put('group-bind', { code, expires: Date.now() + 600_000 });
    console.log('群聊已无需绑定：把机器人拉进群，任何成员 @机器人 即可聊天。\n' +
      '（兼容保留的绑定码，如确需使用请在目标群里 @机器人 发送：/bind-group ' + code + '，10 分钟内有效）');
    return;
  }
  if (cmd === 'groups') { console.log(JSON.stringify((store.get('groups') || []).map((g, i) => ({ index: i, name: g.name || '', boundAt: g.boundAt })))); return; }
  if (cmd === 'group-unbind') {
    const groups = store.get('groups') || [];
    const i = Number(args[0]);
    if (!Number.isInteger(i) || !groups[i]) throw Error('无效的群序号，先运行 groups 查看');
    groups.splice(i, 1); store.put('groups', groups); console.log('已解绑'); return;
  }
  if (cmd === 'remind') {
    const minutes = Number(args[0]);
    const repeat = args.includes('--daily') ? 'daily' : args.includes('--weekly') ? 'weekly' : undefined;
    const text = args.slice(1).filter(x => x !== '--daily' && x !== '--weekly').join(' ');
    if (!Number.isFinite(minutes) || minutes <= 0 || !text) throw Error('用法：remind <分钟> [--daily|--weekly] <内容>');
    const q = openQueue(file);
    const r = q.push(app, p, { text: '⏰ 提醒：' + text, at: Date.now() + minutes * 60_000, urgent: true, key: 'remind-' + Date.now(), ...(repeat ? { repeat } : {}) });
    q.close();
    console.log(JSON.stringify(r));
    return;
  }
  if (cmd === 'group-info') {
    const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
    const groups = store.get('groups') || [];
    const out = [];
    for (const g of groups) {
      const info = await bot.api.get('/v2/groups/' + encodeURIComponent(g.group) + '/info').catch(e => ({ error: e.message }));
      const state = await bot.api.get('/v2/groups/' + encodeURIComponent(g.group) + '/bot_state').catch(e => ({ error: e.message }));
      out.push({ name: g.name || info.group_name || '', memberNum: info.group_member_num, botState: state, infoError: info.error });
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'share' || cmd === 'info') {
    const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
    if (cmd === 'share') {
      const r = await bot.api.post('/v2/generate_url_link', { callback_data: args[0] || 'muse-qq-bridge' });
      console.log(r.url || JSON.stringify(r));
    } else {
      const me = await bot.api.get('/users/@me').catch(e => ({ error: e.message }));
      const ownerInfo = await bot.api.get('/v2/users/' + encodeURIComponent(p) + '/info')
        .catch(e => ({ error: e.message }));
      const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));
      console.log(JSON.stringify({
        bot: pick(me, ['username', 'avatar', 'union_openid']),
        owner: pick(ownerInfo, ['username', 'allow_proactive_msg', 'avatar']),
      }, null, 2));
    }
    return;
  }
  if (cmd === 'panel' || cmd === 'menu') {
    const bot = new QQBot({ ...validateCredentials(cred), baseUrl: endpoint, tokenBaseUrl: endpoint });
    // Platform write APIs return {code,message} on rejection instead of
    // throwing (seen live: over-wide panel desc silently kept the old
    // panel). Check every write and read back before claiming success.
    const mustOk = (r, what) => {
      if (r && (r.code || r.err_code) && r.message)
        throw Error(what + ' 被平台拒绝：' + r.message + '（code ' + (r.err_code || r.code) + '）');
      return r;
    };
    if (cmd === 'menu') {
      const items = menuItems();
      mustOk(await bot.api.put('/v2/menu', { menu: { items } }), 'menu');
      const back = await bot.api.get('/v2/menu');
      const got = (back?.menu?.items || []).map(i => i.send_message);
      if (JSON.stringify(got) !== JSON.stringify(items.map(i => i.send_message)))
        throw Error('menu 回读不一致：平台实际为 ' + JSON.stringify(got));
      console.log('menu synced v' + back.version + ': ' + got.join(' '));
      return;
    }
    // Unified command registry (v2.4): c2c panel (owner-specific), group
    // panel (all groups — official panels support group scope), c2c menu,
    // group button card and typed commands share one entry list.
    const panel = { remark: 'muse-qq-bridge', items: panelItems() };
    for (const [scope, create] of [
      ['c2c', { scope: 'c2c', target_type: 'specific', user_openids: [p], panel }],
      ['group', { scope: 'group', target_type: 'all', panel }],
    ]) {
      const existing = mustOk(await bot.api.get('/v2/panels?scope=' + scope), 'panel list ' + scope);
      const mine = (existing?.records || []).find(r => r.panel?.remark === 'muse-qq-bridge');
      let panelId = mine?.panel_id;
      if (panelId) mustOk(await bot.api.put('/v2/panels/' + encodeURIComponent(panelId), { panel }), 'panel ' + scope);
      else panelId = mustOk(await bot.api.post('/v2/panels', create), 'panel create ' + scope).panel_id;
      const back = mustOk(await bot.api.get('/v2/panels/' + encodeURIComponent(panelId)), 'panel readback ' + scope);
      const got = (back?.panel?.items || []).map(i => i.name);
      // Platform may strip the leading slash in storage (seen live).
      const want = panel.items.map(i => i.name.replace(/^\//, ''));
      if (JSON.stringify(got.map(n => n.replace(/^\//, ''))) !== JSON.stringify(want))
        throw Error('panel ' + scope + ' 回读不一致：平台实际为 ' + JSON.stringify(got));
      console.log('panel ' + scope + ' synced ' + panelId + ' v' + back.version + ': ' + got.join(' '));
    }
    return;
  }

  const unlock = ['run', 'purge'].includes(cmd) ? store.lock() : null;
  let q;
  try {
    q = openQueue(file); chmodSync(file, 0o600);
    if (cmd === 'wake') {
      const scope = q.wakeScope(app, p);
      console.log(q.wake(app, p) ? 'wake ' + (scope || 'c2c') : 'silent');
      return;
    }
    if (cmd === 'status') {
      console.log(JSON.stringify({
        qqConfigured: true, ownerBound: true, gateway: q.connection(app, p),
        queue: q.counts(app, p), outbox: q.outboxCounts(app), flags: q.flags(),
        pushToday: q.pushToday(), lastError: q.lastError(app), latency: q.latency(),
        gatewayInfo: q.gatewayInfo(app, p), diagnostics: q.diagnostics(app, p),
        inboundStats: q.inboundStats(), scopeStats: q.scopeStats(),
        intents: INTENTS, intentNames: decodeIntents(INTENTS), eventStats: q.eventStats(),
        bindings: {
          groups: (store.get('groups') || []).length, // legacy; group chat needs no binding
          channels: (store.get('channels') || []).length,
          dms: (store.get('dms') || []).length,
        },
      })); return;
    }
    if (cmd === 'claim') { console.log(JSON.stringify(q.claim(app, p))); return; }
    if (cmd === 'purge') { q.clear(); console.log('purged'); return; }
    if (cmd === 'reply') {
      if (args.length !== 1) throw Error('用法：reply <batch>（spec 走 stdin）');
      const spec = parseSpec(await stdinLimited());
      const v = validateSpec(spec, { scope: q.batchScope(app, p, args[0]) || 'c2c' });
      if (v.errors.length) throw Error('答复 spec 不合法（批次未消耗，修正后可重发）：' + v.errors.join('；'));
      if (!q.reply(app, p, args[0], spec)) {
        const err = q.lastReplyError();
        throw Error(err && Date.now() - err.at < 120_000
          ? '答复被拒（批次未消耗，修正后可重发）：' + err.error
          : '答复已使用、认领过期或批次不存在');
      }
      console.log('queued_for_qq' + (v.warnings.length ? ' warnings: ' + v.warnings.join('；') : ''));
      return;
    }
    if (cmd === 'push') {
      let spec = parseSpec(await stdinLimited());
      const tplIdx = args.indexOf('--template');
      if (tplIdx >= 0) {
        const vars = typeof spec === 'object' ? (spec.vars || spec) : { text: spec };
        spec = { ...(typeof spec === 'object' ? spec : {}), text: renderTemplate(args[tplIdx + 1], vars) };
        delete spec.vars;
      }
      const atIdx = args.indexOf('--at');
      const at = atIdx >= 0 ? Date.parse(args[atIdx + 1]) : 0;
      if (atIdx >= 0 && !Number.isFinite(at)) throw Error('用法：push [--wakeup] [--urgent] [--at <ISO时间>]');
      const r = q.push(app, p, typeof spec === 'string'
        ? { text: spec, wakeup: args.includes('--wakeup'), urgent: args.includes('--urgent'), ...(at ? { at } : {}) }
        : { ...spec,
            ...(args.includes('--wakeup') ? { wakeup: true } : {}),
            ...(args.includes('--urgent') ? { urgent: true } : {}),
            ...(at ? { at } : {}) });
      if (!r.ok) throw Error('主动推送被拒：' + (r.detail || r.error));
      console.log('queued_for_qq ' + r.queued + (r.duplicate ? ' duplicate-suppressed' : '') + (r.quotaRemaining !== undefined ? ' quotaRemaining=' + r.quotaRemaining : '') + (r.warnings?.length ? ' warnings: ' + r.warnings.join('；') : '')); return;
    }
    if (cmd === 'push-file') {
      const [path, ...caption] = args;
      if (!path || !existsSync(path)) throw Error('文件不存在');
      const r = q.push(app, p, { files: [{ path: resolve(path), caption: caption.join(' ') }] });
      if (!r.ok) throw Error('主动推送被拒：' + (r.detail || r.error));
      console.log('queued_for_qq ' + r.queued + (r.duplicate ? ' duplicate-suppressed' : '') + (r.quotaRemaining !== undefined ? ' quotaRemaining=' + r.quotaRemaining : '') + (r.warnings?.length ? ' warnings: ' + r.warnings.join('；') : '')); return;
    }
    if (cmd === 'recall') { console.log(q.recallLast(app, p) ? 'queued_for_qq' : 'nothing_to_recall'); return; }

    const controller = new AbortController(), stop = () => controller.abort();
    const bot = new QQBot({
      ...validateCredentials(cred), transport: 'websocket', baseUrl: endpoint, tokenBaseUrl: endpoint,
      intents: INTENTS, markdownSupport: true,
      sessionPersistence: { load: () => store.get('session'), save: s => store.put('session', s), clear: () => store.del('session') },
    });
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    const recovered = q.recoverSending(app);
    if (recovered.other || recovered.typing) console.log('QQ_RECOVERED_SENDING', JSON.stringify(recovered));
    let online = false, lastTick = 0, lastBeat = Date.now(), lastTyping = 0, link = 'connecting';
    const setLink = s => { link = s; q.heartbeat(app, p, s); lastBeat = Date.now(); };
    setLink(link);
    const groupBindings = () => store.get('groups') || [];
    const channelBindings = () => store.get('channels') || [];
    const dmBindings = () => store.get('dms') || [];

    let linkState = { link: 'connecting', online: false };
    const applyLink = ev => { linkState = linkReducer(linkState, ev); online = linkState.online; setLink(linkState.link); };
    bot.on('ready', () => { applyLink('ready'); console.log('QQ_READY'); });
    bot.on('resumed', () => { applyLink('resumed'); console.log('QQ_RESUMED'); });
    bot.on('disconnected', () => { applyLink('disconnected'); console.log('QQ_DISCONNECTED'); });
    bot.on('error', e => console.error('QQ_ERROR', redactIds(e?.message || e).slice(0, 200)));

    // Fixed-text passive reply for guide/welcome/bind-fail: anchored on the
    // triggering message, contains no owner information, executes nothing.
    const replyFixed = async (scope, target, messageId, text) => {
      const path = scope === 'group' ? '/v2/groups/' + encodeURIComponent(target) + '/messages'
        : scope === 'channel' ? '/channels/' + encodeURIComponent(target) + '/messages'
        : '/dms/' + encodeURIComponent(target) + '/messages';
      const body = scope === 'group'
        ? { msg_type: 0, content: text, msg_id: messageId, msg_seq: 1 }
        : { content: text, msg_id: messageId };
      await bot.api.post(path, body).catch(() => {});
    };

    bot.on('message', async (_ctx, m) => {
      try { q.noteEvent(m.rawEventType); console.log('QQ_MESSAGE_EVENT', m.kind, m.rawEventType);
        // GROUP (v1.6): no binding needed; any member @bot enqueues.
        // Group scope is public + untrusted (see group.mjs trust model);
        // queue.enqueue enforces per-member/per-group rate limits.
        if (m.kind === 'group' && !isGroupAtBot(m, app)) {
          // Full-message mode: ordinary group chatter (or @someone-else).
          // Count it (desensitized) so "@ didn't trigger" is diagnosable
          // from status instead of silence.
          const why = classifyNoMention(m);
          q.noteInbound('group', why);
          console.log('QQ_GROUP_NO_MENTION', why);
          return;
        }
        if (m.kind === 'group') {
          if (parseBindCommand(m.content || '', 'group')) {
            // Legacy bind attempt: answer once in a while, never enqueue
            // the code to the worker.
            if (q.bindFailAllowed('group', m.groupOpenid, m.author?.id || '', 3600_000))
              await replyFixed('group', m.groupOpenid, m.messageId,
                '群聊已经不需要绑定啦，直接 @我 说话就可以。@我 /help 看用法。');
            console.log('QQ_GROUP_BIND_LEGACY');
            return;
          }
          if (m.attachments?.length && q.admit(app, p, 'group', m.groupOpenid, m.author?.id, m.messageId)) {
            m = { ...m, attachments: await downloadAttachments(m.attachments,
              join(dir, 'attachments'), undefined, { maxCount: 4, maxBytes: 10 * 1024 * 1024, mediaOnly: true }) };
          }
          const okEnq = q.enqueue(app, p, m, {});
          if (!okEnq) console.log('QQ_GROUP_DROPPED rate-limited-or-duplicate');
          return;
        }
        // CHANNEL / DM: binding gate unchanged, but no longer silent.
        for (const [kind, scope, key, listKey, idOf] of [
          ['guild', 'channel', 'channel-bind', 'channels', x => x.channelId],
          ['dm', 'dm', 'dm-bind', 'dms', x => x.guildId],
        ]) {
          if (m.kind !== kind) continue;
          const target = idOf(m);
          const list = store.get(listKey) || [];
          const boundTarget = list.some(g => (scope === 'channel' ? g.channel : g.guild) === target);
          const boundMember = list.some(g => (scope === 'channel' ? g.channel : g.guild) === target && g.member === m.author?.id);
          const bind = parseBindCommand(m.content || '', scope);
          let verdict = null;
          if (bind?.code) {
            const pending = store.get(key);
            verdict = checkBindAttempt(pending, bind.code);
            if (!verdict.ok) {
              if (verdict.pending) store.put(key, verdict.pending); else store.del(key);
            }
          }
          const decision = unboundDecision({ scope, boundTarget, boundMember, bind, bindVerdict: verdict,
            guideEnabled: process.env.QQ_UNBOUND_GUIDE !== '0',
            ...q.guideState(scope, target) });
          if (decision.action === 'bind-ok') {
            const kept = list.filter(g => !((scope === 'channel' ? g.channel : g.guild) === target && g.member === m.author.id));
            kept.push({ [scope === 'channel' ? 'channel' : 'guild']: target, guild: m.guildId,
              member: m.author.id, name: m.author.name || '', boundAt: new Date().toISOString() });
            store.put(listKey, kept); store.del(key);
            await replyFixed(scope, target, m.messageId, WELCOME_TEXT[scope]);
            console.log('QQ_' + scope.toUpperCase() + '_BOUND');
            return;
          }
          if (decision.action === 'bind-fail') {
            q.noteInbound(scope, decision.reason);
            if (q.bindFailAllowed(scope, target, m.author?.id || '', BIND_FAIL_INTERVAL_MS))
              await replyFixed(scope, target, m.messageId, BIND_FAIL_TEXT);
            console.log('QQ_BIND_FAILED', scope, decision.reason);
            return;
          }
          if (decision.action === 'guide' || decision.action === 'ignore') {
            q.noteInbound(scope, decision.reason);
            if (decision.action === 'guide') {
              q.markGuide(scope, target);
              await replyFixed(scope, target, m.messageId, decision.text);
            }
            console.log('QQ_UNBOUND_IGNORED', scope, decision.reason);
            return;
          }
          // bound member: fall through to attachment download + enqueue
          if (m.attachments?.length)
            m = { ...m, attachments: await downloadAttachments(m.attachments, join(dir, 'attachments')) };
          q.enqueue(app, p, m, { channelBindings: channelBindings(), dmBindings: dmBindings() });
          return;
        }
        const isOwnerC2c = m.kind === 'c2c' && m.author?.id === p;
        if (isOwnerC2c && m.attachments?.length)
          m = { ...m, attachments: await downloadAttachments(m.attachments, join(dir, 'attachments')) };
        q.enqueue(app, p, m, { channelBindings: channelBindings(), dmBindings: dmBindings() });
      } catch { console.error('QQ_QUEUE_WRITE_FAILED'); }
    });

    bot.on('interaction', async (ctx, ev) => {
      try { q.noteEvent('INTERACTION_CREATE');
        await bot.acknowledgeInteraction(ev.id, 0).catch(() => {});
        const data = ev.data?.resolved?.button_data || '';
        if (!data) return;
        // Passive replies to interactions anchor on the outer event id
        // (event_id), not a message id. 'event:' prefix carries that through
        // the queue; sendJob translates it back.
        const messageId = 'event:' + (ctx.eventId || ('INTERACTION_CREATE:' + ev.id));
        const base = { messageId, content: '[按钮] ' + data.slice(0, 500),
          timestamp: new Date().toISOString(), attachments: [] };
        if (ev.user_openid === p) {
          q.enqueue(app, p, { ...base, kind: 'c2c', rawEventType: 'C2C_MESSAGE_CREATE', author: { id: p } });
        } else if (ev.group_openid && ev.group_member_openid) {
          // Group buttons: any member may click (v1.6 no-binding model);
          // queue rate limits apply. Reply anchors on event_id.
          q.enqueue(app, p, { ...base, kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE',
            author: { id: ev.group_member_openid }, groupOpenid: ev.group_openid }, {});
        }
      } catch { console.error('QQ_INTERACTION_FAILED'); }
    });

    bot.on('rawEvent', ctx => {
      try {
        const t = ctx.eventType, d = ctx.data || {}; q.noteEvent(t);
        for (const act of lifecycleAction(t, d)) {
          if (act.meta) q.setMeta(act.meta[0], act.meta[1]);
          else if (act.unbindGroup) {
            const before = groupBindings().length;
            store.put('groups', groupBindings().filter(g => g.group !== act.unbindGroup));
            if (groupBindings().length < before)
              q.push(app, p, { text: '欧鲸鲸被移出一个已绑定的群，该群绑定已自动解除。', key: 'unbind-group-' + idHash(act.unbindGroup), urgent: true });
          }
          else if (act.unbindGuildChannels) {
            const before = channelBindings().length;
            store.put('channels', channelBindings().filter(g => g.guild !== act.unbindGuildChannels));
            if (channelBindings().length < before)
              q.push(app, p, { text: '一个已绑定子频道所属的频道被删除，相关绑定已自动解除。', key: 'unbind-guild-' + idHash(act.unbindGuildChannels), urgent: true });
          }
          else if (act.unbindChannel) {
            const before = channelBindings().length;
            store.put('channels', channelBindings().filter(g => g.channel !== act.unbindChannel));
            if (channelBindings().length < before)
              q.push(app, p, { text: '一个已绑定的子频道被删除，相关绑定已自动解除。', key: 'unbind-channel-' + idHash(act.unbindChannel), urgent: true });
          }
          else if (act.memberAdd && act.memberAdd.group) {
            const wk = 'welcome_' + idHash(act.memberAdd.group);
            const dec = welcomeDecision({ enabled: process.env.QQ_GROUP_WELCOME === '1',
              lastWelcomeAt: Number(q.getMeta(wk) || 0) });
            if (dec.action === 'welcome') {
              bot.api.post('/v2/groups/' + encodeURIComponent(act.memberAdd.group) + '/messages',
                { msg_type: 0, content: dec.text })
                .then(() => { q.setMeta(wk, String(Date.now())); q.noteInbound('group', 'welcome-sent'); })
                .catch(() => q.noteInbound('group', 'welcome-failed'));
            }
          }
          else if (act.joinRequest) q.push(app, p, {
            text: '有人申请加入群聊' + (act.joinRequest.username ? '（' + safeFilename(act.joinRequest.username) + '）' : '') +
              '。在 Muse 里让我用 join-requests 查看、join-approve 审批。',
            key: act.joinRequest.key, urgent: true });
        }
        if (!['READY', 'RESUMED'].includes(t)) {
          q.setMeta('last_event', t + '@' + new Date().toISOString());
          console.log('QQ_LIFECYCLE', t);
        }
      } catch { /* lifecycle bookkeeping must never break the gateway */ }
    });

    async function sendJob(job) {
      const plan = sendPlan(job);
      if (plan.special === 'recall-sdk') {
        await bot.recallMessage({ scope: plan.scope, targetId: plan.target }, plan.messageId);
        return { id: plan.messageId };
      }
      if (plan.special === 'stream') {
        const session = bot.openStream({ target: { scope: 'c2c', targetId: plan.target, msgId: plan.anchor } });
        const steps = Math.min(6, Math.max(1, Math.ceil(plan.text.length / 400)));
        try {
          for (let i = 1; i <= steps; i++) {
            await session.update(plan.text.slice(0, Math.ceil(plan.text.length * i / steps)));
            if (i < steps) await new Promise(r => setTimeout(r, 350));
          }
        } catch (e) {
          // Interrupted mid-stream: try to finalize with the full text so
          // the owner doesn't keep a truncated bubble; if that also fails,
          // surface the original error (outcome uncertain, no blind resend).
          try { await session.update(plan.text); } catch { throw e; }
        }
        const done = await session.complete();
        return { id: done?.id || '' };
      }
      if (plan.special === 'media') {
        const up = await bot.uploadMedia({ target: { scope: plan.upload.scope, targetId: plan.upload.targetId },
          fileType: plan.upload.fileType, localPath: plan.upload.localPath,
          fileName: plan.upload.fileName, srvSendMsg: false });
        return bot.api.post(plan.path, plan.body(up.file_info));
      }
      const call = p => p.method === 'DELETE' ? bot.api.delete(p.path).then(() => ({ id: job.payload.messageId || '' }))
        : bot.api.post(p.path, p.body);
      if (!plan.fallback) return call(plan);
      try { return await call(plan); }
      catch (e) {
        const c = classifyError(e);
        // expired-anchor: plain fallback would reuse the dead anchor and
        // fail again; throw so finish() degrades to proactive instead.
        if (c === 'limited' || c === 'uncertain' || c === 'expired-anchor') throw e;
        return call(plan.fallback);
      }
    }

    let flushing = Promise.resolve(), busy = false;
    const flush = setInterval(() => {
      if (busy || controller.signal.aborted) return;
      busy = true;
      flushing = (async () => {
        if (Date.now() - lastBeat > 10_000) setLink(link);
        if (Date.now() - lastTick > 60_000) {
          q.maintain(app, p); lastTick = Date.now();
          const stale = q.staleWork(app, p);
          try {
            const { existsSync, chmodSync, readdirSync, statSync, unlinkSync } = await import('node:fs');
            const backup = join(dir, 'muse-queue-backup-' + new Date().toISOString().slice(0, 10) + '.sqlite');
            if (!existsSync(backup)) { q.backup(backup); chmodSync(backup, 0o600); }
            for (const f of readdirSync(dir)) {
              if (f.startsWith('muse-queue-backup-') &&
                  Date.now() - statSync(join(dir, f)).mtimeMs > 7 * 24 * 3600_000) unlinkSync(join(dir, f));
            }
          } catch { /* backup is best-effort */ }
          if (stale) { q.queueApology(app, stale); console.log('QQ_STALE_APOLOGY'); }
          try {
            const { readdirSync, statSync, unlinkSync } = await import('node:fs');
            const adir = join(dir, 'attachments');
            for (const f of readdirSync(adir)) {
              const fp = join(adir, f);
              if (Date.now() - statSync(fp).mtimeMs > 7 * 24 * 3600_000) unlinkSync(fp);
            }
          } catch { /* no attachments dir yet */ }
        }
        if (!online) return;
        // Refresh the typing indicator while a worker holds a c2c batch.
        if (Date.now() - lastTyping > 45_000) {
          const leased = q.leasedC2c(app, p);
          if (leased.length) {
            lastTyping = Date.now();
            await bot.api.post('/v2/users/' + encodeURIComponent(p) + '/messages', {
              msg_type: 6, input_notify: { input_type: 1, input_second: 60 },
              msg_id: leased[0].id, msg_seq: 900 + Math.floor(Date.now() / 1000) % 1000,
            }).catch(() => {});
          }
        }
        // Drain several ready jobs per tick (sequential, order-preserving):
        // one-per-400ms made multi-chunk replies crawl at 2.5 msg/s.
        for (let drained = 0; drained < 8 && !controller.signal.aborted; drained++) {
        const job = q.next(app, p);
        if (!job) return;
        let outcome = 'uncertain', sentId = '', error = '';
        try {
          // A hung send must not wedge the flush loop forever; on timeout the
          // outcome is uncertain and we never blindly resend.
          let timer;
          const r = await Promise.race([sendJob(job),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('send-timeout')), job.kind === 'typing' ? 15_000 : 90_000); })])
            .finally(() => clearTimeout(timer));
          if (job.kind === 'typing' || job.kind === 'recall' || (typeof r?.id === 'string' && r.id)) {
            outcome = 'sent'; sentId = r?.id || '';
          }
        } catch (e) {
          outcome = classifyError(e);
          error = [e?.httpStatus, e?.bizCode ?? e?.code,
            redactIds(e?.message || '').slice(0, 160)]
            .filter(Boolean).join(' ');
          if (job.kind === 'typing') outcome = 'failed';
        }
        const result = q.finish(app, p, job, outcome, { sentId, error });
        if (result !== 'sent' && job.kind !== 'typing') console.warn('QQ_DELIVERY_' + result.toUpperCase(), job.kind, error);
        }
      })().catch(() => console.error('QQ_QUEUE_FLUSH_FAILED')).finally(() => busy = false);
    }, 400);
    try { await bot.start(controller.signal); }
    catch { throw Error('QQ 网关连接失败，请核对机器人授权、网络和订阅权限。'); }
    finally {
      clearInterval(flush); await flushing; setLink('stopped');
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    }
  } finally { q?.close(); unlock?.(); }
}
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
}
