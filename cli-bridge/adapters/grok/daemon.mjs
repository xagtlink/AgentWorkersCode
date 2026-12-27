// The desktop's AgentHostService speaks Connect JSON over HTTP/2 on a local
// Unix socket. Keep the schema check at this boundary; never start or replace
// the owner's daemon, or use the Cursor CLI as a fallback.
import http2 from 'node:http2';
import { createConnection } from 'node:net';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const root = () => join(homedir(), '.grok', 'agent-host-daemon');
const socket = () => join(root(), 'daemon.sock');
export const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id);
export function available() {
  try {
    const stat = lstatSync(socket());
    return stat.isSocket() && (process.getuid === undefined || stat.uid === process.getuid());
  } catch { return false; }
}
const MAX_FRAME = 32 * 1024 * 1024;
const path = method => `/agent.v1.AgentHostService/${method}`;
function connect() {
  if (!available()) throw new Error('Grok Build 桌面 Daemon 未运行');
  const client = http2.connect('http://localhost', { createConnection: () => createConnection(socket()) });
  client.on('error', () => {});
  return client;
}
function errorFrom(value) {
  return new Error(`Grok Build RPC ${value?.code || 'failed'}: ${String(value?.message || 'request failed').slice(0, 500)}`);
}
export async function rpc(method, payload, timeout = 15000, signal) {
  const client = connect();
  try {
    const stream = client.request({ ':method': 'POST', ':path': path(method),
      'content-type': 'application/json', 'connect-protocol-version': '1' }, { signal });
    stream.setTimeout(timeout, () => stream.destroy(new Error('Grok Build RPC timeout')));
    stream.end(JSON.stringify(payload));
    const parts = []; let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_FRAME) throw new Error('Grok Build response too large');
      parts.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (value.code) throw errorFrom(value);
    return value;
  } finally { client.destroy(); }
}
export async function respond(sessionId, interactionId, answer) {
  const result = await rpc('RespondToInteraction', { sessionId, interactionId, ...answer }, 5000);
  if (result.status === 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED') return true;
  if (['AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED',
       'AGENT_HOST_INTERACTION_RESPONSE_STATUS_NOT_FOUND'].includes(result.status)) return false;
  throw new Error('Unconfirmed Grok interaction');
}

export function webDecision(operation, id, allow) {
  const key = operation === 'search' ? 'webSearchRequestResponse' : 'webFetchRequestResponse';
  return { interactionResponse: { id, [key]: allow
    ? { approved: {} } : { rejected: { reason: 'Skipped by user' } } } };
}

export async function handshake() {
  // The installed desktop enables local-loop; other builds may disable it.
  // Probe both postures without changing daemon settings.
  for (const desiredLocalLoopEnabled of [true, false]) {
    try {
      const info = await rpc('GetDaemonInfo', { expectedApiSchemaRevision: '1', desiredLocalLoopEnabled });
      if (info.apiSchemaRevision !== '1') throw new Error('Grok Build unsupported API schema');
      return info;
    } catch (err) {
      if (desiredLocalLoopEnabled && String(err.message).includes('local_loop_enabled mismatch')) continue;
      throw err;
    }
  }
}
export async function* attach(sessionId, { turnId, signal, timeout = 60000, clientInstanceId = randomUUID() } = {}) {
  if (!validId(sessionId)) throw new Error('Invalid Grok session');
  const client = connect();
  try {
    const stream = client.request({ ':method': 'POST', ':path': path('AttachSession'),
      'content-type': 'application/connect+json', 'connect-protocol-version': '1' }, { signal });
    stream.setTimeout(timeout, () => stream.destroy(new Error('Grok Build event stream timeout')));
    const payload = Buffer.from(JSON.stringify({ sessionId, ...(turnId ? { turnId } : {}),
      clientInstanceId, includeSavedConversationState: true }));
    const header = Buffer.alloc(5); header.writeUInt32BE(payload.length, 1);
    stream.end(Buffer.concat([header, payload]));
    let pending = Buffer.alloc(0);
    for await (const chunk of stream) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5) {
        const flags = pending[0], length = pending.readUInt32BE(1);
        if (length > MAX_FRAME) throw new Error('Grok Build event too large');
        if (pending.length < 5 + length) break;
        const value = JSON.parse(pending.subarray(5, 5 + length).toString('utf8'));
        pending = pending.subarray(5 + length);
        if (flags === 2) { if (value.error) throw errorFrom(value.error); return; }
        if (flags !== 0) throw new Error('Unsupported Grok Build event encoding');
        yield value;
      }
    }
    if (pending.length) throw new Error('Truncated Grok Build event');
  } finally { client.destroy(); }
}
export async function listSessions() {
  const rows = []; let cursor;
  do {
    const value = await rpc('ListSessions', { allWorkspaces: true, ...(cursor ? { cursor } : {}) });
    rows.push(...(value.sessions ?? []));
    const next = value.nextCursor;
    if (!next || next === cursor) break;
    cursor = next;
  } while (rows.length < 10000);
  return rows;
}
export async function modelCatalog() {
  const value = await rpc('ListModels', {});
  return (value.models ?? []).filter(model => typeof model.modelId === 'string' && model.modelId.length)
    .map(model => ({ modelRef: model.modelId, displayName: model.displayName || model.modelId, imageInput: false }));
}

// ConversationState stores ordered turn and step blob references. Read the
// public-message fields of the native protobuf structures only, keeping the
// native turn ID and chronology even after context compaction. Unknown wire
// fields are skipped. The daemon supplies the blobs through its read API.
function fields(data) {
  const output = new Map(); let offset = 0;
  const varint = () => {
    let n = 0n, shift = 0n;
    while (offset < data.length && shift < 70n) {
      const byte = data[offset++]; n |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return n;
      shift += 7n;
    }
    throw new Error('Invalid Grok Build protobuf');
  };
  while (offset < data.length) {
    const tag = Number(varint()), field = tag >>> 3, wire = tag & 7;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const length = Number(varint());
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) throw new Error('Invalid Grok Build blob');
      value = data.subarray(offset, offset += length);
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > data.length) throw new Error('Invalid Grok Build blob');
      continue;
    } else throw new Error('Unsupported Grok Build protobuf field');
    if (!output.has(field)) output.set(field, []);
    output.get(field).push(value);
  }
  return output;
}
const one = (map, field) => map.get(field)?.[0];
const string = value => Buffer.isBuffer(value) ? value.toString('utf8') : '';
const date = value => typeof value === 'bigint' && value > 0n ? new Date(Number(value)).toISOString() : undefined;
const id64 = value => Buffer.isBuffer(value) && value.length === 32 ? value.toString('base64') : null;
export function blobReader(sessionId, signal) {
  const cache = new Map();
  return async ids => {
    const missing = [...new Set(ids)].filter(id => id && !cache.has(id));
    for (let i = 0; i < missing.length; i += 32) {
      const result = await rpc('GetSessionBlobs', { sessionId, blobIds: missing.slice(i, i + 32) }, 15000, signal);
      for (const blob of result.blobs ?? []) cache.set(blob.blobId, Buffer.from(blob.data, 'base64'));
    }
    return ids.map(id => { if (!cache.has(id)) throw new Error('Grok Build transcript blob missing'); return cache.get(id); });
  };
}
// AgentHost v1 ToolCall.shell_tool_call. Only expose command and public
// result fields. In particular, never follow output_location paths.
function shellStep(raw) {
  if (!Buffer.isBuffer(raw)) return;
  try {
    const tool = fields(raw);
    const shell = fields(one(tool, 1));
    const args = fields(one(shell, 1) ?? Buffer.alloc(0));
    const result = fields(one(shell, 2) ?? Buffer.alloc(0));
    const kind = [1, 2, 3, 4, 5, 7].find(k => result.has(k));
    const detail = fields(one(result, kind) ?? Buffer.alloc(0));
    const command = string(one(args, 1)) || string(one(detail, 1));
    const id = string(one(tool, 57)) || string(one(args, 4));
    const blocked = kind === 7 && string(one(detail, 3)) === 'Command blocked by permissions configuration';
    if (!command || !id) return { blocked };
    const call = { id, command: command.slice(0, 8192), blocked };
    if (!kind) return call;
    let output;
    if (kind <= 2) {
      const text = n => string(one(detail, n));
      const combined = text(kind === 1 ? 10 : 9) || [text(5), text(6)].filter(Boolean).join('\n')
        || [text(kind === 1 ? 15 : 13), text(kind === 1 ? 16 : 14)].filter(Boolean).join('\n…\n');
      const code = one(detail, 3);
      const status = text(4) ? 'signal ' + text(4) : typeof code === 'bigint' ? 'exit ' + BigInt.asIntN(32, code)
        : kind === 1 ? 'exit 0' : 'failed';
      output = [combined.trimEnd(), status].filter(Boolean).join('\n');
    } else {
      const label = { 3: 'timeout', 4: 'rejected', 5: 'spawn error', 7: 'permission denied' }[kind];
      output = [label, string(one(detail, 3))].filter(Boolean).join(': ');
    }
    return { ...call, failed: kind !== 1, output: output.length > 4000 ? '…\n' + output.slice(-3998) : output };
  } catch { return; } // Unknown variants must not break history.
}
// AgentHost acknowledges the run. After an interaction, the saved
// AgentConversationTurnStructure.request_id (3) can differ from run.run_id
// (17.1). Only fall back to request_id when there is no run record.
function savedTurnId(turn) {
  const run = one(turn, 17);
  if (run === undefined) return string(one(turn, 3));
  try { return string(one(fields(run), 1)); }
  catch { return ''; } // An unreadable run cannot identify a live reply.
}
export async function decodeTurns(state, getBlobs, targetTurnId, includeShell = false) {
  const refs = state.turns ?? [];
  const result = [];
  const turns = await getBlobs(refs);
  for (const raw of turns) {
    const turn = fields(one(fields(raw), 1) ?? Buffer.alloc(0));
    const turnId = savedTurnId(turn);
    if (targetTurnId && turnId !== targetTurnId) continue;
    const userRef = id64(one(turn, 1));
    const stepRefs = (turn.get(2) ?? []).map(id64).filter(Boolean);
    if (!userRef) continue;
    const [userBlob, ...steps] = await getBlobs([userRef, ...stepRefs]);
    const user = fields(userBlob);
    let userText = string(one(user, 1));
    const external = id64(one(user, 18));
    if (!userText && external) userText = string((await getBlobs([external]))[0]);
    if (userText) result.push({ role: 'user', text: userText, at: date(one(user, 25)), turnId });
    for (const step of steps) {
      const entry = fields(step);
      const shell = includeShell && shellStep(one(entry, 2));
      if (shell) result.push({ role: 'tool', shell, turnId });
      const assistant = one(entry, 1);
      if (!Buffer.isBuffer(assistant)) continue;
      const message = fields(assistant), text = string(one(message, 1));
      if (text) result.push({ role: 'assistant', text, at: date(one(message, 2)), turnId });
    }
  }
  return result;
}
export async function snapshot(sessionId, signal) {
  for await (const event of attach(sessionId, { timeout: 15000, signal })) {
    if (event.conversationState) return event.conversationState;
  }
  throw new Error('Grok Build did not return session history');
}
