// Outbound media layer (v2.3): generated-image/video delivery end to end.
//
// Root cause this fixes: the bridge could always send rich media via the
// reply spec `files`, but nothing made it happen in practice — the worker
// prompt never told the worker to put generated media in `files`, generated
// images are usually webp (QQ rich media rejects it), group/channel/dm
// replies had `files` stripped wholesale at the queue layer, and a worker
// that pasted a sandbox:// marker into the text got that marker delivered
// verbatim. This module owns: which directories count as "generated media"
// (the only local files allowed out of public scopes), format/size checks
// with human-readable errors, conversion to QQ-acceptable formats
// (webp->png, non-mp4->mp4 h264, ogg/m4a->mp3, oversize compression), and
// extraction of sandbox:// / markdown / local-path media markers from reply
// text as a safety net that does not depend on worker discipline.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, sep } from 'node:path';

// Files a QQ-triggered worker must never be able to send out, even if the
// inbound message prompt-injects it. Owner-invoked CLI push-file is exempt
// from the scope rules but not from format checks.
const SENSITIVE_PATH = /(^|\/)(\.ssh|\.gnupg|\.aws|\.config|\.muse-qq-bridge)(\/|$)|(^|\/)\.env(\.|$)|(^|\/)(credentials?|secrets?|id_rsa|id_ed25519|id_ecdsa)(\.|\/|$)|\.(pem|key|p12|pfx)$|(^|\/)(MEMORY|USER|IDENTITY)\.md$/i;
export const isSensitivePath = path => {
  if (typeof path !== 'string' || !path.startsWith('/')) return true;
  if (SENSITIVE_PATH.test(path)) return true;
  // Symlinks must not launder a sensitive target into an innocent name.
  try { return SENSITIVE_PATH.test(realpathSync(path)); } catch { return false; }
};

export const workspaceRoot = () => process.env.QQ_WORKSPACE || join(homedir(), 'workspace');
// Directories whose image/video contents may leave via public scopes
// (group). These are where the media tools drop generated output; the
// worker is told to copy generated media into qq-media/ before replying.
// QQ_MEDIA_DIRS (colon-separated) overrides for other deployments/tests.
export function generatedMediaDirs() {
  if (process.env.QQ_MEDIA_DIRS)
    return process.env.QQ_MEDIA_DIRS.split(':').filter(Boolean);
  const ws = workspaceRoot();
  return [join(ws, 'qq-media'), join(ws, 'avatars'),
    join(ws, 'proactivity'), join(ws, 'your_files')];
}
export const generatedMediaDir = () => generatedMediaDirs()[0];

// Realpath containment: a symlink inside an allowed dir pointing outside
// (e.g. at ~/.ssh) must not pass. Missing dirs simply never match.
function realInside(path, dirs) {
  let real;
  try { real = realpathSync(path); } catch { return false; }
  return dirs.some(d => {
    try {
      const rd = realpathSync(d);
      return real === rd || real.startsWith(rd + sep);
    } catch { return false; }
  });
}
export const isGeneratedMediaPath = path =>
  typeof path === 'string' && path.startsWith('/') &&
  !isSensitivePath(path) && realInside(path, generatedMediaDirs());
export const isWorkspacePath = path =>
  typeof path === 'string' && path.startsWith('/') &&
  !isSensitivePath(path) && realInside(path, [workspaceRoot()]);

const EXT_KIND = {
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image',
  '.webp': 'image', '.bmp': 'image', '.tiff': 'image', '.tif': 'image',
  '.heic': 'image', '.heif': 'image', '.avif': 'image',
  '.mp4': 'video', '.mov': 'video', '.webm': 'video', '.mkv': 'video',
  '.avi': 'video', '.m4v': 'video',
  '.mp3': 'voice', '.wav': 'voice', '.silk': 'voice', '.ogg': 'voice',
  '.m4a': 'voice', '.flac': 'voice', '.aac': 'voice', '.amr': 'voice',
};
export const kindForPath = path => EXT_KIND[extname(String(path || '')).toLowerCase()] || 'file';
export const isMediaPath = path => kindForPath(path) !== 'file';

// QQ rich-media ceilings we enforce (conservative vs platform): oversize
// image/video/voice is compressed rather than rejected; a plain file over
// the cap cannot be shrunk, so it errors with a human explanation.
export const MEDIA_LIMITS = {
  image: 20 * 1024 * 1024, video: 100 * 1024 * 1024,
  voice: 20 * 1024 * 1024, file: 100 * 1024 * 1024,
};
export const GROUP_MEDIA_LIMITS = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024 };
const QQ_OK_EXT = {
  image: new Set(['.png', '.jpg', '.jpeg', '.gif']),
  video: new Set(['.mp4']),
  voice: new Set(['.mp3', '.wav', '.silk']),
};

// Validate one outbound file for a scope. Returns { ok, kind, size,
// needsConvert, error?, warning? } — error/warning strings are
// `code: 人话说明` so the worker (and owner) can act on them.
export function checkMediaFile(path, { scope = 'c2c', declared = '' } = {}) {
  const fail = error => ({ ok: false, kind: kindForPath(path), error });
  if (typeof path !== 'string' || !path.startsWith('/'))
    return fail('invalid-path: files[].path 必须是绝对路径');
  if (isSensitivePath(path))
    return fail('sensitive-path: files 路径不合法或属敏感文件');
  if (scope === 'channel' || scope === 'dm')
    return fail('files-unsupported-scope: 频道/频道私信平台不支持发送本地图片/视频（SDK 无 multipart 上传），请只回文字并说明可到单聊或群里生成');
  const kind = kindForPath(path);
  if (declared && declared !== kind)
    return fail(`format-mismatch: 声明 type=${declared} 但文件扩展名是 ${extname(path) || '(无)'}（${kind}），请改 type 或换文件`);
  if (scope === 'group') {
    if (kind !== 'image' && kind !== 'video')
      return fail('files-not-allowed: 群里只能发送生成的图片/视频，不能发任意本地文件');
    if (!isGeneratedMediaPath(path))
      return fail(`files-not-allowed: 群里只能发生成媒体目录（${generatedMediaDirs().join('、')}）内的图片/视频，请先把生成文件复制到 ${generatedMediaDir()} 再发`);
  }
  let st;
  try { st = statSync(path); } catch {
    return fail(`file-not-found: 文件不存在：${path}（生成后请确认本地路径再填 files）`);
  }
  if (!st.isFile() || st.size === 0)
    return fail(`file-empty: 文件为空或不是普通文件：${path}`);
  const limit = (scope === 'group' && GROUP_MEDIA_LIMITS[kind]) || MEDIA_LIMITS[kind];
  const ext = extname(path).toLowerCase();
  const needsConvert = kind !== 'file' && (!QQ_OK_EXT[kind].has(ext) || st.size > limit);
  if (kind === 'file' && st.size > limit)
    return fail(`file-too-large: 文件 ${(st.size / 1048576).toFixed(1)}MB 超过 ${limit / 1048576}MB 上限，无法压缩，请拆分或减小后重发`);
  const warning = needsConvert
    ? (st.size > limit
      ? `media-compress: ${kind} ${(st.size / 1048576).toFixed(1)}MB 超过 ${limit / 1048576}MB，将自动压缩后发送`
      : `media-convert: ${ext} 格式 QQ 不收，将自动转为 ${kind === 'image' ? 'png' : kind === 'video' ? 'mp4' : 'mp3'} 后发送`)
    : null;
  return { ok: true, kind, size: st.size, needsConvert, warning };
}

function run(cmd, args, timeout) {
  execFileSync(cmd, args, { timeout, stdio: ['ignore', 'ignore', 'pipe'] });
}
// Convert (or compress) to a QQ-acceptable file in cacheDir. Cached by
// source identity so a retried reply does not reconvert. Throws
// `media-convert-failed: ...` — never silently drops the attachment.
export function prepareMediaFile(path, { scope = 'c2c', declared = '', cacheDir } = {}) {
  const check = checkMediaFile(path, { scope, declared });
  if (!check.ok) throw Error(check.error);
  if (!check.needsConvert) return { path, type: check.kind, converted: false };
  if (!cacheDir) throw Error('media-convert-failed: 未配置媒体缓存目录');
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const st = statSync(path);
  const targetExt = check.kind === 'image' ? '.png' : check.kind === 'video' ? '.mp4' : '.mp3';
  const key = createHash('sha256')
    .update([realpathSync(path), st.size, st.mtimeMs, scope, targetExt].join('|'))
    .digest('hex').slice(0, 24);
  const out = join(cacheDir, key + targetExt);
  if (existsSync(out) && statSync(out).size > 0)
    return { path: out, type: check.kind, converted: true, cached: true };
  const tmp = out + '.tmp' + targetExt;
  const limit = (scope === 'group' && GROUP_MEDIA_LIMITS[check.kind]) || MEDIA_LIMITS[check.kind];
  try {
    if (check.kind === 'image') {
      // Oversize stills become scaled JPEG (far smaller than PNG); plain
      // format conversion (webp/bmp/...) keeps PNG fidelity.
      const oversize = check.size > limit;
      const dest = oversize ? tmp.replace(/\.png$/, '.jpg') : tmp;
      try {
        run('ffmpeg', ['-y', '-v', 'error', '-i', path,
          ...(oversize ? ['-vf', "scale='min(2560,iw)':-2", '-q:v', '3'] : []), dest], 60_000);
      } catch {
        // PIL fallback for stills when ffmpeg is unavailable.
        run('python3', ['-c',
          'import sys;from PIL import Image;im=Image.open(sys.argv[1]).convert("RGB");' +
          'im.thumbnail((2560,2560));im.save(sys.argv[2])', path, dest], 60_000);
      }
      renameSync(dest, oversize ? out.replace(/\.png$/, '.jpg') : out);
      return { path: oversize ? out.replace(/\.png$/, '.jpg') : out, type: 'image', converted: true };
    }
    if (check.kind === 'video') {
      run('ffmpeg', ['-y', '-v', 'error', '-i', path,
        '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', check.size > limit ? '28' : '23', '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart', tmp], 300_000);
    } else { // voice
      run('ffmpeg', ['-y', '-v', 'error', '-i', path, '-c:a', 'libmp3lame', '-b:a', '128k', tmp], 120_000);
    }
    renameSync(tmp, out);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw Error(`media-convert-failed: ${path} 转 ${targetExt.slice(1)} 失败（${String(e.message || e).slice(0, 120)}），请换一个文件或先手动转好再发`);
  }
  const done = statSync(out);
  if (done.size > limit)
    throw Error(`file-too-large: 压缩后仍有 ${(done.size / 1048576).toFixed(1)}MB，超过 ${limit / 1048576}MB 上限，请缩短/减小后重发`);
  return { path: out, type: check.kind, converted: true };
}

// Safety net: pull media markers out of reply text into attachments.
// Workers habitually paste `![图](sandbox://workspace/...)` or a bare
// sandbox:// / local path; in QQ that renders as dead text. Extracted
// files obey the same scope rules as explicit `files`; rejected markers
// are still removed from the text (never leak a local path into a group)
// and reported so the queue can count/explain them.
export function extractMediaMarkers(text, { scope = 'c2c' } = {}) {
  const files = [], rejected = [], seen = new Set();
  let out = String(text || '');
  const consider = (marker, rawPath) => {
    let p = rawPath;
    try { p = decodeURIComponent(rawPath); } catch { /* keep raw */ }
    if (!isMediaPath(p)) return marker; // not media: leave text untouched
    const reject = reason => { rejected.push({ path: p, reason }); return ''; };
    if (isSensitivePath(p)) return reject('sensitive-path');
    if (scope === 'channel' || scope === 'dm') return reject('files-unsupported-scope');
    if (scope === 'group') {
      if (!['image', 'video'].includes(kindForPath(p))) return reject('files-not-allowed');
      if (!isGeneratedMediaPath(p)) return reject('files-not-allowed');
    } else if (!isWorkspacePath(p)) {
      return reject('outside-workspace');
    }
    if (!existsSync(p)) return reject('file-not-found');
    if (!seen.has(p)) { seen.add(p); files.push({ path: p }); }
    return '';
  };
  const sandboxToPath = u => join(workspaceRoot(), u.replace(/^sandbox:\/\/workspace\/?/, ''));
  // Markdown image/link with sandbox or absolute target.
  out = out.replace(/!?\[[^\]]*\]\(((?:sandbox:\/\/workspace\/|\/)[^)\s]+)\)/g,
    (m, target) => consider(m, target.startsWith('sandbox://') ? sandboxToPath(target) : target));
  // Bare sandbox://workspace/... marker.
  out = out.replace(/sandbox:\/\/workspace\/[^\s)）\]，。；、]+/g,
    m => consider(m, sandboxToPath(m.replace(/[。．.]+$/, ''))));
  // Bare absolute workspace path ending in a media extension.
  const ws = workspaceRoot().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  out = out.replace(new RegExp(ws + '/[^\\s)）\\]，。；、]+\\.(?:png|jpe?g|gif|webp|bmp|mp4|mov|webm|mkv|mp3|wav|ogg|m4a|silk)', 'gi'),
    m => consider(m, m));
  // Tidy whitespace left behind by removed markers.
  out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: out, files, rejected };
}
