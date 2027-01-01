// Native desktop protocol integration: real local HTTP/2, real bridge process,
// fake daemon data. No Cursor executable or store in the test HOME.
import { archive, handoffType } from '../adapters/handoff-zip.mjs';
import test, { afterEach } from 'node:test';
import { fixtureDir, spawnFixture } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';

const HOST = join(dirname(fileURLToPath(import.meta.url)), '..', 'host.mjs');
const TOKEN = 'cli-bridge-test-token-0123456789abcdef';
const existing = 'aaaaaaaa-0000-4000-8000-000000000001';
const archived = 'bbbbbbbb-0000-4000-8000-000000000002';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async (fn, attempts = 250) => {
  for (let i = 0; i < attempts; i++) { const result = await fn(); if (result) return result; await delay(40); }
  throw new Error('WAIT_TIMEOUT');
};
const key = () => 'rk-' + randomUUID();
const varint = value => {
  const bytes = [];
  while (value >= 128) { bytes.push((value & 127) | 128); value >>>= 7; }
  return [...bytes, value];
};
const field = (number, value) => {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([...varint(number * 8 + 2), ...varint(bytes.length)]), bytes]);
};
const frame = value => {
  const bytes = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(5);
  header.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([header, bytes]);
};
let closeDaemon;
afterEach(async () => {
  await closeDaemon?.();
  closeDaemon = undefined;
});

async function fixture({ desktop = false, accept = true, active = true, settings = {} } = {}) {
  // A short socket path also works on macOS (104-byte sockaddr_un limit).
  const windows = process.platform === 'win32';
  const home = fixtureDir(join(windows ? tmpdir() : '/tmp', 'grok-fixture-'));
  const workspace = join(home, 'workspace'), foreign = join(home, 'host-work');
  const daemonDir = join(home, '.grok', 'agent-host-daemon');
  mkdirSync(daemonDir, { recursive: true }); mkdirSync(workspace); mkdirSync(foreign);
  const clientInstanceId = randomUUID();
  if (desktop) {
    const profile = join(home, 'Library/Application Support/Cursor/molten');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'client-instance-id'), clientInstanceId);
    writeFileSync(join(profile, 'run-modes.json'), JSON.stringify({ mode: 'smart_auto_with_sandbox', commandDenylist: [], ...settings }));
  }
  const sessions = new Map(), blobs = new Map(), calls = [];
  let incompatible = false;
  const blob = bytes => {
    const hash = createHash('sha256').update(bytes).digest(); blobs.set(hash.toString('base64'), bytes); return hash;
  };
  const savedTurn = (prompt, answer, { requestId = randomUUID(), runId, timestamp } = {}) => {
    const user = blob(field(1, prompt));
    const stamp = timestamp ? Buffer.from([16, timestamp]) : Buffer.alloc(0);
    const assistant = blob(field(1, Buffer.concat([field(1, answer), stamp])));
    const steps = prompt === 'blocked fixture'
      ? [field(2, blob(field(2, field(1, field(2, field(7, field(3, 'Command blocked by permissions configuration')))))))]
      : [];
    if (prompt === 'trace fixture') {
      const args = Buffer.concat([field(1, 'python3 hello.py'), field(4, 'shell-1')]);
      const detail = Buffer.concat([field(5, 'Hello!'), field(6, 'warning'), field(10, 'warning\nHello!\n')]);
      const step = field(2, field(1, Buffer.concat([field(1, args), field(2, field(1, detail))])));
      steps.push(field(2, blob(field(1, field(1, 'before')))), field(2, blob(step)));
      const errorArgs = Buffer.concat([field(1, 'false'), field(4, 'shell-2')]);
      const failure = Buffer.concat([Buffer.from([24, 1]), field(6, 'failed')]);
      steps.push(field(2, blob(field(2, field(1, Buffer.concat([field(1, errorArgs), field(2, field(2, failure))]))))));
    }
    const run = runId ? field(17, field(1, runId)) : Buffer.alloc(0);
    const turn = blob(field(1, Buffer.concat([field(1, user), ...steps, field(2, assistant), field(3, requestId), run])));
    return turn.toString('base64');
  };
  const append = (session, prompt, answer, turnId = randomUUID()) => {
    session.turns.push(savedTurn(prompt, answer, { requestId: turnId, timestamp: session.timestamp }));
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
  closeDaemon = async () => {
    for (const connection of connections) connection.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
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
      case 'PushAgentHostSessionPermissions': return reply({ isActiveClient: active, accepted: accept && body.clientInstanceId === clientInstanceId });
      case 'GetDaemonInfo': return reply({ clientType: 'glass', capabilities: ['agent_host_sandbox_helper.v1'], apiSchemaRevision: incompatible ? '2' : '1', daemonVersion: 'fixture' });
      case 'ListModels': return reply({ models: [{ modelId: 'default', displayName: 'Auto' }, { modelId: 'grok-4.7', displayName: 'Grok 4.7' }, { modelId: 'grok-4.6', displayName: 'Grok 4.6' }] });
      case 'ListSessions': return reply({ sessions: [...sessions.values()].filter(row => !row.isArchived).map(row => ({
        sessionId: row.sessionId, title: row.title, updatedAt: row.updatedAt, workspace: { workspacePaths: [row.cwd] },
        status: row.status || 'AGENT_HOST_SESSION_STATUS_IDLE', queuedTurnIds: row.queuedTurnIds,
        queueRevision: row.revision, requestedModel: { modelId: row.model },
      })) });
      case 'CreateSession': create(body.sessionId, body.sessionOptions.workspacePaths[0]); return reply({});
      case 'SetSessionTitle': session.title = body.title; return reply({});
      case 'SendAction': {
        const message = body.action?.userMessageAction?.userMessage;
        if (message) {
          session.model = body.requestedModel?.modelId || session.model;
          return reply({ turnId: append(session, message.text, 'action reply') });
        }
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
        if (body.text.endsWith('Search fixture')) session.search = true;
        if (body.text.endsWith('Fetch fixture')) session.fetch = true;
        if (body.text.endsWith('What marker?')) session.streamSide = true;
        return reply({ turnId: id });
      }
      case 'RespondToInteraction': {
        await delay(80);
        if (session.unavailable || session.title.includes('unconfirmed')) return reply({ code: 'unavailable' });
        if (session.resolved) return reply({ status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED' });
        session.resolveApproval();
        return reply({ status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED' });
      }
      case 'GetSessionBlobs': return reply({ blobs: body.blobIds.filter(id => blobs.has(id)).map(id => ({ blobId: id, data: blobs.get(id).toString('base64') })) });
      case 'AttachSession': {
        stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
        if (body.turnId && session.fetch) {
          const interaction = { turnId: body.turnId, interactionId: 'web-1' };
          stream.write(frame({ turnAwaitingInput: { ...interaction, interactionQuery: { webFetchRequestQuery: {} } } }));
          await delay(150);
          stream.write(frame({ interactionResolved: interaction }));
        }
        if (body.turnId && session.search) {
          for (const turnId of ['other', body.turnId]) {
            stream.write(frame({ turnAwaitingInput: { turnId, interactionId: 'web-' + turnId,
              interactionQuery: { webSearchRequestQuery: {} } } }));
          }
          return;
        }
        if (body.turnId && session.title.startsWith('approval fixture')) {
          const { turnId } = body;
          const shell = { command: session.title.endsWith('long') ? 'x'.repeat(513) : 'printf hello',
            workingDirectory: session.cwd, isSandboxEnabled: false };
          const operation = session.title.includes('delete')
            ? { type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_DELETE',
                delete: { path: session.title.includes('unsafe') ? '/a\nb' : '/test/example.txt' } }
            : { type: 'AGENT_HOST_APPROVAL_OPERATION_TYPE_SHELL', shell };
          if (session.title.includes('workspace-write')) {
            delete operation.shell;
            operation.type = 'AGENT_HOST_APPROVAL_OPERATION_TYPE_WRITE';
            operation.write = { path: '/test/write.txt', reason: 'Workspace write', isNewFile:true,
              diffString:'test', after:'test', blockReason:'AGENT_HOST_APPROVAL_BLOCK_REASON_WORKSPACE_WRITE' };
            if (session.title.includes('unsafe')) operation.write.after = 'x'.repeat(512);
          }
          if (session.title.includes('outside-read')) {
            delete operation.shell;
            operation.type = 'AGENT_HOST_APPROVAL_OPERATION_TYPE_READ';
            operation.read = { path: '/test/qa.txt', reason: 'Read outside workspace',
              reasons: [{ kind: 'AGENT_HOST_APPROVAL_REASON_KIND_READ_OUTSIDE_WORKSPACE' }] };
            if (session.title.includes('unsafe')) operation.read.reasons.push({ kind: 'UNKNOWN' });
          }
          const request = { turnId, interactionId: turnId + ':host:1', execApproval: { operation } };
          if (session.title.includes('web')) {
            delete request.execApproval;
            request.interactionQuery = session.title.endsWith('fetch')
              ? { id: 7, webFetchRequestQuery: { args: { url: 'https://example.com/' } } }
              : { webSearchRequestQuery: { args: { searchTerm: 'IANA example domains' } } };
            const query = request.interactionQuery;
            if (session.title.includes('skip')) query.webFetchRequestQuery.skipApproval = true;
            if (session.title.includes('review')) query.webFetchRequestQuery.smartModeApproval = { reason: 'Check URL' };
            if (session.title.includes('hook')) query.webSearchRequestQuery.hookApprovalRequirement = {};
            if (session.title.includes('admin')) query.adminSettingApproval = {};
            if (session.title.includes('spoof')) query.webFetchRequestQuery.args.url = 'https://notexample.com/';
            if (session.title.includes('subdomain')) query.webFetchRequestQuery.args.url = 'https://one.example.com/';
          }
          if (session.title.includes('question')) {
            delete request.execApproval;
            const questions = [{ id: 'plan', prompt: '请选择方案',
              options: ['一', '二', '三'].map((n, i) => ({ id: 'plan-' + i, label: '方案' + n })) }];
            request.interactionQuery = { askQuestionInteractionQuery: { args: { questions } } };
            if (session.title.includes('admin')) request.interactionQuery.askQuestionInteractionQuery.adminSettingApproval = {};
            if (session.title.includes('partial')) delete questions[0].id;
            if (session.title.endsWith('group')) {
              request.interactionQuery.id = 9;
              questions[0].allowMultiple = true;
              questions.push({ id: 'why', prompt: '理由' });
            }
          }
          stream.write(frame({ turnAwaitingInput: { ...request, turnId: 'other', interactionId: 'wrong' } }));
          stream.write(frame({ turnAwaitingInput: { turnId, interactionId: 'other', interactionQuery: {} } }));
          stream.write(frame({ turnAwaitingInput: request }));
          stream.write(frame({ turnAwaitingInput: request }));
          session.resolveApproval = () => {
            stream.write(frame({ interactionResolved: { turnId, interactionId: request.interactionId } }));
            stream.write(frame({ turnAwaitingInput: request }));
            stream.write(frame({ turnSettled: { turnId, outcome: session.outcome } }));
          };
          session.supersede = () => stream.write(frame({ turnInteractionsSuperseded: { turnId } }));
          return;
        }
        if (body.turnId && session.title === 'web trace') {
          const start = { callId: 'web-1', toolCall: { webSearchToolCall: { args: { query: 'private-query' } } } };
          stream.write(frame({ interactionUpdate: { toolCallStarted: start } }));
          await delay(400);
          stream.write(frame({ interactionUpdate: { toolCallCompleted: start } }));
        }
        if (body.turnId && session.title === 'trace fixture') {
          const partial = savedTurn('partial', 'before', { requestId: body.turnId });
          stream.write(frame({ conversationState: { turns: [partial] } }));
          const start = { callId: 'shell-1', toolCall: { shellToolCall: { args: { command: 'python3 hello.py' } } } };
          stream.write(frame({ interactionUpdate: { toolCallStarted: start } }));
          await delay(550);
          session.finished = true;
          stream.write(frame({ conversationState: { turns: session.turns } }));
        }
        const lagging = session?.title.startsWith('approval fixture') && !session.readOnce;
        if (lagging) session.readOnce = true;
        const pending = !body.turnId && (lagging || session?.title === 'trace fixture' && !session.finished);
        stream.write(frame({ eventId: '1', conversationState: { turns: pending || (body.turnId && session?.fetch) ? [] : session?.turns ?? [], ...session?.summaryState } }));
        if (session?.changeRevision) session.revision = (session.revision ?? 0) + 1;
        if (body.turnId) {
          if (session.disconnectOnce || session.foreignOnly) {
            session.disconnectOnce = false;
            stream.end(frame({ turnSettled: { turnId: 'older-turn', outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' } }));
            return;
          }
          await delay(session.streamSide ? 600 : 100);
          if (!stream.destroyed) stream.write(frame({ eventId: '2', turnSettled: { turnId: session.turnId, outcome: session.outcome } }));
        }
        return;
      }
      case 'InterruptTurn': return reply({ interrupted: true });
      default: return reply({ code: 'unimplemented', message: method });
    }
  });
  const endpoint = windows ? '\\\\.\\pipe\\grok-fixture-' + randomUUID() : join(daemonDir, 'daemon.sock');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => { server.off('error', reject); resolve(); });
  });
  const env = { ...process.env, HOME: home, USERPROFILE: home, WORKER_LOCAL_TOKEN: TOKEN };
  if (windows) {
    env.GROK_FIXTURE_PIPE = endpoint;
    env.NODE_OPTIONS = '--import=' + new URL('fixture-grok-pipe.mjs', import.meta.url).href;
  }
  const probe = createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const child = spawnFixture(process.execPath, [HOST, 'serve', '--engine', 'grok', '--state', join(home, 'state'), '--port', String(port),
    '--project', workspace, '--executable', '/nonexistent/cursor-agent'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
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
  return { call, launch, facts, terminal, clientInstanceId, calls, sessions, foreign, workspace, append, savedTurn, create,
    incompatible: () => { incompatible = true; },
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
      }
      if (errors && process.env.GROK_TEST_DEBUG) console.error(errors);
    } };
}
const pins = facts => ({ generation: facts.generation, nativeSessionId: facts.nativeSessionId,
  nativeTurnId: facts.nativeTurnId, targetCommandId: facts.currentCommandId });
const sendCalls = f => f.calls.filter(call => call.method === 'SendMessage');

test('pending Grok heartbeats cannot displace real conversations or skip a history cursor', async () => {
  const f = await fixture();
  try {
    const pending = f.create(randomUUID(), f.foreign, 'Waiting');
    pending.status = 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT';
    pending.timestamp = 42;
    f.append(pending, 'question', 'answer');
    pending.updatedAt = '2026-12-20T10:00:00Z';
    const first = await f.call('/history?engine=grok&limit=1');
    assert.deepEqual(first.body.items.map(row => row.id), [existing]);
    pending.updatedAt = '2026-12-20T10:00:15Z';
    const second = await f.call('/history?engine=grok&limit=1&cursor=' + first.body.pages[0].cursor);
    assert.deepEqual(second.body.items.map(row => [row.id, row.at]), [[pending.sessionId, new Date(42).toISOString()]]);
    pending.timestamp = 64;
    f.append(pending, 'next', 'later');
    assert.equal((await f.call('/history')).body.items.at(-1).at, new Date(64).toISOString());
    pending.turns = [];
    assert.equal((await f.call('/history')).body.items[0].at, pending.updatedAt);
    assert.equal(sendCalls(f).length, 0);
  } finally { await f.close(); }
});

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
  const f = await fixture({ desktop: true });
  try {
    const first = await f.launch('new native session', { sharedSession: true }); assert.equal(first.status, 200, JSON.stringify(first.body));
    const native = await f.terminal(first.body.taskId); assert.equal(native.state, 'SUCCEEDED'); assert.notEqual(native.nativeSessionId, existing);
    const q = await f.call('/history/questions', { requestKey: key(), sessionId: existing, question: 'What marker?', engine: 'grok', model: 'grok-4.6' });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    const running = await wait(async () => {
      const page = await f.call(`/history/questions?sessionId=${existing}`);
      return page.body.items.find(row => row.state === 'RUNNING' && row.progress);
    });
    assert.match(running.progress, /ANC-42/);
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
    const pushes = f.calls.filter(c => c.method === 'PushAgentHostSessionPermissions');
    assert.deepEqual(pushes.map(c => c.body.sessionId), [native.nativeSessionId, transferred.nativeSessionId]);
    assert.equal(side.body.clientInstanceId, undefined);
    assert.match(sendCalls(f).at(-1).body.text, /PRIOR-TRANSCRIPT[\s\S]*ANC-42/);
    assert.equal(f.sessions.get(existing).turns.length, 1);
  } finally { await f.close(); }
});

test('Grok lets the desktop finish web interactions on handoffs and side questions', async () => {
  const f = await fixture();
  try {
    const transfer = await f.launch('Fetch fixture', { adoptSessionId: existing, forkHandoff: true });
    assert.equal((await f.terminal(transfer.body.taskId)).state, 'SUCCEEDED');
    const feed = await f.call('/tasks/' + transfer.body.taskId + '/messages');
    assert.match(JSON.stringify(feed.body.items), /reply:handoff ANC-42/);
    assert.ok([...f.sessions.values()].some(session => session.fetch));
    const q = await f.call('/history/questions', { requestKey: key(), sessionId: existing, question: 'Fetch fixture', engine: 'grok' });
    assert.equal(q.status, 200);
    const done = await wait(async () => {
      const page = await f.call(`/history/questions?sessionId=${existing}`);
      return page.body.items.find(row => row.state !== 'RUNNING');
    });
    assert.equal(done.state, 'SUCCEEDED');
    assert.match(done.answer, /reply:side answer ANC-42/);
    assert.equal(f.calls.filter(c => c.method === 'InterruptTurn').length, 0);
    assert.equal(f.sessions.get(existing).turns.length, 1);
  } finally { await f.close(); }
});

test('Grok side question closes its own turn when desktop web search waits for a client', async () => {
  const f = await fixture();
  try {
    const q = await f.call('/history/questions', { requestKey: key(), sessionId: existing, question: 'Search fixture', engine: 'grok' });
    assert.equal(q.status, 200);
    const done = await wait(async () => {
      const page = await f.call(`/history/questions?sessionId=${existing}`);
      return page.body.items.find(row => row.state !== 'RUNNING');
    }, 950);
    assert.equal(done.state, 'FAILED');
    assert.equal(done.failureCode, 'DESKTOP_SEARCH_TIMEOUT');
    const side = sendCalls(f)[0].body.sessionId;
    const interrupts = f.calls.filter(call => call.method === 'InterruptTurn');
    assert.deepEqual(interrupts.map(call => call.body), [{ sessionId: side, turnId: f.sessions.get(side).turnId }]);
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

test('command denial is a turn-local fact independent of successful replies and quoted text', async () => {
  const f = await fixture();
  try {
    const preflight = await f.call('/task-preflights', { projectId: 'workspace', engineId: 'grok' });
    assert.equal(preflight.body.supportsAccessMode, false);
    assert.equal(preflight.body.supportsBranchAccessMode, false);
    const { body: { taskId } } = await f.launch('blocked fixture');
    const first = await f.terminal(taskId);
    assert.equal(first.commandBlocked, true);
    assert.equal(first.state, 'SUCCEEDED');
    const next = await f.call(`/tasks/${taskId}/messages`, { requestKey: key(), kind: 'NATIVE_FOLLOW_UP',
      content: 'Command blocked by permissions configuration', ...pins(first) });
    assert.equal(next.status, 200);
    const second = await wait(async () => {
      const value = await f.facts(taskId);
      return sendCalls(f).length === 2 && value.state === 'SUCCEEDED' ? value : null;
    });
    assert.equal(second.commandBlocked, undefined);
  } finally { await f.close(); }
});

test('only Link-created sessions synchronize sandbox permissions before dispatch and resume', async () => {
  const f = await fixture({ desktop: true });
  try {
    const first = await f.launch('write proof', { sharedSession: true });
    const task = await f.terminal(first.body.taskId);
    assert.equal(task.accessMode, 'workspace');
    const id = task.nativeSessionId;
    const reopened = await f.launch('resume', { sharedSession: true, adoptSessionId: id });
    assert.equal((await f.terminal(reopened.body.taskId)).state, 'SUCCEEDED');
    const calls = f.calls.filter(c => c.body.sessionId === id && (['CreateSession','PushAgentHostSessionPermissions','SendMessage'].includes(c.method) || (c.method === 'AttachSession' && c.body.turnId)));
    assert.deepEqual(calls.map(c => c.method), ['CreateSession', ...Array(2).fill(['PushAgentHostSessionPermissions','SendMessage','AttachSession']).flat()]);
    for (const c of calls) assert.equal(c.body.clientInstanceId, f.clientInstanceId);
    assert.deepEqual(calls[1].body.permissions, { approvalMode: 2, readBoundary: 2,
      userConfiguredPolicy: { type: 2, readBoundary: 2, networkAccess: false }, smartAllowlistEnabled: false });
    const initial = await f.launch('continue original', { sharedSession: true, hostSession: true, adoptSessionId: existing });
    assert.equal((await f.terminal(initial.body.taskId)).state, 'SUCCEEDED');
    assert.ok(!f.calls.some(c => c.method === 'PushAgentHostSessionPermissions' && c.body.sessionId === existing));
  } finally { await f.close(); }
});

test('rejected workspace handshake never sends a prompt', async () => {
  const f = await fixture({ desktop: true, accept: false });
  try {
    const launch = await f.launch('must not send');
    const failed = await f.terminal(launch.body.taskId);
    assert.equal(failed.state, 'FAILED');
    assert.equal(failed.accessMode, undefined);
    assert.equal(sendCalls(f).length, 0);
  } finally { await f.close(); }
});

test('Grok web activity has one public lifecycle without request payloads', async () => {
  const f = await fixture();
  try {
    const { body: { taskId } } = await f.launch('web trace');
    const feed = async () => (await f.call('/tasks/' + taskId + '/messages')).body.items;
    const live = await wait(async () => (await feed()).find(m => m.toolStatus === 'RUNNING'));
    assert.equal(live.toolName, 'WebSearch');
    await f.terminal(taskId);
    const tools = (await feed()).filter(m => m.role === 'tool');
    assert.deepEqual(tools.map(m => [m.messageId, m.toolStatus]), [[live.messageId, 'COMPLETED']]);
    assert.ok(!JSON.stringify(tools).includes('private-query'));
  } finally { await f.close(); }
});

test('Grok shell start, repeated snapshots and history share one result per call', async () => {
  const f = await fixture();
  try {
    const { body: { taskId } } = await f.launch('trace fixture', { sharedSession: true });
    const feed = async () => (await f.call('/tasks/' + taskId + '/messages')).body.items;
    const running = await wait(async () => (await feed()).find(m => m.toolStatus === 'RUNNING'));
    assert.equal(running.toolInputJson.command, 'python3 hello.py');
    const first = (await feed()).find(m => m.role === 'assistant');
    assert.equal(first.text, 'before');
    assert.equal(first.textComplete, true);
    assert.equal(first.status, 'COMPLETED');
    const path = '/history/sessions/' + (await f.facts(taskId)).nativeSessionId + '?engine=grok&projectId=workspace';
    const live = (await f.call(path)).body.items.at(-1);
    assert.deepEqual([live.id, live.kind, live.text], ['live', 'tool_use', 'Bash python3 hello.py']);
    const facts = await f.terminal(taskId);
    const items = await feed();
    const tools = items.filter(m => m.role === 'tool');
    assert.deepEqual(tools.map(m => [m.toolName, m.toolStatus, m.toolOutput]), [
      ['Bash', 'COMPLETED', 'warning\nHello!\nexit 0'], ['Bash', 'FAILED', 'failed\nexit 1'],
    ]);
    assert.equal(tools[0].messageId, running.messageId);
    assert.deepEqual(items.filter(m => m.role === 'assistant').map(m => m.text), ['before', 'reply:trace fixture']);
    assert.equal(facts.state, 'SUCCEEDED');
    const page = await f.call(path);
    const after = await f.call(path + '&after=3&limit=2');
    assert.deepEqual(after.body.items, page.body.items.slice(3, 5));
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.items.filter(m => m.kind).map(m => [m.kind, m.text, m.error]), [
      ['tool_use', 'Bash python3 hello.py', undefined], ['tool_result', tools[0].toolOutput, undefined],
      ['tool_use', 'Bash false', undefined], ['tool_result', tools[1].toolOutput, true],
    ]);
  } finally { await f.close(); }
});

async function approvalFixture(f, suffix = '', accessMode) {
  const { body: { taskId } } = await f.launch('approval fixture' + suffix, { sharedSession: true, accessMode });
  const path = '/tasks/' + taskId + '/input-requests';
  const list = async () => (await f.call(path)).body.items;
  const card = await wait(async () => (await list())[0]);
  const facts = await f.facts(taskId);
  const session = f.sessions.get(facts.nativeSessionId);
  assert.equal((await list()).length, 1);
  if (suffix.includes('unsafe') || accessMode === 'desktop' && !suffix.includes('question')) assert.equal(card.method, 'grok/desktop');
  else if (!suffix.includes('question')) assert.equal(card.method, 'item/requestApproval');
  for (const [name, value] of Object.entries(pins(facts))) assert.equal(card[name], value);
  const respond = (decision, requestKey = key()) => f.call(path + '/' + card.inputRequestId + '/responses',
    { requestKey, response: { decision } });
  const sent = () => f.calls.filter(c => c.method === 'RespondToInteraction' && c.body.sessionId === session.sessionId);
  const stop = () => f.call('/tasks/' + taskId + '/commands', { requestKey: key(), intent: 'STOP' });
  return { taskId, card, list, session, respond, sent, stop };
}

test('Grok approvals pin the turn, accept one phone decision and restore a delayed transcript', async () => {
  const f = await fixture({ desktop: true });
  try {
    for (const choice of ['允许', '拒绝']) {
      const a = await approvalFixture(f);
      assert.deepEqual(a.card.options, ['允许', '拒绝']);
      assert.match(a.card.title, /未启用沙箱.*printf hello/);
      assert.equal((await a.respond('始终允许')).status, 400);
      const requestKey = key();
      const first = a.respond(choice, requestKey);
      await wait(() => a.sent().length);
      assert.equal((await a.respond(choice === '允许' ? '拒绝' : '允许')).status, 409);
      assert.equal((await first).body.state, 'ACKNOWLEDGED');
      assert.equal((await a.respond(choice, requestKey)).status, 200);
      assert.deepEqual(a.sent().map(c => c.body), [{ sessionId: a.session.sessionId,
        interactionId: a.session.turnId + ':host:1', execApproval: { approved: choice === '允许', answeredByThePerson: true } }]);
      assert.equal((await f.terminal(a.taskId)).state, 'SUCCEEDED');
      assert.deepEqual((await a.list()).map(q => q.state), ['RESPONDED']);
      assert.equal((await f.call('/tasks/' + a.taskId + '/output')).body.text, 'reply:approval fixture');
    }
  } finally { await f.close(); }
});

test('Grok stop, supersession and oversized commands cannot grant permission', async () => {
  const f = await fixture();
  try {
    for (const suffix of [' long', ' superseded']) {
      const a = await approvalFixture(f, suffix);
      if (suffix === ' long') {
        assert.deepEqual(a.card.options, ['拒绝']);
        assert.equal((await a.respond('允许')).status, 400);
      } else {
        a.session.supersede();
        await wait(async () => (await a.list())[0].state === 'EXPIRED');
      }
      assert.equal((await a.stop()).status, 200);
      assert.equal((await a.respond('允许')).status, 409);
      await wait(() => f.calls.some(c => c.method === 'InterruptTurn' && c.body.turnId === a.session.turnId));
      assert.equal((await a.list())[0].state, 'EXPIRED');
      assert.equal(a.sent().length, 0);
    }
  } finally { await f.close(); }
});

test('Grok never acknowledges an unavailable or already resolved native prompt', async () => {
  const f = await fixture();
  try {
    const a = await approvalFixture(f);
    a.session.unavailable = true;
    assert.equal((await a.respond('拒绝')).status, 503);
    assert.equal((await a.list())[0].state, 'PENDING');
    a.session.unavailable = false;
    a.session.resolved = true;
    assert.equal((await a.respond('拒绝')).status, 409);
    assert.equal((await a.list())[0].state, 'EXPIRED');
    await a.stop();
  } finally { await f.close(); }
});

test('Grok AskQuestion uses select and maps the displayed label back to the native option ID', async () => {
  const f = await fixture();
  try {
    const a = await approvalFixture(f, ' question');
    assert.equal(a.card.method, 'select');
    assert.deepEqual(a.card.options, ['方案一', '方案二', '方案三']);
    assert.equal((await a.respond('方案二')).status, 400);
    const send = value => f.call('/tasks/' + a.taskId + '/input-requests/' + a.card.inputRequestId + '/responses',
      { requestKey: key(), response: { value } });
    assert.equal((await send('plan-1')).status, 400);
    assert.equal((await send('方案二')).body.state, 'ACKNOWLEDGED');
    assert.equal((await send('方案三')).status, 409);
    assert.deepEqual(a.sent().map(c => c.body), [{ sessionId: a.session.sessionId,
      interactionId: a.session.turnId + ':host:1', interactionResponse: { id: 0,
        askQuestionInteractionResponse: { result: { success: { answers: [
          { questionId: 'plan', selectedOptionIds: ['plan-1'] },
        ] } } } } }]);
    await f.terminal(a.taskId);
  } finally { await f.close(); }
});

test('Grok groups collect multiple selections and free text, then reply once with the original query ID', async () => {
  const f = await fixture();
  try {
    const a = await approvalFixture(f, ' question group');
    const send = (card, text) => f.call('/tasks/' + a.taskId + '/input-requests/' + card.inputRequestId + '/responses',
      { requestKey: key(), response: { text } });
    assert.equal(a.card.method, 'input');
    assert.equal((await send(a.card, '4')).status, 400);
    assert.equal((await send(a.card, '1，3')).status, 200);
    assert.equal(a.sent().length, 0);
    const next = (await a.list()).filter(x => x.state === 'PENDING');
    assert.equal(next.length, 1);
    assert.equal(next[0].title, '理由');
    // A saved interactive turn can have a new request_id but retain the
    // acknowledged run_id. Neighbouring turns must never supply the reply.
    a.session.turns = [
      f.savedTurn('previous', 'old answer'),
      f.savedTurn(a.session.title, 'group answer', { runId: a.session.turnId }),
      f.savedTurn('unrelated', 'other answer', { runId: randomUUID() }),
    ];
    assert.equal((await send(next[0], '试一下')).status, 200);
    assert.deepEqual(a.sent().map(c => c.body.interactionResponse), [{ id: 9,
      askQuestionInteractionResponse: { result: { success: { answers: [
        { questionId: 'plan', selectedOptionIds: ['plan-0', 'plan-2'] },
        { questionId: 'why', freeformText: '试一下' },
      ] } } } }]);
    assert.equal((await f.terminal(a.taskId)).state, 'SUCCEEDED');
    const messages = (await f.call('/tasks/' + a.taskId + '/messages')).body.items;
    assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.text), ['group answer']);
    assert.equal(sendCalls(f).length, 1);
  } finally { await f.close(); }
});

test('Grok rejects a matching request ID belonging to a different run', async () => {
  const f = await fixture();
  try {
    const a = await approvalFixture(f, ' question');
    a.session.turns = [f.savedTurn('unrelated', 'other answer', { requestId: a.session.turnId, runId: randomUUID() })];
    a.session.resolveApproval();
    assert.equal((await f.terminal(a.taskId)).state, 'FAILED');
    const messages = (await f.call('/tasks/' + a.taskId + '/messages')).body.items;
    assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.status), ['FAILED']);
    assert.match(messages.at(-1).text, /未返回正文/);
  } finally { await f.close(); }
});

test('Grok file decisions and desktop-only notices follow the original interaction', async () => {
  const f = await fixture();
  try {
    const a = await approvalFixture(f, ' delete');
    assert.equal(a.card.title, '删除文件\n/test/example.txt');
    assert.deepEqual(a.card.options, ['允许', '拒绝']);
    assert.equal((await a.respond('允许')).status, 200);
    assert.equal(a.sent()[0].body.execApproval.approved, true);
    await f.terminal(a.taskId);
    for (const suffix of [' delete', ' unsafe delete']) {
      const b = await approvalFixture(f, suffix);
      if (suffix.includes('unsafe')) {
        assert.equal(b.card.options, undefined);
        assert.equal((await b.respond('允许')).status, 400);
      }
      b.session.resolveApproval();
      await wait(async () => (await b.list())[0].state === 'EXPIRED');
      assert.equal((await b.respond('允许')).status, 409);
      assert.equal(b.sent().length, 0);
    }
  } finally { await f.close(); }
});

test('Grok admin and incomplete questions provide a single non-answerable notice until resolved', async () => {
  const f = await fixture();
  try {
    for (const [suffix, kind] of [['admin', 'approval'], ['partial', 'question']]) {
      const a = await approvalFixture(f, ' question ' + suffix);
      assert.equal(a.card.method, 'grok/desktop');
      assert.equal(a.card.interactionKind, kind);
      assert.equal((await a.respond('允许')).status, 400);
      a.session.resolveApproval();
      await wait(async () => (await a.list())[0].state === 'EXPIRED');
      assert.equal(a.sent().length, 0);
    }
  } finally { await f.close(); }
});

test('Grok web requests are per-interaction decisions, including zero query ID', async () => {
  const f = await fixture({ desktop: true });
  try {
    const a = await approvalFixture(f, ' web search');
    const b = await approvalFixture(f, ' web fetch');
    assert.match(a.card.title, /IANA example domains/);
    assert.match(b.card.title, /https:./);
    assert.equal((await a.respond('允许')).body.state, 'ACKNOWLEDGED');
    assert.deepEqual(a.sent()[0].body.interactionResponse, { id: 0, webSearchRequestResponse: { approved: {} } });
    assert.equal((await b.list())[0].state, 'PENDING');
    assert.equal((await b.respond('拒绝')).body.state, 'ACKNOWLEDGED');
    assert.ok(b.sent()[0].body.interactionResponse.webFetchRequestResponse.rejected);
    assert.equal(b.sent()[0].body.interactionResponse.id, 7);
    assert.equal((await f.terminal(a.taskId)).state, 'SUCCEEDED');
    assert.equal((await f.terminal(b.taskId)).state, 'SUCCEEDED');
  } finally { await f.close(); }
});

test('Branch uses the task workspace and leaves source turns and session IDs independent', async () => {
  const f = await fixture({ desktop: true });
  try {
    const branchSource = { backendStoreId: 'fixture', sessionId: existing, engineId: 'grok' };
    const context = await f.call('/branch-context', branchSource);
    assert.equal(context.status, 200);
    assert.ok(context.body.excerpt);
    const body = { branchSource, branchContext: context.body.excerpt, instruction: 'New branch question',
      projectId: 'workspace', engineId: 'grok', requestKey: key() };
    const launch = await f.call('/branch-tasks', body);
    const facts = await f.terminal(launch.body.taskId);
    assert.equal(facts.state, 'SUCCEEDED');
    assert.equal(facts.isBranch, true);
    assert.notEqual(facts.nativeSessionId, existing);
    const sent = f.calls.find(row => row.method === 'SendMessage' && row.body.sessionId === facts.nativeSessionId);
    assert.ok(sent.body.text.includes(context.body.excerpt));
    assert.equal(sent.body.turnOptions, undefined);
    assert.equal(f.sessions.get(existing).turns.length, 1);
    const entry = f.sessions.get(facts.nativeSessionId);
    entry.title = sent.body.text.slice(0, 80);
    const history = async () => (await f.call('/history?engine=grok&projectId=workspace&memberHistory=1')).body.items.find(row => row.id === facts.nativeSessionId);
    const indexed = await history();
    assert.equal(indexed.title, body.instruction);
    assert.equal(indexed.handoffFrom, undefined);
    entry.title = 'Renamed by the user';
    assert.equal((await history()).title, entry.title);
    assert.equal((await f.call('/branch-tasks', { ...body, branchContext: 'different' })).status, 409);
    assert.equal((await f.call('/branch-tasks', { ...body, adoptSessionId: existing })).status, 400);
    assert.equal((await f.call('/branch-context', { taskId: launch.body.taskId })).status, 200);
  } finally { await f.close(); }
});

const webSettings = { webSearchToolEnabled: true, autoAcceptWebSearchTool: true, webFetchToolEnabled: true };

test('Grok uses desktop web review on managed turns without relaxing workspace permissions', async () => {
  const f = await fixture({ desktop: true, settings: webSettings });
  try {
    const first = await f.launch('approval fixture web search', { sharedSession: true });
    const task = await f.terminal(first.body.taskId);
    assert.equal(task.state, 'SUCCEEDED');
    const id = task.nativeSessionId;
    const again = await f.launch('next', { sharedSession: true, adoptSessionId: id });
    const fetch = await f.launch('approval fixture web skip fetch', { sharedSession: true });
    const other = await f.terminal(fetch.body.taskId);
    assert.equal(other.state, 'SUCCEEDED');
    assert.notEqual(other.nativeSessionId, id);
    assert.equal((await f.terminal(again.body.taskId)).nativeSessionId, id);
    for (const { body } of [first, again, fetch]) {
      assert.deepEqual((await f.call('/tasks/' + body.taskId + '/input-requests')).body.items, []);
    }
    const decisions = f.calls.filter(c => c.method === 'RespondToInteraction').map(c => c.body);
    assert.equal(decisions.length, 3);
    assert.equal(new Set(decisions.map(d => d.interactionId)).size, 3);
    for (const d of decisions) {
      const isSearch = d.sessionId === id;
      assert.ok(isSearch || d.sessionId === other.nativeSessionId);
      assert.deepEqual(d.interactionResponse, isSearch ? { id: 0, webSearchRequestResponse: { approved: {} } }
        : { id: 7, webFetchRequestResponse: { approved: {} } });
    }
    const sends = f.calls.filter(c => c.method === 'SendAction');
    assert.equal(sends.length, 3);
    assert.equal(sendCalls(f).length, 0);
    for (const { body } of sends) {
      assert.equal(body.clientInstanceId, f.clientInstanceId);
      assert.deepEqual(body.requestContextDecoration, { smartModeClassifierAutoModeEnabled: true });
      assert.ok(body.action.userMessageAction.userMessage.messageId);
    }
    for (const { body } of f.calls.filter(c => c.method === 'PushAgentHostSessionPermissions')) {
      assert.equal(body.permissions.userConfiguredPolicy.networkAccess, false);
      assert.equal(body.permissions.approvalMode, 2);
      assert.equal(body.permissions.smartAllowlistEnabled, false);
    }
  } finally { await f.close(); }
});

test('Grok respects domain boundaries, explicit review, admin and hook requirements', async () => {
  const f = await fixture({ desktop: true, settings: { ...webSettings, fetchDomainAllowlist: ['*.example.com'] } });
  try {
    const allowed = await f.launch('approval fixture web subdomain fetch', { sharedSession: true });
    assert.equal((await f.terminal(allowed.body.taskId)).state, 'SUCCEEDED');
    for (const suffix of [' web spoof fetch', ' web review fetch', ' web unsafe admin skip fetch', ' web unsafe hook search', ' delete']) {
      const pending = await approvalFixture(f, suffix);
      assert.equal(pending.sent().length, 0);
      pending.session.resolveApproval();
      await wait(async () => (await pending.list())[0].state === 'EXPIRED');
      assert.equal(pending.sent().length, 0);
    }
  } finally { await f.close(); }
});

test('Grok never turns a disabled tool or a manual web decision into an automatic grant', async () => {
  const f = await fixture({ desktop: true, settings: { ...webSettings, autoAcceptWebSearchTool: false, webFetchToolEnabled: false } });
  try {
    for (const suffix of [' web search', ' web skip fetch']) {
      const pending = await approvalFixture(f, suffix);
      assert.equal(pending.sent().length, 0);
      assert.equal((await pending.respond('拒绝')).status, 200);
      assert.equal((await f.terminal(pending.taskId)).state, 'SUCCEEDED');
    }
    for (const { body } of f.calls.filter(c => c.method === 'SendAction')) {
      assert.deepEqual(body.requestContextDecoration, { webFetchEnabled: false });
    }
  } finally { await f.close(); }
});

test('Grok applies web review to an explicit desktop continuation without claiming the session', async () => {
  const f = await fixture({ desktop: true, settings: webSettings });
  try {
    // Existing desktop history must be visible during adoption.
    Object.assign(f.sessions.get(existing), { title: 'approval fixture web search', readOnce: true });
    const start = await f.launch('continue original', { sharedSession: true, hostSession: true, adoptSessionId: existing });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const task = await f.terminal(start.body.taskId);
    assert.equal(task.state, 'SUCCEEDED');
    assert.equal(task.nativeSessionId, existing);
    assert.ok(!f.calls.some(c => c.method === 'PushAgentHostSessionPermissions'));
    const actions = f.calls.filter(c => c.method === 'SendAction');
    assert.equal(actions.length, 1);
    assert.equal(actions[0].body.clientInstanceId, undefined);
    assert.equal(actions[0].body.requestedModel.modelId, 'grok-4.7');
    const responses = f.calls.filter(c => c.method === 'RespondToInteraction');
    assert.equal(responses.length, 1);
    assert.equal(responses[0].body.sessionId, existing);
  } finally { await f.close(); }
});

test('Grok hands an unconfirmed web response back to the desktop once and clears the notice', async () => {
  const f = await fixture({ desktop: true, settings: webSettings });
  try {
    const a = await approvalFixture(f, ' web unsafe unconfirmed search');
    assert.equal(a.sent().length, 1);
    a.session.resolveApproval();
    await wait(async () => (await a.list())[0].state === 'EXPIRED');
    assert.equal((await f.terminal(a.taskId)).state, 'SUCCEEDED');
    assert.equal((await a.list()).length, 1);
    assert.equal(a.sent().length, 1);
  } finally { await f.close(); }
});

test('Grok delivers a sealed image as selected context in one desktop message', async () => {
  const f = await fixture();
  try {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC';
    const bytes = Buffer.from(data, 'base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const uploadKey = randomUUID();
    const route = '/material-uploads/' + uploadKey;
    const begin = await f.call('/material-uploads', {uploadKey, name:'image.png', sha256,
      sizeBytes:bytes.length, mediaType:'image/png', target:{engineId:'grok', projectId:'workspace'}});
    assert.equal(begin.status, 200);
    assert.equal((await f.call(route+'/chunks/0', {dataBase64:data, chunkDigest:sha256})).status, 200);
    const seal = await f.call(route+'/seal', {sha256});
    const turn = await f.launch('describe', {sharedSession:true, materials:[{materialRef:seal.body.materialRef, sha256}]});
    assert.equal(turn.status, 200);
    assert.equal((await f.terminal(turn.body.taskId)).state, 'SUCCEEDED');
    const inputs = f.calls.map(c => c.body.action?.userMessageAction?.userMessage).filter(Boolean);
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].text, 'describe');
    const [image] = inputs[0].selectedContext.selectedImages;
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.data, data);
    assert.equal(sendCalls(f).length, 0);
  } finally { await f.close(); }
});

test('Grok new sessions and handoffs apply the selected policy only to the new writer', async () => {
  const f = await fixture({ desktop: true });
  try {
    const check = await f.call('/task-preflights', { projectId: 'workspace', engineId: 'grok' });
    assert.equal(check.body.supportsAccessMode, true);
    assert.equal(check.body.supportsBranchAccessMode, true);
    for (const accessMode of ['phone', 'desktop', 'open']) {
      for (const launch of [{sharedSession:true}, {adoptSessionId:existing, forkHandoff:true}]) {
        const result = await f.launch('begin', { ...launch, accessMode });
        assert.equal(result.status, 200, JSON.stringify(result.body));
        const created = await f.terminal(result.body.taskId);
        assert.equal(created.accessMode, accessMode);
        const id = created.nativeSessionId;
        assert.notEqual(id, existing);
        const again = await f.launch('again', { sharedSession:true, adoptSessionId:id });
        assert.equal((await f.terminal(again.body.taskId)).accessMode, accessMode);
        const pushes = f.calls.filter(c => c.method === 'PushAgentHostSessionPermissions' && c.body.sessionId === id);
        assert.equal(pushes.length, accessMode === 'desktop' ? 0 : 2);
        for (const c of pushes) {
          const open = accessMode === 'open';
          assert.deepEqual(c.body.permissions, {
            approvalMode: open ? 1 : 3, readBoundary: open ? 1 : 2, promptWorkspaceWrites: !open,
            userConfiguredPolicy: { type: open ? 1 : 2, readBoundary: open ? 1 : 2, networkAccess: open },
            smartAllowlistEnabled: false,
          });
        }
      }
    }
  } finally { await f.close(); }
});

test('Grok branch access applies only to the fresh branch and is bound to the launch key', async () => {
  const f = await fixture({ desktop: true });
  try {
    const branchSource = { backendStoreId: 'fixture', sessionId: existing, engineId: 'grok' };
    const { excerpt } = (await f.call('/branch-context', branchSource)).body;
    for (const accessMode of ['phone', 'desktop', 'open']) {
      const body = { branchSource, branchContext: excerpt, instruction: 'new branch', accessMode,
        projectId: 'workspace', engineId: 'grok', requestKey: key(), model: 'grok-4.7' };
      const launch = await f.call('/branch-tasks', body);
      assert.equal(launch.status, 200);
      const task = await f.terminal(launch.body.taskId);
      assert.equal(task.state, 'SUCCEEDED');
      assert.equal(task.isBranch, true);
      assert.equal(task.accessMode, accessMode);
      assert.notEqual(task.nativeSessionId, existing);
      const pushes = f.calls.filter(c => c.method === 'PushAgentHostSessionPermissions' && c.body.sessionId === task.nativeSessionId);
      assert.equal(pushes.length, accessMode === 'desktop' ? 0 : 1);
      if (pushes.length) assert.equal(pushes[0].body.permissions.approvalMode, accessMode === 'phone' ? 3 : 1);
      assert.equal((await f.call('/branch-tasks', body)).body.taskId, task.taskId);
      assert.equal((await f.call('/branch-tasks', { ...body, accessMode: accessMode === 'phone' ? 'open' : 'phone' })).status, 409);
    }
    assert.equal(f.calls.some(c => c.method === 'PushAgentHostSessionPermissions' && c.body.sessionId === existing), false);
    assert.equal(f.sessions.get(existing).turns.length, 1);
  } finally { await f.close(); }
});

test('Grok requires an active client and a positive acknowledgement before a delegated turn', async () => {
  const f = await fixture({ desktop:true, active:false });
  try {
    for (const accessMode of ['phone', 'open']) {
      const result = await f.launch('blocked', { sharedSession:true, accessMode });
      assert.equal((await f.terminal(result.body.taskId)).state, 'FAILED');
    }
    assert.equal(sendCalls(f).length, 0);
  } finally { await f.close(); }
});

test('Grok forwards a scoped outside read once, keeps protected operations on desktop and sends questions in every mode', async () => {
  const f = await fixture({ desktop:true });
  try {
    for (const choice of ['允许', '拒绝']) {
      const a = await approvalFixture(f, ' outside-read', 'phone');
      assert.equal(a.card.title, '读取文件\n/test/qa.txt');
      assert.equal((await a.respond(choice)).body.state, 'ACKNOWLEDGED');
      assert.deepEqual(a.sent()[0].body.execApproval, { approved: choice === '允许', answeredByThePerson:true, thisCallOnly:true });
      await f.terminal(a.taskId);
    }
    const write = await approvalFixture(f, ' workspace-write', 'phone');
    assert.equal(write.card.title, '写入文件\n/test/write.txt\ntest');
    assert.equal((await write.respond('拒绝')).body.state, 'ACKNOWLEDGED');
    await f.terminal(write.taskId);
    for (const [suffix, mode] of [[' outside-read', 'desktop'], [' unsafe outside-read', 'phone'], [' unsafe workspace-write','phone']]) {
      const a = await approvalFixture(f, suffix, mode);
      assert.equal((await a.respond('允许')).status, 400);
      a.session.resolveApproval();
      await f.terminal(a.taskId);
    }
    for (const mode of ['phone','open','desktop']) {
      const a = await approvalFixture(f, ' question', mode);
      assert.equal(a.card.method, 'select');
      const reply = await f.call('/tasks/' + a.taskId + '/input-requests/' + a.card.inputRequestId + '/responses',
        { requestKey:key(), response:{value:'方案二'} });
      assert.equal(reply.body.state, 'ACKNOWLEDGED');
      await f.terminal(a.taskId);
    }
  } finally { await f.close(); }
});

test('Grok passes sealed handoff text inline without exposing the staging directory', async () => {
  const f = await fixture({ desktop:true });
  try {
    const bytes = archive([['conversation.md',Buffer.from('历史标记 ZYX')],['attachments/1-data.txt',Buffer.from('data xyz')]]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const uploadKey = randomUUID();
    const route = '/material-uploads/' + uploadKey;
    const begin = await f.call('/material-uploads', {uploadKey, name:'session.zip', sha256,
      sizeBytes:bytes.length, mediaType:handoffType, target:{engineId:'grok', projectId:'workspace'}});
    assert.equal(begin.status, 200, JSON.stringify(begin.body));
    assert.equal((await f.call(route+'/chunks/0', {dataBase64:bytes.toString('base64'), chunkDigest:sha256})).status, 200);
    const seal = await f.call(route+'/seal', {sha256});
    const turn = await f.launch('交接资料已随附。请从 conversation.md 查阅背景和所需附件。请只处理本轮用户要求\ncontinue', {
      sharedSession:true, accessMode:'phone', materials:[{materialRef:seal.body.materialRef, sha256}]});
    assert.equal(turn.status, 200, JSON.stringify(turn.body));
    assert.equal((await f.terminal(turn.body.taskId)).state, 'SUCCEEDED');
    const text = sendCalls(f)[0].body.text;
    assert.match(text, /历史标记 ZYX.*data xyz[\s\S]*continue$/);
    assert.doesNotMatch(text, /handoff-|staged locally|请从 conversation/);
  } finally { await f.close(); }
});

test('Grok delivers the Markdown as a selected document without injecting history into the live prompt', async () => {
  const f = await fixture({ desktop:true });
  try {
    const markdown = '<!-- xagt-handoff:2 -->\n' + 'old message '.repeat(2000);
    const bytes = archive([['conversation.md',Buffer.from(markdown)]]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const uploadKey = randomUUID();
    const route = '/material-uploads/' + uploadKey;
    await f.call('/material-uploads', {uploadKey, name:'session.zip', sha256,
      sizeBytes:bytes.length, mediaType:handoffType, target:{engineId:'grok', projectId:'workspace'}});
    await f.call(route+'/chunks/0', {dataBase64:bytes.toString('base64'), chunkDigest:sha256});
    const seal = await f.call(route+'/seal', {sha256});
    const turn = await f.launch('Read conversation.md as background only.', {
      sharedSession:true, accessMode:'phone', materials:[{materialRef:seal.body.materialRef, sha256}]});
    assert.equal(turn.status,200);
    assert.equal((await f.terminal(turn.body.taskId)).state,'SUCCEEDED');
    const body = f.calls.map(c => c.body.action?.userMessageAction?.userMessage).find(Boolean);
    assert.doesNotMatch(body.text,/old message/);
    const doc = body.selectedContext.selectedDocuments[0];
    assert.equal(doc.filename,'conversation.md');
    assert.equal(Buffer.from(doc.data,'base64').toString(), markdown);
  } finally { await f.close(); }
});
