// Opt-in only. Never quit, relaunch or attach to an existing desktop.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'node:net';
import { relay } from './relay.mjs';
import { directory, endpoint, home, native } from './endpoint.mjs';

const app = '/Applications/ChatGPT.app/Contents';
const binary = app + '/Resources/codex-cli/bin/codex';

if (process.platform !== 'darwin' || !existsSync(binary)) throw Error('需要 Mac 版 ChatGPT');
if (execFileSync('/bin/ps', ['-ax', '-o', 'comm='], { encoding: 'utf8' }).split('\n')
    .some(p => /\/(ChatGPT|Codex)\.app\/Contents\/MacOS\/(ChatGPT|Codex)$/.test(p.trim()))) {
  throw Error('桌面已运行。未更改现有实例，请在正常退出桌面后再启用共享。');
}
mkdirSync(directory, { recursive: true, mode: 0o700 });
const dir = lstatSync(directory);
if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
    Buffer.byteLength(endpoint) >= 104) {
  throw Error('共享目录权限、路径长度或套接字状态异常，已取消启动。');
}
// A force-quit may leave a socket inode. Never unlink a live listener or
// an unexpected file, even if a different instance started during the probe.
for (const path of [native, endpoint]) {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (!old) continue;
  if ((!old.isSocket() && !(path === native && old.isSymbolicLink())) || old.uid !== process.getuid()) throw Error('共享路径已被其他文件占用');
  const stale = await new Promise(resolve => {
    const probe = createConnection(path);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', error => resolve(['ECONNREFUSED', 'ENOENT'].includes(error.code)));
  });
  if (!stale || lstatSync(path).ino !== old.ino) throw Error('已有共享实例，取消启动');
  unlinkSync(path);
}
const env = { ...process.env, CODEX_HOME: home };
delete env.CODEX_APP_SERVER_FORCE_CLI;
delete env.CODEX_APP_SERVER_USE_LOCAL_DAEMON;
delete env.CODEX_APP_SERVER_WS_URL;
const child = spawn(binary, ['app-server', '--listen', 'unix://' + native], { env, stdio: 'ignore' });
let bridge, desktop, closing = false;
const stop = () => { if (desktop?.exitCode === null) desktop.kill(); else child.kill(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
try {
  for (let i = 0; i < 100 && !existsSync(native) && child.exitCode === null; i++) await delay(100);
  if (!existsSync(native) || child.exitCode !== null) throw Error('共享服务启动失败');
  bridge = await relay(native, endpoint);
  desktop = spawn(app + '/MacOS/ChatGPT', [], {
    env: { ...env, CODEX_APP_SERVER_WS_URL: bridge.url }, stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    desktop.once('exit', resolve);
    desktop.once('error', reject);
    child.once('exit', () => {
      if (closing) return;
      bridge.close();
      console.error('共享服务已断开。请正常退出桌面，重新打开以恢复普通模式。');
    });
  });
} finally {
  closing = true;
  bridge?.close();
  if (child.exitCode === null && !child.signalCode) child.kill();
}
