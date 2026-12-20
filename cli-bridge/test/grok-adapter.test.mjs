// Native desktop protocol integration: real Unix HTTP/2, real bridge process,
// fake daemon data. No Cursor executable or store in the test HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';

const HOST = join(dirname(fileURLToPath(import.meta.url)), '..', 'host.mjs');
const TOKEN = 'cli-bridge-test-token-0123456789abcdef';
const existing = 'aaaaaaaa-0000-4000-8000-000000000001';
const archived = 'bbbbbbbb-0000-4000-8000-000000000002';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async fn => {
  for (let i = 0; i < 250; i++) { const result = await fn(); if (result) return result; await delay(40); }
  throw new Error('WAIT_TIMEOUT');
};
const key = () => 'rk-' + randomUUID();
const field = (number, value) => {
  const bytes = Buffer.from(value);
  let size = bytes.length; const length = [];
  while (size >= 128) { length.push((size & 127) | 128); size >>>= 7; }
  length.push(size);
  return Buffer.concat([Buffer.from([number * 8 + 2, ...length]), bytes]);
};
const frame = value => {
  const bytes = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(5);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
};
async function fixture() {
  // A short socket path also works on macOS (104-byte sockaddr_un limit).
  const home = mkdtempSync(join('/tmp', 'grok-fixture-'));
  const workspace = join(home, 'workspace'), foreign = join(home, 'host-work');
  const daemonDir = join(home, '.grok', 'agent-host-daemon');
  mkdirSync(daemonDir, { recursive: true }); mkdirSync(workspace); mkdirSync(foreign);
  const sessions = new Map(), blobs = new Map(), calls = [];
  let incompatible = false;
  const blob = bytes => {
    const hash = createHash('sha256').update(bytes).digest(); blobs.set(hash.toString('base64'), bytes); return hash;
  };
  const append = (session, prompt, answer, turnId = randomUUID()) => {
    const user = blob(field(1, prompt));
    const assistant = blob(field(1, field(1, answer)));
    const turn = blob(field(1, Buffer.concat([field(1, user), field(2, assistant), field(3, turnId)])));
    session.turns.push(turn.toString('base64'));
    session.outcome = 'AGENT_HOST_TURN_OUTCOME_COMPLETED';
    session.turnId = turnId;
    return turnId;
  };
  const create = (sessionId, cwd, title = '') => {
    const session = { sessionId, cwd, title, turns: [], model: 'grok-4.7', updatedAt: '2026-12-18T10:00:00Z' };
    sessions.set(sessionId, session); return session;
  };
  append(create(existing, foreign, 'Original desktop'), 'Remember ANC-42', 'ANC-42');
  create(archived, foreign, 'Archived').isArchived = true;
  const server = http2.createServer();
  const connections = new Set();
  server.on('session', connection => { connections.add(connection); connection.on('close', () => connections.delete(connection)); connection.on('error', () => {}); });
  server.on('stream', async (stream, headers) => {
    stream.on('error', () => {});
    const method = headers[':path'].split('/').at(-1);
    const parts = []; for await (const chunk of stream) parts.push(chunk);
    const raw = Buffer.concat(parts);
    const body = JSON.parse((method === 'AttachSession' ? raw.subarray(5) : raw).toString());
    calls.push({ method, body });
    const session = sessions.get(body.sessionId);
    const reply = value => { stream.respond({ ':status': value.code ? 400 : 200, 'content-type': 'application/json' }); stream.end(JSON.stringify(value)); };
    switch (method) {
      case 'GetDaemonInfo': return reply({ apiSchemaRevision: incompatible ? '2' : '1', daemonVersion: 'fixture' });
      case 'ListModels': return reply({ models: [{ modelId: 'default', displayName: 'Auto' }, { modelId: 'grok-4.7', displayName: 'Grok 4.7' }, { modelId: 'grok-4.6', displayName: 'Grok 4.6' }] });
      case 'ListSessions': return reply({ sessions: [...sessions.values()].filter(row => !row.isArchived).map(row => ({
        sessionId: row.sessionId, title: row.title, updatedAt: row.updatedAt, workspace: { workspacePaths: [row.cwd] },
        status: row.status || 'AGENT_HOST_SESSION_STATUS_IDLE', queuedTurnIds: row.queuedTurnIds,
        queueRevision: row.revision, requestedModel: { modelId: row.model },
      })) });
      case 'CreateSession': create(body.sessionId, body.sessionOptions.workspacePaths[0]); return reply({});
      case 'SetSessionTitle': session.title = body.title; return reply({});
      case 'SendAction': {
        session.turnId = randomUUID();
        session.outcome = session.failCompact ? 'AGENT_HOST_TURN_OUTCOME_FAILED' : 'AGENT_HOST_TURN_OUTCOME_COMPLETED';
        if (!session.noChange && !session.failCompact) session.summaryState = {
          summary: 'fixture summary', summaryArchives: [...(session.summaryState?.summaryArchives ?? []), randomUUID()],
          messageCountAtLastCompaction: session.turns.length,
        };
        return reply({ turnId: session.turnId, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' });
      }
      case 'SendMessage': {
        if (!session) return reply({ code: 'not_found', message: 'no session' });
        session.model = body.requestedModel?.modelId || session.model;
        const id = randomUUID();
        append(session, body.text, `reply:${body.text.includes('Side question') ? 'side answer ANC-42' : body.text.includes('PRIOR-TRANSCRIPT') ? 'handoff ANC-42' : body.text}`, id);
        if (body.text === 'fail turn') session.outcome = 'AGENT_HOST_TURN_OUTCOME_FAILED';
        return reply({ turnId: id });
      }
      case 'GetSessionBlobs': return reply({ blobs: body.blobIds.filter(id => blobs.has(id)).map(id => ({ blobId: id, data: blobs.get(id).toString('base64') })) });
      case 'AttachSession': {
        stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
        stream.write(frame({ eventId: '1', conversationState: { turns: session?.turns ?? [], ...session?.summaryState } }));
        if (session?.changeRevision) session.revision = (session.revision ?? 0) + 1;
        if (body.turnId) {
          if (session.disconnectOnce || session.foreignOnly) {
            session.disconnectOnce = false;
            stream.end(frame({ turnSettled: { turnId: 'older-turn', outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' } }));
            return;
          }
          await delay(100);
          if (!stream.destroyed) stream.write(frame({ eventId: '2', turnSettled: { turnId: session.turnId, outcome: session.outcome } }));
        }
        return;
      }
      case 'InterruptTurn': return reply({ interrupted: true });
      default: return reply({ code: 'unimplemented', message: method });
    }
  });
  await new Promise(resolve => server.listen(join(daemonDir, 'daemon.sock'), resolve));
  const probe = createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, [HOST, 'serve', '--engine', 'grok', '--state', join(home, 'state'), '--port', String(port),
    '--project', workspace, '--executable', '/nonexistent/cursor-agent'], { env: { ...process.env, HOME: home, USERPROFILE: home, WORKER_LOCAL_TOKEN: TOKEN }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; child.stderr.on('data', data => { errors += data; });
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/local/v1${path}`, { method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const payload = await response.json(); return { status: response.status, body: payload };
  };
  await wait(async () => { try { return (await call('/identity')).status === 200; } catch { return false; } });
  const launch = async (instruction, extra = {}) => call('/tasks', { requestKey: key(), projectId: 'workspace', engineId: 'grok', instruction, ...extra });
  const facts = async id => (await call(`/tasks/${id}`)).body;
  const terminal = id => wait(async () => { const value = await facts(id); return ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(value.state) ? value : null; });
  return { call, launch, facts, terminal, calls, sessions, foreign, workspace,
    incompatible: () => { incompatible = true; },
    close: async () => {
      child.kill(); await new Promise(resolve => child.once('exit', resolve));
      for (const connection of connections) connection.destroy();
      await new Promise(resolve => server.close(resolve)); rmSync(home, { recursive: true, force: true });
      if (errors && process.env.GROK_TEST_DEBUG) console.error(errors);
    } };
}
const pins = facts => ({ generation: facts.generation, nativeSessionId: facts.nativeSessionId,
  nativeTurnId: facts.nativeTurnId, targetCommandId: facts.currentCommandId });
const sendCalls = f => f.calls.filter(call => call.method === 'SendMessage');

test('Grok native host listing, history, adoption and model switching share the original session', async () => {
  const f = await fixture();
  try {
    const feed = await f.call('/engines'); assert.equal(feed.body.items[0].capabilities.sharedSessions, true);
    const preflight = await f.call('/task-preflights', { projectId: 'workspace', engineId: 'grok' });
    assert.deepEqual(preflight.body.models.map(model => model.modelRef), ['default', 'grok-4.7', 'grok-4.6']);
    const history = await f.call('/history'); assert.deepEqual(history.body.items.map(row => row.id), [existing]);
    const transcript = await f.call(`/history/sessions/${existing}?engine=grok&projectId=workspace&hostSession=1`);
    assert.equal(transcript.status, 200); assert.deepEqual(transcript.body.items.map(row => row.text), ['Remember ANC-42', 'ANC-42']);
    const denied = await f.launch('not authorized', { adoptSessionId: existing, sharedSession: true }); assert.equal(denied.status, 404);
    const launched = await f.launch('continue native', { adoptSessionId: existing, sharedSession: true, hostSession: true, model: 'grok-4.6' });
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    const id = launched.body.taskId; const first = await f.terminal(id);
    assert.equal(first.state, 'SUCCEEDED'); assert.equal(first.nativeSessionId, existing);
    assert.equal(sendCalls(f)[0].body.text, 'continue native'); assert.equal(sendCalls(f)[0].body.requestedModel.modelId, 'grok-4.6');
    assert.equal(f.calls.filter(call => call.method === 'CreateSession').length, 0);
    const next = await f.call(`/tasks/${id}/messages`, { requestKey: key(), kind: 'NATIVE_FOLLOW_UP', content: 'next native', model: 'grok-4.7', ...pins(first) });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    const second = await wait(async () => { const value = await f.facts(id); return sendCalls(f).length === 2 && value.state === 'SUCCEEDED' ? value : null; });
    assert.equal(second.nativeSessionId, existing); assert.equal(second.configuredModel, 'grok-4.7');
    assert.equal(sendCalls(f)[1].body.sessionId, existing); assert.equal(sendCalls(f)[1].body.requestedModel.modelId, 'grok-4.7');
    assert.equal(f.sessions.get(existing).turns.length, 3);
    rmSync(f.foreign, { recursive: true });
    const stale = await f.call('/history');
    assert.ok(!stale.body.items.some(row => row.id === existing));
    const gone = await f.call(`/history/sessions/${existing}?engine=grok&projectId=workspace&hostSession=1`);
    assert.equal(gone.status, 404);
  } finally { await f.close(); }
});

test('Grok native creation, detached side question and handoff keep independent session identities', async () => {
  const f = await fixture();
  try {
    const first = await f.launch('new native session', { sharedSession: true }); assert.equal(first.status, 200, JSON.stringify(first.body));
    const native = await f.terminal(first.body.taskId); assert.equal(native.state, 'SUCCEEDED'); assert.notEqual(native.nativeSessionId, existing);
    const q = await f.call('/history/questions', { requestKey: key(), sessionId: existing, question: 'What marker?', engine: 'grok', model: 'grok-4.6' });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const answer = await wait(async () => { const page = await f.call(`/history/questions?sessionId=${existing}`); return page.body.items.find(row => row.state === 'SUCCEEDED' || row.state === 'FAILED'); });
    assert.equal(answer.state, 'SUCCEEDED'); assert.match(answer.answer, /ANC-42/);
    const side = sendCalls(f).find(call => call.body.text.includes('Side question'));
    assert.notEqual(side.body.sessionId, existing); assert.match(side.body.text, /Remember ANC-42/); assert.deepEqual(side.body.turnOptions.allowedTools, ['web_search_tool_call', 'web_fetch_tool_call']);
    assert.equal(f.sessions.get(existing).turns.length, 1);
    // Handoff follows the existing product contract: a fresh session seeded
    // with source context, in contrast to the original-session resume above.
    const handoff = await f.launch('take over', { adoptSessionId: existing, forkHandoff: true });
    assert.equal(handoff.status, 200, JSON.stringify(handoff.body));
    const transferred = await f.terminal(handoff.body.taskId); assert.equal(transferred.state, 'SUCCEEDED'); assert.notEqual(transferred.nativeSessionId, existing);
    assert.match(sendCalls(f).at(-1).body.text, /PRIOR-TRANSCRIPT[\s\S]*ANC-42/);
    assert.equal(f.sessions.get(existing).turns.length, 1);
  } finally { await f.close(); }
});

test('Grok failed turns and unknown daemon schema never report success or invoke Cursor', async () => {
  const f = await fixture();
  try {
    const failed = await f.launch('fail turn'); assert.equal(failed.status, 200);
    assert.equal((await f.terminal(failed.body.taskId)).state, 'FAILED');
    const count = sendCalls(f).length;
    f.incompatible();
    const rejected = await f.launch('must not send'); assert.equal(rejected.status, 200);
    assert.equal((await f.terminal(rejected.body.taskId)).state, 'FAILED'); assert.equal(sendCalls(f).length, count);
  } finally { await f.close(); }
});

test('Grok native compaction reattaches to its turn, checks durable evidence and never sends chat text', async () => {
  const f = await fixture();
  try {
    const session = f.sessions.get(existing);
    const path = '/history/sessions/' + existing;
    const request = () => 'mobile-' + randomUUID().replaceAll('-', '').repeat(2);
    const submit = (requestKey, hostSession = true) => f.call(path + '/commands',
      { requestKey, engine: 'grok', projectId: 'workspace', intent: 'COMPACT', hostSession });
    const poll = key => wait(async () => {
      const result = await submit(key);
      return result.body.state !== 'RUNNING' && result.body;
    });
    const actions = () => f.calls.filter(c => c.method === 'SendAction');
    assert.equal((await f.call(path + '?engine=grok&projectId=workspace&hostSession=1')).body.contextCompaction, true);
    assert.equal((await submit(request(), false)).status, 404);
    session.status = 'AGENT_HOST_SESSION_STATUS_RUNNING';
    assert.equal((await submit(request())).body.code, 'SHARED_SESSION_BUSY');
    delete session.status;
    session.queuedTurnIds = ['pending'];
    assert.equal((await poll(request())).reasonCode, 'SHARED_SESSION_BUSY');
    delete session.queuedTurnIds;
    session.changeRevision = true;
    assert.equal((await poll(request())).reasonCode, 'SHARED_SESSION_BUSY');
    delete session.changeRevision;
    assert.equal(actions().length, 0);

    const key = request();
    session.disconnectOnce = true;
    assert.equal((await submit(key)).body.state, 'RUNNING');
    assert.equal((await submit(request())).body.code, 'SHARED_SESSION_BUSY');
    const success = await poll(key);
    assert.equal(success.schemaVersion, 'grok-context-compaction/1');
    assert.equal(success.state, 'SUCCEEDED');
    assert.equal(success.turnId, session.turnId);
    assert.deepEqual(actions().map(c => c.body), [{ sessionId: existing, action: { summarizeAction: {} },
      requestedModel: { modelId: session.model } }]);
    assert.equal(f.calls.filter(c => c.method === 'AttachSession' && c.body.turnId === success.turnId).length, 2);
    assert.equal((await poll(request())).state, 'SUCCEEDED');
    session.noChange = true;
    assert.equal((await poll(request())).state, 'UNKNOWN');
    session.noChange = false;
    session.foreignOnly = true;
    assert.equal((await poll(request())).state, 'UNKNOWN');
    session.foreignOnly = false;
    session.failCompact = true;
    assert.equal((await poll(request())).reasonCode, 'GROK_COMPACTION_FAILED');
    f.incompatible();
    assert.deepEqual(await poll(key), success);
    assert.equal((await submit(request())).body.code, 'COMPACTION_UNAVAILABLE');
    assert.equal(actions().length, 5);
    assert.equal(sendCalls(f).length, 0);
  } finally { await f.close(); }
});

test('Grok Auto sends the native default ID on launch and after switching back', async () => {
  const f = await fixture();
  try {
    const spec = await f.call('/task-preflights', { projectId: 'workspace', engineId: 'grok' });
    assert.equal(spec.body.models.find(row => row.modelRef === 'default')?.displayName, 'Auto');
    const launched = await f.launch('automatic', { model: 'default' });
    assert.equal(launched.status, 200);
    const id = launched.body.taskId;
    let facts = await f.terminal(id);
    assert.equal(facts.state, 'SUCCEEDED');
    assert.equal(sendCalls(f)[0].body.requestedModel.modelId, 'default');
    for (const model of ['grok-4.7', 'default']) {
      const count = sendCalls(f).length;
      const next = await f.call(`/tasks/${id}/messages`, {
        requestKey: key(), kind: 'NATIVE_FOLLOW_UP', content: 'continue', model, ...pins(facts),
      });
      assert.equal(next.status, 200);
      facts = await wait(async () => {
        const current = await f.facts(id);
        return sendCalls(f).length === count + 1 && current.state === 'SUCCEEDED' ? current : null;
      });
      assert.equal(sendCalls(f)[count].body.requestedModel.modelId, model);
      assert.equal(facts.configuredModel, model);
    }
  } finally { await f.close(); }
});
