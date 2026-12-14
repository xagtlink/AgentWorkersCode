// app-server-turn — one Codex turn through the desktop app's own engine
// (`codex app-server`, stdio JSON-RPC). Threads started this way register
// as source:'vscode' with originator 'agent-link' — first-class sessions in
// the Codex app's recents, unlike `codex exec` children. Spawned per
// dispatch by the cli-bridge host; emits the acp-turn JSONL contract:
//   {"type":"init","session_id":...}
//   {"type":"queued"}
//   {"type":"turn_started"}
//   {"type":"delta","text":...}
//   {"type":"result","subtype":"success"|"error"|"queued"|"locked","result":...,"session_id"}
//
// Execution model: the DESKTOP does the work. We create/locate the thread,
// enqueue the user message via thread/queue/add (no writer lock needed),
// background-deliver codex://threads/wake/<id> via LaunchServices so the
// running app consumes it without stealing focus or restarting, then poll
// thread/turns/list for the turn carrying our clientUserMessageId.
// "queued" = the desktop never consumed it within the timeout — the message
// stays in the thread queue and the app drains it when it next wakes.
// "locked" = a writer conflict prevented a settings change or an enqueue.
// Exit code 0 always — the result row carries the verdict.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { receiptReader } from './receipt.mjs';

const args = process.argv.slice(2);
const opt = { prompt: '', session: '', codex: '', cwd: '', model: '', effort: '', sandbox: '', approval: '', configJson: '' };
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--prompt') opt.prompt = args[++i] ?? '';
  else if (args[i] === '--session') opt.session = args[++i] ?? '';
  else if (args[i] === '--codex') opt.codex = args[++i] ?? '';
  else if (args[i] === '--cwd') opt.cwd = args[++i] ?? '';
  else if (args[i] === '--model') opt.model = args[++i] ?? '';
  else if (args[i] === '--effort') opt.effort = args[++i] ?? '';
  else if (args[i] === '--sandbox') opt.sandbox = args[++i] ?? '';
  else if (args[i] === '--approval') opt.approval = args[++i] ?? '';
  else if (args[i] === '--config-json') opt.configJson = args[++i] ?? '';
}

const emit = (row) => { try { process.stdout.write(JSON.stringify(row) + '\n'); } catch {} };
let sessionId = opt.session;
const done = (subtype, result) => {
  emit({ type: 'result', subtype, result: String(result ?? ''), ...(sessionId ? { session_id: sessionId } : {}) });
  process.exit(0);
};

if (!opt.prompt) done('error', 'missing --prompt');
const codex = opt.codex || '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
let cfg = null;
if (opt.configJson) { try { cfg = JSON.parse(opt.configJson); } catch { cfg = null; } }

const lockish = (msg) => /active writer|thread-store conflict/i.test(String(msg ?? ''));
let active;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { active?.kill(sig); process.exit(1); });
}

async function openServer() {
  const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('error', (e) => done('error', `codex app-server 启动失败：${e.message}`));
  child.on('exit', (code) => { if (active === child) done('error', `codex app-server 中途退出（code ${code}）`); });

  let buf = '';
  const pending = new Map();
  let nextId = 0;
  const call = (method, params) => {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => pending.set(id, { res, rej }));
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) p.rej(Object.assign(new Error(msg.error.message ?? 'request failed'), { code: msg.error.code }));
        else p.res(msg.result);
        continue;
      }
      if (msg.method && msg.id !== undefined) {
        // Server-initiated requests (approvals etc.): no human channel on this
        // path — answer unsupported so the engine fails it honestly.
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
          error: { code: -32601, message: 'unsupported' } }) + '\n');
      }
    }
  });

  active = child;
  await call('initialize', {
    clientInfo: { name: 'agent-link', version: '0.2.1' },
    capabilities: { experimentalApi: true },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');

  // Unsubscribing alone leaves a loaded thread's writer in this process.
  // Only stop the private server we spawned, never the desktop writer.
  const release = async () => {
    const exited = new Promise(resolve => child.once('exit', resolve));
    active = null;
    child.stdin.end();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
  };
  return { call, release };
}

const matches = thread => thread?.id === sessionId &&
  (!opt.model || thread.model === opt.model) &&
  (!opt.effort || thread.reasoningEffort === opt.effort);

// Wake the running Codex app to consume the queued message. Background
// delivery — does not focus or restart the app (LaunchServices on macOS;
// the shell's URL association on Windows, where `open` does not exist).
const wake = () => {
  try {
    const url = `codex://threads/wake/${sessionId}`;
    const o = process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', windowsHide: true })
      : spawn('open', [url], { stdio: 'ignore' });
    o.unref();
  } catch {}
};

// Fall back to the `codex queue` CLI when the protocol-level queue is not
// available (older server builds). Needs an existing rollout — only ever
// used for established sessions.
const cliQueue = () => new Promise((res, rej) => {
  const q = spawn(codex, ['queue', '--thread', sessionId, '--message', opt.prompt],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  q.stderr.on('data', (d) => { err += d; });
  q.on('exit', (code) => (code === 0 ? res() : rej(new Error(err.trim() || `codex queue 退出 ${code}`))));
});

const POLL_MS = 1500;
const QUEUE_TIMEOUT_MS = 4 * 60 * 1000;

const run = async () => {
  let { call, release } = await openServer();

  if (!sessionId) {
    const r = await call('thread/start', {
      ...(opt.cwd ? { cwd: opt.cwd } : {}),
      ...(opt.model ? { model: opt.model } : {}),
      ...(opt.sandbox ? { sandbox: opt.sandbox } : {}),
      ...(opt.approval ? { approvalPolicy: opt.approval } : {}),
      ...(cfg ? { config: cfg } : {}) });
    sessionId = r.thread?.id;
  }
  if (sessionId) emit({ type: 'init', session_id: sessionId });
  if (!sessionId) done('error', 'thread/start 未返回会话 id');

  // queue/add accepts input only. Verify an explicit next-turn selection
  // on the same thread before the one and only enqueue attempt.
  if (opt.model || opt.effort) {
    const timer = setTimeout(() => done('error', '核对模型超时，消息未发送。'), 30000);
    try {
      const read = async () => (await call('thread/read', { threadId: sessionId })).thread;
      const current = await read();
      if (!matches(current)) {
        if (current?.id !== sessionId) throw new Error('会话已变化，消息未发送。');
        if (opt.session) {
          const queue = await call('thread/queue/list', { threadId: sessionId });
          if (current.status?.type === 'active' || !Array.isArray(queue.data) || queue.data.length) {
            throw new Error('当前会话仍在执行或排队，请稍后重试。消息未发送。');
          }
          const resumed = await call('thread/resume', { threadId: sessionId, excludeTurns: true });
          if (resumed.thread?.id !== sessionId || resumed.thread.status?.type === 'active') {
            throw new Error('当前无法切换模型，消息未发送。');
          }
        }
        await call('thread/settings/update', { threadId: sessionId,
          ...(opt.model ? { model: opt.model } : {}), ...(opt.effort ? { effort: opt.effort } : {}) });
        if (opt.session) {
          await release();
          ({ call, release } = await openServer());
        }
        if (!matches(await read())) throw new Error('模型或思考强度未生效，消息未发送。');
      }
    } finally { clearTimeout(timer); }
  }

  const clientId = randomUUID();
  try {
    await call('thread/queue/add', {
      threadId: sessionId,
      clientUserMessageId: clientId,
      input: [{ type: 'text', text: opt.prompt }] });
  } catch (e) {
    // Only a missing method proves the app-server did not accept the write.
    // Never replay a message on a store failure or ambiguous acknowledgement.
    if (e?.code !== -32601) throw e;
    try { await cliQueue(); }
    catch (e2) {
      if (lockish(e2?.message) || lockish(e?.message)) {
        done('locked',
          '这条会话正在 Codex 桌面版里打开——桌面会话同一时间只能有一端写入。'
          + '请在桌面关闭它再发，或直接在桌面里继续聊。');
      }
      done('error', `入队失败：${e2?.message ?? e?.message ?? '未知错误'}`);
    }
  }

  emit({ type: 'queued' });
  wake();
  // A re-wake covers the cold-launch delivery race — but waking while the
  // desktop is mid-turn interrupts it. Rewake only when the queue still
  // holds OUR item: a drained queue means the desktop consumed the message
  // (turn may simply not be visible in turns/list yet).
  const readReceipt = receiptReader(call, sessionId, clientId);
  let turnSeen = false;
  const queueHasOurs = async () => {
    try {
      const r = await call('thread/queue/list', { threadId: sessionId });
      return (r.data ?? []).some((it) =>
        it.clientUserMessageId === clientId || it.clientId === clientId);
    } catch { return true; } // queue read unavailable → keep old rewake behavior
  };
  const rewakeIfQueued = () => {
    (async () => {
      if (turnSeen || !await queueHasOurs()) return;
      try {
        const r = await call('thread/turns/list', { threadId: sessionId });
        if ((r.data ?? []).some((t) => t.status === 'inProgress')) return;
      } catch { return; }
      wake();
    })();
  };
  const rewakes = [setTimeout(rewakeIfQueued, 5000), setTimeout(rewakeIfQueued, 15000)];
  const stopRewakes = () => rewakes.forEach(clearTimeout);

  // Poll shared store until the desktop picks up our queued message and runs
  // it: a turn appears whose userMessage carries our clientId.
  const deadline = Date.now() + QUEUE_TIMEOUT_MS;
  const streamed = new Map(); // itemId -> chars emitted
  let lastAgent = '';
  let terminalAt = 0;
  while (Date.now() < deadline) {
    let turn;
    try { turn = await readReceipt(); } catch { /* retry the read, never the write */ }
    if (turn) {
      stopRewakes();
      if (!turnSeen) { turnSeen = true; emit({ type: 'turn_started' }); }
      for (const it of turn.items ?? []) {
        if (it.type === 'agentMessage' && typeof it.text === 'string') {
          const seen = streamed.get(it.id) ?? 0;
          if (it.text.length > seen) {
            const piece = it.text.slice(seen);
            streamed.set(it.id, it.text.length);
            lastAgent = it.text;
            emit({ type: 'delta', text: piece });
          }
        }
      }
      if (turn.status === 'completed') done('success', lastAgent);
      if (turn.status === 'failed' || turn.status === 'interrupted' || turn.status === 'cancelled') {
        // May be transient — the app re-consumes an interrupted queue turn.
        // Give it a grace window before declaring the turn dead.
        if (!terminalAt) terminalAt = Date.now();
        else if (Date.now() - terminalAt > 20000) {
          done('error', turn.error?.message
            ?? `桌面版回合${turn.status === 'failed' ? '失败' : '被中断'}`);
        }
      } else terminalAt = 0;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  done('queued', '已排入 Codex 桌面会话队列，暂未确认原会话开始处理。');
};

run().catch((e) => {
  if (lockish(e?.message)) {
    done('locked',
      '这条会话正在 Codex 桌面版里打开——桌面会话同一时间只能有一端写入。'
      + '请在桌面关闭它再发，或直接在桌面里继续聊。');
  }
  done('error', e?.message ?? String(e));
});
