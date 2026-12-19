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
const opt = { images: [], prompt: '', session: '', codex: '', cwd: '', model: '', effort: '', sandbox: '', approval: '', configJson: '' };
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--prompt') opt.prompt = args[++i] ?? '';
  else if (args[i] === '--image') opt.images.push(args[++i]);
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
let admission = 'PREPARING';
const done = (subtype, result) => {
  emit({ type: 'result', subtype, admission, result: String(result ?? ''), ...(sessionId ? { session_id: sessionId } : {}) });
  process.exit(0);
};

if (!opt.prompt) done('error', 'missing --prompt');
const codex = opt.codex || '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
let cfg = null;
if (opt.configJson) { try { cfg = JSON.parse(opt.configJson); } catch { cfg = null; } }

const lockish = (msg) => /active writer|live local writer|thread-store conflict/i.test(String(msg ?? ''));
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
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error('Codex 桌面端请求超时'));
      }, 15000);
      pending.set(id, { res, rej, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };

  child.stdin.on('error', () => { if (active === child) done('error', '桌面连接中断'); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (!msg.method && msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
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

const POLL_MS = 1500;
const QUEUE_TIMEOUT_MS = 4 * 60 * 1000;

const run = async () => {
  const { call } = await openServer();

  const fresh = !sessionId;
  if (fresh) {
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

  // Use an owned native app-server for idle threads. If the desktop
  // already owns the thread, queue only after verifying its settings and
  // never take its writer lock. No retry is permitted after admission.
  let directTurn = fresh;
  if (!fresh) {
    const timer = setTimeout(() => done('error', '核对模型超时，消息未发送。'), 30000);
    try {
      const current = (await call('thread/read', { threadId: sessionId })).thread;
      if (current?.id !== sessionId) throw new Error('会话已变化，消息未发送。');
      const queue = await call('thread/queue/list', { threadId: sessionId });
      if (!Array.isArray(queue.data)) throw new Error('无法确认桌面队列，消息未发送。');
      if (current.status?.type !== 'active' && queue.data.length === 0) {
        try {
          const resumed = (await call('thread/resume', { threadId: sessionId, excludeTurns: true })).thread;
          if (resumed?.id !== sessionId || resumed.status?.type === 'active') {
            throw new Error('无法确认原会话已恢复，消息未发送。');
          }
          directTurn = true;
        } catch (error) {
          if (!lockish(error?.message)) throw error;
          if (!matches(current)) throw error;
          // The active writer retains control. Queue only the same model.
        }
      }
      if (!directTurn && !matches(current)) {
        throw new Error('桌面会话正在执行或排队，模型未切换，消息未发送。');
      }
    } finally { clearTimeout(timer); }
  }

  const clientId = randomUUID();
  admission = 'UNCONFIRMED';
  const input = [{ type: 'text', text: opt.prompt }, ...opt.images.map(path => ({ type: 'localImage', path }))];
  if (directTurn) {
    // A newly started thread has no rollout until its first native turn.
    // Keep its private app-server alive until completion so the rollout
    // can be opened by the desktop for subsequent turns.
    const reply = await call('turn/start', {
      threadId: sessionId, clientUserMessageId: clientId, input,
      ...(opt.model ? { model: opt.model } : {}),
      ...(opt.effort ? { effort: opt.effort } : {}),
    });
    if (!reply.turn?.id) return done('error', '桌面未确认新会话的首轮执行。');
  } else {
    const reply = await call('thread/queue/add', {
      threadId: sessionId, clientUserMessageId: clientId, input });
    if (reply.queuedSubmission?.clientUserMessageId !== clientId) {
      return done('error', '桌面未确认本条消息的入队结果。');
    }
  }
  admission = 'QUEUED';
  emit({ type: 'queued' });
  if (!directTurn) wake();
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
    } catch { return false; }
  };
  const rewakeIfQueued = () => {
    (async () => {
      if (turnSeen || !await queueHasOurs()) return;
      try {
        const r = await call('thread/turns/list', { threadId: sessionId });
        if (turnSeen || (r.data ?? []).some(t => t.status === 'inProgress' || (t.status === 'interrupted' && t.completedAt == null))) return;
      } catch { return; }
      wake();
    })();
  };
  const rewakes = directTurn ? [] : [setTimeout(rewakeIfQueued, 5000), setTimeout(rewakeIfQueued, 15000)];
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
      // A separate app-server projects the desktop's still-open turn as
      // interrupted until it records completedAt. Do not invent a failure.
      if (turn.status === 'interrupted' && turn.completedAt == null && !turn.error) {
        terminalAt = 0;
        await new Promise(r => setTimeout(r, POLL_MS));
        continue;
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
      'Codex 桌面端持有此会话，无法修改模型。'
      + '消息未发送，请先在桌面释放会话后重试。');
  }
  done('error', e?.message ?? String(e));
});
