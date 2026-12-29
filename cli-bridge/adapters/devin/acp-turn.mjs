// acp-turn — one Devin ACP conversation turn as a line-JSON stream on
// stdout. Spawned per dispatch by the cli-bridge host (stdin is 'ignore'
// there, so the instruction arrives via --prompt). Emits:
//   {"type":"init","session_id":...}        once the session is known
//   {"type":"delta","text":...}             per agent_message_chunk
//   {"type":"result","subtype":"success"|"error","result":...,"session_id"}
// Exit code 0 always — the result row carries the verdict.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = { session: '', prompt: '', devin: '' };
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--servers') { opt.servers = JSON.parse(args[++i]); continue; }
  if (args[i] === '--session') opt.session = args[++i] ?? '';
  else if (args[i] === '--prompt') opt.prompt = args[++i] ?? '';
  else if (args[i] === '--devin') opt.devin = args[++i] ?? '';
}

const emit = (row) => { try { process.stdout.write(JSON.stringify(row) + '\n'); } catch {} };
const done = (subtype, result, sessionId) => {
  emit({ type: 'result', subtype, result: String(result ?? ''), ...(sessionId ? { session_id: sessionId } : {}) });
};

if (!opt.prompt) { done('error', 'missing --prompt'); process.exit(0); }

// Host-inherited desktop variables would redirect auth/IPC into the Devin.app
// host channel (DEVIN_FD_PATH) or mislabel the backend — a spawned turn is an
// independent agent process and starts from a clean environment.
const env = { ...process.env };
for (const k of Object.keys(env)) {
  if (k === 'DEVIN_FD_PATH' || k === 'ACP_BACKEND' || k === 'WORKER_LOCAL_TOKEN'
      || k.startsWith('WINDSURF') || k.startsWith('CODEIUM')) delete env[k];
}

const devin = opt.devin || (existsSync('/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin')
  ? '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin' : 'devin');
const cwd = process.cwd();

const child = spawn(devin, ['acp'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
child.on('error', (e) => { done('error', `devin acp 启动失败：${e.message}`); process.exit(0); });
// The host stops a turn by killing THIS process — forward the signal so the
// acp child dies with us instead of orphaned holding the session lock.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { try { child.kill(sig); } catch {} });
}

let buf = '';
let stage = 'init';
let sessionId = opt.session || '';
let reply = '';
const pending = new Map();
// Keep provider option IDs inside this one process and never offer persistent grants.
const permissions = new Map();
const answer = (id, optionId) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id,
  result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } }) + '\n');
if (process.send) process.on('message', message => {
  if (message?.type !== 'decision') return;
  const req = permissions.get(message.id);
  if (!req || stage !== 'prompt' || !child.stdin.writable) {
    process.send({ id: message.id, accepted: false });
    return;
  }
  permissions.delete(message.id);
  answer(req.id, message.decision === '允许' ? req.allow : req.reject);
  process.send({ id: message.id, accepted: true });
});
function permission({ id, params }) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const allow = options.filter(o => o?.kind === 'allow_once');
  const reject = options.find(o => o?.kind === 'reject_once');
  const title = params?.toolCall?.title;
  if (!process.connected || stage !== 'prompt' || !sessionId || params?.sessionId !== sessionId ||
      typeof title !== 'string' || !title.trim() || title.length > 512 || /[\p{Cc}\p{Cf}]/u.test(title) ||
      allow.length !== 1 || options.some(o => typeof o?.optionId !== 'string' || !o.optionId) ||
      new Set(options.map(o => o.optionId)).size !== options.length) return answer(id);
  const handle = JSON.stringify(id);
  if (permissions.has(handle)) return;
  permissions.set(handle, { id, allow: allow[0].optionId, reject: reject?.optionId });
  emit({ type: 'permission', id: handle, sessionId, title });
}
let nextId = 0;

child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        permission(msg);
      } else {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
          error: { code: -32601, message: 'unsupported' } }) + '\n');
      }
      continue;
    }
    if (msg.method === 'session/update') {
      const u = msg.params?.update;
      if (stage === 'prompt' && msg.params?.sessionId === sessionId && u?.toolCallId &&
          ['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) {
        emit({ type: 'tool', sessionId, id: u.toolCallId, title: u.title || 'Devin', status: u.status });
      }
      if (stage === 'prompt' && msg.params?.sessionId === sessionId && u?.sessionUpdate === 'agent_message_chunk'
          && u.content?.type === 'text' && typeof u.content.text === 'string') {
        reply += u.content.text;
        emit({ type: 'delta', text: u.content.text });
      }
      continue;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
      msg.error
        ? reject(Object.assign(Error(msg.error.message), { code: msg.error.code }))
        : resolve(msg.result);
    }
  }
});

const rpc = (method, params, ms) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  const timer = setTimeout(() => { pending.delete(id); reject(Error('timeout ' + method)); }, ms);
  timer.unref();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
});

/** An api_key auth method + the CLI credentials file give a headless retry;
 * without a key the only honest answer is "log in once interactively". */
const tryKeyAuth = async (authMethods) => {
  const m = (authMethods ?? []).find(m => /api.?key|token/i.test(m.id + ' ' + (m.name ?? '')));
  if (!m) return false;
  let key = '';
  try {
    const toml = readFileSync(join(homedir(), '.local', 'share', 'devin', 'credentials.toml'), 'utf8');
    key = toml.match(/windsurf_api_key\s*=\s*"([^"]+)"/)?.[1]
       ?? toml.match(/api_key\s*=\s*"([^"]+)"/)?.[1] ?? '';
  } catch { return false; }
  if (!key) return false;
  try {
    await rpc('authenticate', { methodId: m.id, meta: { api_key: key } }, 30000);
    return true;
  } catch { return false; }
};

const main = async () => {
  const hello = await rpc('initialize', {
    protocolVersion: 1, clientCapabilities: {},
    clientInfo: { name: 'cli-bridge-devin', version: '1' },
  }, 15000);

  const openSession = () => sessionId
    ? rpc('session/load', { sessionId, cwd, mcpServers: opt.servers ?? [] }, 60000)
    : rpc('session/new', { cwd, mcpServers: opt.servers ?? [] }, 60000).then(r => { sessionId = r.sessionId; return r; });

  try {
    await openSession();
  } catch (e) {
    if (e.code === -32000) {
      if (await tryKeyAuth(hello?.authMethods)) await openSession();
      else throw Object.assign(Error(
        'Devin ACP 需要登录：请先在这台电脑上 `devin auth login`（或在 Devin.app 登录）后重试'),
        { code: -32000 });
    } else if (e.code === -32015) {
      throw Object.assign(Error('该会话正在被 Devin 桌面或其他客户端使用（已锁定），稍后重试'), { code: -32015 });
    } else throw e;
  }
  emit({ type: 'init', session_id: sessionId });

  stage = 'prompt';
  const r = await rpc('session/prompt', {
    sessionId, prompt: [{ type: 'text', text: opt.prompt }],
  }, 20 * 60 * 1000);
  stage = 'finished';
  permissions.clear();
  done(r?.stopReason === 'refusal' || r?.stopReason === 'cancelled' ? 'error' : 'success',
    reply || '(无文本输出)', sessionId);
};

main().catch((e) => {
  done('error', e?.message ?? String(e), sessionId || undefined);
}).finally(() => {
  try { child.stdin.end(); } catch {}
  setTimeout(() => { try { child.kill(); } catch {} process.exit(0); }, 1200).unref();
});
