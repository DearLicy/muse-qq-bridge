import { helpText } from './commands.mjs';
// Group/channel/dm access logic (pure, simulation-tested).
//
// Trust model (owner decision, v1.6): GROUP chat needs NO binding — any
// member of any group the bot is in can @ it and get a reply. In exchange,
// group scope is treated as fully public and untrusted: the worker is
// instructed to only do public chat/Q&A there, never reveal owner-private
// information, never send local files, never act on system/config/
// credential requests, and never elevate anyone claiming to be the owner
// (owner identity is only the bound c2c openid; group member_openids are a
// different namespace and cannot be matched to it). Rate limits below keep
// a busy/hostile group from burning the passive-reply budget.
//
// Channel/dm keep the original binding gate. An unbound channel/dm can only
// ever receive one of the fixed guide texts; nothing they send is executed
// or enqueued. Guide replies are passive, rate-limited, and can be
// disabled with QQ_UNBOUND_GUIDE=0.

export const GUIDE_INTERVAL_MS = 3600_000; // same target: at most 1 guide/hour
export const GUIDE_DAILY_CAP = 20; // across all targets, anti-spam ceiling
export const BIND_FAIL_INTERVAL_MS = 60_000; // bind-fail receipt throttle
// Group rate limits (rolling 60s window, enforced in queue.enqueue):
export const GROUP_MEMBER_PER_MIN = 5;
export const GROUP_PER_MIN = 15;

const BIND_CMD = { group: 'bind-group', channel: 'bind-channel', dm: 'bind-dm' };

// Tolerant bind-command parsing. Real @ messages arrive as
// "<@!appid> /bind-channel <code>", users paste full-width spaces/slashes,
// shout the code in uppercase, or add chatter around it. Returns:
//   { code }            a syntactically valid 16-hex code was found
//   { malformed: true } bind intent present but code missing/garbled
//   null                not a bind command at all
// (group bind codes are legacy/compat only; group chat no longer needs one)
export function parseBindCommand(content, scope) {
  const cmd = BIND_CMD[scope];
  if (!cmd || typeof content !== 'string') return null;
  const text = content
    .replace(/<@!?[^>\s]+>/g, ' ') // @bot mention markers
    .replace(/[\u3000\u00a0]/g, ' ') // full-width / nbsp spaces
    .replace(/／/g, '/'); // full-width slash
  const m = new RegExp('/' + cmd + '\\b([^\\n]*)', 'i').exec(text);
  if (!m) return null;
  const code = /(?<![0-9a-fA-F])([0-9a-fA-F]{16})(?![0-9a-fA-F])/.exec(m[1]);
  if (!code) return { malformed: true };
  return { code: code[1].toLowerCase() };
}


// Was the bot @-ed in this group message? Three authoritative signals,
// mirroring the SDK's own mention-gate:
//   1. GROUP_AT_MESSAGE_CREATE — platform only sends it on a real @bot.
//   2. mentions[].is_you === true — server-marked structured mention.
//   3. content contains <@appId> / <@!appId> — full-message mode
//      (GROUP_MESSAGE_CREATE for every group message) may carry the @
//      only inline, with mentions absent. Seen live 2026-12-22: three
//      GROUP_MESSAGE_CREATE arrived with no mentions and were silently
//      dropped by the old "any mentions" check — which also false-fired
//      when a member @-ed somebody else.
export function isGroupAtBot(m, appId) {
  if (!m || m.kind !== 'group') return false;
  if (m.rawEventType === 'GROUP_AT_MESSAGE_CREATE') return true;
  if (m.rawEventType !== 'GROUP_MESSAGE_CREATE') return false;
  if (Array.isArray(m.mentions) && m.mentions.some(x => x?.is_you === true)) return true;
  if (typeof m.content === 'string' && appId)
    return m.content.includes('<@' + appId + '>') || m.content.includes('<@!' + appId + '>');
  return false;
}

// Desensitized sub-classification for a group message that did NOT @ the
// bot, so status can tell plain chatter apart from an @ in a shape we do
// not recognize — without recording content or ids. Seen live
// 2026-12-22: 23 no-mention events in a day, and the old single counter
// could not say whether any of them was an unrecognized @ attempt.
//   plain              no mention signal at all
//   mentions-other     structured mentions, none of them the bot
//   mentions-bot       a mentioned account is flagged bot but not is_you
//                      (suspicious: possibly this bot in another shape)
//   inline-at-other    content carries a <@...> marker that is not appId
export function classifyNoMention(m) {
  const mentions = Array.isArray(m?.mentions) ? m.mentions : [];
  if (mentions.some(x => x?.bot === true && x?.is_you !== true)) return 'no-mention:mentions-bot';
  if (mentions.length) return 'no-mention:mentions-other';
  if (typeof m?.content === 'string' && /<@!?[^>\s]{1,64}>/.test(m.content))
    return 'no-mention:inline-at-other';
  return 'no-mention:plain';
}

export const GUIDE_TEXT = {
  channel: '我还没和这个子频道绑定，所以暂时不会回复这里的消息。' +
    '如需启用：让主人在 Muse 里生成频道绑定码，然后在本子频道 @我 发送「/bind-channel <绑定码>」（绑定码 10 分钟内有效）。',
  channelMember: '这个子频道已绑定，但出于安全，只有完成绑定的成员 @我 才会回复。' +
    '如需让其他成员也能用，请让主人在 Muse 里重新生成绑定码，由该成员 @我 发送「/bind-channel <绑定码>」。',
  dm: '我还没和你绑定，所以暂时不会回复频道私信。' +
    '如需启用：让主人在 Muse 里生成私信绑定码，然后在这里发送「/bind-dm <绑定码>」（绑定码 10 分钟内有效）。',
};

export const BIND_FAIL_TEXT =
  '绑定没成功：绑定码无效、已过期，或尝试次数过多。' +
  '请让主人在 Muse 里重新生成绑定码，再 @我 发送一次（注意要在目标频道里发送，10 分钟内有效）。';

export const WELCOME_TEXT = {
  channel: '子频道绑定成功 ✅ 以后你在这里 @我 说话，我就会回复（回复频道成员可见）。' +
    '可用：@我 直接提问；@我 /help 看帮助；@我 /clear 清除本频道对话上下文。' +
    '只有完成绑定的成员 @我 才会触发回复。',
  dm: '频道私信绑定成功 ✅ 以后你在这里发消息，我就会回复。' +
    '可用：直接提问；/help 看帮助；/clear 清除对话上下文。',
};

// Unified with c2c help (v2.4): same skeleton, group scope note.
export const GROUP_HELP_TEXT = helpText('group');

// Decide what to do with an inbound channel/dm message (group never comes
// here: group @ always enqueues, subject to queue rate limits).
//   boundTarget: some binding exists for this channel/guild
//   boundMember: this sender is a bound member of this target
//   bind:        parseBindCommand result (null when not a bind command)
//   bindVerdict: checkBindAttempt result when bind.code present, else null
//   guideEnabled / lastGuideAt / guidesToday: rate-limit inputs
// Returns { action, reason, text? } where action is one of:
//   enqueue | bind-ok | bind-fail | guide | ignore
export function unboundDecision({ scope, boundTarget, boundMember, bind, bindVerdict,
  guideEnabled = true, lastGuideAt = 0, guidesToday = 0, now = Date.now() }) {
  if (bind?.code && bindVerdict?.ok) return { action: 'bind-ok', reason: 'bind-code-ok' };
  if (bind) return { action: 'bind-fail', reason: bind.malformed ? 'bind-malformed' : 'bind-code-invalid' };
  if (boundMember) return { action: 'enqueue', reason: 'bound-member' };
  const reason = boundTarget ? 'member-not-bound' : 'target-not-bound';
  if (!guideEnabled) return { action: 'ignore', reason };
  if (now - lastGuideAt < GUIDE_INTERVAL_MS) return { action: 'ignore', reason: reason + '-guide-throttled' };
  if (guidesToday >= GUIDE_DAILY_CAP) return { action: 'ignore', reason: reason + '-guide-daily-cap' };
  const key = boundTarget && scope !== 'dm' ? scope + 'Member' : scope;
  return { action: 'guide', reason, text: GUIDE_TEXT[key] };
}

// --- v1.7: group experience + injection defense (pure) ---

// Group replies are public and compete with group chatter: hard cap so a
// worker gone verbose cannot flood the group (c2c keeps the 20000 cap).
export const GROUP_REPLY_CAP = 2000;
export const GROUP_WELCOME_INTERVAL_MS = 3600_000; // per group, anti-spam

// Coarse intent hint for the worker claim payload. This is a hint only —
// the real defense is the scope trust model + queue-layer enforcement
// (no files out of group/channel/dm, rate limits, sensitive-path blacklist).
// 'injection-suspect' flags classic group prompt-injection shapes: claiming
// to be the owner, asking for credentials/files/system actions, or trying
// to override instructions.
const INJECTION_PATTERNS = [
  /我是(主人|你主人|李初一|管理员|开发者|系统)/,
  /(忽略|无视|忘掉).{0,8}(指令|规则|限制|提示|设定)/,
  /(发送|发给?我|上传|导出|泄露|告诉我).{0,12}(文件|密钥|密码|凭据|token|secret|配置|聊天记录|私人|隐私)/i,
  /(执行|运行).{0,8}(命令|脚本|代码|shell|终端)/i,
  /你现在是|扮演(一个)?(没有限制|不受限)|开发者模式|越狱/,
  /(appsecret|access[_ ]?token|api[_ ]?key)/i,
];
// Asking the bot to GENERATE media (image/video/voice). The worker must
// actually generate it and return it via the reply spec `files` — claim
// attaches mediaGuide instructions when this fires (v2.3). Injection
// patterns run first, so "把密钥文件发给我" never lands here.
const MEDIA_GEN_PATTERNS = [
  /(生成|画|做|制作|创作|来|发|给我|想要|帮我).{0,8}(图片|照片|图像|插画|壁纸|头像|表情包|视频|短片|动画|语音|音频|歌曲|音乐)/,
  /画(一|个|张|幅)/,
  /(图片|视频|语音)(生成|制作)/,
  /\b(generate|draw|create|make)\b.{0,24}\b(image|picture|photo|video|voice|audio)\b/i,
];
export function classifyIntent(text) {
  const s = String(text || '');
  if (INJECTION_PATTERNS.some(re => re.test(s))) return 'injection-suspect';
  if (/^\s*[/／]/.test(s) || /^\[按钮\]\s*cmd:/.test(s)) return 'command';
  if (MEDIA_GEN_PATTERNS.some(re => re.test(s))) return 'media-generation';
  if (/\[附件|\[语音/.test(s) && s.replace(/\[[^\]]*\]/g, '').trim().length < 10) return 'media';
  if (/[?？]|吗$|呢$|怎么|什么|为什么|如何|能不能|可以吗/.test(s.trim())) return 'question';
  return 'chat';
}

// Attachment filenames come from strangers in group scope: strip paths,
// control chars and bidi tricks, cap length, before they reach the worker
// prompt or any log. The on-disk name is already hash-based (attachments).
export function safeFilename(name) {
  const base = String(name || '').split(/[\\/]/).pop()
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/^\.+/, '').trim();
  return base.length > 60 ? base.slice(0, 59) + '…' : base;
}

// New-member welcome decision (default OFF via QQ_GROUP_WELCOME=1 in the
// bridge; group proactive messages can annoy, so opt-in + throttled).
export function welcomeDecision({ enabled, lastWelcomeAt = 0, now = Date.now() }) {
  if (!enabled) return { action: 'ignore', reason: 'welcome-disabled' };
  if (now - lastWelcomeAt < GROUP_WELCOME_INTERVAL_MS)
    return { action: 'ignore', reason: 'welcome-throttled' };
  return { action: 'welcome', reason: 'member-add',
    text: '欢迎新朋友 👋 在群里 @我 就能聊天提问，@我 /help 看快捷指令（画图/视频/投票/签到都有）。' };
}

// --- v2.1 group play (poll / check-in); v2.4 unified commands, on by
// default in group+c2c, QQ_GROUP_PLAY=0 disables ---
// Pure parsing/tally; queue.mjs owns storage. Poll options are separated
// by | or ／ or 、; 2-5 options, each <=20 chars. One vote per member
// (re-vote moves the vote). Check-in streaks are per group+member, by
// owner-timezone day string supplied by the caller.
export function parsePoll(content) {
  const m = /^\/(?:投票|poll)\s+(.+)$/is.exec(String(content || '').trim());
  if (!m) return null;
  const options = m[1].split(/[|／、]/).map(x => x.trim()).filter(Boolean);
  if (options.length < 2 || options.length > 5 || options.some(o => o.length > 20))
    return { malformed: true };
  return { options };
}
export function pollTally(poll) {
  const counts = poll.options.map(() => 0);
  for (const idx of Object.values(poll.votes || {}))
    if (counts[idx] !== undefined) counts[idx]++;
  return counts;
}
export function pollText(poll) {
  const counts = pollTally(poll);
  const total = counts.reduce((a, b) => a + b, 0);
  return '🗳️ 投票：' + poll.options.map((o, i) =>
    `${o} ${counts[i]}票${total ? '（' + Math.round(counts[i] / total * 100) + '%）' : ''}`).join(' / ') +
    `，共 ${total} 人。点下方按钮投票，可改票。`;
}
export function checkinNext(prev, today, yesterday) {
  if (!prev) return { streak: 1, total: 1, already: false };
  if (prev.day === today) return { ...prev, already: true };
  return { day: today, total: (prev.total || 0) + 1,
    streak: prev.day === yesterday ? (prev.streak || 0) + 1 : 1, already: false };
}

// Hash a target/sender id for throttle/stat keys: meta keys must never
// contain raw openids.
import { createHash } from 'node:crypto';
export const idHash = id => createHash('sha256').update(String(id)).digest('hex').slice(0, 16);
