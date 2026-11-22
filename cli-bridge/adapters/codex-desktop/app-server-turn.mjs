// app-server-turn — one Codex turn through the desktop app's own engine
// (`codex app-server`, stdio JSON-RPC). Threads started this way register
// as source:'vscode' with originator 'agent-link' — first-class sessions in
// the Codex app's recents, unlike `codex exec` children. Spawned per
// dispatch by the cli-bridge host; emits the acp-turn JSONL contract:
//   {"type":"init","session_id":...}
//   {"type":"delta","text":...}
//   {"type":"result","subtype":"success"|"error"|"locked","result":...,"session_id"}
// "locked" = the Codex app holds the thread's single writer (session open
// there) — resume then is refused, mirroring Devin's session_locked.
// Exit code 0 always — the result row carries the verdict.
import { spawn } from 'node:child_process';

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

const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
child.on('error', (e) => done('error', `codex app-server 启动失败：${e.message}`));
// The host stops a turn by killing THIS process — forward the signal so the
// app-server child dies with us instead of orphaned holding the thread writer.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { try { child.kill(sig); } catch {} });
}
child.on('exit', (code) => done('error', `codex app-server 中途退出（code ${code}）`));

let buf = '';
let reply = '';
const pending = new Map();
let nextId = 0;
const call = (method, params) => {
  const id = ++nextId;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res, rej) => pending.set(id, { res, rej }));
};

// Single-writer rule: a thread open in the Codex app refuses external resume.
const lockish = (msg) => /active writer|thread-store conflict/i.test(String(msg ?? ''));

child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message ?? 'request failed'));
      else p.res(msg.result);
      continue;
    }
    if (msg.method && msg.id !== undefined) {
      // Server-initiated requests (approvals etc.): no human channel on this
      // path — answer unsupported so the engine fails it honestly instead of
      // stalling the turn forever.
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
        error: { code: -32601, message: 'unsupported' } }) + '\n');
      continue;
    }
    if (msg.method === 'item/agentMessage/delta' && typeof msg.params?.delta === 'string') {
      reply += msg.params.delta;
      emit({ type: 'delta', text: msg.params.delta });
      continue;
    }
    if (msg.method === 'item/completed'
        && msg.params?.item?.type === 'agentMessage'
        && typeof msg.params.item.text === 'string' && !reply) {
      reply = msg.params.item.text;
      continue;
    }
    if (msg.method === 'turn/completed') { done('success', reply); continue; }
    if (msg.method === 'error') { done('error', msg.params?.message ?? 'turn failed'); }
  }
});

const run = async () => {
  await call('initialize', { clientInfo: { name: 'agent-link', version: '0.2.1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
  let thread;
  if (sessionId) {
    const r = await call('thread/resume', {
      threadId: sessionId, excludeTurns: true, ...(cfg ? { config: cfg } : {}) });
    thread = r.thread;
  } else {
    const r = await call('thread/start', {
      ...(opt.cwd ? { cwd: opt.cwd } : {}),
      ...(opt.model ? { model: opt.model } : {}),
      ...(opt.sandbox ? { sandbox: opt.sandbox } : {}),
      ...(opt.approval ? { approvalPolicy: opt.approval } : {}),
      ...(cfg ? { config: cfg } : {}) });
    thread = r.thread;
  }
  sessionId = thread?.id ?? sessionId;
  if (sessionId) emit({ type: 'init', session_id: sessionId });
  await call('turn/start', {
    threadId: sessionId,
    input: [{ type: 'text', text: opt.prompt }],
    ...(opt.model ? { model: opt.model } : {}),
    ...(opt.effort ? { effort: opt.effort } : {}),
  });
  // Backstop for a wedged server — the host kill is the real bound.
  setTimeout(() => done('error', 'turn 超时未结束'), 30 * 60 * 1000).unref();
};

run().catch((e) => {
  if (lockish(e?.message)) {
    done('locked',
      '这条会话正在 Codex 桌面版里打开——桌面会话同一时间只能有一端写入。'
      + '请在桌面关闭它再发，或直接在桌面里继续聊。');
  }
  done('error', e?.message ?? String(e));
});
