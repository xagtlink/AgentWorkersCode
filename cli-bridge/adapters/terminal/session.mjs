import { fork, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
    if (windows) return windowsPty(cwd, size, env, write, finish);
    let pty;
    try { pty = require('node-pty'); } catch { return null; }
    const file = env.SHELL || '/bin/sh';
    const child = pty.spawn(file, ['-i'], { ...size, cwd, name: 'xterm-256color', env });
    child.onData(write);
    child.onExit(({ exitCode }) => finish(exitCode));
    return { shell: file, write: data => child.write(data),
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
  return { shell: windows ? 'cmd' : file, write: data => child.stdin.write(data), close: () => { child.stdin.end(); child.kill(); } };
}

// node-pty 1.1's bundled Windows console can retain its output reader after
// onExit. Give each console its own process so its native handles end there.
function windowsPty(cwd, { cols, rows }, env, write, finish) {
  const modulePath = require.resolve('node-pty');
  const helper = fork(new URL('./windows-pty.cjs', import.meta.url), [modulePath, String(cols), String(rows)], {
    cwd, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let exitCode = null;
    let pendingInput;
    const startup = setTimeout(() => helper.kill(), 8000);
    helper.on('error', reject);
    helper.on('message', message => {
      if (message.type === 'accepted') {
        pendingInput?.resolve();
        pendingInput = undefined;
      }
      if (message.type === 'output') write(message.data);
      if (message.type === 'exit') exitCode = message.code;
      if (message.type !== 'ready') return;
      clearTimeout(startup);
      resolve({ shell: 'powershell',
        write: data => {
          const receipt = Promise.withResolvers();
          pendingInput = receipt;
          helper.send({ type: 'input', data }, failure => { if (failure) receipt.reject(failure); });
          return receipt.promise;
        },
        resize: size => helper.send({ type: 'resize', ...size }),
        close: () => helper.send({ type: 'close' }) });
    });
    helper.once('exit', () => {
      clearTimeout(startup);
      reject(new Error('Windows terminal did not start'));
      pendingInput?.reject(new Error('Windows terminal stopped'));
      finish(exitCode);
    });
  });
}

export function terminalSessions(cwd, fail) {
  const sessions = new Map();
  const summary = ({ id, mode, shell, createdAt, alive, closing, exitCode }) =>
    ({ terminalId: id, mode, shell, cwd, createdAt, alive, closing, exitCode });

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
    if (!session.alive || session.closing) return;
    session.closing = true;
    try { session.driver.close(); }
    catch { session.closing = false; }
  }

  async function confirmClose(session) {
    close(session);
    if (session.alive && !session.closing) fail('TERMINAL_CLOSE_FAILED', 503);
    if (session.alive) {
      let timer;
      try {
        await Promise.race([session.exited, new Promise(resolve => { timer = setTimeout(resolve, 4000); })]);
      } finally { clearTimeout(timer); }
    }
    if (session.alive) fail('TERMINAL_CLOSE_PENDING', 409);
    return { closed: true };
  }

  async function writeInput(session, { data, inputSeq, inputId }) {
    const sequenced = inputSeq !== undefined || inputId !== undefined;
    let hash;
    if (sequenced) {
      if (!Number.isSafeInteger(inputSeq) || inputSeq < 1 || typeof inputId !== 'string' ||
          !/^[\w-]{1,128}$/.test(inputId)) fail('INVALID_REQUEST', 400);
      hash = createHash('sha256').update(data).digest('hex');
      if (inputSeq === session.lastInputSeq && inputId === session.lastInputId && hash === session.lastInputHash)
        return { accepted: true, inputSeq, inputId };
      if (inputSeq !== session.lastInputSeq + 1) fail('TERMINAL_INPUT_CONFLICT', 409);
    }
    if (!session.alive || session.closing) fail('TERMINAL_CLOSED', 409);
    await session.driver.write(data);
    session.lastActive = Date.now();
    if (sequenced) {
      session.lastInputSeq = inputSeq;
      session.lastInputId = inputId;
      session.lastInputHash = hash;
      return { accepted: true, inputSeq, inputId };
    }
    return { accepted: true };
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
          if (prior) return prior.ready.then(() => summary(prior));
        }
        if (owned().filter(session => session.alive).length >= 8 || sessions.size >= 64) fail('TERMINAL_LIMIT', 429);
        const dimensions = mode === 'pty' ? size(body) : undefined;
        const session = { id: 'term-' + randomUUID(), principal, requestKey, mode,
          createdAt: new Date().toISOString(), lastActive: Date.now(), alive: true,
          exitCode: null, closing: false, lastInputSeq: 0, lastInputId: null, inputQueue: Promise.resolve(),
          seq: 0, chunks: [], bytes: 0 };
        let didExit;
        session.exited = new Promise(resolve => { didExit = resolve; });
        sessions.set(session.id, session);
        session.ready = Promise.resolve().then(() =>
          spawnShell(mode, cwd, dimensions, data => append(session, data), code => {
            if (!session.alive) return;
            session.alive = false;
            session.closing = false;
            session.exitCode = code;
            session.lastActive = Date.now();
            append(session, '\r\n[exit ' + (code ?? '?') + ']\r\n');
            didExit();
          })).then(driver => {
            if (!driver) throw new Error('Missing terminal driver');
            session.driver = driver;
            session.shell = driver.shell;
          }).catch(() => {
            sessions.delete(session.id);
            fail('TERMINAL_UNAVAILABLE', 503);
          });
        return session.ready.then(() => summary(session));
      }

      if (method === 'GET' && path.length === 0) return { items: owned().filter(s => s.driver).map(summary) };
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
        // Only the open terminal's event stream counts as a viewer. Listing
        // workspaces or sessions must not keep detached shells alive.
        if (session.alive && session.mode === 'pty') session.lastActive = Date.now();
        return { items, alive: session.alive, closing: session.closing, exitCode: session.exitCode,
          lastInputSeq: session.lastInputSeq, lastInputId: session.lastInputId,
          reset: items.length > 0 && items[0].seq > since + 1,
          more: items.length > 0 && items.at(-1).seq < session.seq };
      }
      if (method !== 'POST') fail('OPERATION_NOT_ALLOWED', 403);
      if (action === 'close') return confirmClose(session);
      if (action === 'input') {
        if (typeof body?.data !== 'string' || !body.data || Buffer.byteLength(body.data) > 16_384) fail('INVALID_REQUEST', 400);
        const write = session.inputQueue.then(() => writeInput(session, body));
        session.inputQueue = write.catch(() => {});
        return write;
      } else if (action === 'resize' && session.driver.resize) {
        if (!session.alive || session.closing) fail('TERMINAL_CLOSED', 409);
        session.driver.resize(size(body));
      } else fail('OPERATION_NOT_ALLOWED', 403);
      session.lastActive = Date.now();
      return { accepted: true };
    },
    start() { setInterval(sweep, 30_000).unref(); },
  };
}
