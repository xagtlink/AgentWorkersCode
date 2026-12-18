// Grok Build adapter: desktop session store, cursor-agent argv/event shapes,
// and a bridge round trip against a fixture cursor-agent.
// Run: node --test cli-bridge/test/grok-adapter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOST = join(ROOT, '..', 'host.mjs');
const ADAPTER = join(ROOT, '..', 'adapters', 'grok', 'adapter.mjs');
const FIXTURE = join(ROOT, 'fixture-cursor-agent.mjs');
const TOKEN = 'cli-bridge-test-token-0123456789abcdef';
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

let seq = 0;
const loadAdapter = async (home) => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return (await import(pathToFileURL(ADAPTER).href + '?h=' + (++seq))).default;
};

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

const writeSession = (home, id, meta, rows) => {
  const root = join(home, '.grok', 'agent-host-daemon');
  mkdirSync(join(root, 'sessions', id), { recursive: true });
  writeFileSync(join(root, 'sessions', id, 'meta.json'), JSON.stringify({
    schemaVersion: 1, sessionId: id, origin: 'host-native', isArchived: false, ...meta }));
  if (!rows) return;
  const dir = join(root, 'projects', 'Volumes-w-proj', 'agent-transcripts', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
};
const row = (role, ...content) => ({ role, message: { content } });
const text = (t) => ({ type: 'text', text: t });

const fakeHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'grok-home-'));
  writeSession(home, A, { title: 'Older', workspacePaths: ['/w/proj'], updatedAtMs: 1000 }, [
    row('user', text('<timestamp>Fri</timestamp>\n<user_query>\n看看 Link\n</user_query>')),
    row('assistant', text('先搜一下。')),
    row('assistant', { type: 'tool_use', name: 'Grep', input: { pattern: 'x' } }),
    row('assistant', text('结论：不支持。')),
  ]);
  writeSession(home, B, { title: '', workspacePaths: ['/w/other'], updatedAtMs: 2000 }, [
    row('user', text('<timestamp>Fri</timestamp>\n<message_address>t0u</message_address>\nplain ask')),
    row('assistant', text('ok')),
  ]);
  writeSession(home, C, { title: 'Archived', workspacePaths: ['/w/proj'], updatedAtMs: 3000, isArchived: true }, []);
  return home;
};

test('grok store lists desktop sessions newest first and skips archived ones', async () => {
  const ad = await loadAdapter(fakeHome());
  assert.equal(ad.supported({ exists: existsSync }), true);
  const list = ad.store.sessions({});
  assert.deepEqual(list.map(({ id, title, cwd, rawAt }) => ({ id, title, cwd, rawAt })), [
    { id: B, title: 'plain ask', cwd: '/w/other', rawAt: 2000 },
    { id: A, title: 'Older', cwd: '/w/proj', rawAt: 1000 },
  ]);
  assert.equal(list[1].at, new Date(1000).toISOString());
  assert.deepEqual(ad.store.sessions({ limit: 1 }).map(r => r.id), [B]);
  assert.deepEqual(ad.store.sessions({ before: { at: 2000, id: B } }).map(r => r.id), [A]);
  assert.equal(ad.store.row(A).title, 'Older');
  assert.equal(ad.store.row(C), undefined);
  assert.equal(ad.store.row('../etc'), undefined);
});

test('grok transcript keeps typed words and joins reply segments split by tools', async () => {
  const ad = await loadAdapter(fakeHome());
  assert.deepEqual(ad.store.transcript(A), [
    { role: 'user', text: '看看 Link' },
    { role: 'assistant', text: '先搜一下。\n\n结论：不支持。' },
  ]);
  assert.deepEqual(ad.store.transcript(B), [
    { role: 'user', text: 'plain ask' },
    { role: 'assistant', text: 'ok' },
  ]);
  assert.equal(ad.store.transcript('dddddddd-0000-4000-8000-000000000004'), null);
});

test('grok lists cursor-agent chats too, and resumes them natively instead of seeding', async () => {
  const home = fakeHome();
  const E = 'eeeeeeee-0000-4000-8000-000000000005';
  const F = 'ffffffff-0000-4000-8000-000000000006';
  const chat = (id, meta) => {
    mkdirSync(join(home, '.cursor', 'chats', 'bucket1', id), { recursive: true });
    writeFileSync(join(home, '.cursor', 'chats', 'bucket1', id, 'meta.json'), JSON.stringify(meta));
  };
  chat(E, { schemaVersion: 1, createdAtMs: 4000, updatedAtMs: 5000, hasConversation: true, cwd: '/w/cli' });
  chat(F, { schemaVersion: 1, createdAtMs: 6000, updatedAtMs: 7000, hasConversation: false, cwd: '/w/cli' });
  const dir = join(home, '.cursor', 'projects', 'w-cli', 'agent-transcripts', E);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, E + '.jsonl'), [
    row('user', text('<timestamp>Fri</timestamp>\n<user_query>\nremember 4242\n</user_query>')),
    row('assistant', text('stored')),
    { type: 'turn_ended', status: 'success' },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const ad = await loadAdapter(home);
  const list = ad.store.sessions({});
  assert.deepEqual(list.map(r => r.id), [E, B, A]); // empty chat F and archived C stay out
  assert.deepEqual({ cwd: list[0].cwd, title: list[0].title, rawAt: list[0].rawAt },
    { cwd: '/w/cli', title: 'remember 4242', rawAt: 5000 });
  assert.deepEqual(ad.store.transcript(E), [
    { role: 'user', text: 'remember 4242' }, { role: 'assistant', text: 'stored' }]);
  assert.equal(ad.store.row(E).id, E);
  assert.equal(ad.store.row(F), undefined);
  const argv = ad.spawn.argv('more please', E, {}, {});
  assert.deepEqual(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 2), ['--resume', E]);
  assert.equal(argv.at(-1), 'more please');
});

test('grok reports an unknown desktop store version instead of an empty list', async () => {
  const home = mkdtempSync(join(tmpdir(), 'grok-home-'));
  writeSession(home, A, { schemaVersion: 2, updatedAtMs: 1 });
  const ad = await loadAdapter(home);
  assert.match(ad.supported({ exists: existsSync }), /版本 2/);
  assert.equal((await loadAdapter(mkdtempSync(join(tmpdir(), 'grok-empty-')))).supported({ exists: existsSync }), true);
});

test('grok argv: headless stream-json, sandbox by access mode, resume and model', async () => {
  const ad = await loadAdapter(fakeHome());
  assert.equal(ad.spawn.bin, 'cursor-agent');
  const fresh = ad.spawn.argv('fix the bug', null, {}, {});
  assert.deepEqual(fresh, ['-p', '--output-format', 'stream-json', '--trust',
    '--force', '--sandbox', 'enabled', '--', 'fix the bug']);
  const open = ad.spawn.argv('go on', 'chat-9', { accessMode: 'open', model: 'grok-4.7' }, {});
  assert.deepEqual(open.slice(4), ['--force', '--sandbox', 'disabled',
    '--model', 'grok-4.7', '--resume', 'chat-9', '--', 'go on']);
  assert.equal(ad.spawn.argv('', null, { model: '' }, { model: '' }).includes('--model'), false);
  // A lone word must not reach the CLI as one of its subcommands.
  assert.equal(ad.spawn.argv('logout', null, {}, {}).at(-1), 'logout\n');
  assert.equal(ad.spawn.argv('--version', null, {}, {}).at(-2), '--');
  // A desktop conversation id is not a CLI chat: seed a fresh chat instead.
  const seeded = ad.spawn.argv('继续', A, {}, {});
  assert.equal(seeded.includes('--resume'), false);
  assert.match(seeded.at(-1), /User: 看看 Link\n\nAssistant: 先搜一下。\n\n结论：不支持。\n\nUser: 继续$/);
});

test('grok onEvent: session id, reply segments, success and failure verdicts', async () => {
  const ad = await loadAdapter(fakeHome());
  const task = { publicMessages: [] };
  const added = [];
  const add = (role, t, status) => added.push({ role, text: t, ...(status ? { status } : {}) });
  assert.equal(ad.spawn.onEvent({ type: 'system', subtype: 'init', session_id: 's1' }, task, add), null);
  assert.equal(task.nativeSessionId, 's1');
  ad.spawn.onEvent({ type: 'user', message: { content: [text('hi')] }, session_id: 's1' }, task, add);
  ad.spawn.onEvent({ type: 'assistant', message: { content: [text('part one')] } }, task, add);
  ad.spawn.onEvent({ type: 'tool_call', subtype: 'started', call_id: 'c' }, task, add);
  ad.spawn.onEvent({ type: 'assistant', message: { content: [text('  ')] } }, task, add);
  assert.deepEqual(added, [{ role: 'assistant', text: 'part one' }]);
  assert.equal(ad.spawn.onEvent({ type: 'result', subtype: 'success', is_error: false, result: 'part one' }, task, add), 'SUCCEEDED');
  assert.equal(task.output, 'part one');

  const failed = [];
  assert.equal(ad.spawn.onEvent({ type: 'result', subtype: 'error', is_error: true, result: '' },
    { publicMessages: [] }, (role, t, status) => failed.push({ role, t, status })), 'FAILED');
  assert.deepEqual(failed, [{ role: 'assistant', t: 'Grok Build 执行失败', status: 'FAILED' }]);
});

// ---- bridge round trip --------------------------------------------------------

const freePort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
};
const wait = async (fn, n = 400, gap = 25) => {
  let last;
  for (let i = 0; i < n; i++) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, gap));
  }
  throw last ?? new Error('WAIT_TIMEOUT');
};

async function serve(home, env = {}) {
  const state = mkdtempSync(join(tmpdir(), 'cb-state-'));
  const project = mkdtempSync(join(tmpdir(), 'cb-project-'));
  const argvLog = join(state, 'argv.log');
  const port = await freePort();
  chmodSync(FIXTURE, 0o755);
  const child = spawn(process.execPath, [HOST, 'serve', '--engine', 'grok', '--state', state,
    '--port', String(port), '--project', project, '--executable', FIXTURE], {
    env: { ...process.env, WORKER_LOCAL_TOKEN: TOKEN, HOME: home, USERPROFILE: home,
      FIXTURE_ARGV_LOG: argvLog, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const call = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch {}
    return { status: r.status, body: j, text: t };
  };
  await wait(async () => (await call('/local/v1/identity')).status === 200)
    .catch((e) => { child.kill('SIGKILL'); throw new Error(`grok bridge did not start: ${stderr}\n${e}`); });
  const facts = async (id) => (await call(`/local/v1/tasks/${id}`)).body;
  return {
    call, facts,
    launch: (instruction) => call('/local/v1/tasks',
      { requestKey: 'rk-' + randomUUID(), projectId: 'workspace', engineId: 'grok', instruction }),
    terminal: (id) => wait(async () => TERMINAL.has((await facts(id)).state)),
    argv: () => readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    close: () => { try { child.kill('SIGKILL'); } catch {} },
  };
}

const pins = (f) => ({ generation: f.generation, nativeSessionId: f.nativeSessionId,
  nativeTurnId: f.nativeTurnId, targetCommandId: f.currentCommandId });

test('grok bridge runs a turn, resumes the same chat, and lists desktop history', async () => {
  const h = await serve(fakeHome());
  try {
    const id = await h.call('/local/v1/identity');
    assert.equal(id.body.engine?.id, 'grok');
    const r = await h.launch('first ask');
    assert.equal(r.status, 200, r.text);
    const taskId = r.body.taskId;
    await h.terminal(taskId);
    let f = await h.facts(taskId);
    assert.equal(f.state, 'SUCCEEDED');
    assert.equal(f.nativeSessionId, 'fixture-chat-1');

    const next = await h.call(`/local/v1/tasks/${taskId}/messages`,
      { requestKey: 'rk-f1', kind: 'NATIVE_FOLLOW_UP', content: 'second ask', ...pins(f) });
    assert.equal(next.status, 200, next.text);
    await wait(async () => (await h.facts(taskId)).state === 'SUCCEEDED' && h.argv().length === 2);
    const [first, second] = h.argv();
    assert.equal(first.includes('--resume'), false);
    assert.deepEqual(second.slice(second.indexOf('--resume'), second.indexOf('--resume') + 2),
      ['--resume', 'fixture-chat-1']);
    assert.equal(second.at(-1), 'second ask');

    const msgs = await h.call(`/local/v1/tasks/${taskId}/messages`);
    const replies = (msgs.body.items ?? []).filter(m => m.role === 'assistant').map(m => m.text);
    assert.ok(replies.includes('echo: first ask'), JSON.stringify(replies));
    assert.ok(replies.includes('echo: second ask'), JSON.stringify(replies));

    const hist = await h.call('/local/v1/history?limit=50');
    assert.equal(hist.status, 200, hist.text);
    assert.deepEqual(hist.body.items.map(i => i.id), [B, A]);
    const tx = await h.call(`/local/v1/history/sessions/${A}?engine=grok`);
    assert.equal(tx.status, 200, tx.text);
    assert.equal(tx.body.items.length, 2);
  } finally { h.close(); }
});

test('grok bridge continues a desktop conversation in a seeded CLI chat', async () => {
  const home = fakeHome();
  const D = 'dddddddd-0000-4000-8000-000000000004';
  writeSession(home, D, { title: 'Desk', workspacePaths: [mkdtempSync(join(tmpdir(), 'grok-ws-'))], updatedAtMs: 500 }, [
    row('user', text('<user_query>看看 Link</user_query>')),
    row('assistant', text('结论：不支持。')),
  ]);
  const h = await serve(home);
  try {
    const r = await h.call('/local/v1/tasks', { requestKey: 'rk-' + randomUUID(), projectId: 'workspace',
      engineId: 'grok', instruction: '接着做', adoptSessionId: D });
    assert.equal(r.status, 200, r.text);
    const taskId = r.body.taskId;
    await h.terminal(taskId);
    let f = await h.facts(taskId);
    assert.equal(f.state, 'SUCCEEDED', JSON.stringify(f));
    assert.equal(f.nativeSessionId, 'fixture-chat-1');
    const [first] = h.argv();
    assert.equal(first.includes('--resume'), false);
    assert.match(first.at(-1), /Grok Build desktop app[\s\S]*User: 看看 Link[\s\S]*结论：不支持。[\s\S]*User: 接着做$/);

    const next = await h.call(`/local/v1/tasks/${taskId}/messages`,
      { requestKey: 'rk-f2', kind: 'NATIVE_FOLLOW_UP', content: 'and then', ...pins(f) });
    assert.equal(next.status, 200, next.text);
    await wait(async () => (await h.facts(taskId)).state === 'SUCCEEDED' && h.argv().length === 2);
    const second = h.argv()[1];
    assert.equal(second[second.indexOf('--resume') + 1], 'fixture-chat-1');
    assert.equal(second.at(-1), 'and then');
  } finally { h.close(); }
});

test('grok bridge surfaces a failed result as FAILED', async () => {
  const h = await serve(fakeHome(), { FIXTURE_AGENT_FAIL: '1' });
  try {
    const r = await h.launch('doomed');
    await h.terminal(r.body.taskId);
    const f = await h.facts(r.body.taskId);
    assert.equal(f.state, 'FAILED');
    assert.equal(f.reasonCode, 'ENGINE_FAILED');
  } finally { h.close(); }
});
