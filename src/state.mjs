import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, fsyncSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

export function createStore(dir = process.env.DOT_QQ_HOME || join(homedir(), '.muse-qq-bridge')) {
  dir = resolve(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const d = lstatSync(dir);
  if (!d.isDirectory() || (process.platform !== 'win32' && ((d.mode & 0o077) || d.uid !== process.getuid()))) throw new Error('状态目录须为本人所有的私有目录（chmod 700），不能是链接。');
  const path = name => {
    if (!/^[a-z][a-z-]*$/.test(name)) throw new Error('无效状态名');
    return join(dir, name + '.json');
  };
  const get = name => {
    const p = path(name);
    if (!existsSync(p)) return null;
    const s = lstatSync(p);
    if (!s.isFile() || (process.platform !== 'win32' && ((s.mode & 0o077) || s.uid !== process.getuid()))) throw new Error('状态文件权限不安全。');
    return JSON.parse(readFileSync(p, 'utf8'));
  };
  const put = (name, value) => {
    const p = path(name), tmp = p + '.' + randomUUID();
    try {
      const fd = openSync(tmp,'wx',0o600);
      try { writeFileSync(fd, JSON.stringify(value) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp,p);
    } finally { if (existsSync(tmp)) unlinkSync(tmp); }
  };
  const del = name => { const p=path(name); if (existsSync(p)) unlinkSync(p); };
  const lock = () => {
    const p = join(dir, 'gateway.lock');
    let fd;
    try { fd = openSync(p, 'wx', 0o600); }
    catch (e) { if (e.code !== 'EEXIST') throw e; throw new Error('已有实例或残留锁。确认没有进程后再移除 gateway.lock。'); }
    const token = process.pid + ':' + randomUUID();
    try { writeFileSync(fd, token); } finally { closeSync(fd); }
    // Only remove the lock if it is still ours: a stale-lock cleanup may
    // have replaced it with a new instance's lock, which must survive.
    return () => {
      try { if (readFileSync(p, 'utf8') === token) unlinkSync(p); } catch { /* already gone */ }
    };
  };
  return {get,put,del,lock};
}
export function validateCredentials(x) {
  if (!/^[0-9]{4,32}$/.test(x?.appId ?? '') || !/^[!-~]{8,256}$/.test(x?.appSecret ?? '')) throw new Error('AppID 或 AppSecret 格式不正确。');
  return {appId:x.appId,appSecret:x.appSecret};
}
