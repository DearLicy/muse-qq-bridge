// Unified conversation commands + quick-menu entries (v2.4).
//
// One command set for c2c (owner private chat) and group chat: same names,
// same semantics, same help skeleton. Scope differences live only in the
// execution layer (queue.enqueue): owner-only abilities (reminders,
// proactive push) degrade with an explicit explanation in public scopes
// instead of not existing, and group play (poll/check-in) works in c2c
// too. Unifying names never unifies privilege — group scope stays public
// + untrusted, rate-limited, generated-media-only.
//
// Entry design borrows the shape of Grok bot / Dot style assistants
// (one-tap generation, quick actions, mode shortcuts) matched to what
// Muse can actually do here: generate image/video/voice, remind, answer,
// poll, check in. No command promises a capability the bridge lacks.
//
// Platform shapes (evidence: existing code + official API surface):
// - Custom menu (/v2/menu) is c2c-only. Command panels (/v2/panels)
//   support c2c AND group scopes (official menu-panel docs), so both
//   scopes get a real panel; the button card is the in-message extra.
// - suggest_prompt is c2c-only (wire.mjs drops it elsewhere).
// - Inline keyboard buttons work in c2c AND group (interaction events);
//   channel/dm have no keyboard. So the group equivalent of the menu is
//   a quick-button card attached to /help and usage replies, and every
//   button carries `cmd:/<name>` data that re-enters the exact same
//   command dispatch as typed text.

export const COMMANDS = [
  { name: 'help', aliases: ['帮助', '菜单', 'menu', 'commands'], usage: '/help',
    desc: '查看帮助与快捷菜单', short: '帮助与快捷菜单', menu: '❓ 帮助' },
  { name: '画图', aliases: ['image', 'draw', '生成图片', '图片'], usage: '/画图 <描述>',
    desc: '生成一张图片并直接发到当前会话', short: '生成图片', menu: '🎨 画图', arg: '描述' },
  { name: '视频', aliases: ['video', '生成视频'], usage: '/视频 <描述>',
    desc: '生成一段视频并直接发到当前会话', short: '生成视频', menu: '🎬 视频', arg: '描述' },
  { name: '语音', aliases: ['voice', 'audio'], usage: '/语音 <要说的话>',
    desc: '生成一段语音并直接发到当前会话', short: '生成语音', menu: '🎙️ 语音', arg: '要说的话' },
  { name: '提醒', aliases: ['remind', 'reminder'], usage: '/提醒 <分钟> <内容>',
    desc: '到时私聊提醒（群里会提示改到私聊设置）', short: '到时私聊提醒', menu: '⏰ 提醒', arg: '分钟 内容' },
  { name: '投票', aliases: ['poll'], usage: '/投票 选项一|选项二',
    desc: '发起投票，点按钮计票，可改票', short: '按钮投票计票', menu: '🗳️ 投票', arg: '选项一|选项二' },
  { name: '签到', aliases: ['checkin', 'check-in'], usage: '/签到',
    desc: '每日签到，看连签天数', short: '每日签到连签', menu: '✅ 签到' },
  { name: 'status', aliases: ['状态', 'ping'], usage: '/status',
    desc: '查看我是否在线（私聊含队列详情）', short: '查看在线状态', menu: '📡 状态' },
  { name: 'clear', aliases: ['清除', '清空', 'reset'], usage: '/clear',
    desc: '清除本会话的对话上下文', short: '清除对话上下文', menu: '🧹 清除上下文' },
  { name: 'cancel', aliases: ['取消', 'stop'], usage: '/cancel',
    desc: '取消自己最近一批未发送的任务', short: '取消最近任务', menu: '⏹️ 取消任务' },
  { name: 'bind-status', aliases: ['绑定状态'], usage: '/bind-status',
    desc: '查看本会话的绑定状态', short: '查看绑定状态' },
];

const BY_NAME = new Map();
for (const c of COMMANDS) {
  BY_NAME.set(c.name.toLowerCase(), c);
  for (const a of c.aliases) BY_NAME.set(a.toLowerCase(), c);
}

// Tolerant command parsing, identical in every scope: full-width slash
// and spaces, leading @bot markers, upper/lower case, and button
// callbacks (`[按钮] cmd:/画图`) all land on the same command.
// Returns { command, args } | { unknown: name } | null (not a command).
export function parseCommand(content) {
  if (typeof content !== 'string') return null;
  let text = content
    .replace(/[\u3000\u00a0]/g, ' ')
    .replace(/／/g, '/')
    .trim();
  const btn = /^\[按钮\]\s*cmd:(\/\S.*)$/s.exec(text);
  if (btn) text = btn[1].trim();
  text = text.replace(/^(\s*<@!?[^>\s]+>)+\s*/, '').trim();
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) {
    // Panel clicks fill the bare name (platform strips the slash in
    // storage, seen live): '画图' / '画图 一只猫' must land on the same
    // command. Bare forms only for exact names / arg-taking commands,
    // so ordinary sentences are never hijacked.
    const bare = /^([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
    const c = bare && BY_NAME.get(bare[1].toLowerCase());
    if (c && (!bare[2] || c.arg)) return { command: c, args: (bare[2] || '').trim() };
    return null;
  }
  const command = BY_NAME.get(m[1].toLowerCase());
  if (!command) return { unknown: m[1] };
  return { command, args: (m[2] || '').trim() };
}

// Same help skeleton in every scope; only the closing scope note differs.
export function helpText(scope) {
  const at = scope === 'group' || scope === 'channel' ? '@我 ' : '';
  const lines = [
    scope === 'c2c'
      ? '我是 Muse 🌸 直接发文字、图片、语音或文件给我就行，长回复会自动分片。'
      : '我是 Muse 🌸 ' + at + '就能聊天、提问，也可以发图片或语音给我。',
    '快捷指令（私聊和群聊同一套）：',
    ...COMMANDS.filter(c => c.menu).map(c => `· ${at}${c.usage} — ${c.desc}`),
  ];
  if (scope === 'group')
    lines.push('群聊是公开场合：我只聊公开话题，不处理私人信息和任意本地文件（生成的图片/视频除外）；提醒这类私人功能请到私聊里用。回复太快刷屏时我会限流，稍等一下再 @我。');
  else if (scope === 'channel' || scope === 'dm')
    lines.push('本会话发不了本地图片/视频，也没有按钮菜单；生成媒体请到主人单聊或群里 @我。');
  else
    lines.push('也可以点下方按钮，或用底部菜单/指令面板一键触发。');
  return lines.join('\n');
}

// Quick-action button card: the group equivalent of the c2c menu/panel,
// and attached to c2c help/usage replies too so both scopes see the same
// entries in the same order. Callback data re-enters command dispatch.
export function quickButtons() {
  const btn = name => {
    const c = COMMANDS.find(x => x.name === name);
    return { label: c.menu, data: 'cmd:/' + c.name };
  };
  return [
    [btn('画图'), btn('视频'), btn('语音')],
    [btn('提醒'), btn('投票'), btn('签到')],
    [btn('help'), btn('status'), btn('clear')],
  ];
}

// c2c custom menu (/v2/menu): tapping sends the command as a message,
// which lands in the same dispatch as typing it.
export function menuItems() {
  // Platform: menu item name max 10 width units (CJK counts 2) — no emoji.
  return ['画图', '视频', '提醒', 'help', 'status', 'cancel'].map(name => {
    const c = COMMANDS.find(x => x.name === name);
    return { name: c.menu.replace(/^[^\p{L}\p{N}]+/u, ''), type: 'send_message',
      send_message: '/' + c.name };
  });
}

// c2c command panel (/v2/panels): same entries, panel shape.
export function panelItems() {
  return COMMANDS.filter(c => c.menu).map(c => ({
    // Platform: desc max 30 width units (CJK counts 2) — use short text.
    name: '/' + c.name, desc: c.short, type: 'command',
  }));
}

// c2c suggest_prompt chips (platform: c2c only, max 3 x 20 chars).
export function suggestItems() {
  return ['/画图 一只戴墨镜的猫', '/提醒 10 喝水', '/help'];
}

// Usage reply when a command that needs arguments arrives bare (menu tap
// or typed without args): same text + example buttons in both scopes.
export function usageText(command, scope) {
  const at = scope === 'group' || scope === 'channel' ? '@我 ' : '';
  const example = {
    '画图': '/画图 一只戴墨镜的猫，坐在窗台上',
    '视频': '/视频 海浪拍打礁石，慢动作',
    '语音': '/语音 你好呀，今天也要加油',
    '提醒': '/提醒 10 喝水（10 分钟后私聊提醒你）',
    '投票': '/投票 猫|狗|鸟（2-5 个选项，| 分隔）',
  }[command.name];
  return `用法：${at}${command.usage} — ${command.desc}` +
    (example ? `\n例如：${at}${example}` : '');
}

// /提醒 argument parsing: "<分钟> <内容>", minutes 1..8640 (6 days, the
// outbox retention bound). Returns { minutes, text } | null.
export function parseRemind(args) {
  const m = /^(\d{1,5})\s*(?:分钟|分|min)?\s+([\s\S]+)$/i.exec(String(args || '').trim());
  if (!m) return null;
  const minutes = Number(m[1]);
  const text = m[2].trim();
  if (!minutes || minutes > 6 * 24 * 60 || !text) return null;
  return { minutes, text: text.slice(0, 500) };
}
