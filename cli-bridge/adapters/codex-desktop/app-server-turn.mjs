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
// Shared mode submits to the desktop owner under a per-thread reservation.
// Otherwise use private stdio, falling back to queue + wake for a busy writer.
// Both paths bind the receipt to the exact clientUserMessageId.
// "queued" = the desktop never consumed it within the timeout — the message
// stays in the thread queue and the app drains it when it next wakes.
// "locked" = a writer conflict prevented a settings change or an enqueue.
// Exit code 0 always — the result row carries the verdict.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { desktopWait as threadWait, privatePrompts } from './prompts.mjs';
import { privateApprovals } from './approvals.mjs';
import { sharedEnabled } from './shared/endpoint.mjs';
import { interruptTurn } from './interrupt.mjs';
import { answerStream, receiptReader, desktopTurnOpen, keepWaitingForReceipt } from './receipt.mjs';

const args = process.argv.slice(2);
const opt = { audio: [], audioModels: [], images: [], prompt: '', session: '', codex: '', cwd: '', model: '', effort: '', sandbox: '', approval: '', configJson: '' };
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--prompt') opt.prompt = args[++i] ?? '';
  else if (args[i] === '--image') opt.images.push(args[++i]);
  else if (args[i] === '--audio') opt.audio.push(args[++i]);
  else if (args[i] === '--audio-model') opt.audioModels.push(args[++i]);
  else if (args[i] === '--audio-header') opt.audioHeader = args[++i];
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
let ownTurn = false, cancelledApproval = false;
let active, shared, server, nativeTurnId, queuedId, submitting, readReceipt, stopping = false;
// The persisted transcript can lag a live command. Retain identifiers only,
// keyed by the native turn, even when the start event beats its RPC reply.
const commands = new Map();
let answer;
function observeCommand({ method, params }) {
  answer?.observe({method, params});
  if (!['item/started', 'item/completed'].includes(method) || params?.threadId !== sessionId ||
      !params?.turnId || params.item?.type !== 'commandExecution' || !params.item.id) return;
  if (!commands.has(params.turnId)) commands.set(params.turnId, new Set());
  commands.get(params.turnId).add(params.item.id);
}

async function stop(sig) {
  if (!server || (!shared && queuedId)) { active?.kill(sig); process.exit(1); }
  if (stopping) return;
  stopping = true;
  try {
    if (submitting) await submitting;
    if (!nativeTurnId && queuedId) {
      const { deleted } = await shared.call('thread/queue/delete', { threadId: sessionId, queuedSubmissionId: queuedId });
      if (!deleted) {
        const turn = await readReceipt?.();
        if (!turn?.id) throw new Error('missing receipt');
        if (turn.status === 'inProgress') nativeTurnId = turn.id;
      }
    }
    if (nativeTurnId) await interruptTurn(server.call, sessionId, nativeTurnId, commands.get(nativeTurnId));
  } catch { emit({ type: 'interrupt_unconfirmed' }); }
  finally { shared?.close(); active?.kill(sig); process.exit(1); }
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => void stop(sig));
}

async function openServer() {
  // Do not pass the adapter's stderr handle to long-lived server descendants.
  const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.pipe(process.stderr, { end: false });
  child.on('error', (e) => done('error', `codex app-server 启动失败：${e.message}`));
  child.on('exit', (code) => { if (active === child) done('error', `codex app-server 中途退出（code ${code}）`); });

  const current = () => ownTurn && process.connected && !stopping && active === child
    ? { threadId: sessionId, turnId: nativeTurnId, approvals: opt.approval === 'on-request' } : null;
  const prompts = privatePrompts({
    current, emit,
    write: (id, result) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'),
  });
  const approvals = privateApprovals({
    current: () => current()?.approvals ? current() : null,
    write: (id, decision) => {
      if (decision === 'cancel') cancelledApproval = true;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result: { decision } }) + '\n');
    },
    emit,
  });
  process.on('message', message => {
    if (message?.type !== 'decision') return;
    const accepted = approvals.decide(message.id, message.decision) || prompts.decide(message.id, message.decision);
    process.send?.({ id: message.id, accepted });
  });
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
      if (approvals.receive(msg) || prompts.receive(msg)) continue;
      if (msg.id == null) observeCommand(msg);
      if (msg.method && msg.id !== undefined) {
        // Never fabricate consent for an unsupported server request.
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
  if (sessionId && sharedEnabled()) {
    const { connectShared } = await import('./shared/client.mjs');
    shared = await connectShared(sessionId);
  }
  server = shared ?? await openServer();
  const { call } = server;
  shared?.observe(observeCommand, () => {});

  const fresh = !sessionId;
  let threadModel;
  if (fresh) {
    const r = await call('thread/start', {
      ...(opt.cwd ? { cwd: opt.cwd } : {}),
      ...(opt.model ? { model: opt.model } : {}),
      ...(opt.sandbox ? { sandbox: opt.sandbox } : {}),
      ...(opt.approval ? { approvalPolicy: opt.approval } : {}),
      ...(cfg ? { config: cfg } : {}) });
    sessionId = r.thread?.id;
    threadModel = r.model ?? r.thread?.model;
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
      threadModel = current?.model;
      if (current?.id !== sessionId) throw new Error('会话已变化，消息未发送。');
      const queue = await call('thread/queue/list', { threadId: sessionId });
      if (!Array.isArray(queue.data)) throw new Error('无法确认桌面队列，消息未发送。');
      if (shared && !['active', 'idle', 'notLoaded'].includes(current.status?.type)) throw new Error('SHARED_SESSION_BUSY');
      if (current.status?.type !== 'active' && queue.data.length === 0 && !queue.nextCursor) {
        try {
          // Restore only the task's files server, leaving the existing
          // desktop thread's hooks and other settings untouched.
          const files = cfg?.mcp_servers?.files;
          const roots = cfg?.['sandbox_workspace_write.writable_roots'];
          const reply = await call('thread/resume', {
            threadId: sessionId, excludeTurns: true,
            ...(files || roots ? { config: { ...(files ? {mcp_servers:{files}} : {}),
              ...(roots ? {'sandbox_workspace_write.writable_roots':roots} : {}) } } : {}),
          });
          const resumed = reply.thread;
          threadModel = reply.model ?? resumed?.model ?? threadModel;
          if (resumed?.id !== sessionId || resumed.status?.type === 'active') {
            throw new Error('无法确认原会话已恢复，消息未发送。');
          }
          if (shared) await shared.idle();
          directTurn = true;
        } catch (error) {
          if (shared || !lockish(error?.message)) throw error;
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
  answer = answerStream(sessionId, text => emit({ type: 'delta', text }));
  readReceipt = receiptReader(call, sessionId, clientId);
  if (stopping) return;
  admission = 'UNCONFIRMED';
  // Decide before admission. Never resend a possibly accepted user turn.
  const audio = opt.audioModels.includes(opt.model || threadModel) ? opt.audio : [];
  const text = audio.length && opt.audioHeader ? opt.prompt.replace(opt.audioHeader, '') : opt.prompt;
  const input = [{ type: 'text', text }, ...opt.images.map(path => ({ type: 'localImage', path })),
    ...audio.map(path => ({ type: 'localAudio', path }))];
  if (directTurn) {
    // A newly started thread has no rollout until its first native turn.
    // Keep its private app-server alive until completion so the rollout
    // can be opened by the desktop for subsequent turns.
    submitting = call('turn/start', {
      threadId: sessionId, clientUserMessageId: clientId, input,
      ...(opt.model ? { model: opt.model } : {}),
      ...(opt.effort ? { effort: opt.effort } : {}),
    });
    const reply = await submitting;
    nativeTurnId = reply.turn?.id;
    ownTurn = true;
    if (!nativeTurnId) return done('error', '桌面未确认本轮执行。');
  } else {
    submitting = call('thread/queue/add', {
      threadId: sessionId, clientUserMessageId: clientId, input });
    const reply = await submitting;
    if (reply.queuedSubmission?.clientUserMessageId !== clientId) {
      return done('error', '桌面未确认本条消息的入队结果。');
    }
    queuedId = reply.queuedSubmission.id;
  }
  if (stopping) return;
  admission = 'QUEUED';
  emit({ type: 'queued' });
  if (shared) await shared.release();
  if (!directTurn && !shared) wake();
  // A re-wake covers the cold-launch delivery race — but waking while the
  // desktop is mid-turn interrupts it. Rewake only when the queue still
  // holds OUR item: a drained queue means the desktop consumed the message
  // (turn may simply not be visible in turns/list yet).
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
        if (turnSeen || (r.data ?? []).some(desktopTurnOpen)) return;
      } catch { return; }
      wake();
    })();
  };
  const rewakes = directTurn || shared ? [] : [setTimeout(rewakeIfQueued, 5000), setTimeout(rewakeIfQueued, 15000)];
  const stopRewakes = () => rewakes.forEach(clearTimeout);

  // Poll shared store until the desktop picks up our queued message and runs
  // it: a turn appears whose userMessage carries our clientId.
  let deadline = Date.now() + QUEUE_TIMEOUT_MS;
  const limit = Date.now() + 60 * 60 * 1000;
  let lastAgent = '';
  let terminalAt = 0;
  let desktopWait;
  while (true) {
    if (stopping) return;
    if (shared && !shared.connected()) done('queued', '共享服务连接中断，消息执行结果尚未确认。');
    let turn;
    try { turn = await readReceipt(); } catch { /* retry the read, never the write */ }
    if (stopping) return;
    if (turn) {
      nativeTurnId = turn.id;
      stopRewakes();
      if (!turnSeen) { turnSeen = true; emit({ type: 'turn_started' }); }
      if (shared && desktopTurnOpen(turn)) {
        const thread = (await call('thread/read', { threadId: sessionId, includeTurns: false }).catch(() => null))?.thread;
        const kind = threadWait(thread, sessionId)?.kind;
        if (kind !== desktopWait?.kind) {
          if (desktopWait) emit({ type: 'interaction_closed', id: desktopWait.id });
          desktopWait = kind ? { id: randomUUID(), kind } : null;
          if (desktopWait) emit({ type: 'desktop_approval', ...desktopWait,
            title: kind === 'question' ? '请在 Codex 桌面回答问题' : '请在 Codex 桌面确认本次操作' });
        }
      }
      lastAgent = answer.receipt(turn);
      if (turn.status === 'completed') done('success', lastAgent);
      if (turn.status === 'failed' || (turn.status === 'interrupted' && !desktopTurnOpen(turn)) || turn.status === 'cancelled') {
        if (ownTurn && cancelledApproval && ['interrupted', 'cancelled'].includes(turn.status)) {
          done('error', '命令未获批准，Codex 已取消本轮执行。');
        }
        // May be transient — the app re-consumes an interrupted queue turn.
        // Give it a grace window before declaring the turn dead.
        if (!terminalAt) terminalAt = Date.now();
        else if (Date.now() - terminalAt > 20000) {
          done('error', turn.error?.message
            ?? `桌面版回合${turn.status === 'failed' ? '失败' : '被中断'}`);
        }
      } else terminalAt = 0;
    }
    if (Date.now() >= deadline) {
      const waiting = Date.now() < limit && await keepWaitingForReceipt(turn,
        () => !directTurn && !turnSeen && queueHasOurs(),
        () => call('thread/turns/list', { threadId: sessionId }));
      if (!waiting) break;
      deadline = Date.now() + QUEUE_TIMEOUT_MS;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  done('queued', '已排入 Codex 桌面会话队列，暂未确认原会话开始处理。');
};

run().catch((e) => {
  if (shared && admission !== 'PREPARING' && e.rpcCode == null) done('queued', '共享服务未确认消息执行结果，请先检查原会话。');
  if (e?.message === 'SHARED_SESSION_BUSY') done('error', '会话正在执行或压缩，请稍后重试。');
  if (lockish(e?.message)) {
    done('locked',
      'Codex 桌面端持有此会话，无法修改模型。'
      + '消息未发送，请先在桌面释放会话后重试。');
  }
  done('error', e?.message ?? String(e));
});
