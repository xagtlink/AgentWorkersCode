// One supervised app-server turn. Emit the exec JSONL events consumed by the
// Worker while keeping the native approval request pending for the phone.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

let input = '';
for await (const data of process.stdin) input += data;
const { command, argv, prompt, images = [], sessionId, model, modelProvider, workbenchCLI, cwd, hookStates, executionCard } = JSON.parse(input);
const server = spawn(command, argv, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
// The execution gets its own ordinary phone input card. Its CLI receives
// neither a coordinator credential nor the worker's approval transport.
let requestExecutionApproval;
if (executionCard) {
  Object.assign(process.env, executionCard.env);
  ({ requestToolApproval: requestExecutionApproval } = await import(pathToFileURL(executionCard.module).href));
}
const pending = new Map();
let nextId = 0;
let threadId = sessionId;
let finished = false;
const emit = row => process.stdout.write(JSON.stringify(row) + '\n');
const send = row => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...row }) + '\n');
function finish(error) {
  if (finished) return;
  finished = true;
  emit(error ? { type: 'turn.failed', error: { message: String(error) } } : { type: 'turn.completed' });
  // Windows MCP children can retain inherited pipe handles after the server
  // exits. Close our readers explicitly and give the server time to drain.
  server.stdin.end();
  server.stdout.destroy();
  setTimeout(()=>server.kill(),1500).unref();
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => server.kill(signal));
server.on('error', error => finish(error.message));
server.stdin.on('error', error => finish(error.message));
server.on('exit', () => { if (!finished) finish('Codex app-server exited before turn completion'); });
function call(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

async function decide(method, params) {
  const permissionsRequest = method === 'item/permissions/requestApproval';
  const deny = permissionsRequest ? { permissions: {}, scope: 'turn' } : { decision: 'decline' };
  if (!permissionsRequest && method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
    throw new Error('Unsupported server request');
  }
  if (!threadId || params.threadId !== threadId) return deny;
  const details = Object.fromEntries(['command','cwd','grantRoot','reason','additionalPermissions','networkApprovalContext','permissions']
    .filter(key => params[key] != null).map(key => [key, params[key]]));
  if (!Object.keys(details).length || JSON.stringify(details).length > 8000) return deny;
  const tool = permissionsRequest ? 'request_permissions' : (method === 'item/commandExecution/requestApproval' ? 'exec_command' : 'apply_patch');
  const scope = params.permissions ?? params.additionalPermissions ?? params.networkApprovalContext;
  const display = [params.reason, params.grantRoot, scope && JSON.stringify(scope)].filter(Boolean).join(' · ');
  if (display.length > 900 || (permissionsRequest && !params.permissions)) return deny;
  const question = (permissionsRequest ? '允许本轮使用以下权限？ ' : '允许本次操作？ ') + (display || String(params.command || tool).slice(0, 900));
  const accepted = permissionsRequest ? { permissions: params.permissions, scope: 'turn' } : { decision: 'accept' };
  if (requestExecutionApproval) {
    const title = [tool, params.command, params.grantRoot, params.reason, scope && JSON.stringify(scope)].filter(Boolean).join(' · ');
    return await requestExecutionApproval(title.slice(0, 512), tool, JSON.stringify(details)) === '允许' ? accepted : deny;
  }
  const args = { requestKey: randomUUID(), tool, question, details };
  const until = Date.now() + 240000;
  while (!finished && Date.now() < until) {
    const response = await fetch(process.env.AGENT_LINK_BOT_GATEWAY + '/api/xagt/v1/bot-tasks', {
      method: 'POST', headers: { authorization: 'Bearer ' + process.env.XAGT_BOT_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'workspace_approval', arguments: args, threadId }),
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    if (!response.ok) break;
    const state = (await response.json()).result?.state;
    if (state === 'APPROVED') {
      return accepted;
    }
    if (state !== 'PENDING') break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return deny;
}

const messages = new Map();
const lines = createInterface({ input: server.stdout });
lines.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id != null && !msg.method) {
    const reply = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reply?.reject(new Error(msg.error.message)); else reply?.resolve(msg.result);
    return;
  }
  const p = msg.params ?? {};
  if (msg.id != null) {
    decide(msg.method, p).then(result => {
      if (!finished) send({ id: msg.id, result });
    }).catch(() => {
      if (!finished) send({ id: msg.id, error: { code: -32000, message: 'Approval unavailable' } });
    });
    return;
  }
  if (p.threadId !== threadId) return;
  if (msg.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
    const text = (messages.get(p.itemId) ?? '') + p.delta;
    messages.set(p.itemId, text);
    emit({ type: 'item.updated', item: { id: p.itemId, type: 'agent_message', text } });
  }
  if (['item/started', 'item/completed'].includes(msg.method) && p.item) {
    const item = p.item;
    if (msg.method === 'item/completed') messages.delete(item.id);
    const type = item.type.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
    emit({ type: msg.method.replace('/', '.'), item: { ...item, type, aggregated_output: item.aggregatedOutput, exit_code: item.exitCode } });
  }
  if (msg.method === 'turn/completed') finish(p.turn?.status === 'completed' ? undefined : p.turn?.error?.message || 'Turn interrupted');
});
try {
  await call('initialize', { clientInfo: { name: workbenchCLI ? 'agent-link-workbench' : 'agent-link', version: '1' }, capabilities: { experimentalApi: true } });
  send({ method: 'initialized' });
  const options = { cwd, model, ...(modelProvider ? {modelProvider} : {}), approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
    config: { bypass_hook_trust: true, 'hooks.state': hookStates } };
  const thread = sessionId ? await call('thread/resume', { ...options, threadId: sessionId })
    : await call('thread/start', options);
  if (modelProvider && thread.modelProvider !== modelProvider) throw new Error('Codex provider changed');
  threadId = thread.thread.id;
  if (realpathSync(thread.cwd) !== realpathSync(cwd)) throw new Error('Codex workspace changed');
  if (sessionId && threadId !== sessionId) throw new Error('Codex resumed a different thread');
  if (thread.approvalPolicy !== 'on-request' || thread.approvalsReviewer !== 'user' || thread.sandbox?.type !== 'workspaceWrite') throw new Error('Codex workspace approval policy unavailable');
  emit({ type: 'thread.started', thread_id: threadId });
  await call('turn/start', { threadId, input: [{ type: 'text', text: prompt }, ...images.map(path => ({type:'localImage', path}))] });
} catch (error) { finish(error.message); }
