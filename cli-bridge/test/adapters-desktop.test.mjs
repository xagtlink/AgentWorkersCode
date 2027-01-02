// Desktop-engine adapter tests: claims partitioning over shared vendor
// stores, adapter store readers, spawn argv/onEvent shapes, and the devin
// ACP turn wrapper driven against a fixture acp process.
// Run: node --test cli-bridge/test/adapters-desktop.test.mjs
import test from 'node:test';
import { fixtureDir, spawnFixture, trackFixtureChild } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOST = join(ROOT, '..', 'host.mjs');
const ADAPTERS = join(ROOT, '..', 'adapters');
const TOKEN = 'cli-bridge-test-token-0123456789abcdef';
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

/** Fresh adapter instance bound to a fake HOME (module paths resolve at
 * import time, so each import gets its own query-keyed module). */
let seq = 0;
const loadAdapter = async (id, home) => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return (await import(pathToFileURL(join(ADAPTERS, id, 'adapter.mjs')).href + '?h=' + (++seq))).default;
};

// ---- fixtures -------------------------------------------------------------
const CODEX_META = (id, cwd, originator) => JSON.stringify({
  timestamp: '2026-11-22T00:00:00Z', type: 'session_meta',
  payload: { id, session_id: id, cwd, originator } });
const codexRollout = (id, cwd, originator, userText) => [
  CODEX_META(id, cwd, originator),
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: '# AGENTS.md instructions for the test workspace' }] } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: userText }] } }),
  JSON.stringify({ type: 'turn_context', payload: { model: 'desktop-model', effort: 'high' } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: 'ack ' + userText }] } }),
].join('\n') + '\n';

const claudeRow = (type, text, entrypoint, cwd) => JSON.stringify({
  type, entrypoint, cwd, message: { role: type,
    content: [{ type: 'text', text }] } });
const claudeTranscript = (id, cwd, entrypoint, userText) => [
  claudeRow('user', userText, entrypoint, cwd),
  claudeRow('assistant', 'ack ' + userText, entrypoint, cwd),
].join('\n') + '\n';

const fakeHome = () => {
  const home = fixtureDir(join(tmpdir(), 'cb-home-'));
  // codex store: one desktop rollout, one CLI rollout
  const sdir = join(home, '.codex', 'sessions', '2026', '11', '22');
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, 'rollout-2026-11-22T00-00-00-aaaaaaaa-0000-4000-8000-000000000001.jsonl'),
    codexRollout('aaaaaaaa-0000-4000-8000-000000000001', '/w/desk', 'Codex Desktop', 'desktop first'));
  writeFileSync(join(sdir, 'rollout-2026-11-22T00-00-01-bbbbbbbb-0000-4000-8000-000000000002.jsonl'),
    codexRollout('bbbbbbbb-0000-4000-8000-000000000002', '/w/cli', 'codex_exec', 'cli first'));
  // claude store: one desktop transcript, one CLI transcript
  const pdir = join(home, '.claude', 'projects', '-w');
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, 'cccccccc-0000-4000-8000-000000000003.jsonl'),
    claudeTranscript('cccccccc-0000-4000-8000-000000000003', '/w/desk', 'claude-desktop-3p', 'app first'));
  writeFileSync(join(pdir, 'dddddddd-0000-4000-8000-000000000004.jsonl'),
    claudeTranscript('dddddddd-0000-4000-8000-000000000004', '/w/cli', 'cli', 'shell first'));
  // Claude.app metadata for the desktop transcript
  const mdir = join(home, 'Library', 'Application Support', 'Claude-3p',
    'claude-code-sessions', 'env1', 'proj1');
  mkdirSync(mdir, { recursive: true });
  writeFileSync(join(mdir, 'local_meta1.json'), JSON.stringify({
    cliSessionId: 'cccccccc-0000-4000-8000-000000000003',
    title: 'App 会话标题', cwd: '/w/desk', lastActivityAt: 1795400000000 }));
  return home;
};

// ---- adapter-level tests ----------------------------------------------------

test('codex-desktop claims only Codex Desktop rollouts', async () => {
  const home = fakeHome();
  const ad = await loadAdapter('codex-desktop', home);
  assert.equal(ad.claims.engine, 'codex');
  assert.ok(ad.claims.test(CODEX_META('x', '/w', 'Codex Desktop')));
  assert.ok(!ad.claims.test(CODEX_META('x', '/w', 'codex_exec')));

  const list = await ad.store.sessions({});
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'aaaaaaaa-0000-4000-8000-000000000001');
  assert.equal(list[0].cwd, '/w/desk');
  assert.equal(list[0].title, 'desktop first');

  const t = await ad.store.transcript('aaaaaaaa-0000-4000-8000-000000000001');
  assert.deepEqual(t, [
    { role: 'user', text: 'desktop first' },
    { role: 'assistant', text: 'ack desktop first' },
  ]);
  assert.equal(await ad.store.transcript('bbbbbbbb-0000-4000-8000-000000000002'), null);
  assert.equal(await ad.store.row('bbbbbbbb-0000-4000-8000-000000000002'), undefined);
});

test('desktop catalog uses native names and activity, preserving rollouts and engine ownership', async () => {
  const home = fakeHome();
  const desktop = 'aaaaaaaa-0000-4000-8000-000000000001';
  const cli = 'bbbbbbbb-0000-4000-8000-000000000002';
  const archive = 'cccccccc-0000-4000-8000-000000000003';
  const dir = join(home, '.codex', 'sessions', '2026', '11', '22');
  const archived = join(dir, 'rollout-2026-11-22T00-00-02-' + archive + '.jsonl');
  writeFileSync(archived, codexRollout(archive, '/w/desk', 'Codex Desktop', 'archived transcript'));
  const db = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, name TEXT, title TEXT, recency_at_ms INTEGER, archived INTEGER)');
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(desktop, join(dir, 'rollout-2026-11-22T00-00-00-' + desktop + '.jsonl'), 'Renamed in Codex', 'raw title', 200, 0);
  insert.run(cli, join(dir, 'rollout-2026-11-22T00-00-01-' + cli + '.jsonl'), 'CLI thread', '', 300, 0);
  insert.run(archive, archived, 'Archived', '', 400, 1);
  db.close();
  const adapter = await loadAdapter('codex-desktop', home);
  const page = await adapter.store.sessions({ limit: 1 });
  assert.deepEqual(page.map(({ id, title, rawAt }) => ({ id, title, rawAt })),
    [{ id: desktop, title: 'Renamed in Codex', rawAt: 200 }]);
  assert.deepEqual(await adapter.store.sessions({ before: { id: desktop, at: 200 } }), []);
  assert.equal((await adapter.store.row(archive)).id, archive);
});

test('workspace history filters newer unrelated desktop rollouts before limiting the page', async () => {
  const home = fakeHome();
  const ad = await loadAdapter('codex-desktop', home);
  const other = 'eeeeeeee-0000-4000-8000-000000000005';
  const file = join(home, '.codex', 'sessions', '2026', '11', '22', 'rollout-' + other + '.jsonl');
  writeFileSync(file, codexRollout(other, '/other', 'Codex Desktop', 'outside'));
  const { utimesSync } = await import('node:fs');
  utimesSync(file, new Date(), new Date(Date.now() + 60000));
  assert.equal((await ad.store.sessions({ limit: 1 }))[0].id, other);
  const scoped = await ad.store.sessions({ limit: 1, acceptCwd: cwd => cwd === '/w/desk' });
  assert.deepEqual(scoped.map(row => row.id), ['aaaaaaaa-0000-4000-8000-000000000001']);
});

test('codex-desktop keeps additional roots on start and resume', async () => {
  const ad = await loadAdapter('codex-desktop', fakeHome());
  for(const id of [null,'session']) {
    const args=ad.spawn.argv('check',id,{additionalWorkspaces:[{path:'/work/mobile'}]},{projectDir:'/work/main'});
    assert.equal(args[args.indexOf('--cwd')+1],'/work/main');
    const config=JSON.parse(args[args.indexOf('--config-json')+1]);
    assert.deepEqual(config['sandbox_workspace_write.writable_roots'],['/work/mobile']);
  }
});

test('codex-desktop spawn argv: app-server wrapper new + resume', async () => {
  const ad = await loadAdapter('codex-desktop', fakeHome());
  const fresh = ad.spawn.argv('do it', null, { taskId: 't1' }, { projectDir: '/p', model: '', skip: '' });
  assert.ok(fresh[0].endsWith('app-server-turn.mjs'));
  assert.ok(fresh.includes('--codex') && fresh.includes('--prompt') && fresh.includes('do it'));
  assert.ok(fresh.includes('--cwd') && fresh.includes('/p'));
  assert.ok(fresh.includes('--sandbox'));
  const cont = ad.spawn.argv('more', 'SID-9', { taskId: 't1' }, { projectDir: '/p', model: '', skip: '' });
  assert.ok(cont.includes('--session') && cont.includes('SID-9'));
  assert.equal(cont.includes('--model'), false);
  const next = ad.spawn.argv('more', 'SID-9', { model: 'model-one', effort: 'high' }, {projectDir: '/p'});
  assert.deepEqual(next.slice(-4), ['--model', 'model-one', '--effort', 'high']);
});

test('claude-desktop lists app metadata + claims marked transcripts', async () => {
  const home = fakeHome();
  const ad = await loadAdapter('claude-desktop', home);
  assert.equal(ad.claims.engine, 'claude');
  assert.ok(ad.claims.test(claudeRow('user', 'hi', 'claude-desktop-3p', '/w')));
  assert.ok(!ad.claims.test(claudeRow('user', 'hi', 'cli', '/w')));

  const list = ad.store.sessions({});
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'cccccccc-0000-4000-8000-000000000003');
  assert.equal(list[0].title, 'App 会话标题');
  assert.equal(list[0].cwd, '/w/desk');

  const t = ad.store.transcript('cccccccc-0000-4000-8000-000000000003');
  assert.deepEqual(t, [
    { role: 'user', text: 'app first' },
    { role: 'assistant', text: 'ack app first' },
  ]);
  assert.equal(ad.store.transcript('dddddddd-0000-4000-8000-000000000004'), null);
});

test('desktop recency follows completed transcript rows before pagination without reviving archives', async () => {
  const home = fakeHome();
  const ad = await loadAdapter('claude-desktop', home);
  const sid = 'cccccccc-0000-4000-8000-000000000003';
  const file = join(home, '.claude', 'projects', '-w', sid + '.jsonl');
  const meta = join(home, 'Library', 'Application Support', 'Claude-3p', 'claude-code-sessions', 'env1', 'proj1');
  const date = '2022-03-01T12:00:00Z';
  writeFileSync(join(meta,'local_meta1.json'), JSON.stringify({cliSessionId:sid, cwd:'/w/desk', lastActivityAt:100}));
  writeFileSync(join(meta,'local_other.json'), JSON.stringify({cliSessionId:'other', cwd:'/w/b', lastActivityAt:200}));
  assert.equal(ad.store.sessions({limit:1})[0].id, 'other');
  const row = { type:'assistant', timestamp:date, entrypoint:'claude-desktop' };
  writeFileSync(file, [JSON.stringify(row),JSON.stringify({...row,isSidechain:true,timestamp:'2023-01-01'}),'{'].join('\n'));
  const latest = ad.store.sessions({limit:1})[0];
  assert.equal(latest.id, sid);
  assert.equal(latest.rawAt, Date.parse(date));
  assert.equal(ad.store.sessions({before:{id:sid,at:latest.rawAt}})[0].id, 'other');
  writeFileSync(join(meta,'local_meta1.json'), JSON.stringify({cliSessionId:sid,isArchived:true}));
  assert.deepEqual(ad.store.sessions({}).map(x => x.id), ['other']);
});

test('claude-desktop spawn argv: -p stream-json + --resume', async () => {
  const ad = await loadAdapter('claude-desktop', fakeHome());
  const fresh = ad.spawn.argv('go', null, {}, { model: '', skip: '' });
  assert.ok(!fresh.includes('--dangerously-skip-permissions'));
  assert.deepEqual(fresh.slice(0, 2), ['-p', 'go']);
  assert.ok(fresh.includes('stream-json'));
  const cont = ad.spawn.argv('go2', 'SID-3', {}, { model: '', skip: '' });
  assert.ok(cont.includes('--resume') && cont.includes('SID-3'));
  const next = ad.spawn.argv('go3', 'SID-3', {model:'sonnet', effort:'high'}, {skip:''});
  assert.deepEqual(next.slice(next.indexOf('--model'), next.indexOf('--model') + 4), ['--model', 'sonnet', '--effort', 'high']);
});

// ---- desktop files-MCP injection --------------------------------------------

const filesCtx = () => ({
  dir: () => fixtureDir(join(tmpdir(), 'files-mcp-')),
  entry: () => '/tmp/files.mjs',
  node: () => '/node',
  env: (id) => ({ PAC_TASK_ID: id }),
  note: () => '\n\n[Phone tools] use files.ask_user for a phone card',
});

test('codex-desktop restores files MCP only for its own phone task', async () => {
  const ad = await loadAdapter('codex-desktop', fakeHome());
  const ctx = { projectDir: '/p', model: '', skip: '', files: filesCtx() };
  const task = { taskId: 't1' };
  const fresh = ad.spawn.argv('do it', null, task, ctx);
  const cfg = JSON.parse(fresh[fresh.indexOf('--config-json') + 1]);
  assert.equal(cfg.mcp_servers.files.command, '/node');
  assert.deepEqual(cfg.mcp_servers.files.args, ['/tmp/files.mjs']);
  assert.equal(cfg.mcp_servers.files.env.PAC_TASK_ID, 't1');
  assert.equal(cfg.mcp_servers.files.tools.ask_user.approval_mode, 'approve');
  assert.match(fresh[fresh.indexOf('--prompt') + 1], /files\.ask_user/);
  assert.equal(task.mcpToolsAnnounced, true);
  const saved = JSON.parse(JSON.stringify(task));
  const resumed = ad.spawn.argv('more', 'SID-9', saved, ctx);
  assert.ok(resumed.includes('--config-json'));
  assert.deepEqual(JSON.parse(resumed[resumed.indexOf('--config-json') + 1]).mcp_servers, cfg.mcp_servers);
  assert.equal(resumed[resumed.indexOf('--prompt') + 1], 'more');
  const disabled = ad.spawn.argv('more', 'SID-9', { ...saved, phoneTools: false }, ctx);
  assert.ok(!disabled.includes('--config-json'));
  const cont = ad.spawn.argv('more', 'SID-9', { taskId: 't1' }, ctx);
  assert.ok(!cont.includes('--config-json'));
  assert.doesNotMatch(cont[cont.indexOf('--prompt') + 1], /files\.ask_user/);
});

test('claude-desktop argv wires files mcp-config and the default native permission prompt', async () => {
  const ad = await loadAdapter('claude-desktop', fakeHome());
  const ctx = { model: '', skip: '', files: filesCtx() };
  const task = { taskId: 't1' };
  const argv = ad.spawn.argv('go', 'SID-3', task, ctx);
  assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1], 'mcp__files__permission_prompt');
  assert.ok(!argv.includes('--dangerously-skip-permissions'));
  const cfg = JSON.parse(readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8'));
  assert.equal(cfg.mcpServers.files.command, '/node');
  assert.equal(cfg.mcpServers.files.env.PAC_TASK_ID, 't1');
  assert.match(argv[argv.indexOf('-p') + 1], /files\.ask_user/);
});

// ---- devin acp-turn wrapper -------------------------------------------------

// Node cannot spawn .cmd directly on Windows. Let the wrapper invoke
// "node acp" in a private fixture directory, without a command shell.
const devinCwd = () => {
  const cwd = fixtureDir(join(tmpdir(), 'devin-acp-'));
  writeFileSync(join(cwd, 'acp'), "import(" + JSON.stringify(pathToFileURL(join(ROOT, 'fixture-devin.mjs')).href) + ");");
  return cwd;
};
const runAcpTurn = (env = {}, argv = []) => new Promise((resolve) => {
  const rows = [];
  const child = spawnFixture(process.execPath,
    [join(ADAPTERS, 'devin', 'acp-turn.mjs'), '--devin', process.execPath, ...argv],
    { env: { ...process.env, ...env }, cwd: devinCwd() });
  child.stdout.on('data', (d) => {
    for (const line of d.toString().split('\n')) {
      if (line.trim()) { try { rows.push(JSON.parse(line)); } catch {} }
    }
  });
  child.on('close', () => resolve(rows));
});

test('devin acp-turn: session/load + prompt streams deltas and result', async () => {
  const rows = await runAcpTurn({}, ['--session', 'festive-x', '--prompt', 'hello']);
  const init = rows.find(r => r.type === 'init');
  assert.equal(init?.session_id, 'festive-x');
  const deltas = rows.filter(r => r.type === 'delta').map(r => r.text).join('');
  assert.equal(deltas, 'DEVIN-FIXTURE-OK');
  const result = rows.find(r => r.type === 'result');
  assert.equal(result?.subtype, 'success');
  assert.equal(result?.result, 'DEVIN-FIXTURE-OK');
  assert.equal(result?.session_id, 'festive-x');
});

test('devin acp-turn: session/new when no session id', async () => {
  const rows = await runAcpTurn({}, ['--prompt', 'hello']);
  assert.equal(rows.find(r => r.type === 'init')?.session_id, 'fixture-new-sid');
  assert.equal(rows.find(r => r.type === 'result')?.subtype, 'success');
});

test('devin acp-turn: locked session reports an honest error row', async () => {
  const rows = await runAcpTurn({ FIXTURE_DEVIN_LOCK: '1' },
    ['--session', 'busy-sid', '--prompt', 'hello']);
  const result = rows.find(r => r.type === 'result');
  assert.equal(result?.subtype, 'error');
  assert.match(result?.result ?? '', /锁定|locked/i);
});

test('devin forwards only the bound ACP request and answers once without persistent grants', { timeout: 15000 }, async () => {
  for (const [mode, decision, expected] of [['same', '允许', 'once'], ['same', '拒绝', 'deny'], ['wrong', '允许', 'cancelled']]) {
    const child = spawnFixture(process.execPath, [join(ADAPTERS, 'devin', 'acp-turn.mjs'),
      '--devin', process.execPath, '--session', 'current', '--prompt', 'read'],
    { cwd: devinCwd(), env: { ...process.env, FIXTURE_DEVIN_PERMISSION: mode }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const rows = [];
    const done = new Promise(resolve => child.once('close', resolve));
    const lines = (await import('node:readline')).createInterface({ input: child.stdout });
    for await (const line of lines) {
      const row = JSON.parse(line);
      rows.push(row);
      if (row.type === 'permission') {
        assert.equal(row.sessionId, 'current');
        assert.equal(row.title, 'Read example');
        child.send({ type: 'decision', id: row.id, decision });
      }
    }
    await done;
    assert.equal(rows.filter(r => r.type === 'permission').length, mode === 'wrong' ? 0 : 1);
    assert.equal(rows.find(r => r.type === 'result')?.result, expected);
  }
});

test('devin adapter spawn argv targets the acp-turn wrapper', async () => {
  const ad = await loadAdapter('devin', fakeHome());
  assert.equal(ad.manifest.kind, 'both');
  const argv = ad.spawn.argv('hi there', 'sid-1', {}, {});
  assert.ok(argv[0].endsWith('acp-turn.mjs'));
  assert.deepEqual(argv.slice(-2), ['--prompt', 'hi there']);
  assert.ok(argv.includes('--session') && argv.includes('sid-1'));

  const task = { publicMessages: [] };
  ad.spawn.onEvent({ type: 'init', session_id: 's9' }, task, () => {});
  assert.equal(task.nativeSessionId, 's9');
  const collected = [];
  const add = (role, text) => collected.push({ role, text });
  ad.spawn.onEvent({ type: 'delta', text: 'pa' }, task, add);
  ad.spawn.onEvent({ type: 'delta', text: 'rt' }, task, add);
  assert.equal(collected.length, 0); // deltas grow the live row, not new rows
  assert.equal(task.publicMessages.at(-1).text, 'part');
  const verdict = ad.spawn.onEvent({ type: 'result', subtype: 'success', result: 'part', session_id: 's9' }, task, add);
  assert.equal(verdict, 'SUCCEEDED');
  assert.equal(task.output, 'part');
  assert.equal(task.publicMessages.at(-1).textComplete, true);
});

test('Windows Devin resumes through the exact bundled executable supplied by Link', { skip: process.platform !== 'win32' }, async () => {
  const old = process.env.XAGT_DEVIN_DESKTOP_BIN;
  try {
    process.env.XAGT_DEVIN_DESKTOP_BIN = process.execPath;
    const ad = await loadAdapter('devin', fakeHome());
    assert.equal(ad.spawn.sharedSessions, true);
    assert.deepEqual(ad.spawn.argv('continue', 'native-123', {}, {}).slice(1, 5),
      ['--devin', process.execPath, '--session', 'native-123']);
    delete process.env.XAGT_DEVIN_DESKTOP_BIN;
    assert.equal((await loadAdapter('devin', fakeHome())).spawn.sharedSessions, false);
  } finally {
    if (old === undefined) delete process.env.XAGT_DEVIN_DESKTOP_BIN;
    else process.env.XAGT_DEVIN_DESKTOP_BIN = old;
  }
});

// ---- bridge-level partitioning ----------------------------------------------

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

async function serve(engine, home) {
  const state = fixtureDir(join(tmpdir(), 'cb-state-'));
  const project = fixtureDir(join(tmpdir(), 'cb-project-'));
  const port = await freePort();
  const child = spawnFixture(process.execPath, [HOST, 'serve',
    '--engine', engine, '--state', state, '--port', String(port),
    // History only needs a version probe. Keep it off installed vendor CLIs.
    '--project', project, '--executable', process.execPath], {
    env: { ...process.env, WORKER_LOCAL_TOKEN: TOKEN, HOME: home, USERPROFILE: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const call = async (path) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`,
      { headers: { authorization: 'Bearer ' + TOKEN } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  await wait(async () => (await call('/local/v1/identity')).status === 200)
    .catch((e) => { child.kill('SIGKILL'); throw new Error(`${engine} bridge did not start: ${stderr}\n${e}`); });
  return { call, child, kill: () => { try { child.kill('SIGKILL'); } catch {} } };
}

test('bridge history partitions shared codex/claude stores via claims', async () => {
  const home = fakeHome();
  const codex = await serve('codex', home);
  const codexDesk = await serve('codex-desktop', home);
  const claude = await serve('claude', home);
  const claudeDesk = await serve('claude-desktop', home);
  try {
    const c = await codex.call('/local/v1/history?limit=50');
    assert.equal(c.status, 200);
    assert.deepEqual(c.body.items.map(i => i.id),
      ['bbbbbbbb-0000-4000-8000-000000000002']);
    const cd = await codexDesk.call('/local/v1/history?limit=50');
    assert.equal(cd.body.items[0].actualModel, 'desktop-model');
    assert.equal(cd.body.items[0].transcriptPath, undefined);
    assert.deepEqual(cd.body.items.map(i => i.id),
      ['aaaaaaaa-0000-4000-8000-000000000001']);
    const cl = await claude.call('/local/v1/history?limit=50');
    assert.deepEqual(cl.body.items.map(i => i.id),
      ['dddddddd-0000-4000-8000-000000000004']);
    const cld = await claudeDesk.call('/local/v1/history?limit=50');
    assert.equal(cld.body.items.length, 1);
    assert.equal(cld.body.items[0].id, 'cccccccc-0000-4000-8000-000000000003');
    assert.equal(cld.body.items[0].title, 'App 会话标题');

    // A claimed session is not readable or adoptable on the sharer engine.
    const tx = await codex.call('/local/v1/history/sessions/aaaaaaaa-0000-4000-8000-000000000001?engine=codex');
    assert.equal(tx.status, 404);
    const tx2 = await codexDesk.call('/local/v1/history/sessions/aaaaaaaa-0000-4000-8000-000000000001?engine=codex-desktop');
    assert.equal(tx2.status, 200);
    assert.equal(tx2.body.items.length, 2);
    assert.equal(tx2.body.actualModel, 'desktop-model');
    assert.equal(tx2.body.actualEffort, 'high');
  } finally {
    codex.kill(); codexDesk.kill(); claude.kill(); claudeDesk.kill();
  }
});

test('Claude Desktop metadata claims a CLI-marked transcript even with the same title as a CLI session', async () => {
  const home = fakeHome();
  const id = 'eeeeeeee-0000-4000-8000-000000000005';
  writeFileSync(join(home, '.claude', 'projects', '-w', id + '.jsonl'),
    claudeTranscript(id, '/w/cli', 'sdk-cli', 'shell first'));
  writeFileSync(join(home, 'Library', 'Application Support', 'Claude-3p', 'claude-code-sessions',
    'env1', 'proj1', 'local_phone.json'), JSON.stringify({ cliSessionId: id, cwd: '/w/cli', lastActivityAt: Date.now() }));
  const cli = await serve('claude', home);
  const desktop = await serve('claude-desktop', home);
  try {
    const cliList = await cli.call('/local/v1/history?engine=claude&limit=20');
    assert.deepEqual(cliList.body.items.map(row => row.id), ['dddddddd-0000-4000-8000-000000000004']);
    const desktopList = await desktop.call('/local/v1/history?engine=claude-desktop&limit=20');
    assert.equal(desktopList.body.items.filter(row => row.id === id).length, 1);
    const path = '/local/v1/history/sessions/' + id + '?engine=';
    assert.equal((await cli.call(path + 'claude')).status, 404);
    const transcript = await desktop.call(path + 'claude-desktop');
    assert.equal(transcript.status, 200);
    assert.deepEqual(transcript.body.items.map(row => row.text), ['shell first', 'ack shell first']);
  } finally { cli.kill(); desktop.kill(); }
});

test('Linux discovery requires an installed tool or adapter-specific data', {
  skip: process.platform !== 'linux',
}, async () => {
  const { execFileSync } = await import('node:child_process');
  const detect = home => JSON.parse(execFileSync(process.execPath, [HOST, 'detect'], {
    encoding: 'utf8', env: { HOME: home, PATH: home },
  })).engines.filter(r => !r.unsupported && (r.binPath || r.dataDirs || r.installDirs)).map(r => r.id);
  const home = fixtureDir(join(tmpdir(), 'cb-bare-'));
  assert.deepEqual(detect(home), []);
  for (const cli of ['claude', 'codex']) {
    writeFileSync(join(home, cli), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  }
  const project = join(home, '.claude', 'projects', '-w');
  mkdirSync(project, {recursive: true});
  writeFileSync(join(project, 'cli.jsonl'), '{"entrypoint":"cli"}');
  const sessions = join(home, '.codex', 'sessions');
  mkdirSync(sessions, {recursive: true});
  writeFileSync(join(sessions, 'rollout-cli.jsonl'), '{"originator":"codex_exec"}');
  assert.deepEqual(detect(home), []);
  writeFileSync(join(home, 'opencode'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  assert.deepEqual(detect(home), ['opencode']);
  assert.deepEqual(detect(fakeHome()).sort(), ['claude-desktop', 'codex-desktop']);
});

test('completed turns validate while parked and a follow-up invalidates the old revision', {
  skip: process.platform === 'win32',
}, async t => {
  const {realpathSync} = await import('node:fs');
  const {createWorkerPool} = await import('../adapters/worker-pool.mjs');
  const dir = () => realpathSync(fixtureDir(join(tmpdir(), 'cb-inbox-')));
  const state = dir(), project = dir(), home = dir();
  const conf = join(state, 'fixture.json');
  writeFileSync(conf, '{}');
  const pool = await createWorkerPool({idleMs: 0, onChild: trackFixtureChild});
  t.after(() => pool.close());
  const slot = await pool.add({
    engine: 'claude', project, state, cwd: state, script: HOST,
    args: ['serve', '--engine', 'claude', '--state', state, '--project', project,
      '--executable', join(ROOT, 'fixture-cli.js')],
    env: {HOME: home, PATH: dirname(process.execPath) + ':' + process.env.PATH,
      FIXTURE_CONF: conf, WORKER_LOCAL_TOKEN: TOKEN},
  });
  const call = async (path, body) => {
    const r = await fetch(pool.url + '/local/v1/' + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: {authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json'},
    });
    const result = await r.json();
    assert.equal(r.status, 200, result.code);
    return result;
  };
  const {taskId} = await call('tasks', {
    engineId: 'claude', projectId: 'workspace', requestKey: 'first', instruction: 'hello',
  });
  const path = 'tasks/' + taskId;
  const completed = async () => {
    for (let i = 0; i < 200; i++) {
      const task = await call(path);
      if (task.quiescent) {
        assert.equal(task.state, 'SUCCEEDED');
        assert.ok(task.inboxRevision);
        assert.equal((await call('identity')).inboxRevision, task.inboxRevision);
        return task;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('fixture turn did not finish');
  };
  const first = await completed();
  assert.deepEqual(await pool.sweep(), [true]);
  for (let i = 0; i < 3; i++) {
    assert.equal((await call('identity')).inboxRevision, first.inboxRevision);
    await call('workbench/attention?projectId=workspace&engine=claude');
    assert.equal(slot.status, 'sleeping');
  }
  await call(path + '/messages', {
    requestKey: 'second', kind: 'NATIVE_FOLLOW_UP', content: 'continue',
    generation: first.generation, nativeSessionId: first.nativeSessionId,
    nativeTurnId: first.nativeTurnId, targetCommandId: first.currentCommandId,
  });
  assert.notEqual((await completed()).inboxRevision, first.inboxRevision);
});

test('pooled catalog survives retirement, cold concurrent reads start one writer, updates fence sleep', async t => {
  const {createWorkerPool} = await import('../adapters/worker-pool.mjs');
  const {realpathSync} = await import('node:fs');
  const state = realpathSync(fixtureDir(join(tmpdir(), 'cb-state-')));
  const home = fakeHome();
  const project = realpathSync(fixtureDir(join(tmpdir(), 'cb-project-')));
  const engine = 'claude-desktop';
  const options = {engine, project, state, cwd:state, script:HOST,
    args:['serve','--engine',engine,'--state',state,'--project',project,'--executable',process.execPath],
    env:{HOME:home, USERPROFILE:home, PATH:process.env.PATH, WORKER_LOCAL_TOKEN:TOKEN}};
  let starts = 0;
  const pool = await createWorkerPool({idleMs:0,onChild:child=>{ trackFixtureChild(child); starts++; }});
  t.after(()=>pool.close());
  const slot = await pool.add(options);
  const get = async (path,headers={},body) => {
    const response = await fetch(pool.url + '/local/v1/' + path, {headers:{authorization:'Bearer '+TOKEN,...headers},
      method:body?'POST':'GET',body:body && JSON.stringify(body)});
    return response.json();
  };
  const id = await get('identity');
  assert.ok(id.storeId);
  assert.ok(id.inboxRevision);
  assert.deepEqual(await pool.sweep(), [true]);
  assert.equal(slot.status,'sleeping');
  assert.equal((await get('identity')).storeId,id.storeId);
  assert.equal((await get('identity')).inboxRevision,id.inboxRevision);
  assert.equal((await get('engines')).items[0].engineId,engine);
  assert.equal((await get('projects')).items[0].projectId,'workspace');
  assert.equal((await get('history',{authorization:'Bearer wrong'})).code,'LOCAL_AUTH_REQUIRED');
  assert.equal((await get('history',{'x-worker-local-store':'other'})).code,'LOCAL_SOURCE_IDENTITY_CHANGED');
  const lock = await get('update-reservation',{}, {operationId:'idle-update'});
  assert.equal(lock.state, 'held');
  assert.equal(lock.bootId, id.bootId);
  assert.equal((await get('history')).code,'UPDATE_RESERVED');
  assert.equal(await slot.retire(), false);
  await get('update-reservation/release',{}, {operationId:'idle-update'});
  assert.deepEqual(await get('workbench/attention?engine=claude-desktop&projectId=workspace'),{items:[]});
  await assert.rejects(pool.add({...options,env:{...options.env,WORKER_LOCAL_TOKEN:TOKEN+'2'}}),/INVALID_WORKER_BINDING/);
  assert.equal(starts,1);
  const results = await Promise.all(Array.from({length:5},()=>get('history?limit=10')));
  for (const r of results) assert.equal(r.items[0].title,'App 会话标题');
  assert.equal(starts,2);
  assert.equal((await get('identity')).storeId,id.storeId);
  assert.notEqual((await get('identity')).bootId,id.bootId);
  assert.notEqual((await get('identity')).inboxRevision,id.inboxRevision);
  assert.equal((await get('update-reservation',{}, {operationId:'update'})).state,'held');
  assert.deepEqual(await pool.sweep(), [false]);
  assert.equal(slot.status,'running');
  await get('update-reservation/release',{}, {operationId:'update'});
  assert.ok(await slot.retire());
  assert.equal((await get('identity')).code,'LOCAL_AUTH_REQUIRED');
  assert.equal((await pool.add(options)).status,'sleeping');
  const ledger = join(state, 'ledger.json');
  writeFileSync(ledger, readFileSync(ledger, 'utf8') + ' ');
  assert.equal((await get('identity')).inboxRevision, undefined);
  assert.equal(starts,2);
});


test('stdio supervisor isolates stores, respects a held lease and refuses a changed ledger', async t => {
  const {realpathSync, copyFileSync} = await import('node:fs');
  const {createInterface} = await import('node:readline');
  const root = realpathSync(fixtureDir(join(tmpdir(),'pool-stdio-')));
  const adapters = join(root,'adapters');
  mkdirSync(adapters);
  for (const name of ['pool-stdio.mjs','worker-pool.mjs','history-cache.mjs','idle-history.mjs'])
    copyFileSync(join(ADAPTERS,name),join(adapters,name));
  // Import the fixture host with its real adapter tree.
  writeFileSync(join(root,'cli-bridge.mjs'), 'import '+JSON.stringify(pathToFileURL(HOST).href));
  const proc = spawnFixture(process.execPath,[join(adapters,'pool-stdio.mjs')],{stdio:['pipe','pipe','inherit']});
  t.after(()=>proc.kill());
  const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function control(key, add, lease) {
    proc.stdin.write(JSON.stringify({id:++id,key,add,lease})+'\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id,id);
    return reply;
  }
  const home = fakeHome();
  const config = key => {
    const state = join(root,key), engine = 'claude-desktop';
    return {state,engine,project:root,cwd:root,
      args:['serve','--engine',engine,'--state',state,'--project',root,'--executable',process.execPath],
      env:{HOME:home,USERPROFILE:home,PATH:process.env.PATH,WORKER_LOCAL_TOKEN:TOKEN+key}};
  };
  const pending = ['a','invalid','b'].map(key => ({id:++id, key, add:config(key)}));
  pending[1].add.project = join(root,'missing');
  proc.stdin.write(pending.map(msg=>JSON.stringify(msg)+'\n').join(''));
  const replies = new Map();
  for (const _ of pending) {
    const reply = JSON.parse((await lines.next()).value);
    replies.set(reply.id,reply);
  }
  const [a,invalid,b] = pending.map(msg => replies.get(msg.id));
  assert.equal(invalid.ok,false);
  assert.ok(a.ok && b.ok);
  assert.equal(a.port,b.port);
  const call = async (key,path='identity',body) => {
    const res = await fetch('http://127.0.0.1:'+a.port+'/local/v1/'+path,{
      method:body?'POST':'GET',headers:{authorization:'Bearer '+TOKEN+key},
      body:body && JSON.stringify(body)});
    return res.json();
  };
  const first = await call('a'), second = await call('b');
  assert.notEqual(first.storeId,second.storeId);
  assert.equal((await call('a','update-reservation',{operationId:'refresh'})).state,'held');
  assert.equal((await control('a')).ok,false);
  assert.equal((await control('a',null,'refresh')).ok,true);
  assert.equal((await call('a')).code,'LOCAL_AUTH_REQUIRED');
  // Simulate a phone gaining and losing the same workspace. Pipe order
  // matters within a key, and each new binding must reuse the idle snapshot.
  for (let i=0; i<100; i++) {
    const key = 'a-' + i;
    const add = config('a');
    add.env.WORKER_LOCAL_TOKEN = TOKEN + key;
    assert.ok((await control('a',add)).ok);
    const rebound = await call(key);
    assert.equal(rebound.storeId,first.storeId);
    assert.equal(rebound.bootId,first.bootId);
    assert.ok((await control('a')).ok);
    assert.equal((await call(key)).code,'LOCAL_AUTH_REQUIRED');
  }
  const pair = [{id:++id,key:'a',add:config('a')},{id:++id,key:'a'}];
  proc.stdin.write(pair.map(msg=>JSON.stringify(msg)+'\n').join(''));
  for (const msg of pair) {
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id,msg.id);
    assert.ok(reply.ok);
  }
  assert.equal((await call('a')).code,'LOCAL_AUTH_REQUIRED');
  assert.equal((await call('b')).storeId,second.storeId);
  const file = join(root,'b','ledger.json');
  const swapped = JSON.stringify({storeId:first.storeId});
  writeFileSync(file,swapped);
  assert.equal((await call('b','history')).code,'LOCAL_SOURCE_UNAVAILABLE');
  assert.equal(readFileSync(file,'utf8'),swapped);
  proc.stdin.end();
});


test('many read-only workspaces keep a bounded warm set and recover a crashed reader', async t => {
  const {createWorkerPool} = await import('../adapters/worker-pool.mjs');
  const {realpathSync} = await import('node:fs');
  const {once} = await import('node:events');
  const root = realpathSync(fixtureDir(join(tmpdir(),'pool-reads-')));
  const home = fakeHome();
  let latest;
  const pool = await createWorkerPool({warmReaders:1,onChild:child=>{latest=trackFixtureChild(child);}});
  t.after(()=>pool.close());
  const slots = [];
  const get = async i => {
    const response = await fetch(pool.url+'/local/v1/history',{headers:{authorization:'Bearer '+TOKEN+i}});
    assert.equal(response.status,200);
    return response.json();
  };
  for (let i=0;i<3;i++) {
    const state = join(root,String(i));
    mkdirSync(state);
    const engine = 'claude-desktop';
    slots.push(await pool.add({script:HOST,engine,state,project:root,cwd:root,
      args:['serve','--engine',engine,'--state',state,'--project',root,'--executable',process.execPath],
      env:{HOME:home,USERPROFILE:home,PATH:process.env.PATH,WORKER_LOCAL_TOKEN:TOKEN+i}}));
    await get(i);
  }
  await pool.sweep();
  assert.deepEqual(slots.map(s=>s.status),['sleeping','sleeping','running']);
  const crashed = latest;
  const exited = once(crashed,'exit');
  crashed.kill();
  await exited;
  assert.equal((await get(2)).items[0].title,'App 会话标题');
  assert.notEqual(latest,crashed);
});

test('pooled Codex workspaces share native slices, never workspace filters or a different store', async t => {
  const {realpathSync} = await import('node:fs');
  const {randomUUID} = await import('node:crypto');
  const {createWorkerPool} = await import('../adapters/worker-pool.mjs');
  const home = realpathSync(fixtureDir(join(tmpdir(),'cb-catalog-')));
  const batches = [];
  const pool = await createWorkerPool({onChild(child) {
    trackFixtureChild(child);
    child.on('message', msg => {
      if (msg?.channel === 'native-history/1' && msg.done && msg.value?.rows) batches.push(msg.value);
    });
  }});
  t.after(() => pool.close());
  const projects = ['left','right','other'].map(name => join(home,name));
  const roots = ['common','common','different'].map(name => join(home,name));
  const ids = projects.map(() => randomUUID());
  const read = [];
  for (let i=0; i<3; i++) {
    const state = join(home,'workers',String(i));
    const project = projects[i], root = roots[i];
    const token = randomUUID();
    for (const dir of [state,project,join(root,'sessions')]) mkdirSync(dir,{recursive:true});
    writeFileSync(join(root,'sessions','rollout-'+ids[i]+'.jsonl'),
      codexRollout(ids[i],project,'codex_cli_rs','project '+i));
    await pool.add({engine:'codex', project, state, cwd:state, script:HOST,
      args:['serve','--engine','codex','--state',state,'--project',project,'--executable',process.execPath],
      env:{HOME:home,USERPROFILE:home,CODEX_HOME:root,PATH:home,WORKER_LOCAL_TOKEN:token}});
    read.push(async suffix => {
      const response = await fetch(pool.url+'/local/v1/history?engine=codex&projectId=workspace&limit=20'+suffix,
        {headers:{authorization:'Bearer '+token}});
      assert.equal(response.status,200);
      return (await response.json()).items.map(row=>row.id);
    });
  }
  assert.deepEqual(await Promise.all(read.map(fn=>fn(''))),ids.map(id=>[id]));
  assert.equal(batches.length,2);
  assert.deepEqual(batches.map(page=>page.rows.length).sort(),[1,2]);
  assert.equal(JSON.stringify(batches).includes('ack project'),false);
  assert.deepEqual(await read[1]('&q=project+0'),[]);
  assert.deepEqual(await read[0]('&q=project+0'),[ids[0]]);
  assert.equal(batches.length,2);
});

test('Windows badges outlive file slices, expire and recover when a producer exits', async t => {
  const {historyBroker, windowsBadges} = await import('../adapters/history-cache.mjs');
  const {EventEmitter} = await import('node:events');
  t.mock.timers.enable({apis:['Date'],now:1000});
  const attach = historyBroker();
  function worker() {
    const child = new EventEmitter(), messages = [];
    child.connected = true;
    child.send = msg => messages.push(msg);
    attach(child);
    let next = 0;
    return {
      child, messages,
      ask(key = windowsBadges) {
        const msg = {channel:'native-history/1', key, id:String(++next)};
        child.emit('message', msg);
        return value => child.emit('message', {...msg,done:true,value});
      },
    };
  }
  const left = worker(), right = worker();
  const finish = left.ask();
  assert.ok(left.messages.pop().produce);
  right.ask();
  assert.equal(right.messages.length,0);
  const value = ['a'.repeat(64)];
  finish(value);
  assert.deepEqual(right.messages.pop().value,value);
  for (let i=0; i<130; i++) left.ask(i.toString(16).padStart(64,'0'))({rows:[]});
  t.mock.timers.tick(7999);
  right.ask();
  assert.deepEqual(right.messages.pop().value,value);
  t.mock.timers.tick(1);
  left.ask();
  assert.ok(left.messages.pop().produce);
  right.ask();
  left.child.emit('exit');
  assert.equal(right.messages.pop().value,undefined);
  right.ask()([]);
  assert.ok(right.messages.pop().produce);
});

test('Windows pooled lists share only badge hashes and distinguish resumed, interactive and exec processes',
  {skip:process.platform !== 'win32'}, async t => {
  const {copyFileSync, realpathSync, utimesSync} = await import('node:fs');
  const {randomUUID} = await import('node:crypto');
  const {createWorkerPool} = await import('../adapters/worker-pool.mjs');
  const {windowsBadges} = await import('../adapters/history-cache.mjs');
  const home = realpathSync(fixtureDir(join(tmpdir(),'cb-badges-')));
  const sessions = join(home, '.codex', 'sessions');
  mkdirSync(sessions, {recursive:true});
  // A copy of Node with a recognized image name. No installed vendor CLI.
  const exe = join(home, 'codex-fixture.exe');
  copyFileSync(process.execPath, exe);
  const probes = [];
  const pool = await createWorkerPool({onChild(child) {
    trackFixtureChild(child);
    child.on('message', msg => {
      if (msg?.key === windowsBadges && msg.done) probes.push(msg.value);
    });
  }});
  t.after(() => pool.close());
  const read = [];
  for (const name of ['resume','fresh workspace']) {
    const project = join(home, name), state = join(home, 'states', name);
    for (const dir of [state,project]) mkdirSync(dir,{recursive:true});
    const ids = [randomUUID(),randomUUID()];
    for (const [i,id] of ids.entries()) {
      const file = join(sessions, 'rollout-'+id+'.jsonl');
      writeFileSync(file,codexRollout(id,project,'codex_cli_rs','row '+i));
      utimesSync(file,1700000000-i,1700000000-i);
    }
    const token = randomUUID();
    await pool.add({engine:'codex', project, state, cwd:project, script:HOST,
      args:['serve','--engine','codex','--state',state,'--project',project,'--executable',process.execPath],
      env:{HOME:home,USERPROFILE:home,SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,WORKER_LOCAL_TOKEN:token}});
    const hold = (...args) => spawnFixture(exe,['-e','setTimeout(()=>{},60000)','--',...args],
      {cwd:home,stdio:'ignore',windowsHide:true});
    if (name === 'resume') {
      hold('resume',ids[1]);
      hold('exec','resume',ids[0]);
    } else hold('-C',project);
    read.push(async () => {
      const res = await fetch(pool.url+'/local/v1/history?engine=codex&projectId=workspace&limit=20',
        {headers:{authorization:'Bearer '+token}});
      assert.equal(res.status,200);
      const {items} = await res.json();
      assert.deepEqual(items.map(row=>row.id),ids);
      assert.deepEqual(items.map(row=>row.live),name==='resume' ? [false,true] : [true,false]);
    });
  }
  await Promise.all(read.map(fn=>fn()));
  await read[0]();
  assert.equal(probes.length,1);
  assert.ok(probes[0].length >= 2 && probes[0].every(hash=>/^[a-f0-9]{64}$/.test(hash)));
});


async function parkedProjects(t, engine, {idleHistory=true, idleMs, onChild}={}) {
  const {randomUUID} = await import('node:crypto');
  const {realpathSync, statSync} = await import('node:fs');
  const {createWorkerPool} = await import('../adapters/worker-pool.mjs');
  const home = realpathSync(fixtureDir(join(tmpdir(), 'cb-parked-')));
  const directory = engine === 'codex' ? join(home,'.codex','sessions') : join(home,'.claude','projects','-test');
  mkdirSync(directory, {recursive:true});
  const children = [], projects = [];
  let onStart;
  const pool = await createWorkerPool({idleHistory, idleMs, onChild(child) {
    trackFixtureChild(child);
    children.push(child.spawnargs[2]);
    if (child.spawnargs[2] === 'serve') onStart?.();
    onChild?.(child);
  }});
  t.after(() => pool.close());
  for (const name of ['default','left','right']) {
    const state = join(home,'workers',name), project = join(home,name);
    const token = randomUUID(), storeId = randomUUID(), ids = [randomUUID(),randomUUID()];
    const ledger = join(state,'ledger.json');
    for (const dir of [project,state]) mkdirSync(dir,{recursive:true});
    const task = {taskId:'created-'+name, projectId:name, nativeSessionId:ids[0], engineId:engine,
      state:'SUCCEEDED', quiescent:true, sharedSession:true, createdAt:new Date().toISOString(), cwd:project};
    writeFileSync(ledger, JSON.stringify({storeId,tasks:{[task.taskId]:task}}));
    for (const [i,id] of [...ids,randomUUID()].entries()) {
      const text = i === 2 ? 'You are answering a side question about hidden' : name+' sample '+i;
      if (engine === 'codex') writeFileSync(join(directory,'rollout-'+id+'.jsonl'), codexRollout(id,project,'codex_cli_rs',text));
      else writeFileSync(join(directory,id+'.jsonl'), claudeTranscript(id,project,'sdk-cli',text));
    }
    // Windows ManagedAgents uses the actual project as each worker's cwd.
    const options = {script:HOST,engine,project,state,cwd:process.platform === 'win32' ? project : home,
      args:['serve','--engine',engine,'--state',state,'--project',project,'--project-id',name,
        '--executable',process.execPath,...(name==='default'?['--phone-default','1']:[])],
      env:{HOME:home,USERPROFILE:home,PATH:home,WORKER_LOCAL_TOKEN:token}};
    const slot = await pool.add(options);
    const stamp = () => statSync(ledger,{bigint:true}).ctimeNs;
    const call = async (path, headers={}, body) => {
      const res = await fetch(pool.url+'/local/v1/'+path, {
        method:body?'POST':'GET', body:body && JSON.stringify(body),
        headers:{authorization:'Bearer '+token,'x-worker-local-store':storeId,...headers}});
      return {status:res.status, data:await res.json()};
    };
    const query = 'engine='+engine+'&projectId='+name;
    const page = (suffix='',headers) => call('history?'+query+suffix,headers);
    projects.push({name,ids,query,page,call,slot,ledger,options,stamp,initial:stamp()});
  }
  children.length = 0;
  // Reused loopback sockets can reorder concurrent fetches. Establish which
  // cold project is in the foreground before sending overlapping requests.
  async function overlap(foreground, others, suffix = '') {
    const started = Promise.withResolvers();
    onStart = started.resolve;
    const first = foreground.page(suffix);
    await Promise.race([started.promise, first]);
    onStart = undefined;
    assert.equal(foreground.slot.status, 'starting');
    return Promise.all([first, ...others()]);
  }
  return {pool, projects, children, overlap};
}

for (const engine of ['codex','claude']) {
  test(engine+' concurrent parked lists match live pagination, scope, task bindings and search', async t => {
    const {pool, projects:[primary,left,right], children, overlap} = await parkedProjects(t,engine);
    // Re-register from disk, without starting an execution process.
    assert.ok(await left.slot.retire());
    left.slot = await pool.add(left.options);
    const first = await overlap(primary,()=>[left.page('&limit=1'),right.page('&limit=1')],'&memberHistory=1');
    assert.equal(first[0].status,200);
    assert.deepEqual(children.sort(), ['history-reader','serve']);
    assert.equal(primary.slot.status,'running');
    const [l,r] = first.slice(1);
    assert.ok(await primary.slot.park(true));
    const pages = await overlap(primary,()=>[left.page('&limit=1&cursor='+l.data.pages[0].cursor),
      right.page('&limit=1&cursor='+r.data.pages[0].cursor),left.page('&limit=1&cursor='+r.data.pages[0].cursor),
      right.page('&q=sample+0'),left.page('&q=right')]);
    assert.equal(pages[3].status,400);
    assert.equal(pages[3].data.code,'INVALID_REQUEST');
    assert.deepEqual(pages[4].data.items.map(row=>row.id),[right.ids[0]]);
    assert.deepEqual(pages[5].data.items,[]);
    assert.ok(await primary.slot.park(true));
    await overlap(primary,()=>[left.page('&limit=20'),right.page('&limit=20')]);
    for (const [i,p] of [left,right].entries()) {
      const rows = [...first[i+1].data.items,...pages[i+1].data.items];
      assert.deepEqual(rows.map(row=>row.id).sort(),[...p.ids].sort());
      assert.equal(rows.find(row=>row.id===p.ids[0]).originTaskId,'created-'+p.name);
      assert.equal(rows.find(row=>row.id===p.ids[1]).taskId,undefined);
      assert.equal(p.stamp(),p.initial);
      assert.equal(p.slot.status,'sleeping');
      const path = 'history/sessions/'+p.ids[0]+'?'+p.query;
      const open = path+'&display=control&turnStatus=1&memberHistory=1';
      const transcript = await p.call(open);
      const older = await p.call(path+'&before=2');
      assert.equal(transcript.status,200);
      assert.ok(transcript.data.items.some(row=>row.text.includes(p.name+' sample 0')));
      assert.equal(transcript.data.historyTurn.task,'created-'+p.name);
      assert.equal(p.slot.status,'sleeping');
      assert.equal(p.stamp(),p.initial);
      // Live reads always wake the dedicated worker, even for a listed row.
      assert.equal((await p.call(path+'&after=0')).status,200);
      assert.equal(p.slot.status,'running');
      assert.deepEqual(await p.call(open),transcript);
      assert.deepEqual(await p.call(path+'&before=2'),older);
      assert.deepEqual(await p.page('&limit=1'),first[i+1]);
      assert.deepEqual(await p.page('&limit=1&cursor='+first[i+1].data.pages[0].cursor),pages[i+1]);
    }
    assert.equal(children.filter(cmd=>cmd==='history-reader').length,1);
  });
}

test('pool refuses unauthorized, reserved and replaced stores and falls back on a failed reader', async t => {
  const {projects:[primary,left,right], children, overlap} = await parkedProjects(t,'codex',{onChild(child) {
    if (child.spawnargs[2]==='history-reader') child.kill();
  }});
  assert.equal((await left.page('',{authorization:'Bearer unknown'})).status,401);
  assert.equal((await left.page('',{'x-worker-local-store':'other'})).status,409);
  const lease = {operationId:'park-test'};
  assert.equal((await left.call('update-reservation',{},lease)).data.state,'held');
  assert.equal((await left.page()).data.code,'UPDATE_RESERVED');
  assert.equal((await left.call('update-reservation/release',{},lease)).data.state,'released');
  assert.deepEqual(children,[]);
  const replacement = JSON.stringify({storeId:'other', tasks:{}});
  writeFileSync(right.ledger,replacement);
  const results = await overlap(primary,()=>[left.page(),right.page()]);
  assert.deepEqual(results.map(r=>r.status),[200,200,503]);
  assert.deepEqual(results[1].data.items.map(row=>row.id).sort(),[...left.ids].sort());
  assert.equal(readFileSync(right.ledger,'utf8'), replacement);
  assert.ok(children.includes('history-reader'));
  assert.equal(left.slot.status,'running');
});

test('single, owner, and desktop reads stay warm and the shared reader exits when idle', async t => {
  const {once} = await import('node:events');
  let exit;
  const {projects:[primary,left,right], children, overlap} = await parkedProjects(t,'codex',{idleMs:100,onChild(child) {
    if (child.spawnargs[2]==='history-reader') exit = once(child,'exit',{signal:AbortSignal.timeout(3000)});
  }});
  assert.equal((await left.page()).status,200);
  assert.deepEqual(children,['serve']);
  assert.ok(await left.slot.park(true));
  await overlap(right,()=>[primary.page('&memberHistory=1'),left.call('history?linkQuery=1&limit=10')]);
  assert.deepEqual(children,['serve','serve','serve','serve']);
  assert.ok(await right.slot.park(true));
  assert.ok(await left.slot.park(true));
  await overlap(left,()=>[right.page()]);
  assert.ok(exit);
  await exit;
  assert.equal(right.slot.status,'sleeping');
});

test('image harvesting and oversized transcripts keep the dedicated worker path', async t => {
  const {projects:[primary,left,right], overlap} = await parkedProjects(t,'codex');
  await overlap(primary,()=>[left.page(),right.page()]);
  assert.equal(left.slot.status,'sleeping');
  assert.equal(right.slot.status,'sleeping');
  const root = join(left.options.env.HOME,'.codex');
  mkdirSync(join(root,'generated_images',left.ids[0]),{recursive:true});
  const {appendFileSync} = await import('node:fs');
  appendFileSync(join(root,'sessions','rollout-'+right.ids[0]+'.jsonl'),' '.repeat(8*1024*1024));
  for (const p of [left,right]) {
    const transcript = await p.call('history/sessions/'+p.ids[0]+'?'+p.query);
    assert.equal(transcript.status,200);
    assert.equal(p.slot.status,'running');
    assert.ok(transcript.data.items.some(row=>row.text.includes(p.name+' sample 0')));
  }
});

const macPageTest = process.platform === 'darwin' ? test : test.skip;

async function pageRequest(...projects) {
  const grants = await Promise.all(projects.map(async project =>
    (await project.call('identity',{'x-worker-project-pages':'1'})).data));
  const {pool,nativeStore} = grants[0].historyBatch;
  return {schemaVersion:'worker-project-pages/1',pool,nativeStore,items:grants.map(({storeId,historyBatch}) =>
    ({storeId,projectId:historyBatch.projectId,ticket:historyBatch.ticket}))};
}

for (const engine of ['codex','claude']) {
  macPageTest(engine+' one pool read preserves each project page, task and subsequent transcript', async t => {
    const {projects:[primary,left,right],children} = await parkedProjects(t,engine);
    assert.equal((await primary.call('identity',{'x-worker-project-pages':'1'})).data.historyBatch,undefined);
    assert.equal((await left.call('identity')).data.historyBatch,undefined);
    const body = await pageRequest(left,right);
    const response = await left.call('history-pages',{},body);
    assert.equal(response.status,200);
    assert.deepEqual(children,['history-reader']);
    assert.equal((await left.call('history-pages',{},body)).status,409);
    assert.equal(JSON.stringify(response.data).includes('ticket'),false);
    const search = await left.call('history-pages',{}, {...await pageRequest(left,right), q:'right sample 0'});
    assert.deepEqual(search.data.items.map(row=>row.page.items.length),[0,1]);
    assert.equal((await right.call('history/sessions/'+right.ids[0]+'?'+right.query)).status,200);
    assert.deepEqual(children,['history-reader']);
    for (const [i,p] of [left,right].entries()) {
      assert.equal(p.slot.status,'sleeping');
      assert.equal(p.stamp(),p.initial);
      const {page} = response.data.items[i];
      assert.deepEqual(page.items.map(row=>row.id).sort(),[...p.ids].sort());
      assert.deepEqual(page,(await p.page('&limit=20')).data);
    }
  });
}

macPageTest('project tickets pin the anchor, ledger and project, and respect reservations and retirement', async t => {
  const {projects:[primary,left,right],children} = await parkedProjects(t,'codex');
  assert.equal((await primary.call('history-pages',{},await pageRequest(left,right))).status,409);
  for (const key of ['ticket','storeId','projectId']) {
    const body = await pageRequest(left,right);
    body.items[1][key] = body.items[0][key];
    assert.equal((await left.call('history-pages',{},body)).status,409);
  }
  assert.deepEqual(children,[]);
  const held = await pageRequest(left,right);
  const lease = {operationId:'batch-pause'};
  await right.call('update-reservation',{},lease);
  const result = await left.call('history-pages',{},held);
  assert.equal(result.data.items[0].page.items.length,2);
  assert.equal(result.data.items[1].page,undefined);
  await right.call('update-reservation/release',{},lease);
  const removed = await pageRequest(left,right);
  assert.ok(await right.slot.retire());
  assert.equal((await left.call('history-pages',{},removed)).data.items[1].page,undefined);
  assert.deepEqual(children,['history-reader']);
});

test('disabled pools never issue project read tickets', async t => {
  const {projects:[,left]} = await parkedProjects(t,'codex',{idleHistory:false});
  assert.equal((await left.call('identity',{'x-worker-project-pages':'1'})).data.historyBatch,undefined);
});

macPageTest('batched directory filtering follows canonical subdirectories and excludes escaping links', async t => {
  const {symlinkSync} = await import('node:fs');
  const {randomUUID} = await import('node:crypto');
  const {projects:[,left,right]} = await parkedProjects(t,'codex');
  const sub = join(left.options.project,'sub');
  mkdirSync(sub);
  const alias = join(right.options.project,'alias');
  symlinkSync(sub,alias,'junction');
  const id = randomUUID();
  writeFileSync(join(left.options.cwd,'.codex','sessions','rollout-'+id+'.jsonl'),
    codexRollout(id,alias,'codex_cli_rs','linked workspace'));
  const body = {...await pageRequest(left,right),q:'linked workspace'};
  const {data} = await left.call('history-pages',{},body);
  assert.deepEqual(data.items.map(row=>row.page.items.map(item=>item.id)),[[id],[]]);
});
