// Pure QQ wire-format construction: given an outbox job, produce the exact
// HTTP request (or SDK special-case) the gateway will perform. Extracted
// from bridge.mjs so the full inbound->claim->reply->send chain can be
// simulation-tested without a live bot.
import { basename } from 'node:path';
import { mediaTypeFor, MEDIA_TYPE_CODE } from './attachments.mjs';

export function buildKeyboard(buttons) {
  if (!Array.isArray(buttons)) return undefined;
  const rows = buttons.slice(0, 5).map((row, ri) => ({
    buttons: (Array.isArray(row) ? row : [row]).filter(Boolean).slice(0, 5).map((b, bi) => ({
      id: `btn-${ri}-${bi}`,
      render_data: { label: String(b.label || '按钮').slice(0, 20), visited_label: String(b.visited || b.label || '已选').slice(0, 20), style: b.style ?? 1 },
      action: b.command
        ? { type: 2, permission: { type: 2 }, data: String(b.command).slice(0, 200), enter: b.enter !== false, reply: !!b.reply }
        : { type: 1, permission: { type: 2 }, data: String(b.data ?? b.label ?? '').slice(0, 200), click_limit: 1 },
    })),
  })).filter(r => r.buttons.length);
  return rows.length ? { content: { rows } } : undefined;
}

export function classifyError(e) {
  const http = e?.httpStatus, biz = Number(e?.bizCode ?? e?.code);
  const msg = String(e?.message || e || '');
  if (http === 429 || [40034100, 40054009, 11261, 11262].includes(biz) || /频率|限流|\brate[ -]?limit/i.test(msg)) return 'limited';
  if ([40034005, 40034128, 40054005].includes(biz) || /过期|expired|msg_seq/i.test(msg)) return 'expired-anchor';
  if ([400, 401, 403, 404, 410, 422].includes(http)) return 'rejected';
  return 'uncertain';
}

// What finish() should do with a send outcome. Pure + table-tested so every
// error category has an explicit disposition (retry / degrade / give up).
export function errorDisposition(outcome, job, t = Date.now()) {
  const backoff = Math.min(30_000, 5000 * 2 ** ((job.attempt || 1) - 1));
  if (outcome === 'sent') return 'sent';
  if (outcome === 'limited' && job.attempt < 3 && t + backoff < job.expires) return 'retry';
  if (outcome === 'expired-anchor' && job.scope === 'c2c' &&
      ['text', 'media'].includes(job.kind) && job.attempt < 3) return 'proactive-fallback';
  if (outcome === 'uncertain') return 'uncertain'; // never blindly resend
  return 'failed'; // rejected, exhausted limited/expired, typing failures
}

// Proactive-push templates: one-liners for common notifications. Variables
// are {{name}}; missing variables are an error, never silently blank.
export const PUSH_TEMPLATES = {
  remind: '⏰ 提醒：{{text}}',
  alert: '⚠️ {{level}}：{{text}}',
  daily: '📋 {{title}}\n{{text}}',
  done: '✅ {{text}}',
};
export function renderTemplate(name, vars = {}) {
  const tpl = PUSH_TEMPLATES[name];
  if (!tpl) throw Error('未知模板 ' + name + '（可用：' + Object.keys(PUSH_TEMPLATES).join('/') + '）');
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => {
    if (vars[k] === undefined || vars[k] === '') throw Error(`模板 ${name} 缺少变量 ${k}`);
    return String(vars[k]);
  });
}
// Optional seatbelt for destructive api passthrough: with QQ_API_CONFIRM=1,
// non-GET calls need an explicit --yes. Default off (owner CLI is trusted).
export function apiGuard(method, { yes = false, confirm = process.env.QQ_API_CONFIRM === '1' } = {}) {
  if (confirm && method !== 'GET' && !yes)
    return 'QQ_API_CONFIRM 已开启：写操作需加 --yes 确认';
  return null;
}

export const isGuildScope = scope => scope === 'channel' || scope === 'dm';
export function messagePath(job) {
  if (!['c2c', 'group', 'channel', 'dm'].includes(job.scope))
    throw Error('unknown-scope: ' + job.scope);
  return job.scope === 'group' ? '/v2/groups/' + encodeURIComponent(job.target) + '/messages'
    : job.scope === 'channel' ? '/channels/' + encodeURIComponent(job.target) + '/messages'
    : job.scope === 'dm' ? '/dms/' + encodeURIComponent(job.target) + '/messages'
    : '/v2/users/' + encodeURIComponent(job.target) + '/messages';
}

// Returns one of:
//  { method:'POST'|'DELETE', path, body, fallback? }  plain HTTP send;
//      fallback = plain-text plan to use if markdown is rejected
//  { special:'stream', target, anchor, text }
//  { special:'media', upload:{...}, path, body(fileInfo) }
//  { special:'recall-sdk', scope, target, messageId }
export function sendPlan(job) {
  const path = messagePath(job);
  const guild = isGuildScope(job.scope);
  const pl = job.payload;
  const anchor = pl.eventAnchor
    ? { event_id: pl.eventAnchor, msg_seq: job.seq }
    : job.anchor
      ? (guild ? { msg_id: job.anchor } : { msg_id: job.anchor, msg_seq: job.seq }) : {};
  const text = pl.mention && pl.text ? `<@${pl.mention}> ` + pl.text : pl.text;
  if (job.kind === 'typing')
    return { method: 'POST', path, body: { msg_type: 6, input_notify: { input_type: 1, input_second: pl.seconds || 60 }, ...anchor } };
  if (job.kind === 'recall')
    return guild
      ? { method: 'DELETE', path: path + '/' + encodeURIComponent(pl.messageId) }
      : { special: 'recall-sdk', scope: job.scope, target: job.target, messageId: pl.messageId };
  if (guild) {
    if (job.kind === 'ark') return { method: 'POST', path, body: { ark: pl.ark, ...anchor } };
    if (job.kind === 'embed') return { method: 'POST', path, body: { embed: pl.embed, ...anchor } };
    if (job.kind === 'media')
      return { method: 'POST', path, body: { content: (pl.caption ? pl.caption + '\n' : '') + '[文件] ' + String(pl.path || '').split('/').pop(), ...anchor } };
    if (pl.markdown !== false)
      return { method: 'POST', path, body: { markdown: { content: text }, ...anchor },
        fallback: { method: 'POST', path, body: { content: text, ...anchor } } };
    return { method: 'POST', path, body: { content: text, ...anchor } };
  }
  if (job.kind === 'ark') return { method: 'POST', path, body: { msg_type: 8, ark: pl.ark, ...anchor } };
  if (job.kind === 'stream')
    return { special: 'stream', target: job.target, anchor: job.anchor || undefined, text: pl.text };
  if (job.kind === 'media') {
    const type = mediaTypeFor(pl.path, pl.type);
    return { special: 'media', path,
      upload: { scope: job.scope, targetId: job.target, fileType: MEDIA_TYPE_CODE[type],
        localPath: pl.path, fileName: basename(pl.path) },
      body: fileInfo => ({ msg_type: 7, media: { file_info: fileInfo }, ...anchor,
        ...(pl.caption ? { content: pl.caption } : {}), ...(pl.wakeup ? { is_wakeup: true } : {}) }) };
  }
  const keyboard = buildKeyboard(pl.buttons);
  const suggest = job.scope === 'c2c' && Array.isArray(pl.suggest)
    ? pl.suggest.slice(0, 3).map(x => String(x?.text ?? x ?? '').slice(0, 20)).filter(t => t && t !== 'null').map(t => ({ text: t })) : [];
  const base = { ...anchor, ...(keyboard ? { keyboard } : {}), ...(pl.wakeup ? { is_wakeup: true } : {}),
    ...(suggest.length ? { suggest_prompt: suggest } : {}) };
  if (pl.markdownTemplate) {
    const mt = pl.markdownTemplate;
    const body = { msg_type: 2, markdown: { custom_template_id: String(mt.id),
      params: mt.params.map(x => ({ key: x.key, values: x.values.map(String) })) }, ...base };
    // Plain-text fallback only when we have fallback text to send.
    return text
      ? { method: 'POST', path, body, fallback: { method: 'POST', path, body: { msg_type: 0, content: text, ...base } } }
      : { method: 'POST', path, body };
  }
  if (pl.markdown) {
    const { suggest_prompt, ...rest } = base;
    const fb = { msg_type: 0, content: text, ...rest,
      ...(job.anchor && !pl.eventAnchor ? { msg_seq: job.seq + 10 } : {}) };
    if (pl.quote) fb.message_reference = { message_id: pl.quote };
    return { method: 'POST', path, body: { msg_type: 2, markdown: { content: text }, ...base },
      fallback: { method: 'POST', path, body: fb } };
  }
  const body = { msg_type: 0, content: text, ...base };
  if (pl.quote) body.message_reference = { message_id: pl.quote };
  return { method: 'POST', path, body };
}

// Weekly ops report (manual command; never auto-sent). Pure formatter over
// daily_stats + latency + quota so it is unit-testable without a live queue.
export function formatWeekly({ daily = {}, latency = null, quotaRemaining = null, pushToday = 0 } = {}) {
  const days = Object.keys(daily).sort();
  const sum = {};
  for (const d of days) for (const [k, v] of Object.entries(daily[d])) sum[k] = (sum[k] || 0) + v;
  const lines = ['📋 QQ 桥周报（近 ' + Math.max(days.length, 1) + ' 天）'];
  if (!days.length) lines.push('暂无按日统计（v1.8 起积累，明天再看就有数了）。');
  for (const scope of ['c2c', 'group', 'channel', 'dm']) {
    const inbound = sum[scope + ':inbound'] || 0, sent = sum[scope + ':sent'] || 0,
      failed = sum[scope + ':failed'] || 0;
    if (inbound || sent || failed)
      lines.push(`- ${scope}：入站 ${inbound}，已发 ${sent}${failed ? '，失败 ' + failed : ''}`);
  }
  if (latency) lines.push(`- 回复延迟：平均 ${(latency.avgMs / 1000).toFixed(1)}s（${latency.replies} 次）`);
  if (quotaRemaining !== null) lines.push(`- 今日主动推送：已用 ${pushToday}，配额余 ${quotaRemaining}`);
  const busiest = days.map(d => [d, Object.entries(daily[d])
    .filter(([k]) => k.endsWith(':inbound')).reduce((n, [, v]) => n + v, 0)])
    .sort((a, b) => b[1] - a[1])[0];
  if (busiest && busiest[1]) lines.push(`- 最忙一天：${busiest[0]}（入站 ${busiest[1]}）`);
  return lines.join('\n');
}

// Single redaction rule for ids embedded in paths/URLs inside error strings
// and logs. Never log raw openids/group ids.
export const redactIds = s => String(s ?? '')
  .replace(/\/(users|groups|channels|dms|guilds)\/[^/\s\]]+/g, '/$1/<id>');
