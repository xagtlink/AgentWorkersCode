import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, symlinkSync, linkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOST = join(ROOT, '..', 'host.mjs');
const TOKEN = 'acp-worker-test-token-0123456789abcdef';
const ORIGINAL = 'aaaaaaaa-0000-4000-8000-000000000018';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(fn) {
  for (let i = 0; i < 200; i++) { const value = await fn(); if (value) return value; await delay(50); }
  throw new Error('ACP test timeout');
}
const key = () => 'rk-' + randomUUID();
async function fixture(behavior = '') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'acp-test-')));
  const workspace = join(home, 'workspace'), desktop = join(home, 'desktop');
  mkdirSync(workspace); mkdirSync(desktop); mkdirSync(join(home, '.agent-gateway'));
  const db = join(home, 'sessions.json'), db2 = join(home, 'sessions2.json'), log = join(home, 'calls.jsonl'), log2 = join(home, 'calls2.jsonl');
  writeFileSync(db, JSON.stringify({ [ORIGINAL]: { cwd: desktop, title: 'Original external session', model: 'model-a', effort: 'low', updatedAt: new Date().toISOString(), messages: [{ role: 'user', text: 'Remember TOKEN-42' }, { role: 'agent', text: 'TOKEN-42' }] } }));
  writeFileSync(db2, '{}'); writeFileSync(log, ''); writeFileSync(log2, '');
  const provider = (id, database, logfile) => ({ id, displayName: id, command: process.execPath, args: [join(ROOT, 'fixture-acp.mjs'), database, logfile, behavior], workspace });
  writeFileSync(join(home, '.agent-gateway', 'acp-providers.json'), JSON.stringify({ providers: [provider('acp-one', db, log), provider('acp-two', db2, log2)] }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin', WORKER_LOCAL_TOKEN: TOKEN };
  const found = JSON.parse(execFileSync(process.execPath, [HOST, 'detect'], { env, encoding: 'utf8' }));
  assert.deepEqual(found.engines.filter(row => row.id.startsWith('acp-')).map(row => row.id), ['acp-one', 'acp-two']);
  const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port; await new Promise(resolve => server.close(resolve));
  const child = spawn(process.execPath, [HOST, 'serve', '--engine', 'acp-one', '--state', join(home, 'state'), '--port', String(port), '--project', workspace, '--model', 'model-b'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/local/v1${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  await wait(async () => { try { return (await call('/identity')).status === 200; } catch { return false; } });
  const facts = async id => (await call(`/tasks/${id}`)).body;
  return { call, facts, desktop, launch: (instruction, extra = {}) => call('/tasks', { requestKey: key(), projectId: 'workspace', engineId: 'acp-one', instruction, ...extra }),
    terminal: id => wait(async () => { const value = await facts(id); return ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(value.state) ? value : null; }),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
    otherCalls: () => readFileSync(log2, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
    sessions: () => JSON.parse(readFileSync(db, 'utf8')),
    close: async () => { child.kill(); await new Promise(resolve => child.once('exit', resolve)); rmSync(home, { recursive: true, force: true }); if (process.env.ACP_TEST_DEBUG) console.error(stderr); },
  };
}
const pins = f => ({ generation: f.generation, nativeSessionId: f.nativeSessionId, nativeTurnId: f.nativeTurnId, targetCommandId: f.currentCommandId });
const prompts = f => f.calls().filter(row => row.method === 'session/prompt');

test('ACP discovery, native host history, resume, model and reasoning switching use the same session', async () => {
  const f = await fixture();
  try {
    const catalog = await f.call('/task-preflights', { projectId: 'workspace', engineId: 'acp-one' });
    assert.deepEqual(catalog.body.models.map(row => row.modelRef), ['model-a', 'model-b']);
    assert.deepEqual(catalog.body.models[1].efforts, ['low', 'high']);
    const again = await f.call('/task-preflights', { projectId: 'workspace', engineId: 'acp-one' });
    assert.deepEqual(again.body.models, catalog.body.models);
    assert.equal(f.calls().filter(row => row.method === 'session/options').length, 1);
    assert.equal(f.calls().filter(row => row.method === 'session/new').length, 0, 'session/options must not create a session');
    const history = await f.call('/history'); assert.deepEqual(history.body.items.map(row => row.id), [ORIGINAL]);
    const transcript = await f.call(`/history/sessions/${ORIGINAL}?engine=acp-one&projectId=workspace&hostSession=1`);
    assert.equal(transcript.status, 200); assert.deepEqual(transcript.body.items.map(row => row.text), ['Remember TOKEN-42', 'TOKEN-42']);
    const denied = await f.launch('outside', { adoptSessionId: ORIGINAL, sharedSession: true }); assert.equal(denied.status, 404);
    const launch = await f.launch('continue native', { adoptSessionId: ORIGINAL, sharedSession: true, hostSession: true, model: 'model-b', effort: 'high' });
    assert.equal(launch.status, 200, JSON.stringify(launch.body));
    const id = launch.body.taskId, first = await f.terminal(id);
    assert.equal(first.state, 'SUCCEEDED'); assert.equal(first.nativeSessionId, ORIGINAL); assert.equal(first.configuredModel, 'model-b'); assert.equal(first.effort, 'high');
    assert.equal(prompts(f)[0].params.prompt[0].text, 'continue native');
    const follow = await f.call(`/tasks/${id}/messages`, { requestKey: key(), kind: 'NATIVE_FOLLOW_UP', content: 'again', model: 'model-a', effort: 'low', ...pins(first) });
    assert.equal(follow.status, 200, JSON.stringify(follow.body));
    const done = await wait(async () => { const facts = await f.facts(id); return prompts(f).length === 2 && facts.state === 'SUCCEEDED' ? facts : null; });
    assert.equal(done.nativeSessionId, ORIGINAL); assert.equal(done.configuredModel, 'model-a'); assert.equal(f.sessions()[ORIGINAL].model, 'model-a');
    assert.equal(f.calls().filter(row => row.method === 'session/new').length, 0);
    assert.ok(f.calls().every(row => !row.leakedBearer));
    rmSync(f.desktop, { recursive: true });
    const stale = await f.call('/history');
    assert.ok(!stale.body.items.some(row => row.id === ORIGINAL));
    const gone = await f.call(`/history/sessions/${ORIGINAL}?engine=acp-one&projectId=workspace&hostSession=1`);
    assert.equal(gone.status, 404);
  } finally { await f.close(); }
});

test('ACP new sessions, detached cross-provider side answer and fork handoff are independent', async () => {
  const f = await fixture();
  try {
    const result = await f.launch('new session', { sharedSession: true }); assert.equal(result.status, 200);
    const created = await f.terminal(result.body.taskId); assert.equal(created.state, 'SUCCEEDED'); assert.notEqual(created.nativeSessionId, ORIGINAL);
    const question = await f.call('/history/questions', { requestKey: key(), sessionId: ORIGINAL, engine: 'acp-two', question: 'What marker?' });
    assert.equal(question.status, 200, JSON.stringify(question.body));
    const answer = await wait(async () => (await f.call(`/history/questions?sessionId=${ORIGINAL}`)).body.items.find(row => ['SUCCEEDED','FAILED'].includes(row.state)));
    assert.equal(answer.state, 'SUCCEEDED'); assert.match(answer.answer, /TOKEN-42/);
    assert.ok(f.otherCalls().some(row => row.method === 'session/prompt' && row.params.prompt[0].text.includes('Remember TOKEN-42')));
    assert.ok(!f.otherCalls().some(row => row.method === 'session/set_config_option'), 'cross-provider question must retain its own default');
    assert.equal(f.sessions()[ORIGINAL].messages.length, 2);
    const handoff = await f.launch('take over', { adoptSessionId: ORIGINAL, forkHandoff: true }); assert.equal(handoff.status, 200, JSON.stringify(handoff.body));
    const transferred = await f.terminal(handoff.body.taskId); assert.equal(transferred.state, 'SUCCEEDED'); assert.notEqual(transferred.nativeSessionId, ORIGINAL);
    assert.match(prompts(f).at(-1).params.prompt[0].text, /PRIOR-TRANSCRIPT[\s\S]*TOKEN-42/);
  } finally { await f.close(); }
});

test('ACP permission choices use a real task card; cancelling targets the active native session', async () => {
  const f = await fixture();
  try {
    const result = await f.launch('ask permission'); const id = result.body.taskId;
    const card = await wait(async () => (await f.call(`/tasks/${id}/input-requests`)).body.items?.find(row => row.state === 'PENDING'));
    const response = await f.call(`/tasks/${id}/input-requests/${card.inputRequestId}/responses`, { requestKey: key(), response: { decision: card.options[0] } });
    assert.equal(response.status, 200); assert.equal((await f.terminal(id)).state, 'SUCCEEDED');
    const next = await f.launch('wait for cancel'); const nextId = next.body.taskId;
    await wait(async () => prompts(f).some(row => row.params.prompt[0].text === 'wait for cancel'));
    const current = await f.facts(nextId);
    const stop = await f.call(`/tasks/${nextId}/commands`, { requestKey: key(), intent: 'STOP', ...pins(current) });
    assert.equal(stop.status, 200); await wait(async () => f.calls().some(row => row.method === 'session/cancel' && row.params.sessionId === current.nativeSessionId));
    assert.equal((await f.terminal(nextId)).state, 'CANCELLED');
  } finally { await f.close(); }
});

test('ACP history serves tool activity and partial replies while awaiting approval', async () => {
  const f = await fixture('live-transcript');
  try {
    const launch = await f.launch('ask permission', { sharedSession: true });
    assert.equal(launch.status, 200);
    const taskId = launch.body.taskId;
    const pending = async () => (await f.call(`/tasks/${taskId}/input-requests`)).body.items.find(row => row.state === 'PENDING');
    const respond = card => f.call(`/tasks/${taskId}/input-requests/${card.inputRequestId}/responses`, {
      requestKey: key(), response: { decision: card.options[0] },
    });
    const card = await wait(pending);
    const sessionId = (await f.facts(taskId)).nativeSessionId;
    const path = `/history/sessions/${sessionId}?engine=acp-one&projectId=workspace`;
    const before = f.calls().length;
    const waiting = await f.call(path);
    assert.equal(waiting.status, 200);
    assert.equal(waiting.body.live, true);
    assert.deepEqual(waiting.body.items.map(row => [row.kind ?? row.role, row.text]),
      [['user', 'ask permission'], ['tool_use', 'Read test file']]);
    const taskMessages = async () => (await f.call(`/tasks/${taskId}/messages`)).body.items;
    const pendingTool = (await taskMessages()).find(row => row.role === 'tool');
    assert.equal(pendingTool.toolStatus, 'RUNNING');
    assert.equal((await respond(card)).status, 200);
    const next = await wait(pending);
    const activeMessages = await taskMessages();
    const completedTool = activeMessages.find(row => row.messageId === pendingTool.messageId);
    assert.equal(completedTool.toolStatus, 'COMPLETED');
    assert.ok(Number(completedTool.revision) > Number(pendingTool.revision));
    const partialReply = activeMessages.find(row => row.role === 'assistant');
    assert.equal(partialReply.text, 'answer:');
    assert.notEqual(next.inputRequestId, card.inputRequestId);
    const streaming = await f.call(path);
    assert.equal(streaming.body.live, true);
    assert.deepEqual(streaming.body.items.map(row => [row.id, row.text]),
      [['1', 'ask permission'], ['live', 'answer:']]);
    assert.ok(!f.calls().slice(before).some(row => ['session/list', 'session/load'].includes(row.method)));
    assert.equal((await respond(next)).status, 200);
    assert.equal((await f.terminal(taskId)).state, 'SUCCEEDED');
    const completedReply = (await taskMessages()).find(row => row.messageId === partialReply.messageId);
    assert.equal(completedReply.text, 'answer:ask permission');
    assert.equal(completedReply.status, 'COMPLETED');
    assert.ok(Number(completedReply.revision) > Number(partialReply.revision));
    const final = await f.call(path);
    assert.equal(final.body.live, undefined);
    assert.deepEqual(final.body.items.map(row => [row.id, row.text]),
      [['1', 'ask permission'], ['2', 'answer:ask permission']]);
  } finally { await f.close(); }
});

test('ACP rejects unconfirmed models instead of sending and rejects incompatible protocol', async () => {
  for (const behavior of ['reject-model', 'incompatible', 'no-resume']) {
    const f = await fixture(behavior);
    try {
      // For the version mismatch a model-less launch checks initialize at turn time.
      const result = behavior === 'no-resume' ? await f.launch('must not send', { adoptSessionId: ORIGINAL, sharedSession: true, hostSession: true })
        : await f.launch('must not send', behavior === 'reject-model' ? { model: 'model-b' } : {});
      if (result.status === 200) assert.equal((await f.terminal(result.body.taskId)).state, 'FAILED');
      else assert.equal(behavior, 'no-resume');
      assert.equal(prompts(f).length, 0);
    } finally { await f.close(); }
  }
});


test('ACP resumes own native sessions with local history when the provider cannot list or replay them', async () => {
  const f = await fixture('resume-only');
  try {
    const launched = await f.launch('remember marker', { sharedSession: true });
    assert.equal(launched.status, 200);
    const id = launched.body.taskId, first = await f.terminal(id);
    assert.equal(first.state, 'SUCCEEDED');
    const feed = await f.call('/history?engine=acp-one&projectId=workspace');
    assert.ok(feed.body.items.some(row => row.id === first.nativeSessionId));
    const transcript = await f.call(`/history/sessions/${first.nativeSessionId}?engine=acp-one&projectId=workspace`);
    assert.equal(transcript.status, 200);
    assert.deepEqual(transcript.body.items.map(row => row.text), ['remember marker', 'answer:remember marker']);
    const follow = await f.call(`/tasks/${id}/messages`, { requestKey: key(), kind: 'NATIVE_FOLLOW_UP', content: 'continue cached', ...pins(first) });
    assert.equal(follow.status, 200);
    const second = await wait(async () => { const value = await f.facts(id); return prompts(f).length === 2 && value.state === 'SUCCEEDED' ? value : null; });
    assert.equal(second.nativeSessionId, first.nativeSessionId);
    assert.ok(f.calls().some(row => row.method === 'session/resume' && row.params.sessionId === first.nativeSessionId));
    assert.equal(f.calls().filter(row => row.method === 'session/new').length, 1);
  } finally { await f.close(); }
});

test('ACP discovers installed commands without configuration or launching the agent', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'acp-discovery-')));
  try {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const marker = join(home, 'launched');
    const command = join(bin, 'cursor-agent');
    writeFileSync(command, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
    const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: bin };
    const detect = () => JSON.parse(execFileSync(process.execPath, [HOST, 'detect'], { env, encoding: 'utf8' })).engines;
    const row = detect().find(row => row.id === 'acp-cursor');
    assert.equal(row.providerCommand, command);
    assert.equal(row.autoDiscovered, true);
    assert.equal(row.nativeTransport, true);
    assert.throws(() => readFileSync(marker));
    rmSync(command);
    assert.equal(detect().some(row => row.id === 'acp-cursor'), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ACP discovered account cache is isolated when Cursor changes login', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'acp-account-')));
  try {
    const folder = join(home, '.cursor');
    mkdirSync(folder);
    const config = join(folder, 'cli-config.json');
    writeFileSync(config, JSON.stringify({ authInfo: { userId: 'one', authId: 'a' } }));
    const state = new URL('../adapters/acp/state.mjs', import.meta.url).href;
    const script = `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { accountScope, writeSession, readSession, knownSessions } from ${JSON.stringify(state)};
const p = {id:'acp-cursor',discovered:true};
const first = accountScope(p);
writeSession(p,{id:'test-session',messages:[{role:'assistant',text:'private'}]});
assert.equal(knownSessions(p).length,1);
writeFileSync(${JSON.stringify(config)},JSON.stringify({authInfo:{userId:'two',authId:'b'}}));
assert.notEqual(accountScope(p),first);
assert.equal(readSession(p,'test-session'),null);
assert.deepEqual(knownSessions(p),[]);
writeFileSync(${JSON.stringify(config)},JSON.stringify({authInfo:{userId:'one',authId:'a'},model:'new-model'}));
assert.equal(accountScope(p),first);
assert.equal(readSession(p,'test-session').messages[0].text,'private');`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: {...process.env, HOME:home, USERPROFILE:home} });
  } finally { rmSync(home, { recursive:true, force:true }); }
});

test('Grok CLI discovery prefers native unified CLI and deduplicates aliases while preserving enrolled legacy sessions', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'grok-discovery-')));
  try {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const ext = process.platform === 'win32' ? '.exe' : '';
    const alias = process.platform === 'win32' ? linkSync : symlinkSync;
    const grok = join(bin, 'grok' + ext), cursor = join(bin, 'cursor-agent' + ext), agent = join(bin, 'agent' + ext);
    writeFileSync(grok, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    writeFileSync(cursor, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    alias(cursor, agent);
    const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: bin, XAGT_ACP_REGISTERED_ENGINES: '' };
    const detect = (enrolled = '') => JSON.parse(execFileSync(process.execPath, [HOST, 'detect'],
      { env: {...env, XAGT_ACP_REGISTERED_ENGINES: enrolled}, encoding:'utf8' })).engines.filter(row => row.productId === 'grok-build-cli');
    let rows = detect();
    assert.deepEqual(rows.map(row => row.id), ['acp-grok-cli']);
    assert.equal(rows[0].displayName, 'Grok Build CLI');
    assert.equal(rows[0].providerCommand, grok);
    rows = detect('acp-cursor');
    assert.deepEqual(rows.map(row => row.id), ['acp-cursor']);
    assert.equal(rows[0].displayName, 'Grok Build CLI');
    rmSync(cursor);
    alias(grok, cursor);
    assert.deepEqual(detect().map(row => row.id), ['acp-grok-cli']);
    assert.deepEqual(detect('acp-cursor').map(row => row.id), ['acp-grok-cli']);
  } finally { rmSync(home, { recursive:true, force:true }); }
});

test('Unified Grok login cache ignores token refresh and separates account switches', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'grok-account-')));
  try {
    const profile = join(home, 'unified-profile');
    mkdirSync(profile);
    const file = join(profile, 'auth.json');
    const write = (user, token) => writeFileSync(file, JSON.stringify({'cursor::session': {
      user_id:user, refresh_token:token, expires_at:token, api_origin:'example', oidc_issuer:'issuer', auth_mode:'oidc'
    }}));
    write('one','old-token');
    const state = new URL('../adapters/acp/state.mjs', import.meta.url).href;
    const script = `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { accountScope, writeSession, readSession } from ${JSON.stringify(state)};
const p = { id:'acp-grok-cli', discovered:true, authRoot:${JSON.stringify(profile)} };
const first = accountScope(p);
writeSession(p,{id:'native-session',messages:[{role:'assistant',text:'private'}]});
const login = (user, token) => writeFileSync(${JSON.stringify(file)}, JSON.stringify({'cursor::session':{user_id:user,refresh_token:token,expires_at:token,api_origin:'example',oidc_issuer:'issuer',auth_mode:'oidc'}}));
login('one','refreshed');
assert.equal(accountScope(p),first);
assert.equal(readSession(p,'native-session').messages[0].text,'private');
login('two','different');
assert.notEqual(accountScope(p),first);
assert.equal(readSession(p,'native-session'),null);`;
    execFileSync(process.execPath, ['--input-type=module','-e',script], {env:{...process.env,HOME:home,USERPROFILE:home}});
  } finally { rmSync(home,{recursive:true,force:true}); }
});
