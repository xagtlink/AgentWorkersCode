// ACP v1 JSON-RPC over newline-delimited stdio. The agent owns its tools,
// history and permissions; do not advertise client filesystem/terminal access.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isAbsolute } from 'node:path';
import { accessSync, constants, statSync, realpathSync } from 'node:fs';

export const sessionIdValid = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{5,127}$/.test(id);
export function executable(command) {
  try { return isAbsolute(command) && statSync(command).isFile() && (accessSync(command, constants.X_OK), true); }
  catch { return false; }
}
export class ACPClient {
  constructor(provider, cwd, { update = () => {}, permission = async () => ({ outcome: { outcome: 'cancelled' } }) } = {}) {
    if (!executable(provider.command)) throw new Error('ACP command is unavailable');
    this.update = update;
    this.permission = permission;
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(WORKER_LOCAL_TOKEN|PAC_(BRIDGE_PORT|TASK_ID|STORE_ID|FILES_KEY_FILE)|XAGT_BOT_TOKEN|XAGT_CC_.*|CC_SWITCH_.*)$/i.test(key)) delete env[key];
    }
    const args = [...provider.args];
    // Only the exact directory registered by the owner may be trusted.
    if (provider.id === 'acp-cursor' && provider.discovered && process.env.XAGT_ACP_APPROVED_PROJECT &&
        realpathSync(cwd) === realpathSync(process.env.XAGT_ACP_APPROVED_PROJECT)) args.push('--trust');
    delete env.XAGT_ACP_APPROVED_PROJECT;
    delete env.XAGT_ACP_STATE_ROOT;
    this.child = spawn(provider.command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32' });
    this.child.stderr.resume(); // Vendor diagnostics may contain account details.
    this.child.on('error', err => this.fail(err));
    this.child.on('close', () => this.fail(new Error('ACP agent disconnected')));
    this.child.stdin.on('error', err => this.fail(err));
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', line => {
      if (Buffer.byteLength(line) > 16 * 1024 * 1024) return this.fail(new Error('ACP message exceeds size limit'));
      let message; try { message = JSON.parse(line); } catch { return this.fail(new Error('Malformed ACP JSON-RPC message')); }
      void this.receive(message).catch(err => this.fail(err));
    });
  }
  send(message) {
    if (this.closed) throw new Error('ACP agent disconnected');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  request(method, params, timeout = 20000) {
    if (this.closed) return Promise.reject(new Error('ACP agent disconnected'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error(`ACP ${method} timed out`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }
  notify(method, params) { this.send({ method, params }); }
  async receive(message) {
    if (!message || message.jsonrpc !== '2.0' || Array.isArray(message)) throw new Error('Invalid ACP JSON-RPC envelope');
    if (message.method) {
      if (message.method === 'session/update' && message.id === undefined) {
        this.update(message.params); return;
      }
      if (message.id === undefined) return;
      if (message.method === 'session/request_permission') {
        const result = await this.permission(message.params);
        if (!this.closed) this.send({ id: message.id, result });
      } else {
        this.send({ id: message.id, error: { code: -32601, message: 'Client method not supported' } });
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id); clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(`ACP request rejected (${message.error.code}): ${String(message.error.message ?? '').slice(0, 500)}`));
    else if (Object.hasOwn(message, 'result')) pending.resolve(message.result);
    else pending.reject(new Error('ACP response missing result'));
  }
  async initialize() {
    const result = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xagt-link', version: '1' } });
    if (result?.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version ${result?.protocolVersion}`);
    this.capabilities = result.agentCapabilities ?? {};
    return this.capabilities;
  }
  async open(cwd, sessionId, { replay = false } = {}) {
    const params = { cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}) };
    if (!sessionId) {
      const result = await this.request('session/new', params);
      if (!sessionIdValid(result?.sessionId)) throw new Error('ACP did not return a valid native session ID');
      return result;
    }
    if (!sessionIdValid(sessionId)) throw new Error('Invalid ACP native session ID');
    if (this.capabilities.loadSession) return this.request('session/load', params, 60000);
    if (!replay && this.capabilities.sessionCapabilities?.resume) return this.request('session/resume', params);
    throw new Error('ACP provider does not support native session restore');
  }
  fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(err); }
    this.pending.clear();
    this.lines?.close();
    this.child.stdin.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const terminate = signal => {
        try {
          if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal);
          else this.child.kill(signal);
        } catch { /* Already exited. */ }
      };
      terminate('SIGTERM');
      const timer = setTimeout(() => terminate('SIGKILL'), 1000); timer.unref();
      this.child.once('exit', () => clearTimeout(timer));
    }
  }
  close() { this.fail(new Error('ACP client closed')); }
}

const option = (state, category) => (state?.configOptions ?? []).find(item => item.type === 'select' && item.category === category);
const values = item => (item?.options ?? []).flatMap(entry => Array.isArray(entry.options) ? entry.options : [entry]);
export function catalog(state) {
  const selected = option(state, 'model');
  const efforts = values(option(state, 'thought_level')).map(entry => entry.value).filter(value => typeof value === 'string');
  const rows = selected ? values(selected).map(entry => ({ modelRef: entry.value, displayName: entry.name || entry.value }))
    : (state?.models?.availableModels ?? []).map(entry => ({ modelRef: entry.modelId, displayName: entry.name || entry.modelId }));
  return rows.filter(row => typeof row.modelRef === 'string' && row.modelRef.length).map(row => ({ ...row, imageInput: false, ...(efforts.length ? { efforts } : {}) }));
}
export const currentModel = state => option(state, 'model')?.currentValue ?? state?.models?.currentModelId;
export const currentEffort = state => option(state, 'thought_level')?.currentValue;
export async function select(client, sessionId, state, model, effort) {
  if (model && !catalog(state).some(row => row.modelRef === model)) throw new Error('ACP model unavailable in this session');
  if (model && currentModel(state) !== model) {
    const selected = option(state, 'model');
    if (selected) {
      const result = await client.request('session/set_config_option', { sessionId, configId: selected.id, value: model });
      state = { ...state, configOptions: result?.configOptions ?? [] };
      if (currentModel(state) !== model) throw new Error('ACP did not confirm the requested model');
    } else {
      await client.request('session/set_model', { sessionId, modelId: model });
      state = { ...state, models: { ...state.models, currentModelId: model } };
    }
  }
  if (effort) {
    const selected = option(state, 'thought_level');
    if (!values(selected).some(entry => entry.value === effort)) throw new Error('ACP reasoning effort unavailable for this model');
    if (selected.currentValue !== effort) {
      const result = await client.request('session/set_config_option', { sessionId, configId: selected.id, value: effort });
      state = { ...state, configOptions: result?.configOptions ?? [] };
      if (currentEffort(state) !== effort) throw new Error('ACP did not confirm the requested reasoning effort');
    }
  }
  return state;
}
