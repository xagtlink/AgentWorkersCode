import test from 'node:test';
import assert from 'node:assert/strict';
import { privateApprovals, commandTitle } from '../adapters/codex-desktop/approvals.mjs';
import { pendingCommand } from '../adapters/claude-desktop/approval.mjs';

const params = { threadId: 'thread', turnId: 'turn', itemId: 'item', command: 'printf test',
  cwd: '/work', availableDecisions: ['accept', 'decline'] };
function fixture() {
  const sent = [], rows = [];
  let target = params;
  const channel = privateApprovals({ current: () => target, write: (...a) => sent.push(a), emit: row => rows.push(row) });
  return { sent, rows, channel, rotate: () => { target = { ...params, turnId: 'next' }; },
    send: (extra = {}) => channel.receive({ method: 'item/commandExecution/requestApproval', id: 0, params: { ...params, ...extra } }),
    finish: () => channel.receive({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 0 } }) };
}

test('Codex binds a single phone decision to a command, even with numeric request ID zero', () => {
  for (const decision of ['允许', '拒绝']) {
    const f = fixture();
    f.send(); f.send();
    assert.equal(f.rows.length, 1);
    assert.match(f.rows[0].title, /printf test/);
    assert.equal(f.channel.decide(f.rows[0].id, decision), true);
    assert.equal(f.channel.decide(f.rows[0].id, '允许'), false);
    assert.deepEqual(f.sent, [[0, decision === '允许' ? 'accept' : 'decline']]);
    assert.equal(f.rows[1].type, 'interaction_closed');
  }
});

test('Codex never approves an ambiguous command or a different or resolved turn', () => {
  for (const extra of [{ threadId: 'wrong' }, { turnId: 'wrong' }, { additionalPermissions: {} },
    { command: 'x'.repeat(512) }, { command: 'x\u202ey' }, { availableDecisions: ['acceptForSession'] },
    { availableDecisions: {} }, { environmentId: 'remote' }, { kind: 'network' }]) {
    const f = fixture();
    f.send(extra);
    assert.deepEqual(f.sent, [[0, 'decline']]);
    assert.equal(f.rows.length, 0);
  }
  const f = fixture();
  f.send(); f.rotate();
  assert.equal(f.channel.decide(f.rows[0].id, '允许'), false);
  f.finish();
  assert.equal(f.rows.at(-1).type, 'interaction_closed');
  assert.equal(f.channel.decide(f.rows[0].id, '允许'), false);
  assert.deepEqual(f.sent, []);
  assert.equal(commandTitle({ ...params, networkApprovalContext: {} }), null);
});

test('Claude review can only name one outstanding Bash command from the authorized transcript', () => {
  const call = id => JSON.stringify({type:'assistant', message:{content:[{type:'tool_use', id, name:'Bash', input:{command:'pwd'}}]}});
  const result = JSON.stringify({type:'user', message:{content:[{type:'tool_result',tool_use_id:'a'}]}});
  assert.equal(pendingCommand(call('a')), 'pwd');
  assert.equal(pendingCommand([call('a'), call('b')].join('\n')), undefined);
  assert.equal(pendingCommand([call('a'), result].join('\n')), undefined);
});

test('Codex maps a negative answer to cancel when decline is unavailable', () => {
  const f = fixture();
  f.send({ kind: 'command', environmentId: 'local', availableDecisions: [
    'accept', { acceptWithExecpolicyAmendment: {} }, 'cancel',
  ] });
  assert.equal(f.channel.decide(f.rows[0].id, '拒绝'), true);
  assert.deepEqual(f.sent, [[0, 'cancel']]);
});

import { desktopApproval } from '../adapters/claude-desktop/approval.mjs';
import { desktopWait, privatePrompts } from '../adapters/codex-desktop/prompts.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('Claude ties a current wait to both session IDs, process and open turn, never a title', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = { desktopTurnOpen: Date.now(), desktopSession: 'host', transcriptPath: join(dir, 'events') };
  const set = (overrides = {}) => writeFile(join(dir, process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: 'thread', entrypoint: 'claude-desktop', hostSessionId: 'host',
    status: 'waiting', waitingFor: 'permission prompt', promptedAt: row.desktopTurnOpen + 1,
    statusUpdatedAt: row.desktopTurnOpen + 2, ...overrides,
  }));
  const read = () => desktopApproval('thread', row, dir);
  const call = (name, input) => writeFile(row.transcriptPath, JSON.stringify({ type: 'assistant',
    timestamp: new Date(row.desktopTurnOpen).toISOString(), message: { content: [{ type: 'tool_use', id: 'a', name, input }] } }));
  await call('Bash', { command: 'pwd' });
  await set();
  assert.deepEqual(await read(), { kind: 'approval', detail: 'pwd' });
  for (const mismatch of [{ sessionId: 'other' }, { hostSessionId: 'other' }, { pid: 0 },
    { promptedAt: row.desktopTurnOpen - 1200 }, { status: 'idle' }, { entrypoint: 'cli' }]) {
    await set(mismatch);
    assert.equal(await read(), undefined);
  }
  await call('AskUserQuestion', { questions: [{ question: 'Which?' }] });
  await set({ waitingFor: 'input needed' });
  assert.deepEqual(await read(), { kind: 'question', detail: 'Which?' });
  await set({ status: 'running' });
  assert.equal(await read(), undefined);
});

test('Codex shared flags are read-only and scoped to the active thread', () => {
  const thread = { id: 'a', status: { type: 'active', activeFlags: ['waitingOnUserInput'] } };
  assert.equal(desktopWait(thread, 'b'), undefined);
  assert.deepEqual(desktopWait(thread, 'a'), { kind: 'question' });
  thread.status.activeFlags = ['waitingOnApproval'];
  assert.deepEqual(desktopWait(thread, 'a'), { kind: 'approval' });
  thread.status.type = 'idle';
  assert.equal(desktopWait(thread, 'a'), undefined);
});

test('Codex phone decisions bind a multi-question reply to one RPC and expire on desktop resolution', () => {
  const events = [], answers = [];
  const api = privatePrompts({ current: () => params, emit: e => events.push(e), write: (id, v) => answers.push([id, v]) });
  const req = { method: 'item/tool/requestUserInput', id: 1, params: { ...params, questions: [
    { id: 'color', question: 'Which?', options: [{ label: 'Blue' }] }, { id: 'why', question: 'Why?' }] } };
  api.receive(req);
  api.receive(req);
  assert.equal(events.length, 1);
  const key = events[0].id;
  assert.equal(api.decide(key, 'Red'), false);
  assert.equal(api.decide(key, 'Blue'), true);
  assert.equal(api.decide(key, 'Blue'), false);
  assert.equal(answers.length, 0);
  assert.equal(api.decide(events.at(-1).id, 'OK'), true);
  assert.deepEqual(answers, [[1, { answers: { color: { answers: ['Blue'] }, why: { answers: ['OK'] } } }]]);
  api.receive({ ...req, id: 2 });
  const next = events.at(-1);
  api.receive({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 2 } });
  assert.deepEqual(events.at(-1), { type: 'interaction_closed', id: next.id });
  assert.equal(api.decide(next.id, 'Blue'), false);
  api.receive({ ...req, id: 3, params: { ...req.params, turnId: 'other' } });
  api.receive({ ...req, id: 4, params: { ...req.params, questions: [{ id: 'secret', question: 'Key?', isSecret: true }] } });
  assert.deepEqual(answers.slice(1), [[3, { answers: {} }], [4, { answers: {} }]]);
});

test('Codex only sends bounded patches, turn permissions and explicit MCP choices', () => {
  const events = [], replies = [];
  const api = privatePrompts({ current: () => params, emit: e => events.push(e), write: (_, v) => replies.push(v) });
  const file = { method: 'item/fileChange/requestApproval', id: 1, params };
  api.receive(file);
  assert.deepEqual(replies.at(-1), { decision: 'decline' });
  api.receive({ method: 'item/started', params: { ...params, item: { id: params.itemId, type: 'fileChange',
    changes: [{ path: '/sample', kind: { type: 'update' }, diff: '-a\n+b' }] } } });
  api.receive({ ...file, id: 2 });
  assert.match(events.at(-1).title, /-a\n\+b/);
  assert.ok(api.decide(events.at(-1).id, '允许'));
  assert.deepEqual(replies.at(-1), { decision: 'accept' });
  const permissions = { fileSystem: { read: ['/sample'] } };
  api.receive({ method: 'item/permissions/requestApproval', id: 3, params: { ...params, permissions } });
  assert.ok(api.decide(events.at(-1).id, '允许'));
  assert.deepEqual(replies.at(-1), { permissions, scope: 'turn' });
  api.receive({ method: 'mcpServer/elicitation/request', id: 4, params: { ...params, mode: 'form',
    serverName: 'fixture', message: 'Choose', requestedSchema: { type: 'object', properties: { type: { type: 'string', enum: ['a', 'b'] } } } } });
  assert.ok(api.decide(events.at(-1).id, 'b'));
  assert.deepEqual(replies.at(-1), { action: 'accept', content: { type: 'b' } });
});

import { pendingDesktopTool } from '../adapters/grok/adapter.mjs';

test('Grok describes only an unambiguous tool from the matching external turn', () => {
  const call = { type: 'tool-call', toolName: 'AskQuestion', args: { questions: [{ prompt: 'Which?' }] } };
  const state = (...content) => ({ lastRun: { runId: 'turn' }, pendingToolCalls: [JSON.stringify({ content })] });
  assert.deepEqual(pendingDesktopTool(state(call), 'turn'), { kind: 'question', detail: 'Which?' });
  assert.equal(pendingDesktopTool(state(call), 'other'), undefined);
  assert.equal(pendingDesktopTool(state(call, call), 'turn'), undefined);
  assert.deepEqual(pendingDesktopTool(state({ ...call, toolName: 'WebFetch', args: { url: 'https://example.com/' } }), 'turn'),
    { kind: 'approval', detail: '读取网页 · https://example.com/' });
});

import { rolloutWait } from '../adapters/codex-desktop/prompts.mjs';

test('unshared Codex only trusts explicit fresh wait events for this thread', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rollout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'events');
  const event = type => ({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type, turn_id: 't' } });
  const write = (...names) => writeFile(path, [{ type: 'session_meta', payload: { id: 's' } },
    event('task_started'), ...names.map(event)].map(r => JSON.stringify(r)).join('\n') + '\n');
  await write('turn_waiting_for_input');
  assert.deepEqual(await rolloutWait(path, 's'), { kind: 'question' });
  assert.equal(await rolloutWait(path, 'other'), undefined);
  await write('turn_waiting_for_approval');
  assert.deepEqual(await rolloutWait(path, 's'), { kind: 'approval' });
  await write('turn_waiting_for_approval', 'turn_resumed');
  assert.equal(await rolloutWait(path, 's'), undefined);
  await write('turn_waiting_for_input', 'task_complete');
  assert.equal(await rolloutWait(path, 's'), undefined);
});
