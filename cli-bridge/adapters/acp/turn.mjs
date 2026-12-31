import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ACPClient, catalog, currentModel, currentEffort, select } from './client.mjs';
import { readSession, writeSession, replayCollector, accountScope } from './state.mjs';

const emit = value => console.log(JSON.stringify(value));
const payload = JSON.parse(process.argv[2] ?? readFileSync(0, 'utf8'));
const { provider, prompt, model, effort, sideQuestion, approval, mode } = payload;
const account = provider.scope ?? accountScope(provider);
const cwd = process.cwd();
let sessionId = payload.sessionId;
let stopped = false, running = false, denied = false;
const cancelled = () => ({ outcome: { outcome: 'cancelled' } });
let client;
const cursorDefault = () => {
  try { return JSON.parse(readFileSync(join(homedir(), '.cursor', 'acp-config.json'), 'utf8')).selectedModelVariantId; }
  catch { return undefined; }
};
let originalDefault, selectedDefault;
async function restoreCursorDefault() {
  if (!originalDefault || !selectedDefault || originalDefault === selectedDefault ||
      cursorDefault() !== selectedDefault || accountScope(provider) !== account) return;
  const restore = new ACPClient(provider, cwd);
  try {
    await restore.initialize();
    const state = await restore.open(cwd);
    writeSession(provider, { id: state.sessionId, cwd, probe: true });
    // Another CLI may have changed its preferences since our turn began.
    if (cursorDefault() === selectedDefault) await select(restore, state.sessionId, state, originalDefault);
  } finally { restore.close(); }
}
let progress = '', latestOptions;
const replay = replayCollector();
const pending = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Reuse the Worker's existing phone input card API; the credential grants
// only task input/file operations, never a phone approval response.
async function permission(params) {
  if (!running || stopped || sideQuestion || !approval || params?.sessionId !== sessionId) {
    if (running) denied = true;
    return cancelled();
  }
  const options = Array.isArray(params.options) ? params.options.filter(item => typeof item.optionId === 'string' && typeof item.name === 'string').slice(0, 8) : [];
  if (!options.length) { denied = true; return cancelled(); }
  const labels = options.map((item, index) => `${index + 1}. ${item.name.slice(0, 120)}`);
  const requestId = randomUUID();
  const port = Number(approval.PAC_BRIDGE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return cancelled();
  const base = `http://127.0.0.1:${port}/local/v1/tasks/${encodeURIComponent(approval.PAC_TASK_ID)}/input-requests`;
  const headers = { authorization: `Bearer ${readFileSync(approval.PAC_FILES_KEY_FILE, 'utf8').trim()}`,
    'x-worker-local-store': approval.PAC_STORE_ID, 'content-type': 'application/json' };
  try {
    const res = await fetch(base, { method: 'POST', headers, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ inputRequestId: requestId, method: 'item/requestApproval', title: params.toolCall?.title || 'ACP Agent 请求授权',
        options: labels, blocking: true }) });
    if (!res.ok) throw new Error('Approval card unavailable');
    const deadline = Date.now() + 275000;
    while (!stopped && Date.now() < deadline) {
      const response = await fetch(base, { headers, signal: AbortSignal.timeout(5000) });
      if (!response.ok) break;
      const row = (await response.json()).items?.find(item => item.inputRequestId === requestId);
      if (row?.state === 'RESPONDED') {
        const index = labels.indexOf(row.answer?.decision ?? row.answer?.value);
        if (index >= 0) return { outcome: { outcome: 'selected', optionId: options[index].optionId } };
        break;
      }
      if (!row || row.state !== 'PENDING') break;
      await delay(500);
    }
  } catch { /* An unreachable/cancelled card cannot grant tool access. */ }
  denied = true;
  return cancelled();
}
function update(params) {
  if (sessionId && params?.sessionId !== sessionId) return;
  if (!sessionId) { pending.push(params); return; }
  const value = params?.update;
  if (value?.sessionUpdate === 'config_option_update') latestOptions = value.configOptions;
  if (!running) { replay.update(params); return; }
  if (value?.sessionUpdate === 'agent_message_chunk' && value.content?.type === 'text') {
    progress += value.content.text || '';
    emit({ type: 'text', text: progress });
  } else if (value?.sessionUpdate === 'tool_call' || value?.sessionUpdate === 'tool_call_update') {
    if (typeof value.toolCallId === 'string') emit({ type: 'tool', id: value.toolCallId, title: value.title, status: value.status });
  }
}
function stop() {
  if (stopped) return;
  stopped = true;
  if (running && sessionId && !client.closed) {
    try { client.notify('session/cancel', { sessionId }); } catch {}
    // ACP v1 cancellation settles the pending prompt. Bound an unresponsive agent.
    setTimeout(() => client.close(), 1500).unref();
  } else client?.close();
}
process.on('SIGTERM', stop); process.on('SIGINT', stop);
if (process.channel) {
  process.on('message', message => { if (message?.type === 'cancel-turn') stop(); });
  process.channel.unref();
}
try {
  if (accountScope(provider) !== account) throw new Error("ACP_ACCOUNT_CHANGED");
  client = new ACPClient(provider, cwd, { update, permission });
  const capabilities = await client.initialize();
  if (mode === 'catalog') {
    let state;
    let models;
    if (provider.id === 'acp-cursor' && provider.discovered) {
      const result = await client.request('cursor/list_available_models', {}).catch(() => null);
      if (Array.isArray(result?.models)) {
        models = result.models.map(item => ({
          modelRef: item.value + '[' + item.configOptions.map(option => option.id + '=' + option.currentValue).join(',') + ']',
          displayName: item.name, imageInput: false,
        }));
      }
    }
    if (models?.length) {
      emit({ models, capabilities });
    } else {
    if (capabilities.sessionCapabilities?.options) state = await client.request('session/options', { cwd });
    else {
      state = await client.open(cwd);
      sessionId = state.sessionId;
      // Empty catalog probes must never appear as user conversations.
      writeSession(provider, { id: sessionId, cwd, probe: true });
      if (capabilities.sessionCapabilities?.close) await client.request('session/close', { sessionId }).catch(() => {});
    }
    if (sessionId) for (const event of pending.splice(0)) update(event);
    if (latestOptions && !state.configOptions?.length) state.configOptions = latestOptions;
    emit({ models: catalog(state), capabilities });
    }
  } else {
    if (provider.id === "acp-cursor" && provider.discovered) originalDefault = cursorDefault();
    let state = await client.open(cwd, sessionId) ?? {};
    sessionId = sessionId || state.sessionId;
    if (sessionId) for (const event of pending.splice(0)) update(event);
    if (latestOptions && !state.configOptions?.length) state.configOptions = latestOptions;
    const remembered = readSession(provider, sessionId);
    state = await select(client, sessionId, state, model || remembered?.model, effort || remembered?.effort);
    if (originalDefault) selectedDefault = cursorDefault();
    if (accountScope(provider) !== account) throw new Error('ACP_ACCOUNT_CHANGED');
    if (stopped) throw new Error('ACP turn cancelled before prompt');
    const old = readSession(provider, sessionId);
    const previous = replay.rows.length ? replay.rows : (old?.messages ?? []);
    const row = { id: sessionId, cwd, title: old?.title || previous.find(item => item.role === 'user')?.text.split('\n', 1)[0].slice(0, 160) || prompt.split('\n', 1)[0].slice(0, 160),
      at: new Date().toISOString(), model: currentModel(state), effort: currentEffort(state), messages: previous, ...(sideQuestion || old?.sideQuestion ? { sideQuestion: true } : {}) };
    // Make the real native handle durable before sending. Never manufacture a
    // second session if the requested resume failed.
    writeSession(provider, row);
    emit({ type: 'init', session_id: sessionId, model: row.model, effort: row.effort });
    running = true;
    const result = await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, 60 * 60 * 1000);
    running = false;
    const messages = [...previous, { role: 'user', text: prompt, at: new Date().toISOString() }];
    if (progress) messages.push({ role: 'assistant', text: progress, at: new Date().toISOString() });
    writeSession(provider, { ...row, at: new Date().toISOString(), messages });
    if (stopped || result.stopReason === 'cancelled') throw new Error('ACP turn cancelled');
    if (result.stopReason !== 'end_turn' && result.stopReason !== 'stop_sequence') throw new Error(`ACP turn stopped: ${result.stopReason || 'unknown'}`);
    if (denied && !progress) throw new Error('ACP permission was not granted');
    await restoreCursorDefault().catch(() => {});
    emit({ type: 'result', ok: true, text: progress, session_id: sessionId });
  }
} catch (err) {
  if (mode === 'catalog') {
    const message = String(err.message ?? '');
    const error = /authentication|api key|not logged in/i.test(message) ? 'ACP_LOGIN_REQUIRED'
      : /trust required|workspace trust/i.test(message) ? 'ACP_WORKSPACE_TRUST_REQUIRED'
      : /protocol version/i.test(message) ? 'ACP_PROTOCOL_UNSUPPORTED' : 'ACP_PROBE_FAILED';
    emit({ models: [], error });
  }
  else emit({ type: 'result', ok: false, text: String(err.message || 'ACP turn failed'), ...(sessionId ? { session_id: sessionId } : {}) });
  process.exitCode = 1;
} finally { client?.close(); if (mode !== "catalog") await restoreCursorDefault().catch(() => {}); }
