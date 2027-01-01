// One supervised app-server turn. Emit the exec JSONL events consumed by the
// Worker while keeping the native approval request pending for the phone.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ccSelection, chatgptConfig } from '../cc-switch.mjs';
import { readAccount } from './account-info.mjs';

let input = '';
for await (const data of process.stdin) input += data;
const { command, argv, prompt, images = [], audio = [], extraPaths = [], sessionId, model, effort, modelProvider, workbenchCLI,
  chatgptPin, inspect, fullAccess, sideQuestion, cwd, hookStates, executionCard } = JSON.parse(input);
const cliEnv = { ...process.env };
if (inspect) {
  cliEnv.CODEX_HOME = cwd;
  cliEnv.HOME = cwd;
  cliEnv.USERPROFILE = cwd;
}
let server, stopping = false;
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
function finish(error, code) {
  if (finished) return;
  finished = true;
  if (error && chatgptPin) process.exitCode = 1;
  emit(error ? { type: 'turn.failed', error: { code, message: String(error) } } : { type: 'turn.completed' });
  const child=server;
  if(child){
    // Windows descendants may retain the pipes after app-server exits.
    child.stdin.end();
    child.stdout.destroy();
    child.stderr?.destroy();
    setTimeout(()=>child.kill(),1500).unref();
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => {
  stopping = true;
  server?.kill(signal);
});
async function initialize() {
  for (let attempt = 0; ; attempt++) {
    if (stopping) throw new Error('Codex stopped');
    // Snapshot the environment before installing the approval card. The
    // native CLI must not acquire its control credentials even on retry.
    const child = server = spawn(command, argv, { cwd, env:cliEnv,
      stdio:['pipe','pipe',chatgptPin ? 'pipe' : 'ignore'] });
    let ready = false, diagnostic = '';
    child.stderr?.on('data', chunk => {
      if (!ready) diagnostic = (diagnostic + chunk).slice(-4096);
    });
    child.on('error', error => finish(error.message));
    child.stdin.on('error', error => { if (ready || error.code !== 'EPIPE') finish(error.message); });
    child.on('close', () => {
      const error = new Error('Codex app-server exited before turn completion');
      if (ready && !finished) finish(error.message);
      for (const {reject} of pending.values()) reject(error);
      pending.clear();
    });
    createInterface({input:child.stdout}).on('line', handleLine);
    try {
      await call('initialize', { clientInfo: { name: workbenchCLI ? 'agent-link-workbench' : 'agent-link', version: '1' }, capabilities: { experimentalApi: true } });
      ready = true;
      return;
    } catch (error) {
      // Fresh Codex homes can race during schema creation. Retry once,
      // exclusively before any account, thread or turn RPC has been sent.
      if (attempt || !chatgptPin || finished || stopping || child.exitCode === null ||
          !diagnostic.includes('failed to initialize sqlite state runtime')) throw error;
      await new Promise(resolve => setTimeout(resolve, 350));
    }
  }
}
function call(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

// Resolve only after validating the app-server configuration. Neither the
// launcher command line nor the task journal ever contains account tokens.
const signInError = 'Codex 无法在独立会话中使用该账号，请检查 CLI 版本和 CC Switch 登录状态。';
let activeLogin;
function resolveLogin() {
  const route = ccSelection('codex', chatgptPin, () => { throw new Error(signInError); });
  // The parent validates the selected model against its in-memory catalog.
  // This process independently verifies the login binding, including refresh.
  if (!route?.chatgpt) throw new Error(signInError);
  const {accessToken,chatgptAccountId} = route.chatgpt;
  return {accessToken,chatgptAccountId,chatgptPlanType:null};
}
async function signIn() {
  const {config} = await call('config/read', {cwd,includeLayers:false});
  if (Object.entries(chatgptConfig).some(([key,value])=>config?.[key] !== value) ||
      modelProvider !== 'openai' || (await call('account/read',{refreshToken:false})).account) throw new Error(signInError);
  const login = resolveLogin();
  const response = await call('account/login/start', {type:'chatgptAuthTokens',...login});
  if (response.type !== 'chatgptAuthTokens') throw new Error(signInError);
  const {account} = await call('account/read',{refreshToken:false});
  if (account?.type !== 'chatgpt') throw new Error(signInError);
  activeLogin = login;
  return account.planType;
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
function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id != null && !msg.method) {
    const reply = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reply?.reject(new Error(msg.error.message)); else reply?.resolve(msg.result);
    return;
  }
  const p = msg.params ?? {};
  if (chatgptPin && msg.method === 'account/chatgptAuthTokens/refresh' && msg.id != null) {
    // CC Switch or the CLI owns refresh. Only reuse a newer snapshot of
    // the pinned user and workspace. Never redeem their refresh token.
    try {
      const next = resolveLogin();
      if (!activeLogin || (p.previousAccountId && p.previousAccountId !== activeLogin.chatgptAccountId) ||
          next.chatgptAccountId !== activeLogin.chatgptAccountId || next.accessToken === activeLogin.accessToken) {
        throw new Error(signInError);
      }
      activeLogin = next;
      send({id:msg.id,result:next});
    } catch { finish(signInError, 'CC_LOGIN_EXPIRED'); }
    return;
  }
  if (activeLogin && msg.method === 'account/updated' && p.authMode !== 'chatgptAuthTokens') {
    finish(signInError, 'CC_LOGIN_UNAVAILABLE');
    return;
  }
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
}
async function runTurn() {
  const sandbox = sideQuestion ? 'read-only' : fullAccess ? 'danger-full-access' : 'workspace-write';
  const expected = sideQuestion ? 'readOnly' : fullAccess ? 'dangerFullAccess' : 'workspaceWrite';
  const approvalPolicy = sideQuestion || fullAccess ? 'never' : 'on-request';
  const options = { cwd, model, ...(modelProvider ? {modelProvider} : {}), approvalPolicy, approvalsReviewer: 'user', sandbox,
    config: { ...(extraPaths.length && !sideQuestion ? {'sandbox_workspace_write.writable_roots':extraPaths} : {}), bypass_hook_trust: true, 'hooks.state': hookStates } };
  const thread = sessionId ? await call('thread/resume', { ...options, threadId: sessionId })
    : await call('thread/start', options);
  if (modelProvider && thread.modelProvider !== modelProvider) throw new Error('Codex provider changed');
  if (chatgptPin && thread.model && thread.model !== model) throw new Error('Codex model changed');
  threadId = thread.thread.id;
  if (realpathSync(thread.cwd) !== realpathSync(cwd)) throw new Error('Codex workspace changed');
  if (sessionId && threadId !== sessionId) throw new Error('Codex resumed a different thread');
  if (thread.approvalPolicy !== approvalPolicy || thread.approvalsReviewer !== 'user' || thread.sandbox?.type !== expected) throw new Error('Codex workspace approval policy unavailable');
  if (finished) throw new Error(signInError);
  emit({ type: 'thread.started', thread_id: threadId });
  await call('turn/start', { threadId, model, ...(effort ? { effort } : {}), input: [{ type: 'text', text: prompt }, ...images.map(path => ({type:'localImage', path})),
    ...audio.map(path => ({type:'localAudio', path}))] });
}
try {
  await initialize();
  send({ method: 'initialized' });
  const plan = chatgptPin ? await signIn() : undefined;
  if (inspect) {
    if (!activeLogin) throw new Error(signInError);
    const info = await readAccount(call,plan);
    if (!finished) {
      finished = true;
      emit({type:'account.info',info});
      server.kill();
    }
  } else await runTurn();
} catch (error) {
  if (chatgptPin && !activeLogin) finish(signInError, 'CC_LOGIN_UNAVAILABLE');
  else finish(error.message);
}
