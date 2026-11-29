import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { StringDecoder } from 'node:string_decoder';

const require = createRequire(import.meta.url);
const windows = process.platform === 'win32';
const idleLimit = 30 * 60_000;
const ttlAfterExit = 5 * 60_000;
const shellEnv = /^(HOME|USER|USERNAME|USERPROFILE|LOGNAME|SHELL|PATH|PATHEXT|PWD|TERM|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+|COLORTERM|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PSMODULEPATH|XDG_[A-Z_]+)$/i;

function spawnShell(mode, cwd, size, write, finish) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => shellEnv.test(key)));
  if (mode === 'pty') {
    let pty;
    try { pty = require('node-pty'); } catch { return null; }
    const file = windows ? 'powershell.exe' : (env.SHELL || '/bin/sh');
    const args = windows ? ['-NoLogo'] : ['-i'];
    const child = pty.spawn(file, args, { ...size, cwd, name: 'xterm-256color', env });
    child.onData(write);
    child.onExit(({ exitCode }) => finish(exitCode));
    return { shell: windows ? 'powershell' : file, write: data => child.write(data),
      resize: ({ cols, rows }) => child.resize(cols, rows), close: () => child.kill() };
  }
  const file = windows ? 'cmd.exe' : (env.SHELL || '/bin/sh');
  const child = spawn(file, windows ? ['/Q'] : ['-i'], { cwd, env, windowsHide: true });
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    stream.on('data', bytes => write(decoder.write(bytes)));
    stream.once('end', () => write(decoder.end()));
  }
  child.stdin.on('error', () => {});
  child.on('close', code => finish(code));
  child.on('error', () => finish(null));
  if (windows) child.stdin.write('chcp 65001>nul\r\nprompt $P$G \r\n');
  return { shell: windows ? 'cmd' : file, write: data => child.stdin.write(data), close: () => child.kill() };
}

export function terminalSessions(cwd, fail) {
  const sessions = new Map();
  const summary = ({ id, mode, shell, createdAt, alive, exitCode }) =>
    ({ terminalId: id, mode, shell, cwd, createdAt, alive, exitCode });

  function append(session, data) {
    if (!data) return;
    for (const chunk of data.match(/[\s\S]{1,8192}/gu)) {
      const event = { seq: ++session.seq, data: chunk };
      const length = Buffer.byteLength(JSON.stringify(event)) + 1;
      session.chunks.push({ event, length });
      session.bytes += length;
    }
    while (session.chunks.length > 512 || (session.bytes > 384 * 1024 && session.chunks.length > 1)) {
      session.bytes -= session.chunks.shift().length;
    }
  }

  function close(session) {
    if (!session.alive) return;
    session.alive = false;
    session.lastActive = Date.now();
    try { session.driver.close(); } catch { /* the process already exited */ }
  }

  function sweep() {
    for (const session of sessions.values()) {
      const idle = Date.now() - session.lastActive;
      if (session.alive && idle > idleLimit) close(session);
      else if (!session.alive && idle > ttlAfterExit) sessions.delete(session.id);
    }
  }

  const size = body => {
    const { cols, rows } = body ?? {};
    if (!Number.isInteger(cols) || cols < 12 || cols > 400 || !Number.isInteger(rows) || rows < 4 || rows > 200) fail('INVALID_REQUEST', 400);
    return { cols, rows };
  };

  return {
    busy: () => [...sessions.values()].some(session => session.alive),
    handle(method, path, body, query) {
      sweep();
      const principal = query.get('principal');
      if (principal !== null && !/^[a-f0-9]{64}$/.test(principal)) fail('INVALID_REQUEST', 400);
      const owned = () => [...sessions.values()].filter(session => session.principal === principal);

      if (method === 'POST' && path.length === 0) {
        const mode = body?.mode ?? 'pipe';
        const requestKey = body?.requestKey;
        if (mode !== 'pipe' && mode !== 'pty') fail('INVALID_REQUEST', 400);
        if (mode === 'pty' && (!principal || typeof requestKey !== 'string' || !/^[\w-]{1,128}$/.test(requestKey))) fail('INVALID_REQUEST', 400);
        if (requestKey) {
          const prior = owned().find(session => session.requestKey === requestKey);
          if (prior) return summary(prior);
        }
        if (owned().filter(session => session.alive).length >= 8 || sessions.size >= 64) fail('TERMINAL_LIMIT', 429);
        const dimensions = mode === 'pty' ? size(body) : undefined;
        const session = { id: 'term-' + randomUUID(), principal, requestKey, mode,
          createdAt: new Date().toISOString(), lastActive: Date.now(), alive: true,
          exitCode: null, seq: 0, chunks: [], bytes: 0 };
        let driver;
        try {
          driver = spawnShell(mode, cwd, dimensions, data => append(session, data), code => {
            session.alive = false;
            session.exitCode = code;
            session.lastActive = Date.now();
            append(session, '\r\n[exit ' + (code ?? '?') + ']\r\n');
          });
        } catch { /* report a missing or incompatible installed runtime */ }
        if (!driver) fail('TERMINAL_UNAVAILABLE', 503);
        session.driver = driver;
        session.shell = driver.shell;
        sessions.set(session.id, session);
        return summary(session);
      }

      if (method === 'GET' && path.length === 0) return { items: owned().map(summary) };
      const session = sessions.get(path[0]);
      if (!session || session.principal !== principal) fail('TERMINAL_NOT_FOUND', 404);
      if (path.length !== 2) fail('OPERATION_NOT_ALLOWED', 403);
      const action = path[1];

      if (method === 'GET' && action === 'events') {
        const since = Number(query.get('since') ?? 0);
        if (!Number.isSafeInteger(since) || since < 0) fail('INVALID_REQUEST', 400);
        let bytes = 0;
        const items = [];
        for (const { event, length } of session.chunks) {
          if (event.seq <= since) continue;
          if (session.mode === 'pty' && bytes + length > 128 * 1024) break;
          items.push(event);
          bytes += length;
        }
        // Polls do not keep an unattended shell alive indefinitely.
        return { items, alive: session.alive, exitCode: session.exitCode,
          reset: items.length > 0 && items[0].seq > since + 1,
          more: items.length > 0 && items.at(-1).seq < session.seq };
      }
      if (method !== 'POST') fail('OPERATION_NOT_ALLOWED', 403);
      if (action === 'close') { close(session); return { closed: true }; }
      if (!session.alive) fail('TERMINAL_CLOSED', 409);
      if (action === 'input') {
        if (typeof body?.data !== 'string' || !body.data || Buffer.byteLength(body.data) > 16_384) fail('INVALID_REQUEST', 400);
        session.driver.write(body.data);
      } else if (action === 'resize' && session.driver.resize) {
        session.driver.resize(size(body));
      } else fail('OPERATION_NOT_ALLOWED', 403);
      session.lastActive = Date.now();
      return { accepted: true };
    },
    start() { setInterval(sweep, 30_000).unref(); },
  };
}
