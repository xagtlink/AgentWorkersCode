import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

const dir = new URL('../adapters/codex-desktop/shared/', import.meta.url);
const run = promisify(execFile);
const wrapper = fileURLToPath(new URL('../app-server-turn.mjs', dir));

// Windows exercises the same protocol on private test pipes. Only the
// Mac test qualifies actual socket discovery, ownership and symlink handling.
const windows = process.platform === 'win32';
test('shared desktop admission and receipts', { skip: !windows && process.platform !== 'darwin', timeout: 30000 }, async t => {
  const { WebSocket, WebSocketServer } = createRequire(new URL('package.json', dir))('ws');
  const root = mkdtempSync(join(windows ? tmpdir() : '/tmp', 'link-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.CODEX_HOME = root;
  delete process.env.AGENT_LINK_CODEX_SHARED;
  const product = await import(new URL('endpoint.mjs', dir));
  assert.equal(product.sharedEnabled(), false);
  const fixture = new URL('./fixture-codex-shared.mjs', import.meta.url);
  if (windows) process.env.CODEX_FIXTURE_PIPE_ID = randomUUID();
  const { endpoint, native, hooks } = windows ? await import(fixture) : product;
  if (windows) t.after(() => { hooks.deregister(); delete process.env.CODEX_FIXTURE_PIPE_ID; });
  const { connectShared, sharedCompact, desktopApproval } = await import(new URL('client.mjs', dir));
  const { relay } = await import(new URL('relay.mjs', dir));
  const { compactContext } = await import('../adapters/codex/compact.mjs');
  mkdirSync(product.directory, { mode: 0o700 });
  const socket = windows ? native : join(root, 'native.sock');
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const calls = [];
  let state = 'idle', activeFlags = [], queue = [], change, outcome, clientId, held;
  wss.on('connection', client => client.on('message', raw => {
    const { method, id, params } = JSON.parse(raw);
    if (id == null) return;
    calls.push({ method, params });
    const result = data => client.send(JSON.stringify({ id, result: data }));
    const threadId = params.threadId;
    const thread = { id: threadId, status: { type: state, activeFlags }, model: 'current', reasoningEffort: 'low' };
    const event = (method, data) => client.send(JSON.stringify({ method, params: { threadId, ...data } }));
    switch (method) {
      case 'initialize': return result({ codexHome: root });
      case 'thread/read': return result({ thread });
      case 'thread/queue/list': return result({ data: queue });
      case 'thread/resume':
        change?.();
        return result({ thread });
      case 'thread/compact/start':
        result({});
        if (outcome === 'disconnect') return client.terminate();
        event('turn/started', { turn: { id: 'compact' } });
        event('item/completed', { turnId: 'compact', threadId: 'other', item: { type: 'contextCompaction' } });
        event('item/completed', { turnId: outcome === 'foreign' ? 'other' : 'compact', item: { type: 'contextCompaction' } });
        return event('turn/completed', { turn: { id: 'compact', status: 'completed' } });
      case 'turn/start':
        if (params.hold) { held = () => result({}); return; }
        clientId = params.clientUserMessageId;
        if (clientId) {
          event('item/started', {turnId:'reply', item:{type:'agentMessage', phase:'final_answer', id:'m'}});
          event('item/agentMessage/delta', {turnId:'reply', itemId:'m', delta:'o'});
        }
        return result({ turn: { id: 'reply' } });
      case 'thread/turns/list':
        return result({ data: [{ id: 'reply', status: 'completed', items: [
          { type: 'userMessage', clientId }, { type: 'agentMessage', id: 'm', text: 'ok' },
        ] }] });
      default: result({});
    }
  }));
  server.listen(socket);
  await once(server, 'listening');
  if (!windows) symlinkSync(socket, product.native);
  const bridge = await relay(socket, endpoint);
  t.after(() => { bridge.close(); wss.close(); server.close(); });
  assert.equal(product.sharedEnabled(), !windows);
  process.env.AGENT_LINK_CODEX_SHARED = '0';
  assert.equal(product.sharedEnabled(), false);
  delete process.env.AGENT_LINK_CODEX_SHARED;
  const app = new WebSocket(bridge.url);
  await once(app, 'open');
  let id = 0;
  async function desktop(method, threadId, extra) {
    app.send(JSON.stringify({ id: ++id, method, params: { threadId, ...extra } }));
    return JSON.parse((await once(app, 'message'))[0]);
  }
  await desktop('initialize');
  await t.test('observing desktop waits does not acquire a lease, resume or answer', async () => {
    const writer = await connectShared('A');
    const start = calls.length;
    state = 'active';
    activeFlags = ['waitingOnApproval'];
    assert.deepEqual(await desktopApproval('A'), { kind: 'approval' });
    activeFlags = ['waitingOnUserInput'];
    assert.deepEqual(await desktopApproval('A'), { kind: 'question' });
    activeFlags = [];
    assert.equal(await desktopApproval('A'), undefined);
    assert.ok(calls.slice(start).every(c => ['initialize', 'thread/read'].includes(c.method)));
    state = 'idle';
    await writer.release();
    writer.close();
  });
  const busy = { message: 'SHARED_SESSION_BUSY' };
  await t.test('blocks competing writes only on reserved thread', async () => {
    const client = await connectShared('A');
    await assert.rejects(connectShared('A'), busy);
    assert.equal((await desktop('turn/start', 'A')).error.message, busy.message);
    assert.equal((await desktop('thread/queue/add', 'A')).error.message, busy.message);
    assert.ok((await desktop('turn/start', 'B')).result);
    await client.release();
    client.close();
    const pending = desktop('turn/start', 'A', { hold: true });
    while (!held) await new Promise(r => setTimeout(r, 5));
    await assert.rejects(connectShared('A'), busy);
    held();
    await pending;
  });
  await t.test('active, unknown, queued and post-resume races never submit', async () => {
    for (state of ['active', 'systemError', 'unknown']) await assert.rejects(sharedCompact('A'), busy);
    state = 'idle';
    queue = [{}];
    await assert.rejects(sharedCompact('A'), busy);
    queue = [];
    change = () => { state = 'active'; };
    await assert.rejects(sharedCompact('A'), busy);
    change = undefined;
    state = 'idle';
    assert.equal(calls.some(c => c.method === 'thread/compact/start'), false);
  });
  await t.test('requires exact item, returns unknown on disconnect, never retries', async () => {
    assert.equal(await compactContext(null, { desktop: true, sessionId: 'A' }), 'compact');
    outcome = 'foreign';
    await assert.rejects(sharedCompact('A'), { message: 'COMPACTION_FAILED' });
    outcome = 'disconnect';
    await assert.rejects(sharedCompact('A'), { message: 'COMPACTION_UNCONFIRMED' });
    assert.equal(calls.filter(c => c.method === 'thread/compact/start').length, 3);
  });
  await t.test('one native submission with model, effort and attachment, no wake or fallback', async () => {
    const preload = windows ? ['--import', fixture.href] : [];
    const { stdout } = await run(process.execPath, [...preload, wrapper, '--session', 'A', '--prompt', 'test',
      '--model', 'changed', '--effort', 'high', '--image', '/image.png', '--audio', '/note.wav', '--audio-model', 'changed', '--codex', '/missing'],
      { cwd: root, env: { HOME: root, USERPROFILE: root, CODEX_HOME: root,
        CODEX_FIXTURE_PIPE_ID: process.env.CODEX_FIXTURE_PIPE_ID }, timeout: 5000 });
    const rows = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.at(-1).subtype, 'success');
    assert.deepEqual(rows.filter(row => row.type === 'delta').map(row => row.text), ['o', 'k']);
    const writes = calls.filter(c => c.method === 'turn/start' && c.params.clientUserMessageId);
    assert.equal(writes.length, 1);
    const { model, effort, input } = writes[0].params;
    assert.deepEqual(input[2], {type:'localAudio', path:'/note.wav'});
    assert.deepEqual([model, effort, input[1].path], ['changed', 'high', '/image.png']);
  });
  app.close();
});
