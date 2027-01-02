// cli-bridge execution-reliability tests (review items 2–6, 2026-11-17).
// Spawns host.mjs serve against fixture-cli.js — deterministic: no model, no
// network beyond loopback, no real agent, no user project writes.
//
// Run: node --test cli-bridge/test/host.test.mjs
// To check a packaged build, set PACKAGED_BOT_WORKER to its cli-bridge.mjs path
// and use --test-name-pattern='Codex reports an inaccessible model'.
import test from 'node:test';
import { handoffEntries } from '../adapters/handoff-zip.mjs';
import { fixtureDir, spawnFixture } from './fixture-resources.mjs';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdirSync, existsSync, rmSync, readFileSync, readdirSync, chmodSync, copyFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createInterface } from 'node:readline';

const ROOT = dirname(fileURLToPath(import.meta.url));
const HOST = process.env.PACKAGED_BOT_WORKER ?? join(ROOT, '..', 'host.mjs');
const FIXTURE = join(ROOT, 'fixture-cli.js');
const FIXTURE_CMD = join(ROOT, 'fixture.cmd');
const TOKEN = 'cli-bridge-test-token-0123456789abcdef';
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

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

async function serve(env = {}, executableOverride = null, engine = 'claude', initialQuestions = null, args = []) {
  const state = fixtureDir(join(tmpdir(), 'cb-state-'));
  if (initialQuestions) writeFileSync(join(state, 'ledger.json'), JSON.stringify({ sessionQuestions: initialQuestions }));
  const project = fixtureDir(join(tmpdir(), 'cb-project-'));
  const home = fixtureDir(join(tmpdir(), 'cb-home-'));
  const desktopProcesses = join(home, 'desktop-processes');
  const bin = join(home, 'bin');
  const desktopApp = {
    'claude-desktop': '/Applications/Claude.app/Contents/MacOS/Claude',
    'codex-desktop': '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
  }[engine];
  const setDesktopAppRunning = (running) => writeFileSync(desktopProcesses,
    running ? desktopApp + '\n' : '/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper\n');
  if (desktopApp && process.platform === 'darwin') {
    mkdirSync(bin);
    setDesktopAppRunning(true);
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\nif [ "$*" = '-ax -o comm=' ]; then exec /bin/cat "${desktopProcesses}"; fi\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  }
  const conf = join(state, 'fixture-conf.json');
  const argvLog = join(state, 'argv.log');
  writeFileSync(conf, JSON.stringify({ argvLog }));
  const port = await freePort();
  const executable = executableOverride ?? (process.platform === 'win32' ? FIXTURE_CMD : FIXTURE);
  if (process.platform !== 'win32') chmodSync(FIXTURE, 0o755);
  const start = () => spawnFixture(process.execPath, [HOST, 'serve',
    '--engine', engine, '--state', state, '--port', String(port),
    '--project', project, ...args,
    ...(executableOverride === 'none' ? [] : ['--executable', executable])], {
    env: { ...process.env, WORKER_LOCAL_TOKEN: TOKEN, HOME: home, USERPROFILE: home,
      ...(desktopApp && process.platform === 'darwin' ? { PATH: bin + ':' + process.env.PATH } : {}),
      FIXTURE_CONF: conf, CLI_BRIDGE_WATCH_TICK_MS: '60', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  let child = start();
  child.stderr.on('data', (d) => { stderr += d; });
  const call = async (path, body, override) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: override ?? (body ? 'POST' : 'GET'),
      headers: { authorization: 'Bearer ' + TOKEN,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    return { status: r.status, body: j, text };
  };
  await wait(async () => (await call('/local/v1/identity')).status === 200)
    .catch((e) => { child.kill('SIGKILL'); throw new Error(`bridge did not start: ${stderr}\n${e}`); });
  const h = {
    port, state, project, home, argvLog, call, get child() { return child; }, setDesktopAppRunning,
    restart: async (beforeRestart) => {
      await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
      beforeRestart?.();
      child = start();
      child.stderr.on('data', d => { stderr += d; });
      await wait(async () => (await call('/local/v1/identity')).status === 200);
    },
    stderr: () => stderr,
    setConf: (o) => writeFileSync(conf, JSON.stringify({ argvLog, ...o })),
    facts: async (id) => (await call(`/local/v1/tasks/${id}`)).body,
    launch: (instruction, extra = {}) => call('/local/v1/tasks',
      { requestKey: 'rk-' + randomUUID(), projectId: 'workspace', engineId: engine, instruction, ...extra }),
    terminal: (id) => wait(async () => TERMINAL.has((await h.facts(id)).state)),
    quiescent: (id) => wait(async () => (await h.facts(id)).quiescent === true),
    waitEvent: (id, kind) => wait(async () =>
      (await call(`/local/v1/tasks/${id}/events`)).body.items.some((e) => e.kind === kind)),
    argvLines: () => existsSync(argvLog)
      ? readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [],
    close: () => { try { child.kill('SIGKILL'); } catch {} },
  };
  return h;
}

for (const engine of ['claude-desktop', 'codex-desktop']) {
  test(`${engine} stops admitting new turns when its Mac app quits`, { skip: process.platform !== 'darwin' }, async () => {
    const h = await serve({}, null, engine);
    try {
      const launch = await h.launch('', { requestKey: 'desktop-draft' });
      assert.equal(launch.status, 200, launch.text);
      h.setDesktopAppRunning(false);
      const catalog = await h.call('/local/v1/engines');
      const row = catalog.body.items[0];
      assert.equal(row.available, false);
      assert.equal(row.reasonCode, 'DESKTOP_APP_NOT_RUNNING');
      assert.equal(row.capabilities.sharedSessions, true);
      assert.equal((await h.call('/local/v1/history')).status, 200);
      const checkRejected = async (reply) => {
        const result = await reply;
        assert.equal(result.status, 409, result.text);
        assert.equal(result.body.code, 'DESKTOP_APP_NOT_RUNNING');
      };
      const preflight = () => h.call('/local/v1/task-preflights', { projectId: 'workspace', engineId: engine });
      const stopped = await preflight();
      assert.equal(stopped.status, 200, stopped.text);
      assert.equal(stopped.body.reasonCode, 'DESKTOP_APP_NOT_RUNNING');
      assert.equal(stopped.body.available, false);
      await checkRejected(h.launch('not ready'));
      const taskId = launch.body.taskId;
      const draft = await h.facts(taskId);
      await checkRejected(h.call(`/local/v1/tasks/${taskId}/messages`, {
        ...pins(draft), requestKey: 'desktop-message', kind: 'NATIVE_FOLLOW_UP', content: 'wait for the app',
      }));
      assert.equal((await h.facts(taskId)).draft, true);
      assert.equal((await h.launch('', { requestKey: 'desktop-draft' })).body.taskId, taskId);
      assert.equal(h.argvLines().length, 0);
      h.setDesktopAppRunning(true);
      assert.equal((await h.call('/local/v1/engines')).body.items[0].reasonCode, undefined);
      const running = await preflight();
      assert.equal(running.status, 200);
      assert.equal(running.body.reasonCode, undefined);
      assert.equal((await h.launch('')).status, 200);
    } finally { h.close(); }
  });
}

test('workbench uploads a real image, starts a scoped Codex turn and sends the image to the app server', async () => {
  const h = await serve({}, null, 'codex');
  try {
    const botRpcLog=join(h.state,'requests.jsonl');h.setConf({codex:true,botRpcLog});
    const caps=await h.call('/local/v1/workbench/capabilities?engine=codex&projectId=workspace');
    assert.deepEqual(caps.body.policyModes,['workspace','phone','open']);
    const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC','base64');
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const route='/local/v1/material-uploads',uploadKey=randomUUID();
    const upload=await h.call(route,{uploadKey,name:'图.png',sha256,sizeBytes:bytes.length,mediaType:'image/png',target:{engineId:'codex',projectId:'workspace'}});
    assert.equal(upload.status,200,upload.text);
    const chunk=await h.call(route+'/'+uploadKey+'/chunks/0',{dataBase64:bytes.toString('base64'),chunkDigest:sha256});assert.equal(chunk.status,200,chunk.text);
    const seal=await h.call(route+'/'+uploadKey+'/seal',{sha256});assert.equal(seal.status,200,seal.text);
    const picked=caps.body.models.find(m=>m.efforts?.length) ?? caps.body.models[0];
    const res=await h.launch('描述图片',{workbenchPolicy:true,accessMode:'workspace',model:picked.modelRef,
      ...(picked.efforts?.length?{effort:picked.efforts[0]}:{}),materials:[{materialRef:seal.body.materialRef,sha256}]});
    assert.equal(res.status,200,res.text);
    await h.quiescent(res.body.taskId);
    const calls=readFileSync(botRpcLog,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const thread=calls.find(m=>m.method==='thread/start').params;
    assert.equal(thread.model,picked.modelRef);assert.equal(thread.sandbox,'workspace-write');
    const image=calls.find(m=>m.method==='turn/start').params.input.find(i=>i.type==='localImage');
    assert.deepEqual(readFileSync(image.path),bytes);
  } finally {h.close()}
});

test('workspace mentions search the registered session cwd and return bounded names only', async () => {
  const h = await serve();
  try {
    const nested = join(h.project, 'worktree');
    mkdirSync(nested);
    execFileSync('git', ['init', '-q', h.project]);
    writeFileSync(join(nested, '.gitignore'), 'Ignored.md\n');
    for (const name of ['Login.swift', '登录 View.swift', 'Ignored.md']) writeFileSync(join(nested, name), 'private content');
    writeFileSync(join(h.project, 'WrongRoot.swift'), '');
    const sessionId = randomUUID();
    writeClaudeSession(h.home, sessionId, nested);
    const search = async (q, id = sessionId) => h.call('/local/v1/projects/workspace/file-search?'
      + new URLSearchParams({ q, engine: 'claude', sessionId: id }));
    assert.deepEqual((await search('swift')).body.paths.sort(), ['Login.swift', '登录 View.swift'].sort());
    assert.deepEqual((await search('Ignored')).body.paths, []);
    assert.equal((await search('登录')).body.sessionId, sessionId);
    const outside = randomUUID();
    const hostOnly = join(h.home, 'host-only');
    mkdirSync(hostOnly);
    writeFileSync(join(hostOnly, 'LoginHost.swift'), '');
    writeClaudeSession(h.home, outside, hostOnly);
    assert.notEqual((await search('Login', outside)).status, 200);
    const routed = await h.call('/local/v1/projects/workspace/file-search?' +
      new URLSearchParams({q: 'Login', engine: 'claude', sessionId: outside, hostSession: '1'}));
    assert.deepEqual(routed.body.paths, ['LoginHost.swift']);
    assert.equal((await search('')).status, 400);
  } finally { h.close(); }
});

const pins = (facts) => ({
  generation: facts.generation, nativeSessionId: facts.nativeSessionId,
  nativeTurnId: facts.nativeTurnId, targetCommandId: facts.currentCommandId,
});

test('managed Claude Desktop approvals carry the current dispatch and original conversation title', async () => {
  const h = await serve({}, null, 'claude-desktop');
  try {
    const approvalEnvLog = join(h.state, 'approval-env.log');
    h.setConf({ approvalEnvLog });
    const first = 'mobile-' + 'a'.repeat(64);
    const second = 'mobile-' + 'b'.repeat(64);
    const title = '工作区多少文件';
    const launch = await h.launch(title, { requestKey: first });
    assert.equal(launch.status, 200, launch.text);
    const id = launch.body.taskId;
    await h.quiescent(id);
    const followUp = await h.call(`/local/v1/tasks/${id}/messages`, {
      ...pins(await h.facts(id)), kind: 'NATIVE_FOLLOW_UP', content: '只看 Markdown 文件', requestKey: second,
    });
    assert.equal(followUp.status, 200, followUp.text);
    await h.quiescent(id);
    const { storeId } = (await h.call('/local/v1/identity')).body;
    assert.deepEqual(readFileSync(approvalEnvLog, 'utf8').trim().split('\n').map(JSON.parse),
      [first, second].map(requestKey => ({ requestKey, backendStoreId: storeId, sessionTitle: title })));
  } finally { h.close(); }
});

const writeClaudeSession = (home, uuid, cwd) => {
  const dir = join(home, '.claude', 'projects', 'proj-a');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `session-${uuid}.jsonl`),
    JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: [{ type: 'text', text: 'original user turn' }] } }) + '\n'
    + JSON.stringify({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'original assistant turn' }] } }) + '\n');
};
test('Mac peer control checks the paused turn and original directory across restarts',
  { skip: process.platform !== 'darwin' }, async () => {
    const h = await serve();
    try {
      const hold = join(h.state, 'hold'), sid = randomUUID();
      writeFileSync(hold, '');
      writeClaudeSession(h.home, sid, h.project);
      h.setConf({ hold, sessionId: sid });
      const launch = await h.launch('shared', { sharedSession: true });
      assert.equal(launch.status, 200, launch.text);
      const id = launch.body.taskId, path = '/local/v1/tasks/' + id;
      await wait(async () => (await h.facts(id)).nativeSessionId === sid);
      const facts = await h.facts(id);
      assert.equal(facts.memberControl, undefined);
      assert.equal((await h.call(path + '?memberInputs=1')).body.memberControl, 'member-turn/1');
      const command = (intent, extra = {}) => h.call(path + '/commands', {
        requestKey: randomUUID(), ...pins(facts), intent, memberControl: 'member-turn/1', ...extra,
      });
      assert.equal((await command('PAUSE', { targetCommandId: 'stale' })).status, 409);
      assert.equal((await command('PAUSE')).status, 200);
      await h.quiescent(id);
      await h.restart();
      assert.equal((await command('RESUME', { nativeTurnId: 'stale' })).status, 409);
      writeClaudeSession(h.home, sid, h.home);
      const moved = await command('RESUME');
      assert.equal(moved.status, 409, moved.text);
      assert.match(moved.text, /WORKSPACE_CHANGED/);
      writeClaudeSession(h.home, sid, h.project);
      const resumed = await command('RESUME');
      assert.equal(resumed.status, 200, resumed.text);
      assert.equal((await command('RESUME')).status, 409);
      assert.equal((await command('PAUSE')).status, 409);
    } finally { h.close(); }
  });

const writeCodexSession = (home, uuid) => {
  const dir = join(home, '.codex', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-${uuid}.jsonl`),
    JSON.stringify({ payload: { type: 'message', role: 'user', content: [{ type: 'text', text: 'codex original question' }] } }) + '\n');
};

test('desktop attention, native review and pinned decision share the original Claude session', async () => {
  const h = await serve();
  try {
    const sessionId = randomUUID(), hold = join(h.state,'hold');
    writeClaudeSession(h.home,sessionId,h.project);
    writeFileSync(hold,'1'); h.setConf({hold,sessionId});
    const task = await h.launch('Review this change',{sharedSession:true,adoptSessionId:sessionId});
    const id = task.body.taskId;
    const args = '?engine=claude&projectId=workspace';
    const endpoint = '/local/v1/workbench/';
    await wait(async () => (await h.facts(id)).nativeSessionId === sessionId);
    const input = { inputRequestId:'confirm-this-change',method:'confirm',title:'Run the reading tests?' };
    assert.equal((await h.call('/local/v1/tasks/'+id+'/input-requests',input)).status,200);
    const queue = await h.call(endpoint+'attention'+args);
    assert.deepEqual(queue.body.items.map(row => row.id),[sessionId]);
    const {run} = (await h.call(endpoint+'run/'+sessionId+args)).body;
    assert.deepEqual(run.requests.map(q => q.id),[input.inputRequestId]);
    const action = { kind:'respond',taskId:id,commandId:run.commandId,generation:run.generation,
      requestKey:'desktop-review-once',inputId:input.inputRequestId,answer:'yes' };
    const send = body => h.call(endpoint+'action/'+sessionId+args,body);
    assert.equal((await send({...action,generation:'stale'})).status,409);
    assert.equal((await send(action)).body.state,'ACKNOWLEDGED');
    assert.equal((await send(action)).body.state,'ACKNOWLEDGED');
    assert.deepEqual((await h.call(endpoint+'attention'+args)).body.items,[]);
    assert.equal((await h.call(endpoint+'review/'+sessionId+args)).body.sessionId,sessionId);
    rmSync(hold); await h.terminal(id);
  } finally { h.close(); }
});

test('phone MCP reads inbound mail, posts a digest and receives a reply', async () => {
  const seen = [];
  const upstream = createHttpServer((req, res) => {
    seen.push(req.url);
    res.end(JSON.stringify({ messages: [{ direction: 'inbound', peer: 'a@example.test',
      subject: 'Meeting', body: 'Monday', messageId: 'm1' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const h = await serve({ PAC_MEMBER_API: 'http://127.0.0.1:' + upstream.address().port,
    PAC_MEMBER_TOKEN: 'fixture' }, null, 'claude-desktop');
  const hold = join(h.state, 'hold');
  writeFileSync(hold, '');
  h.setConf({ hold });
  let proc;
  try {
    const launch = await h.launch('Mail summary', { accessMode: 'phone' });
    const id = launch.body.taskId;
    const argv = await wait(() => h.argvLines()[0]);
    const config = JSON.parse(readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.files;
    proc = spawnFixture(config.command, [realpathSync(config.args[0])], {
      env: { ...process.env, HOME: h.home, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'] });
    const replies = new Map();
    createInterface({ input: proc.stdout }).on('line', line => {
      const msg = JSON.parse(line);
      replies.set(msg.id, msg.result);
    });
    const call = async (id, name, args) => {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { name, arguments: args } }) + '\n');
      const result = await wait(() => replies.get(id));
      assert.ok(!result.isError, result.content[0].text);
      return result.content[0].text;
    };
    assert.match(await call(1, 'list_inbox', { direction: 'in', limit: 10 }), /Monday/);
    assert.deepEqual(seen, ['/api/daily/v1/member/mail/messages?direction=inbound&limit=10']);
    await call(2, 'notify_user', { message: 'Meeting Monday' });
    assert.equal((await h.facts(id)).phoneMessages[0].text, 'Meeting Monday');
    const route = '/local/v1/tasks/' + id + '/input-requests';
    const reply = call(3, 'send_message', { message: 'When?', requestReply: true });
    const row = await wait(async () => (await h.call(route)).body.items[0]);
    assert.equal((await h.call(route + '/' + row.inputRequestId + '/responses',
      { response: { text: 'Noon' } })).status, 200);
    assert.match(await reply, /Noon/);
  } finally {
    proc?.kill();
    upstream.close();
    await h.close();
  }
});

test('phone input stays actionable only on its running turn', async () => {
  const h = await serve({}, null, 'claude-desktop');
  const hold = join(h.state, 'hold');
  writeFileSync(hold, '');
  h.setConf({ hold });
  try {
    const launch = await h.launch('Wait for input', { accessMode: 'phone' });
    assert.equal(launch.status, 200, launch.text);
    const id = launch.body.taskId;
    const task = `/local/v1/tasks/${id}`;
    const inputs = `${task}/input-requests`;
    await wait(async () => (await h.facts(id)).nativeSessionId);
    const posted = await h.call(task + '/phone-messages', {text: 'Build complete'});
    assert.equal(posted.status, 200, posted.text);
    assert.equal((await h.call(task + '/phone-messages', {text: 'Build complete'})).body.id, posted.body.id);
    assert.equal((await h.facts(id)).phoneMessages.length, 1);
    assert.equal((await h.call(task + '/phone-messages', {text: ' '})).status, 400);
    const raise = inputRequestId => h.call(inputs, { inputRequestId, method: 'confirm', title: 'Continue?', blocking: true });
    const list = async () => Object.fromEntries((await h.call(inputs)).body.items.map(row => [row.inputRequestId, row]));
    const respond = (inputId, requestKey) => h.call(`${inputs}/${inputId}/responses`, { requestKey, response: { confirmed: true } });
    const command = intent => h.call(`${task}/commands`, { requestKey: `control-${intent}`, intent });
    assert.equal((await raise('first')).status, 200);
    assert.equal((await raise('answered')).status, 200);
    assert.equal((await respond('answered', 'once')).status, 200);
    const originalTurn = pins(await h.facts(id));
    const first = (await list()).first;
    assert.equal(first.state, 'PENDING');
    assert.ok(first.expiresAt > Date.now());

    assert.equal((await command('PAUSE')).status, 200);
    assert.equal(JSON.parse(readFileSync(join(h.state, 'ledger.json'))).tasks[id].inputRequests.first.state, 'EXPIRED');
    assert.equal((await list()).first.state, 'EXPIRED');
    assert.equal((await h.facts(id)).capabilities.stop, true);
    assert.equal((await respond('first', 'too-late')).body.code, 'NATIVE_INPUT_EXPIRED');
    assert.equal((await raise('paused')).body.code, 'NATIVE_INPUT_EXPIRED');
    await h.quiescent(id);
    assert.equal((await command('RESUME')).status, 200);
    assert.equal((await raise('current')).status, 200);
    const resumed = await list();
    assert.equal(resumed.first.state, 'EXPIRED');
    assert.equal(resumed.current.state, 'PENDING');
    assert.equal(resumed.answered.state, 'RESPONDED');
    assert.equal((await respond('answered', 'once')).body.state, 'ACKNOWLEDGED');

    assert.equal((await h.call(task + '/commands', { ...originalTurn, intent: 'STOP', requestKey: 'late-stop' })).body.code, 'NATIVE_TARGET_CHANGED');
    assert.equal((await h.facts(id)).state, 'RUNNING');
    assert.equal((await command('STOP')).status, 200);
    assert.equal((await list()).current.state, 'EXPIRED');
    await h.quiescent(id);
  } finally { rmSync(hold, { force: true }); h.close(); }
});

test('an approval can be ended before native initialization and while paused', async () => {
  const h = await serve();
  const hold = join(h.state, 'hold');
  writeFileSync(hold, '');
  h.setConf({ hold, noSession: true, pipeHoldMs: 4500 });
  try {
    const { taskId } = (await h.launch('Wait for an approval')).body;
    const path = '/local/v1/tasks/' + taskId;
    await wait(() => h.argvLines().length);
    const facts = await h.facts(taskId);
    const guard = pins(facts);
    assert.equal(guard.nativeSessionId, null);
    assert.ok(guard.nativeTurnId);
    assert.equal((await h.call(path + '/input-requests', { inputRequestId: 'before-init', method: 'confirm', title: 'Continue?' })).status, 200);
    assert.equal((await h.call(path + '/commands', { ...guard, intent: 'PAUSE', requestKey: 'park' })).status, 200);
    assert.equal((await h.facts(taskId)).capabilities.stop, true);
    assert.equal((await h.call(path + '/commands', { ...guard, intent: 'STOP', requestKey: 'end' })).body.state, 'APPLIED');
    await h.quiescent(taskId);
    assert.equal((await h.facts(taskId)).state, 'CANCELLED');
    assert.equal(JSON.parse(readFileSync(join(h.state, 'ledger.json'))).tasks[taskId].inputRequests['before-init'].state, 'EXPIRED');
  } finally { rmSync(hold, { force: true }); h.close(); }
});

test('handoff reserves one idle source, allows read-only questions and commits only the same target receipt', async () => {
  const h = await serve();
  try {
    const session = randomUUID(), dir = join(h.home, '.claude', 'projects', 'peer-test');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session-' + session + '.jsonl'), JSON.stringify({
      type: 'user', cwd: h.project, message: { role: 'user', content: 'Remember the blue scroll anchor.' }
    }) + '\n');
    const path = '/local/v1/workbench/handoff/' + session + '?engine=claude&projectId=workspace';
    const reserve = { action:'reserve', requestKey:randomUUID(), targetHost:'test-peer', targetStore:'peer-store',
      targetProject:'workspace', targetEngine:'codex' };
    assert.equal((await h.call(path, reserve)).body.handoff.state, 'PENDING');
    assert.equal((await h.call(path, reserve)).body.handoff.state, 'PENDING');
    assert.equal((await h.call(path, { ...reserve, targetHost:'other-peer' })).status, 409);
    assert.equal((await h.call(path, { action:'release', requestKey:randomUUID() })).status, 409);
    assert.equal((await h.call(path, { action:'release', requestKey:reserve.requestKey })).body.handoff, null);
    assert.equal((await h.call(path, { action:'release', requestKey:reserve.requestKey })).body.handoff, null);
    assert.equal((await h.call(path, reserve)).status, 409);
    reserve.requestKey = randomUUID();
    assert.equal((await h.call(path, reserve)).status, 200);
    const accept = { action:'complete', requestKey:reserve.requestKey, targetTask:randomUUID(), targetSession:randomUUID() };
    assert.equal((await h.call(path, accept)).body.handoff.targetSession, accept.targetSession);
    assert.equal((await h.call(path, { ...accept, targetSession:randomUUID() })).status, 409);
    assert.equal((await h.call(path, { action:'release', requestKey:reserve.requestKey })).status, 409);
    assert.equal((await h.call(path)).body.handoff.state, 'TAKEN_OVER');
    const blocked = await h.call('/local/v1/tasks', { requestKey:randomUUID(), projectId:'workspace', engineId:'claude',
      instruction:'continue', sharedSession:true, adoptSessionId:session });
    assert.equal(blocked.body.code, 'SESSION_HANDOFF_LOCKED');
    const question = await h.call('/local/v1/history/questions', { requestKey:randomUUID(),sessionId:session,question:'What was the anchor?' });
    assert.equal(question.body.result.sessionId, session);
  } finally { h.close(); }
});

test('Claude Desktop previews expand by exact message without splitting Unicode or revealing phone tools', async () => {
  const h = await serve({}, null, 'claude-desktop');
  try {
    const session = randomUUID();
    const dir = join(h.home, '.claude', 'projects', 'fixture');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, session + '.jsonl');
    const write = text => writeFileSync(file, [
      { type: 'user', cwd: h.project, entrypoint: 'claude-desktop-3p', message: { content: 'start' } },
      ...['a'.repeat(4000), text, 'after'].map(content => ({ type: 'assistant', cwd: h.project, message: { content } })),
    ].map(row => JSON.stringify(row)).join('\n'));
    const original = 'x'.repeat(3999) + '🙂\n~~~js\n' + 'const a = "中文";\n'.repeat(6000) + '~~~\nEND-OF-REPLY';
    write(original + '\n\n[Phone tools]\nprivate');
    const url = '/local/v1/history/sessions/' + session + '?engine=claude-desktop&projectId=workspace';
    const page = await h.call(url);
    assert.equal(page.status, 200);
    const [, exact, preview, after] = page.body.items;
    assert.equal(exact.truncated, false);
    assert.equal(exact.textRef, undefined);
    assert.equal(after.text, 'after');
    assert.equal(preview.text, 'x'.repeat(3999));
    assert.equal(preview.textRef, '3.' + createHash('sha256').update(original).digest('hex'));
    const read = url + '&textRef=' + preview.textRef + '&textIndex=';
    const parts = [];
    for (let i = 0; ; i++) {
      const part = (await h.call(read + i)).body.textPart;
      assert.equal(part.ref, preview.textRef);
      assert.equal(part.index, i);
      assert.equal(part.bytes, Buffer.byteLength(original));
      parts.push(Buffer.from(part.data, 'base64'));
      if (!part.hasMore) break;
    }
    assert.equal(parts.length, 2);
    assert.equal(Buffer.concat(parts).toString(), original);
    assert.equal((await h.call(read + '2')).status, 400);
    assert.equal((await h.call(read + '0&before=3')).status, 400);
    assert.equal((await h.call(read.replace('3.', '1.') + '0')).status, 409);
    write(original + ' changed');
    assert.equal((await h.call(read + '0')).body.code, 'TRANSCRIPT_TEXT_CHANGED');
  } finally { h.close(); }
});

test('workbench reading preserves whitespace, original edit turns and gapless bounded pages', async () => {
  const h = await serve();
  try {
    const session = randomUUID(), turn = randomUUID();
    const dir = join(h.home, '.claude', 'projects', 'proj-a');
    mkdirSync(dir, { recursive: true });
    const message = (type, content, extra = {}) => ({ type, cwd: h.project, message: { role: type, content }, ...extra });
    const long = '  原文🙂'.repeat(2000) + '  ';
    const rows = [message('user', 'review', { uuid: turn }),
      message('assistant', [{ type: 'tool_use', name: 'Edit', id: 'edit', input: { file_path: join(h.project, 'a') } }]),
      message('user', [{ type: 'tool_result', tool_use_id: 'edit', content: 'saved' }],
        { toolUseResult: { structuredPatch: [{ lines: ['+yes'] }] } }),
      ...Array.from({ length: 15 }, () => message('assistant', long))];
    writeFileSync(join(dir, 'session-' + session + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
    const endpoint = '/local/v1/history/sessions/' + session + '?engine=claude&projectId=workspace&limit=20';
    const legacy = (await h.call(endpoint)).body.items.at(-1);
    assert.equal(legacy.text.length, 4000);
    assert.equal(legacy.truncated, true);
    assert.equal(legacy.reviewTurnId, undefined);
    let page = (await h.call(endpoint + '&display=workbench')).body;
    assert.equal(page.items.at(-1).text, long);
    assert.equal(page.items.at(-1).reviewTurnId, turn);
    assert.ok(page.before);
    const items = [];
    for (;;) {
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 256 * 1024);
      items.unshift(...page.items);
      if (!page.before) break;
      page = (await h.call(endpoint + '&display=workbench&before=' + page.before)).body;
    }
    assert.deepEqual(items.map(item => Number(item.id)), rows.map((_, i) => i + 1));
    assert.equal(items.filter(item => item.reviewTurnId).length, 1);
  } finally { h.close(); }
});

test('Gemini history reports the latest generated reply model on the list and transcript', async () => {
  const h = await serve({}, null, 'gemini');
  try {
    const id = randomUUID();
    const dir = join(h.home, '.gemini', 'tmp', 'work', 'chats');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `session-${id}.json`), JSON.stringify({ messages: [
      { type: 'gemini', model: 'first-model', content: 'first answer' },
      { type: 'gemini', model: 'reply-model', content: 'second answer' },
      { type: 'user', model: 'ignore-this', content: 'next question' },
    ] }));
    assert.equal((await h.call('/local/v1/history?limit=5')).body.items[0].actualModel, 'reply-model');
    assert.equal((await h.call('/local/v1/history/sessions/' + id)).body.actualModel, 'reply-model');
  } finally { h.close(); }
});

test('OpenCode history reads assistant models across both SQLite schemas', async () => {
  const h = await serve({}, null, 'opencode');
  try {
    const id = 'session-a', dir = join(h.home, '.local', 'share', 'opencode');
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, 'opencode.db'));
    try {
      db.exec(`CREATE TABLE session(id, title, directory, time_updated, parent_id, time_archived);
        CREATE TABLE message(id, session_id, time_created, data);
        CREATE TABLE part(id, session_id, message_id, time_created, data);
        INSERT INTO session VALUES ('session-a','title','work',1,NULL,NULL);`);
      db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('v1', id, 1, JSON.stringify({ role: 'assistant', modelID: 'first-model', variant: 'xhigh' }));
      const first = await h.call('/local/v1/history?limit=5');
      assert.equal(first.body.items[0].actualModel, 'first-model');
      assert.equal(first.body.items[0].actualEffort, 'xhigh');
      db.exec('CREATE TABLE session_message(id, session_id, seq, time_created, type, data)');
      const insert = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)');
      insert.run('v2', id, 2, 2, 'assistant', JSON.stringify({ model: { id: 'next-model', variant: 'max' }, content: [] }));
      insert.run('v3', id, 3, 3, 'user', JSON.stringify({ model: 'ignore-this', text: 'question' }));
      assert.equal((await h.call('/local/v1/history?limit=5')).body.items[0].actualModel, 'next-model');
      const detail = (await h.call('/local/v1/history/sessions/' + id)).body;
      assert.equal(detail.actualModel, 'next-model');
      assert.equal(detail.actualEffort, 'max');
      db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('user-files', id, 3, JSON.stringify({role:'user'}));
      db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('img',id,'user-files',3,JSON.stringify({
        type:'file',filename:'demo.png',mime:'image/png',url:'data:image/png;base64,cGhvdG8=' }));
      const page = await h.call('/local/v1/history/sessions/' + id + '?engine=opencode&handoffCount=20&handoffFiles=1');
      assert.equal(page.status, 200, page.text);
      const zip = Buffer.from(page.body.handoff.dataBase64, 'base64');
      assert.ok(zip.includes('photo') && zip.includes('images/1-demo.png'));
      insert.run('v4', id, 4, 4, 'assistant', JSON.stringify({ model: { id: 'next-model', variant: 'default' } }));
      assert.equal((await h.call('/local/v1/history?limit=5')).body.items[0].actualEffort, undefined);
    } finally { db.close(); }
  } finally { h.close(); }
});

for (const mode of process.platform === 'win32' ? ['phone default', 'managed project'] : ['phone default']) {
  test(mode + ' resumes host sessions but excludes other phones and missing directories', async () => {
    const h = await serve({}, null, 'codex', null, mode === 'phone default' ? ['--phone-default', '1'] : []);
    try {
      const sessions = join(h.home, '.codex', 'sessions');
      const other = join(h.home, 'XAGT', 'Sessions-' + 'A'.repeat(20), 'task');
      mkdirSync(sessions, { recursive: true });
      mkdirSync(other, { recursive: true });
      for (const [cwd, status] of [[h.project, 200], [h.home, 200], [other, 404], [join(h.home, 'missing'), 404]]) {
        const id = randomUUID();
        writeFileSync(join(sessions, 'rollout-' + id + '.jsonl'),
          JSON.stringify({type: 'session_meta', payload: {cwd}}) + '\n');
        const path = '/local/v1/history/sessions/' + id + '?engine=codex&projectId=workspace&limit=1';
        assert.equal((await h.call(path + '&hostSession=1')).status, status);
        if (cwd === join(h.home, 'missing')) {
          const archive = '/local/v1/history/sessions/' + id + '?engine=codex';
          const offline = await h.call(archive);
          assert.equal(offline.status, 200);
          assert.equal(offline.body.continuationUnavailable, 'WORKSPACE_UNAVAILABLE');
          assert.equal(offline.text.includes(cwd), false);
          mkdirSync(cwd);
          assert.equal((await h.call(archive)).body.continuationUnavailable, undefined);
          assert.equal((await h.call(path + '&hostSession=1')).status, 200);
        }
        if (cwd === h.home) {
          const cwdLog = join(h.state, 'resumed-location');
          h.setConf({cwdLog, codex: true});
          const result = await h.launch('continue', {sharedSession: true, adoptSessionId: id, hostSession: true});
          assert.equal(result.status, 200, result.text);
          await h.terminal(result.body.taskId);
          assert.equal(readFileSync(cwdLog, 'utf8').trim(), realpathSync(cwd));
        }
        if (cwd !== h.project) assert.equal((await h.call(path)).status, 404);
      }
    } finally { h.close(); }
  });
}

test('shared Codex history stays in the registered workspace and supports incremental messages', async () => {
  const h = await serve({}, null, 'codex');
  try {
    const inside = randomUUID();
    const outside = randomUUID();
    const sessions = join(h.home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    for (const [id, cwd] of [[inside, h.project], [outside, h.home]]) {
      writeFileSync(join(sessions, `rollout-${id}.jsonl`), [
        { type: 'session_meta', payload: { cwd } },
        { type: 'turn_context', payload: { model: 'old-model', effort: 'low' } },
        { payload: { type: 'message', role: 'user', content: [{ text: 'first' }] } },
        { type: 'turn_context', payload: { model: 'current-model', effort: 'xhigh' } },
        { payload: { type: 'message', role: 'assistant', content: [{ text: 'second' }] } },
        { type: 'irrelevant', payload: 'x'.repeat(4 * 1024 * 1024 + 1) },
      ].map(row => JSON.stringify(row)).join('\n'));
    }
    const contextPath = id => '/local/v1/history/sessions/' + id + '?engine=codex&projectId=workspace&contextOnly=1';
    const usage = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count',
      info: { last_token_usage: { total_tokens: 25 }, total_token_usage: { total_tokens: 875 }, model_context_window: 100 } } });
    appendFileSync(join(sessions, 'rollout-' + inside + '.jsonl'), '\n' + usage + '\n');
    const extensions = id => contextPath(id).replace('contextOnly', 'extensionsOnly');
    const inventory = (await h.call(extensions(inside))).body;
    assert.equal(inventory.extensionsOnly, true);
    assert.deepEqual(inventory.items, []);
    assert.equal((await h.call(extensions(outside))).status, 404);
    assert.equal((await h.call(extensions(inside) + '&limit=1')).status, 400);
    const snapshot = (await h.call(contextPath(inside))).body;
    assert.equal(snapshot.contextOnly, true);
    assert.equal(snapshot.contextCompaction, true);
    assert.deepEqual(snapshot.items, []);
    assert.deepEqual(snapshot.contextUsage, {usedTokens: 25, windowTokens: 100});
    assert.equal((await h.call(contextPath(outside))).status, 404);
    assert.equal((await h.call(contextPath(outside) + '&hostSession=1')).body.contextOnly, true);
    assert.equal((await h.call(extensions(outside) + '&hostSession=1')).body.extensionsOnly, true);
    const query = 'engine=codex&projectId=workspace&limit=20';
    const listed = await h.call('/local/v1/history?' + query);
    assert.equal(listed.body.projectId, 'workspace');
    assert.deepEqual(listed.body.items.map(item => item.id), [inside]);
    assert.equal(listed.body.items[0].actualModel, 'current-model');
    const sibling = fixtureDir(join(tmpdir(), 'cb-sibling-'));
    try {
      const record = id => writeFileSync(join(sibling, 'ledger.json'),
        JSON.stringify({ tasks: { one: { nativeSessionId: id, engineId: 'codex' } } }));
      const source = async () => (await h.call('/local/v1/history?' + query)).body.items[0].source;
      record(inside);
      assert.equal(await source(), 'phone');
      assert.equal(await source(), 'phone');
      record(outside);
      assert.notEqual(await source(), 'phone');
      writeFileSync(join(sibling, 'ledger.json'), JSON.stringify({storeId:'second', tasks:{
        one:{nativeSessionId:outside, engineId:'codex', taskId:'original', projectId:'other'},
        two:{nativeSessionId:outside, engineId:'codex', taskId:'later', projectId:'other', adoption:{sessionId:outside},
          createdAt:'2025-04-01T10:00:00Z',sharedSession:true,state:'RUNNING'},
        unrelated:{nativeSessionId:outside,engineId:'codex',taskId:'unrelated',projectId:'other',
          nativeStore:'b'.repeat(64),createdAt:'2030-01-01T00:00:00Z',sharedSession:true,state:'CANCELLED'},
        stale:{nativeSessionId:outside,engineId:'codex',taskId:'stale',projectId:'other',adoption:{sessionId:outside},
          createdAt:'2025-03-01T10:00:00Z',sharedSession:true},
      }}));
      const old = (await h.call('/local/v1/history?' + query + '&memberHistory=1')).body.items.find(row=>row.id===outside);
      assert.equal(old.nativeStore,undefined);
      const cross = (await h.call('/local/v1/history?' + query + '&memberHistory=1&historyLocator=1')).body.items.find(row=>row.id===outside);
      assert.deepEqual(cross.historyOrigin,{store:'second',project:'other',task:'original'});
      assert.match(cross.nativeStore,/^[a-f0-9]{64}$/);
      assert.equal(cross.nativeReadable,false);
      const turn = {store:'second',project:'other',task:'later'};
      assert.equal(cross.runState,'RUNNING');
      assert.equal(cross.live,true);
      assert.equal(cross.historyTurn,undefined);
      const transcript = '/local/v1/history/sessions/' + outside + '?' + query + '&hostSession=1';
      assert.deepEqual((await h.call(transcript + '&memberHistory=1&nativeStore='+cross.nativeStore)).body.historyTurn,turn);
      const drift = await h.call(transcript + '&nativeStore=' + 'a'.repeat(64));
      assert.equal(drift.status,409);
      assert.equal(drift.body.code,'LOCAL_SOURCE_IDENTITY_CHANGED');
      assert.equal((await h.call(transcript.replace('&hostSession=1','') + '&nativeStore='+cross.nativeStore)).status,409);
      assert.equal((await h.call(transcript)).body.historyTurn,undefined);
      assert.equal(cross.source,'phone');
      assert.equal(cross.taskId,undefined);
      assert.deepEqual((await h.call('/local/v1/history?' + query)).body.items.map(row=>row.id),[inside]);
      const file = join(sessions, 'rollout-' + outside + '.jsonl');
      writeFileSync(file, readFileSync(file, 'utf8').replace('"first"', '"You are taking over a conversation previously held with demo CLI. Its transcript follows"'));
      writeFileSync(join(sibling, 'ledger.json'), JSON.stringify({storeId:'second', tasks:{
        one:{nativeSessionId:outside, engineId:'codex', taskId:'original', projectId:'other',
          adoption:{from:'demo',sessionId:inside},instruction:'Resume here\nPrivate detail'},
        two:{nativeSessionId:outside, engineId:'codex', taskId:'later', projectId:'other',
          adoption:{from:'codex',sessionId:outside},instruction:'Another turn'},
      }}));
      const search = term => h.call('/local/v1/history?' + query + '&memberHistory=1&q=' + term);
      const handoff = (await search('Resume')).body.items[0];
      assert.equal(handoff.title,'Resume here');
      assert.equal(handoff.handoffFrom,'demo');
      assert.equal((await search('transcript')).body.items.length,0);
      const titleDir = join(sessions, 'rollout-' + outside);
      mkdirSync(titleDir);
      writeFileSync(join(titleDir, 'custom-title.json'), JSON.stringify({customTitle:'Renamed'}));
      assert.equal((await search('Renamed')).body.items[0].title,'Renamed');
      record(inside);
      assert.equal(await source(), 'phone');
    } finally { rmSync(sibling, { recursive: true, force: true }); }
    assert.notEqual((await h.call('/local/v1/history?' + query)).body.items[0].source, 'phone');
    const delta = await h.call(`/local/v1/history/sessions/${inside}?${query}&after=1`);
    assert.deepEqual(delta.body.items.map(item => [item.id, item.text]), [['2', 'second']]);
    assert.equal(delta.body.actualModel, 'current-model');
    assert.equal(delta.body.actualEffort, 'xhigh');
    const older = await h.call(`/local/v1/history/sessions/${inside}?${query}&before=2`);
    assert.equal(older.body.actualModel, undefined);
    assert.equal((await h.call(`/local/v1/history/sessions/${outside}?${query}`)).status, 404);
    assert.equal((await h.launch('reject out of scope', { sharedSession: true, adoptSessionId: outside })).status, 404);
    assert.equal((await h.call('/local/v1/history?engine=codex&projectId=other&limit=20')).status, 400);
  } finally { h.close(); }
});

test('Codex Desktop completion wakes a cursor without new rows and never masks the next turn', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const id = randomUUID(), sessions = join(h.home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const file = join(sessions, `rollout-${id}.jsonl`);
    const path = `/local/v1/history/sessions/${id}?engine=codex-desktop&projectId=workspace`;
    const timeline = path + '&display=control';
    const event = (turn_id, type) => JSON.stringify({ type: 'event_msg', payload: { turn_id, type } }) + '\n';
    writeFileSync(file, JSON.stringify({ type:'session_meta', payload:{ id, cwd:h.project, originator:'Codex Desktop' } }) + '\n'
      + event('one', 'task_started')
      + JSON.stringify({ type:'response_item', payload:{ type:'message', role:'assistant', content:[{ text:'done' }] } }) + '\n');
    assert.equal((await h.call(timeline)).body.live, true);
    const wait = h.call(timeline + '&after=1&wait=6');
    await new Promise(resolve => setTimeout(resolve, 300));
    appendFileSync(file, event('one', 'task_complete'));
    const reply = await wait;
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body.items, []);
    assert.equal(reply.body.live, undefined);
    const legacy = await h.call(path);
    assert.equal(legacy.status, 200, legacy.text);
    assert.equal(legacy.body.projection, undefined);
    assert.equal(legacy.body.live, undefined);
    appendFileSync(file, event('two', 'task_started') + event('one', 'task_complete'));
    assert.equal((await h.call(timeline)).body.live, true);
    appendFileSync(file, event('two', 'turn_complete'));
    assert.equal((await h.call(timeline)).body.live, undefined);
    appendFileSync(file, '{"type":');
    assert.equal((await h.call(timeline)).body.live, true);
  } finally { h.close(); }
});

test('phone Codex Desktop shows recorded user images on their own message', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const id = randomUUID(), dir = join(h.home, '.codex', 'sessions');
    mkdirSync(dir, { recursive: true });
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC';
    const user = (...content) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content } });
    writeFileSync(join(dir, `rollout-${id}.jsonl`), [
      { type: 'session_meta', payload: { id, cwd: h.project, originator: 'Codex Desktop' } },
      user({ type:'input_text', text:'with image' }, {type:'input_image', image_url:'data:image/png;base64,' + png}),
      user({ type:'input_image', image_url:'data:image/png;base64,' + png }),
      user({ type:'input_image', image_url:'https://example.invalid/remote.png' }),
    ].map(row => JSON.stringify(row)).join('\n'));
    const endpoint = '/local/v1/history/sessions/' + id + '?engine=codex-desktop&projectId=workspace&display=control';
    const page = await h.call(endpoint);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(page.body.items.map(row => [row.role, row.text]), [['user', 'with image'], ['user', '']]);
    const refs = page.body.items.map(row => row.userImages[0]);
    assert.notEqual(refs[0], refs[1]);
    assert.ok(!JSON.stringify(page.body.items).includes(png));
    const image = await h.call(endpoint + '&imageRef=' + refs[1] + '&imageIndex=0');
    assert.equal(image.status, 200, image.text);
    assert.equal(image.body.image.data, png);
    const version = page.body.items[1].imageVersions[refs[1]];
    assert.equal(version.width, 1);
    assert.equal(version.sha256, image.body.image.sha256);
    const preview = endpoint + '&imageRef=' + refs[1] + '&imageVariant=thumbnail&imageIndex=';
    assert.equal((await h.call(preview + '1')).status, 400);
    const small = (await h.call(preview + '0')).body.image;
    assert.equal(small.variant, 'original');
    assert.equal(small.sourceSHA256, version.sha256);
    assert.equal(small.data, png);
  } finally { h.close(); }
});

test('phone Codex Desktop timeline resumes by cursor and displays cross-workspace changes from the selected session', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const inside = randomUUID(), outside = randomUUID();
    const sessions = join(h.home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const file = id => join(sessions, `rollout-${id}.jsonl`);
    const meta = (id, cwd) => ({ type: 'session_meta', payload: { id, cwd, originator: 'Codex Desktop' } });
    const occurredAt = '2026-12-20T01:00:00.000Z';
    const row = (type, payload) => ({ type, payload, timestamp: occurredAt });
    const evt = (id, type, item = undefined) => row('event_msg', { turn_id: id, type, item });
    const message = (text, role = 'assistant', phase = 'commentary') => row('response_item', { type: 'message', role, phase, content: [{ text }] });
    const call = id => row('response_item', { type: 'custom_tool_call', call_id: id, name: 'exec' });
    const result = (id, url) => row('response_item', { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_image', image_url: url }] });
    const patch = { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new' };
    const encode = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC','base64');
    const sibling = join(h.home, 'other-repository', 'account.swift');
    const moved = join(h.home, 'second-repository', 'new-settings.swift');
    const wide = Buffer.concat([png, Buffer.alloc(100 * 1024)]);
    writeFileSync(file(outside), encode([meta(outside, h.home), message('outside')]));
    writeFileSync(file(inside), encode([
      meta(inside, h.project),
      evt('turn-1','task_started'), message('question','user'), message('I will check'),
      evt('turn-1','item_completed',{ type: 'CommandExecution', id: 'exec', status: 'completed',
        exit_code: 0, command: ['/bin/zsh','-lc',"git -C '/fixture path' status --short && curl -H 'Authorization: Bearer fixture-credential' --token fixture-argument"], aggregated_output: 'private output', parsed_cmd: [{ type: 'read' }] }),
      call('image-call-1'),
      evt('turn-1','item_completed',{ type: 'ImageView', id: 'img-1', path: '/not/read-at-all.jpg' }),
      result('image-call-1','data:image/png;base64,'+wide.toString('base64')),
      call('image-call-2'),
      evt('turn-1','item_completed',{ type: 'ImageView', id: 'img-2', path: sibling }),
      result('image-call-2','https://example.invalid/never-fetch.png'),
      evt('turn-1','item_completed',{ type: 'FileChange', id: 'diff-1', status: 'completed',
        changes: { [join(h.project,'report.md')]: patch } }),
      message('done','assistant','final_answer'),
    ]));
    const url = id => '/local/v1/history/sessions/' + id;
    const scope = '?engine=codex-desktop&projectId=workspace';
    const timeline = id => url(id) + scope + '&display=control';
    const old = await h.call(url(inside) + scope);
    assert.deepEqual(old.body.items.map(x => x.text), ['question','I will check','done']);
    const page = await h.call(timeline(inside));
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.projection, 'codex-desktop-timeline/1');
    assert.deepEqual(page.body.items.map(x => x.kind ?? x.text), ['question','I will check','command','image_view','image_view','edit','done']);
    assert.equal(page.body.items.at(-1).final, true);
    assert.equal(page.body.items[0].occurredAt, occurredAt);
    assert.equal(page.body.items.at(-1).occurredAt, occurredAt);
    assert.equal(page.body.live, true, 'final text is not a completed turn');
    const edit = page.body.items.find(x => x.kind === 'edit');
    assert.equal(edit.turnId, 'turn-1');
    assert.deepEqual(edit.editPaths, ['report.md']);
    assert.equal(edit.editPartial, false);
    const command = page.body.items.find(x => x.kind === 'command');
    assert.equal(command.commandName,'git');
    assert.equal(command.commandArguments,"-C '/fixture path' status --short && curl -H 'Authorization: Bearer •••' --token •••");
    assert.doesNotMatch(page.text, /fixture-credential|fixture-argument|private output|not\/read|base64|example\.invalid/);
    const [ref1, ref2] = page.body.items.filter(x => x.kind === 'image_view').map(x => x.imageRef);
    const image = async (ref, index) => h.call(timeline(inside) + '&imageRef=' + ref + '&imageIndex=' + index);
    const parts = await Promise.all([image(ref1,0),image(ref1,1)]);
    assert.deepEqual(parts.map(p => p.body.image.hasMore), [true, false]);
    assert.deepEqual(Buffer.concat(parts.map(p => Buffer.from(p.body.image.data,'base64'))), wide);
    assert.equal(parts[0].body.image.sha256, createHash('sha256').update(wide).digest('hex'));
    assert.equal(ref2, undefined);
    assert.equal((await image('f'.repeat(64),0)).status, 404);
    assert.equal((await h.call(url(inside)+'?engine=codex-desktop&display=control&imageRef='+ref1+'&imageIndex=0')).status, 400);
    assert.equal((await h.call(timeline(outside))).status, 404);

    const waiting = h.call(timeline(inside) + '&after=7&wait=3');
    await new Promise(resolve => setTimeout(resolve, 150));
    appendFileSync(file(inside), encode([evt('turn-1','task_complete')]));
    const delta = await waiting;
    assert.equal(delta.body.live, undefined, 'completed turn is idle immediately');
    assert.deepEqual(delta.body.items.map(x => [x.id,x.kind,x.review]), [['8','change_summary',{ files:1, partial:false, added:1, removed:1 }]]);
    const latest = await h.call(timeline(inside)+'&limit=2');
    assert.deepEqual(latest.body.items.filter(x => x.role === 'assistant').map(x => x.text), ['I will check','done']);
    assert.ok(latest.body.items.length > 2);
    const earlier = await h.call(timeline(inside)+'&before='+latest.body.before);
    assert.deepEqual([...earlier.body.items,...latest.body.items].map(x=>x.id), ['1','2','3','4','5','6','7','8']);
    const review = await h.call(timeline(inside)+'&reviewTurn=turn-1');
    assert.deepEqual(review.body.review.changes,[{ path:'report.md', kind:'update', patch:patch.unified_diff }]);
    assert.equal((await h.call(timeline(inside)+'&reviewTurn=unrelated')).status,404);

    appendFileSync(file(inside), encode([
      evt('turn-2','task_started'),
      evt('turn-2','item_completed',{ type:'FileChange', id:'diff-2', status:'completed', changes:{
        [sibling]: patch, [join(h.project, 'deleted.md')]: { type:'delete', content:'gone\n' },
        [join(h.project, 'settings.swift')]: { ...patch, move_path: moved },
      } }),
      evt('turn-2','task_complete'),
    ]));
    assert.equal(existsSync(sibling), false);
    assert.equal(existsSync(moved), false);
    const crossWorkspaceSummary = await h.call(timeline(inside)+'&after=8');
    const crossWorkspaceEdit = crossWorkspaceSummary.body.items[0];
    assert.equal(crossWorkspaceEdit.turnId, 'turn-2');
    assert.deepEqual(crossWorkspaceEdit.editPaths, [sibling, 'deleted.md', moved]);
    assert.deepEqual(crossWorkspaceSummary.body.items.at(-1).review, { files:3, partial:false, added:2, removed:3 });
    const crossWorkspaceReview = await h.call(timeline(inside)+'&reviewTurn=turn-2');
    assert.deepEqual(crossWorkspaceReview.body.review.changes.map(c => c.path), [sibling, 'deleted.md', 'settings.swift']);
    assert.equal(crossWorkspaceReview.body.review.changes[0].patch, patch.unified_diff);
    assert.equal(crossWorkspaceReview.body.review.changes[2].movedTo, moved);
    assert.equal((await h.call(timeline(outside)+'&reviewTurn=turn-2')).status,404);
  } finally { h.close(); }
});

test('shared Claude history and continuation use the registered workspace and original session', async () => {
  const h = await serve();
  try {
    const inside = randomUUID();
    const outside = randomUUID();
    writeClaudeSession(h.home, inside, h.project);
    writeClaudeSession(h.home, outside, h.home);
    assert.equal((await h.call('/local/v1/engines')).body.items[0].capabilities.sharedSessions, true);
    const query = 'engine=claude&projectId=workspace';
    const history = await h.call('/local/v1/history?' + query);
    assert.deepEqual(history.body.items.map(item => item.id), [inside]);
    const delta = await h.call(`/local/v1/history/sessions/${inside}?${query}&after=1`);
    assert.deepEqual(delta.body.items.map(item => item.text), ['original assistant turn']);
    assert.equal((await h.call(`/local/v1/history/sessions/${outside}?${query}`)).status, 404);
    assert.equal((await h.launch('out of scope', { sharedSession: true, adoptSessionId: outside })).status, 404);
    h.setConf({ sessionId: inside });
    const continuation = await h.launch('continue on phone', { sharedSession: true, adoptSessionId: inside });
    assert.equal(continuation.status, 200, continuation.text);
    await h.terminal(continuation.body.taskId);
    const facts = await h.facts(continuation.body.taskId);
    assert.equal(facts.nativeSessionId, inside);
    assert.equal(facts.state, 'SUCCEEDED');
    assert.equal(facts.sharedSession, true);
    const args = h.argvLines()[0];
    assert.equal(args[args.indexOf('--resume') + 1], inside);
    const sharedAfter = await h.call('/local/v1/history?' + query);
    assert.equal(sharedAfter.body.items[0].source, 'cli');
    assert.equal(sharedAfter.body.items[0].originTaskId, undefined);
    assert.equal(sharedAfter.body.items[0].taskId, continuation.body.taskId);
    assert.ok((await h.call('/local/v1/history?engine=claude')).body.items.some(row => row.id === inside));

    const newID = randomUUID();
    h.setConf({ sessionId: newID });
    const handoff = await h.launch('handle a new conversation', { forkHandoff: true, adoptSessionId: inside });
    assert.equal(handoff.status, 200, handoff.text);
    await h.terminal(handoff.body.taskId);
    assert.equal((await h.facts(handoff.body.taskId)).nativeSessionId, newID);
    const handoffArgv = h.argvLines()[1];
    assert.equal(handoffArgv.includes('--resume'), false);
    assert.match(handoffArgv[handoffArgv.indexOf('-p') + 1], /original assistant turn/);
    writeClaudeSession(h.home, newID, h.project);
    const afterHandoff = await h.call('/local/v1/history?' + query);
    assert.equal(afterHandoff.body.items.find(row => row.id === inside).source, 'cli');
    assert.equal(afterHandoff.body.items.find(row => row.id === newID).source, 'phone');
    assert.deepEqual((await h.call('/local/v1/history?engine=claude')).body.items.map(row => row.id).filter(id => id !== outside), [inside]);
  } finally { h.close(); }
});

test('shared resumes use the recorded model unless the phone picked one', async () => {
  for (const engine of ['codex', 'claude', 'claude-desktop']) {
    const h = await serve({ CLI_BRIDGE_MODEL: 'bridge-default', CLI_BRIDGE_MODELS: '["explicit-model"]' }, null, engine);
    try {
      const id = randomUUID();
      h.setConf({ sessionId: id });
      if (engine === 'codex') {
        const dir = join(h.home, '.codex', 'sessions');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `rollout-${id}.jsonl`), [
          { type: 'session_meta', payload: { id, cwd: h.project } },
          { type: 'turn_context', payload: { model: 'original-model', effort: 'medium' } },
        ].map(row => JSON.stringify(row)).join('\n'));
      } else {
        const dir = join(h.home, '.claude', 'projects', 'fixture');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${id}.jsonl`), [
          { type: 'user', cwd: h.project, entrypoint: engine === 'claude-desktop' ? 'claude-desktop-3p' : 'cli',
            message: { content: 'Original conversation' } },
          { type: 'assistant', cwd: h.project, effort: 'medium', message: { model: 'original-model', content: 'Original reply' } },
          { type: 'assistant', isSidechain: true, effort: 'high', message: { model: 'subagent-model', content: 'Other model' } },
        ].map(row => JSON.stringify(row)).join('\n'));
      }
      for (const [model, expected] of [[undefined, 'original-model'], ['explicit-model', 'explicit-model']]) {
        const r = await h.launch('continue the original', { sharedSession: true, adoptSessionId: id, model });
        assert.equal(r.status, 200, r.text);
        await h.terminal(r.body.taskId);
        const facts = await h.facts(r.body.taskId);
        assert.equal(facts.nativeSessionId, id);
        assert.equal(facts.configuredModel, expected);
        assert.equal(facts.actualModel, 'original-model');
        assert.equal(facts.actualEffort, 'medium');
        const argv = h.argvLines().at(-1);
        assert.equal(argv[argv.indexOf('--model') + 1], expected, engine);
      }
      const transcript = await h.call(`/local/v1/history/sessions/${id}?engine=${engine}&projectId=workspace`);
      assert.equal(transcript.body.actualModel, 'original-model');
      assert.equal(transcript.body.actualEffort, 'medium');
      if (engine === 'claude-desktop') {
        const catalog = await h.call('/local/v1/task-preflights', { projectId: 'workspace', engineId: engine });
        assert.ok(catalog.body.models.some(model => model.modelRef === 'sonnet'));
      }
    } finally { h.close(); }
  }
});

// §5 — plain CLI never had in-turn input: declare it, refuse the op, and
// never relaunch a steer as a new round.
test('§5 steer is declared false and rejected at engine, task and route level', async () => {
  const h = await serve();
  try {
    const engines = await h.call('/local/v1/engines');
    assert.equal(engines.body.items[0].capabilities.steer, false);
    const hold = join(h.state, 'hold');
    writeFileSync(hold, 'x');
    h.setConf({ hold });
    const r = await h.launch('first task');
    assert.equal(r.status, 200, r.text);
    const id = r.body.taskId;
    await wait(async () => (await h.facts(id)).state === 'RUNNING');
    assert.equal((await h.facts(id)).capabilities.steer, false);
    const steer1 = await h.call(`/local/v1/tasks/${id}/messages`,
      { requestKey: 'rk-s1', kind: 'NATIVE_STEER', content: 'steer now' });
    assert.equal(steer1.status, 409);
    assert.equal(steer1.body.code, 'NATIVE_ACTION_UNSUPPORTED');
    rmSync(hold);
    await h.terminal(id);
    assert.equal((await h.facts(id)).capabilities.steer, false);
    const steer2 = await h.call(`/local/v1/tasks/${id}/messages`,
      { requestKey: 'rk-s2', kind: 'NATIVE_STEER', content: 'steer again' });
    assert.equal(steer2.status, 409);
    assert.equal(steer2.body.code, 'NATIVE_ACTION_UNSUPPORTED');
    // Neither steer attempt spawned a turn — only the launch ran.
    assert.equal(h.argvLines().length, 1);
  } finally { h.close(); }
});

// §6a — default config: silence produces a STALL_WATCH signal, not a kill.
test('§6 silence is observed, never auto-killed by default', async () => {
  const h = await serve({ CLI_BRIDGE_QUIET_MS: '200' });
  const hold = join(h.state, 'hold');
  writeFileSync(hold, 'x');
  try {
    h.setConf({ hold });
    const r = await h.launch('quiet long task');
    assert.equal(r.status, 200, r.text);
    const id = r.body.taskId;
    await h.waitEvent(id, 'STALL_WATCH');
    assert.equal((await h.facts(id)).state, 'RUNNING');
    rmSync(hold);
    await h.terminal(id);
    assert.equal((await h.facts(id)).state, 'SUCCEEDED');
  } finally { rmSync(hold, { force: true }); h.close(); }
});

// §6b — an explicitly configured deadline still kills; the next round starts
// clean (old code: t.stalled persisted and failed round two too).
test('§6 configured deadline kills, and the next round is not polluted', async () => {
  const h = await serve({ CLI_BRIDGE_STALL_MS: '200' });
  const hold = join(h.state, 'hold');
  writeFileSync(hold, 'x');
  try {
    h.setConf({ hold });
    const r = await h.launch('doomed quiet task');
    const id = r.body.taskId;
    await h.terminal(id);
    let facts = await h.facts(id);
    assert.equal(facts.state, 'FAILED');
    assert.equal(facts.reasonCode, 'ENGINE_STALLED');
    // Round two, quick fixture: must succeed on its own merits.
    h.setConf({});
    const f = await h.call(`/local/v1/tasks/${id}/messages`,
      { requestKey: 'rk-f2', kind: 'NATIVE_FOLLOW_UP', content: 'round two', ...pins(facts) });
    assert.equal(f.status, 200, f.text);
    // The old failure must not ride into the new round's facts either —
    // reasonCode resets at dispatch, not only at the next close.
    assert.equal((await h.facts(id)).reasonCode, '');
    await h.terminal(id);
    facts = await h.facts(id);
    assert.equal(facts.state, 'SUCCEEDED');
    assert.equal(facts.reasonCode, '');
  } finally { rmSync(hold, { force: true }); h.close(); }
});

// §2 — resume must wait until the dying turn is confirmed gone; a late old
// close must not clobber the new round.
test('§2 resume during wind-down is refused; after close it runs cleanly', async () => {
  const h = await serve();
  const hold = join(h.state, 'hold');
  writeFileSync(hold, 'x');
  try {
    h.setConf({ hold, pipeHoldMs: 1500 });
    const r = await h.launch('pausable task');
    const id = r.body.taskId;
    // RUNNING is set on spawn. The init event proves the CLI fixture has
    // already started its pipe holder before the test requests PAUSE.
    await wait(async () => Boolean((await h.facts(id)).nativeSessionId));
    const p = await h.call(`/local/v1/tasks/${id}/commands`, { requestKey: 'rk-p1', intent: 'PAUSE' });
    assert.equal(p.status, 200, p.text);
    const update = { operationId: 'prepare-update' };
    assert.equal((await h.call('/local/v1/update-reservation', update)).body.state, 'busy');
    // SIGTERM killed the fixture, but a survivor holds its pipes ~1.5s —
    // the old turn has not closed, so RESUME cannot start the next round.
    const early = await h.call(`/local/v1/tasks/${id}/commands`, { requestKey: 'rk-r1', intent: 'RESUME' });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, 'NATIVE_ACTION_UNSUPPORTED');
    assert.equal((await h.facts(id)).state, 'PAUSED');
    rmSync(hold);
    await h.quiescent(id);
    h.setConf({});
    const reserved = (await h.call('/local/v1/update-reservation', update)).body;
    assert.equal(reserved.state, 'held');
    assert.equal(reserved.bootId, (await h.call('/local/v1/identity')).body.bootId);
    assert.equal((await h.launch('blocked while reserved')).body.code, 'UPDATE_RESERVED');
    assert.equal((await h.call('/local/v1/update-reservation/release', { operationId: 'other' })).status, 409);
    assert.equal((await h.call('/local/v1/update-reservation/release', update)).body.state, 'released');
    const ok = await h.call(`/local/v1/tasks/${id}/commands`, { requestKey: 'rk-r2', intent: 'RESUME' });
    assert.equal(ok.status, 200, ok.text);
    await h.terminal(id);
    assert.equal((await h.facts(id)).state, 'SUCCEEDED');
    rmSync(hold, { force: true });
  } finally { rmSync(hold, { force: true }); h.close(); }
});

// §3 — adopting a same-engine session executes the submitted instruction
// exactly once (native resume argv), and the user's typed text is what the
// transcript shows.
test('§3 same-engine adopt runs the instruction once through native resume', async () => {
  const h = await serve();
  try {
    const uuid = randomUUID();
    writeClaudeSession(h.home, uuid, h.project);
    h.setConf({ sessionId: 'sess-continued' });
    const r = await h.launch('carry on now', { adoptSessionId: uuid });
    assert.equal(r.status, 200, r.text);
    const id = r.body.taskId;
    await h.terminal(id);
    const facts = await h.facts(id);
    assert.equal(facts.state, 'SUCCEEDED');
    const argv = h.argvLines();
    assert.equal(argv.length, 1, 'instruction must dispatch exactly once');
    assert.ok(argv[0].includes('--resume') && argv[0].includes(uuid));
    const instruction = argv[0][argv[0].indexOf('-p') + 1];
    assert.match(instruction, /^carry on now/);
    const msgs = await h.call(`/local/v1/tasks/${id}/messages`);
    const users = msgs.body.items.filter((m) => m.role === 'user');
    assert.equal(users.at(-1).text, 'carry on now');
  } finally { h.close(); }
});

// §4 — a cross-engine adopt cannot fake the source id: the first real turn
// creates a fresh native session whose id then satisfies the pin contract.
test('§4 cross-engine adopt launches first round and gains a real native id', async () => {
  const h = await serve();
  try {
    const uuid = randomUUID();
    writeCodexSession(h.home, uuid);
    h.setConf({ sessionId: 'target-session-1' });
    const r = await h.launch('take over please', { adoptSessionId: uuid, adoptEngine: 'codex' });
    assert.equal(r.status, 200, r.text);
    const id = r.body.taskId;
    await h.terminal(id);
    const facts = await h.facts(id);
    assert.equal(facts.state, 'SUCCEEDED');
    assert.equal(facts.nativeSessionId, 'target-session-1');
    const argv = h.argvLines();
    assert.equal(argv.length, 1);
    assert.ok(!argv[0].includes('--resume'));
    const instruction = argv[0][argv[0].indexOf('-p') + 1];
    assert.match(instruction, /PRIOR-TRANSCRIPT/);
    assert.match(instruction, /codex original question/);
    assert.match(instruction, /take over please/);
    // Real id landed → the pin contract admits a follow-up turn.
    h.setConf({});
    const f = await h.call(`/local/v1/tasks/${id}/messages`,
      { requestKey: 'rk-fx', kind: 'NATIVE_FOLLOW_UP', content: 'next step', ...pins(facts) });
    assert.equal(f.status, 200, f.text);
    await h.terminal(id);
    assert.equal((await h.facts(id)).state, 'SUCCEEDED');
  } finally { h.close(); }
});

// An engine binary that vanishes after startup (mid-update uninstall) makes
// spawn fire 'error' — without a listener that event crashes the whole
// bridge. The round must land FAILED and the bridge must stay up.
test('a vanished engine binary fails the round, never the bridge', async () => {
  const exe = join(fixtureDir(join(tmpdir(), 'cb-vanish-')),
    process.platform === 'win32' ? 'fixture-node.exe' : 'fixture-node');
  copyFileSync(process.execPath, exe);
  const h = await serve({}, exe);
  try {
    rmSync(exe, { force: true });
    const r = await h.launch('doomed task');
    assert.equal(r.status, 200, r.text);
    await h.terminal(r.body.taskId);
    assert.equal((await h.facts(r.body.taskId)).state, 'FAILED');
    // The bridge itself survived the spawn error.
    assert.equal((await h.call('/local/v1/identity')).status, 200);
  } finally { h.close(); }
});

// §3 — RESUME on an adopted task that never earned a native session id must
// re-carry the takeover transcript, or the nudge runs context-free.
test('§3 resume re-injects the adoption pack when no native session exists', async () => {
  const h = await serve();
  const hold = join(h.state, 'hold');
  writeFileSync(hold, 'x');
  try {
    const uuid = randomUUID();
    writeCodexSession(h.home, uuid);
    // noSession — the engine reports no session_id, so the task never gains
    // a resumable native id and every spawn needs the transcript pack.
    h.setConf({ noSession: true, hold });
    const r = await h.launch('take over please', { adoptSessionId: uuid, adoptEngine: 'codex' });
    const id = r.body.taskId;
    await wait(async () => (await h.facts(id)).state === 'RUNNING');
    // RUNNING flips at dispatch — the fixture still needs ~100ms to boot and
    // write its argv log. PAUSE before that write races the kill and loses
    // the line, so wait for it deterministically.
    await wait(() => h.argvLines().length >= 1);
    const pause = await h.call(`/local/v1/tasks/${id}/commands`, { requestKey: 'rk-pp', intent: 'PAUSE' });
    assert.equal(pause.status, 200, pause.text);
    await h.quiescent(id);
    h.setConf({ noSession: true });
    const resume = await h.call(`/local/v1/tasks/${id}/commands`, { requestKey: 'rk-rr', intent: 'RESUME' });
    assert.equal(resume.status, 200, resume.text);
    await h.terminal(id);
    const argv = h.argvLines();
    assert.equal(argv.length, 2);
    const resumed = argv[1][argv[1].indexOf('-p') + 1];
    assert.match(resumed, /PRIOR-TRANSCRIPT/);
    assert.match(resumed, /Continue from where you were interrupted/);
  } finally { rmSync(hold, { force: true }); h.close(); }
});

// ACCESS_MODE rides /commands: it stores the posture on the task and the NEXT
// turn's spawn re-derives codex argv from it (sandbox_mode/approval_policy).
// Facts advertise the capability + effective mode; replays are idempotent.
test('ACCESS_MODE command stores the mode; next turn spawns with it', async () => {
  const h = await serve({}, null, 'codex');
  try {
    const r = await h.launch('mode change', { accessMode: 'phone' });
    assert.equal(r.status, 200, r.text);
    const id = r.body.taskId;
    await h.terminal(id);
    let facts = await h.facts(id);
    assert.equal(facts.accessMode, 'phone');
    assert.equal(facts.capabilities.access_mode, true);
    const first = h.argvLines()[0];
    assert.ok(first.includes('-s') && first.includes('workspace-write'), JSON.stringify(first));
    assert.ok(first.some((a) => a.includes('approval_policy="on-request"')), JSON.stringify(first));
    // invalid mode is refused before the ledger write
    const bad = await h.call(`/local/v1/tasks/${id}/commands`,
      { requestKey: 'rk-bad', intent: 'ACCESS_MODE', accessMode: 'yolo' });
    assert.equal(bad.status, 400);
    // valid switch lands in the control vocabulary the phone settles on
    const am = await h.call(`/local/v1/tasks/${id}/commands`,
      { requestKey: 'rk-am1', intent: 'ACCESS_MODE', accessMode: 'workspace' });
    assert.equal(am.status, 200, am.text);
    assert.equal(am.body.state, 'APPLIED');
    assert.equal(am.body.result.accessMode, 'workspace');
    // replay with the same key + payload returns the stored receipt
    const replay = await h.call(`/local/v1/tasks/${id}/commands`,
      { requestKey: 'rk-am1', intent: 'ACCESS_MODE', accessMode: 'workspace' });
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.body.requestKey, 'rk-am1');
    // same key, different payload → idempotency mismatch
    const mismatch = await h.call(`/local/v1/tasks/${id}/commands`,
      { requestKey: 'rk-am1', intent: 'ACCESS_MODE', accessMode: 'open' });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
    facts = await h.facts(id);
    assert.equal(facts.accessMode, 'workspace');
    // next turn: workspace sandbox, no on-request approval policy
    const f = await h.call(`/local/v1/tasks/${id}/messages`,
      { requestKey: 'rk-f1', kind: 'NATIVE_FOLLOW_UP', content: 'next turn', ...pins(facts) });
    assert.equal(f.status, 200, f.text);
    await wait(() => h.argvLines().length >= 2);
    await h.terminal(id);
    const second = h.argvLines()[1];
    assert.ok(second.includes('-s') && second.includes('workspace-write'), JSON.stringify(second));
    assert.ok(!second.some((a) => a.includes('approval_policy')), JSON.stringify(second));
    // widen again — the following turn runs sandbox-free
    const open = await h.call(`/local/v1/tasks/${id}/commands`,
      { requestKey: 'rk-am2', intent: 'ACCESS_MODE', accessMode: 'open' });
    assert.equal(open.status, 200, open.text);
    facts = await h.facts(id);
    assert.equal(facts.accessMode, 'open');
    const f2 = await h.call(`/local/v1/tasks/${id}/messages`,
      { requestKey: 'rk-f3', kind: 'NATIVE_FOLLOW_UP', content: 'third turn', ...pins(facts) });
    assert.equal(f2.status, 200, f2.text);
    await wait(() => h.argvLines().length >= 3);
    const third = h.argvLines()[2];
    assert.ok(third.includes('-s') && third.includes('danger-full-access'), JSON.stringify(third));
    await h.terminal(id);
  } finally { h.close(); }
});

for (const engine of ['claude', 'claude-desktop']) test(`${engine} tools wait for their own results after input closes`, async () => {
  const h = await serve({}, null, engine);
  try {
    const toolGate = join(h.home, 'return-results');
    h.setConf({ toolGate });
    const id = (await h.launch('test tool results')).body.taskId;
    const tools = async () => (await h.call(`/local/v1/tasks/${id}/messages`)).body.items.filter(m => m.role === 'tool');
    const running = await wait(async () => {
      const rows = await tools();
      return rows.length === 3 ? rows : null;
    });
    assert.deepEqual(running.map(m => m.toolUseId), ['first', 'second', 'missing']);
    for (const row of running) {
      assert.equal(row.toolStatus, 'RUNNING');
      assert.equal(row.status, 'IN_PROGRESS');
      assert.equal(row.textComplete, false);
    }
    writeFileSync(toolGate, 'ready');
    await h.quiescent(id);
    const closed = await tools();
    assert.deepEqual(closed.map(m => m.messageId), running.map(m => m.messageId));
    assert.deepEqual(closed.map(m => m.toolStatus), ['COMPLETED', 'FAILED', 'INTERRUPTED']);
    assert.deepEqual(closed.map(m => m.toolOutput), ['ok', 'not found', undefined]);
    closed.forEach((row, i) => {
      assert.equal(row.textComplete, true);
      assert.ok(Number(row.revision) > Number(running[i].revision));
    });
  } finally { h.close(); }
});

// Live tail — a spawned turn's stream_event deltas ride the transcript as a
// `live` item so long-poll clients see text grow between file writes.
for (const engine of ['claude', 'claude-desktop']) test(`${engine} transcript streams thinking and text before sealing separate blocks`, async () => {
  const h = await serve({}, null, engine);
  try {
    const sid = randomUUID();
    const sessionDir = join(h.home, '.claude', 'projects', 'p1');
    h.setConf({ sessionId: sid, cwd: h.project, sessionDir,
      thinkDeltas: ['Let me ', 'reason ', 'about ', 'this ', 'carefully ', 'first.'],
      deltas: ['Hello ', 'stream ', 'of ', 'tokens ', 'right ', 'now!'],
      streamTool: true, deltaMs: 160, reply: 'Hello stream of tokens right now!' });
    const r = await h.launch('go', { sharedSession: true });
    assert.equal(r.status, 200, r.text);
    const id = r.body.taskId;
    const path = `/local/v1/history/sessions/${sid}?engine=${engine}&projectId=workspace&limit=20`;
    // The tail appears as soon as the first delta lands — thinking blocks
    // stream first, so the opening tail is the thinking buffer.
    const first = await wait(async () => {
      const t = await h.call(`${path}&after=1&wait=5&liveSeq=0`);
      return t.body.items?.find(i => i.id === 'live');
    });
    assert.equal(first.kind, 'thinking');
    assert.equal(first.role, 'thinking');
    assert.equal(first.done, false);
    assert.ok(first.seq > 0);
    assert.ok(first.text.length > 0);
    // Echoing its seq makes the next poll hold until the tail actually grows.
    const grown = await wait(async () => {
      const t = await h.call(`${path}&after=1&wait=5&liveSeq=${first.seq}`);
      const tail = t.body.items?.find(i => i.id === 'live');
      return tail?.kind === 'thinking' && tail.seq > first.seq && tail.text.length > first.text.length ? tail : null;
    });
    const partial = await wait(async () => {
      const t = await h.call(`${path}&after=1&wait=5&liveSeq=${grown.seq}`);
      const tail = t.body.items?.find(i => i.id === 'live' && i.kind === 'live' && !i.done);
      return tail?.text && tail.text !== 'Hello stream of tokens right now!' ? tail : null;
    });
    assert.equal(partial.seq > grown.seq, true);
    await h.terminal(id);
    // Once the file carries the sealed row the tail dedupes away — the same
    // text now lives under its numeric id.
    const settled = await h.call(`${path}&after=1&liveSeq=${partial.seq}`);
    assert.deepEqual(settled.body.items.map(row => [row.kind, row.text]), [
      ['thinking', 'Let me reason about this carefully first.'],
      ['tool_use', 'Read sample.txt'],
      [undefined, 'Hello stream of tokens right now!'],
    ]);
    const publicMessages = await h.call(`/local/v1/tasks/${id}/messages`);
    assert.deepEqual(publicMessages.body.items.map(row => row.role), ['user', 'thinking', 'tool', 'assistant']);
  } finally { h.close(); }
});

// ---- session hook injection ---------------------------------------------------
// Bridge-spawned turns carry our hook in argv/env; the engine's global config
// is never written by the bridge (user files stay untouched). Stage the same
// layout install.py produces.
const stageHooks = (home, engine, { intent = true, global = false, globalCommand, channel } = {}) => {
  const gw = join(home, '.agent-gateway');
  mkdirSync(join(gw, 'hooks'), { recursive: true });
  writeFileSync(join(gw, 'hooks', 'agent_pre_tool.py'), '#!/usr/bin/env python3\n');
  const command = `python3 ${join(gw, 'hooks', 'agent_pre_tool.py')} ${engine}`;
  if (intent) {
    const events = { claude: ['PreToolUse'], 'claude-desktop': ['PreToolUse'],
      codex: ['PreToolUse', 'PermissionRequest'],
      'codex-desktop': ['PreToolUse', 'PermissionRequest'], gemini: ['BeforeTool'] };
    writeFileSync(join(gw, 'agent-hooks.json'), JSON.stringify({
      [engine]: { enabled: true, command, ...(channel ? { channel } : {}),
                  events: events[engine], timeout: engine === 'gemini' ? 360000 : 360 } }));
  }
  if (global) {
    const file = { claude: join(home, '.claude', 'settings.json'),
                   codex: join(home, '.codex', 'hooks.json'),
                   gemini: join(home, '.gemini', 'settings.json') }[engine];
    mkdirSync(dirname(file), { recursive: true });
    // Dedup keys on the exact registered command — a differently-shaped
    // entry must not suppress injection.
    writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [
      { matcher: '*', hooks: [{ type: 'command', command: globalCommand ?? command, timeout: 360 }] }] } }));
  }
};

test('claude session injection: --settings payload, zero user-config writes', async () => {
  const h = await serve();
  try {
    stageHooks(h.home, 'claude');
    const r = await h.launch('hooked turn');
    assert.equal(r.status, 200, r.text);
    await h.terminal(r.body.taskId);
    const argv = h.argvLines()[0];
    const si = argv.indexOf('--settings');
    assert.ok(si > 0, 'argv carries --settings');
    const payload = JSON.parse(readFileSync(argv[si + 1], 'utf8'));
    assert.equal(payload.hooks.PreToolUse[0].hooks[0].command.includes('agent_pre_tool.py'), true);
    assert.ok(argv[si + 1].startsWith(join(h.home, '.agent-gateway')), 'payload lives under our dir');
    assert.ok(!existsSync(join(h.home, '.claude', 'settings.json')), 'no global settings written');
  } finally { h.close(); }
});

test('claude dedupe: a legacy global entry suppresses injection', async () => {
  const h = await serve();
  try {
    stageHooks(h.home, 'claude', { global: true });
    const r = await h.launch('inherited turn');
    assert.equal(r.status, 200, r.text);
    await h.terminal(r.body.taskId);
    const argv = h.argvLines()[0];
    assert.ok(!argv.includes('--settings'), 'session inherits the global entry — no --settings');
    // The global file must be byte-identical: the bridge never rewrites it.
    assert.match(readFileSync(join(h.home, '.claude', 'settings.json'), 'utf8'),
      /agent_pre_tool\.py/);
  } finally { h.close(); }
});

test('claude broken global: a dead-command entry does not suppress injection', async () => {
  const h = await serve();
  try {
    stageHooks(h.home, 'claude', { global: true, globalCommand: 'python3 /dead/agent_pre_tool.py claude' });
    const r = await h.launch('inherited turn');
    assert.equal(r.status, 200, r.text);
    await h.terminal(r.body.taskId);
    const argv = h.argvLines()[0];
    assert.ok(argv.includes('--settings'), 'dead global entry cannot veto the phone channel');
  } finally { h.close(); }
});

test('claude no intent, no injection', async () => {
  const h = await serve();
  try {
    stageHooks(h.home, 'claude', { intent: false });
    const r = await h.launch('plain turn');
    assert.equal(r.status, 200, r.text);
    await h.terminal(r.body.taskId);
    assert.ok(!h.argvLines()[0].includes('--settings'));
  } finally { h.close(); }
});

test('codex session injection: inline TOML hooks, zero user-config writes', async () => {
  const h = await serve({}, null, 'codex');
  try {
    stageHooks(h.home, 'codex');
    const r = await h.launch('hooked turn');
    assert.equal(r.status, 200, r.text);
    await wait(() => h.argvLines().length >= 1);
    const argv = h.argvLines()[0];
    const conf = argv.filter((a, i) => argv[i - 1] === '-c');
    assert.ok(conf.includes('features={hooks=true}'), 'hooks feature pinned on');
    const hooksArg = conf.find((a) => a.startsWith('hooks={'));
    assert.ok(hooksArg, 'inline hooks TOML present');
    assert.match(hooksArg, /PreToolUse=\[\{matcher="\*"/);
    assert.match(hooksArg, /PermissionRequest=\[\{matcher="\*"/);
    assert.match(hooksArg, /agent_pre_tool\.py/);
    assert.ok(argv.includes('--dangerously-bypass-hook-trust'));
    assert.ok(!existsSync(join(h.home, '.codex', 'hooks.json')), 'no global hooks.json written');
  } finally { h.close(); }
});

test('codex always injects: a global entry neither suppresses nor doubles', async () => {
  const h = await serve({}, null, 'codex');
  try {
    stageHooks(h.home, 'codex', { global: true });
    const r = await h.launch('injected anyway');
    assert.equal(r.status, 200, r.text);
    await wait(() => h.argvLines().length >= 1);
    // -c hooks= replaces the process's hook table, so the injected entry is
    // the ONLY hook codex sees — a global entry (alive or dead) cannot
    // double-fire or veto the phone channel.
    const conf = h.argvLines()[0].filter((a, i, arr) => arr[i - 1] === '-c');
    assert.ok(conf.some((a) => a.startsWith('hooks={')), 'injected even with global present');
    assert.ok(!conf.some((a) => a.startsWith('hooks={') && a.includes('hooks.json')),
      'injection never references the global file');
  } finally { h.close(); }
});

// The managed default rides the protocol lane: the vendor permission surface
// forwards every prompt — the native AskUserQuestion card included — to
// mcp__files__permission_prompt on our files MCP. Nothing is banned, no skip
// flag ships, and the note names the card tools without a false "disabled".
test('claude protocol lane: permission prompt tool, AskUserQuestion not banned', async () => {
  const h = await serve();
  try {
    const r = await h.launch('ask me something');
    assert.equal(r.status, 200, r.text);
    await wait(() => h.argvLines().length >= 1);
    const argv = h.argvLines()[0];
    assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1],
      'mcp__files__permission_prompt');
    assert.ok(!argv.includes('--disallowedTools'), 'protocol lane bans nothing');
    assert.ok(!argv.includes('--dangerously-skip-permissions'),
      'the permission layer must stay live');
    const instruction = argv[argv.indexOf('-p') + 1];
    assert.match(instruction, /mcp__files__ask_user/);
    assert.doesNotMatch(instruction, /it is disabled/);
  } finally { h.close(); }
});

// Off the protocol lane (intent channel='off' here; same argv when the files
// MCP is absent) headless -p can't answer the vendor card: AskUserQuestion
// fires into a void and the model never reaches mcp__files__ask_user (rollout
// evidence: 10-18 native calls, zero MCP calls). Deny it outright and say so.
for (const setting of [undefined, 'on', 'off']) {
  test('claude off lane requires explicit approval bypass: ' + (setting ?? 'unset'), async () => {
    const h = await serve({}, null, 'claude', null, setting ? ['--skip-permissions', setting] : []);
    try {
      stageHooks(h.home, 'claude', { channel: 'off' });
      assert.equal((await h.call('/local/v1/identity')).body.skipPermissions, setting === 'on');
      assert.equal((await h.launch('check approval mode')).status, 200);
      await wait(() => h.argvLines().length > 0);
      assert.equal(h.argvLines()[0].includes('--dangerously-skip-permissions'), setting === 'on');
    } finally { h.close(); }
  });
}

test('claude off lane: spawn denies AskUserQuestion and points at the phone card tool', async () => {
  const h = await serve();
  try {
    stageHooks(h.home, 'claude', { channel: 'off' });
    const r = await h.launch('ask me something');
    assert.equal(r.status, 200, r.text);
    await wait(() => h.argvLines().length >= 1);
    const argv = h.argvLines()[0];
    assert.equal(argv[argv.indexOf('--disallowedTools') + 1], 'AskUserQuestion');
    assert.ok(!argv.includes('--permission-prompt-tool'));
    const instruction = argv[argv.indexOf('-p') + 1];
    assert.match(instruction, /mcp__files__ask_user/);
    assert.match(instruction, /Do NOT call AskUserQuestion/);
  } finally { h.close(); }
});

// codex exec has no vendor prompt surface, so a protocol intent cannot card
// anyone — the spawn must degrade to workspace confinement (no on-request
// policy, no injected hook) rather than run on-request into a void.
test('codex protocol intent degrades to workspace confinement', async () => {
  const h = await serve({}, null, 'codex');
  try {
    stageHooks(h.home, 'codex', { channel: 'protocol' });
    const r = await h.launch('unanswerable turn');
    assert.equal(r.status, 200, r.text);
    await wait(() => h.argvLines().length >= 1);
    const argv = h.argvLines()[0];
    assert.ok(argv.includes('workspace-write'), 'workspace confinement, not open');
    const conf = argv.filter((a, i) => argv[i - 1] === '-c');
    assert.ok(!conf.some((a) => a.includes('approval_policy')),
      'no on-request with nobody answering');
    assert.ok(!conf.some((a) => a.startsWith('hooks={')),
      'protocol intent stages no hook command');
  } finally { h.close(); }
});

// The desktop adapter carries its own hookIntent/takenOver — it must honor
// the same channel lanes the host does: 'off' silences managed approval and
// 'protocol' cannot card anyone on app-server (no vendor prompt surface), so
// both degrade to workspace confinement instead of on-request into a void.
test('codex-desktop honors off and protocol lanes, hook lane unchanged', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const cfgAt = (argv) =>
      JSON.parse(argv[argv.indexOf('--config-json') + 1]);

    stageHooks(h.home, 'codex-desktop', { channel: 'off' });
    const off = await h.launch('silenced turn');
    assert.equal(off.status, 200, off.text);
    await wait(() => h.argvLines().length >= 1);
    let argv = h.argvLines()[0];
    assert.ok(argv.includes('workspace-write'), 'off: workspace confinement');
    assert.ok(!argv.includes('--approval'), 'off: no on-request to answer');
    assert.equal(cfgAt(argv).hooks, undefined, 'off stages no hook config');

    stageHooks(h.home, 'codex-desktop', { channel: 'protocol' });
    const proto = await h.launch('protocol turn');
    assert.equal(proto.status, 200, proto.text);
    await wait(() => h.argvLines().length >= 2);
    argv = h.argvLines()[1];
    assert.ok(argv.includes('workspace-write'), 'protocol degrades to workspace');
    assert.ok(!argv.includes('--approval'), 'protocol: no on-request to answer');
    assert.equal(cfgAt(argv).hooks, undefined, 'protocol stages no hook config');

    stageHooks(h.home, 'codex-desktop');
    const hooked = await h.launch('hooked turn');
    assert.equal(hooked.status, 200, hooked.text);
    await wait(() => h.argvLines().length >= 3);
    argv = h.argvLines()[2];
    assert.equal(argv[argv.indexOf('--approval') + 1], 'on-request',
      'hook lane rides on-request to the phone');
    const hooks = cfgAt(argv).hooks;
    assert.ok(hooks?.PreToolUse?.length, 'hook lane injects hook config');
    assert.match(hooks.PreToolUse[0].hooks[0].command, /agent_pre_tool\.py/);
  } finally { h.close(); }
});

test('codex-desktop bound session does not imply message delivery on writer conflict', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    h.setConf({ desktopLocked: true });
    const run = await h.launch('reject model switch');
    assert.equal(run.status, 200, run.text);
    await h.terminal(run.body.taskId);
    const facts = await h.facts(run.body.taskId);
    assert.ok(facts.nativeSessionId);
    assert.equal(facts.state, 'FAILED');
    assert.equal(facts.desktopDelivery, 'REJECTED');
    assert.equal(facts.reasonCode, 'CODEX_MODEL_WRITER_BUSY');
  } finally { h.close(); }
});

test('codex-desktop phone re-adoption binds files to the new task only', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const id = randomUUID(), dir = join(h.home, '.codex', 'sessions');
    h.setConf({ sessionId: id });
    const first = await h.launch('initial turn');
    await h.terminal(first.body.taskId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `rollout-${id}.jsonl`), [
      { type: 'session_meta', payload: { id, cwd: h.project, originator: 'agent-link' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'initial turn' }] } },
    ].map(row => JSON.stringify(row)).join('\n'));
    const next = await h.launch('continue', { sharedSession: true, adoptSessionId: id });
    assert.equal(next.status, 200, next.text);
    assert.notEqual(next.body.taskId, first.body.taskId);
    await h.terminal(next.body.taskId);
    const page = await h.call('/local/v1/history?engine=codex-desktop&projectId=workspace');
    const session = page.body.items.find(row => row.id === id);
    assert.equal(session.originTaskId, first.body.taskId);
    assert.equal(session.taskId, next.body.taskId);
    const argv = h.argvLines().at(-1);
    assert.equal(argv[argv.indexOf('--session') + 1], id);
    assert.equal(JSON.parse(argv[argv.indexOf('--config-json') + 1]).mcp_servers.files.env.PAC_TASK_ID, next.body.taskId);
    assert.doesNotMatch(argv[argv.indexOf('--prompt') + 1], /Phone tools/);
  } finally { h.close(); }
});

test('codex-desktop releases a completed turn when a descendant holds the adapter pipes', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const exitGate = join(h.state, 'exit-gate');
    writeFileSync(exitGate, 'hold');
    h.setConf({ desktopReply: 'finished', pipeHoldMs: 5000, exitGate });
    const run = await h.launch('complete with inherited pipes');
    assert.equal(run.status, 200, run.text);
    const id = run.body.taskId;
    await wait(async () => (await h.facts(id)).output === 'finished');
    assert.equal((await h.facts(id)).quiescent, false);
    assert.equal((await h.call('/local/v1/update-reservation', { operationId: 'still-running' })).body.state, 'busy');
    rmSync(exitGate);
    await wait(async () => (await h.facts(id)).quiescent, 60, 25);
    const facts = await h.facts(id);
    assert.equal(facts.state, 'SUCCEEDED');
    const update = { operationId: 'desktop-update' };
    assert.equal((await h.call('/local/v1/update-reservation', update)).body.state, 'held');
    assert.equal((await h.call('/local/v1/update-reservation/release', update)).body.state, 'released');
    h.setConf({ desktopReply: 'next', sessionId: facts.nativeSessionId });
    const next = await h.call(`/local/v1/tasks/${id}/messages`, {
      requestKey: 'next-turn', kind: 'NATIVE_FOLLOW_UP', content: 'another turn', ...pins(facts),
    });
    assert.equal(next.status, 200, next.text);
    await h.quiescent(id);
    assert.equal((await h.facts(id)).output, 'next');
  } finally { h.close(); }
});


test('codex-desktop follow-up keeps its execution unknown when only queued', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const run = await h.launch('initial turn');
    assert.equal(run.status, 200, run.text);
    const id = run.body.taskId;
    await h.terminal(id);
    const facts = await h.facts(id);
    const requestKey = 'desktop-queued-follow-up';
    h.setConf({ queued: true, sessionId: facts.nativeSessionId });
    const queued = await h.call(`/local/v1/tasks/${id}/messages`, {
      requestKey, kind: 'NATIVE_FOLLOW_UP', content: 'queued turn', ...pins(facts),
    });
    assert.equal(queued.status, 200, queued.text);
    await h.terminal(id);
    const lookup = await h.call(`/local/v1/tasks/${id}/interaction-requests/${requestKey}`);
    assert.equal(lookup.status, 200, lookup.text);
    assert.equal(lookup.body.result.executionState, 'UNKNOWN');
    assert.equal(lookup.body.result.reasonCode, 'NATIVE_TURN_UNCONFIRMED');
    assert.equal((await h.facts(id)).state, 'FAILED');
  } finally { h.close(); }
});

test('codex-desktop side questions return the actual answer, never a queue acknowledgement', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const run = await h.launch('initial turn');
    const id = run.body.taskId;
    await h.terminal(id);
    const path = '/local/v1/tasks/' + id + '/questions';
    for (const conf of [{ desktopReply: 'only this answer' }, { queued: true }]) {
      h.setConf(conf);
      const receipt = await h.call(path, { requestKey: randomUUID(), question: 'What changed?' });
      assert.equal(receipt.status, 200, receipt.text);
      const result = await wait(async () => {
        const q = (await h.call(path)).body.items.find(item => item.questionId === receipt.body.result.questionId);
        return q && TERMINAL.has(q.state) && q;
      });
      if (conf.queued) {
        assert.equal(result.state, 'FAILED');
        assert.equal(result.failureCode, 'NO_ANSWER');
      } else {
        assert.equal(result.state, 'SUCCEEDED');
        assert.equal(result.answer, conf.desktopReply);
      }
    }
  } finally { h.close(); }
});

test('codex-desktop follow-up receipt returns the streamed answer for its round', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const run = await h.launch('initial turn');
    assert.equal(run.status, 200, run.text);
    const id = run.body.taskId;
    await h.terminal(id);
    const facts = await h.facts(id);
    const requestKey = 'desktop-completed-follow-up';
    h.setConf({ desktopReply: 'B finished the check', sessionId: facts.nativeSessionId });
    const sent = await h.call(`/local/v1/tasks/${id}/messages`, {
      requestKey, kind: 'NATIVE_FOLLOW_UP', content: 'check the result', ...pins(facts),
    });
    assert.equal(sent.status, 200, sent.text);
    await h.terminal(id);
    const lookup = await h.call(`/local/v1/tasks/${id}/interaction-requests/${requestKey}`);
    assert.equal(lookup.status, 200, lookup.text);
    assert.equal(lookup.body.result.executionState, 'SUCCEEDED');
    assert.equal(lookup.body.result.summary, 'B finished the check');
  } finally { h.close(); }
});

// The desktop adapter spawns the same headless -p, so it shares the claude
// managed lanes: protocol is the default (vendor prompt tool on the files
// MCP, nothing banned, note stays honest), 'off' silences into the deny
// posture, and 'hook' injects --settings while keeping the deny posture.
test('claude-desktop rides the managed claude lanes', async () => {
  const h = await serve({}, null, 'claude-desktop');
  try {
    const proto = await h.launch('ask me something');
    assert.equal(proto.status, 200, proto.text);
    await wait(() => h.argvLines().length >= 1);
    let argv = h.argvLines()[0];
    assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1],
      'mcp__files__permission_prompt');
    assert.ok(!argv.includes('--disallowedTools'), 'protocol lane bans nothing');
    assert.doesNotMatch(argv[argv.indexOf('-p') + 1], /it is disabled/);

    stageHooks(h.home, 'claude-desktop', { channel: 'off' });
    const off = await h.launch('silenced turn');
    assert.equal(off.status, 200, off.text);
    await wait(() => h.argvLines().length >= 2);
    argv = h.argvLines()[1];
    assert.equal(argv[argv.indexOf('--disallowedTools') + 1], 'AskUserQuestion');
    assert.ok(!argv.includes('--permission-prompt-tool'));
    assert.ok(!argv.includes('--settings'), 'off stages no hook config');
    assert.match(argv[argv.indexOf('-p') + 1], /Do NOT call AskUserQuestion/);

    stageHooks(h.home, 'claude-desktop');
    const hooked = await h.launch('hooked turn');
    assert.equal(hooked.status, 200, hooked.text);
    await wait(() => h.argvLines().length >= 3);
    argv = h.argvLines()[2];
    assert.ok(argv.includes('--settings'), 'hook lane injects the payload file');
    assert.equal(argv[argv.indexOf('--disallowedTools') + 1], 'AskUserQuestion');
  } finally { h.close(); }
});

test('worker-spawned Claude turns defer the globally installed approval hook', async () => {
  for (const engine of ['claude', 'claude-desktop']) {
    const h = await serve({}, null, engine);
    try {
      const turnEnvLog = join(h.state, 'turn-env.log');
      h.setConf({ turnEnvLog });
      const first = await h.launch('default posture turn');
      assert.equal(first.status, 200, first.text);
      await wait(() => h.argvLines().length >= 1);
      const second = await h.launch('picked phone posture', { accessMode: 'phone' });
      assert.equal(second.status, 200, second.text);
      await wait(() => h.argvLines().length >= 2);
      const envs = readFileSync(turnEnvLog, 'utf8').trim().split('\n').map(JSON.parse);
      // No explicit pick: still protocol lane (worker owns the card), so a
      // global Link hook must stand down instead of posting a second card.
      assert.deepEqual(envs[0], { task: '1', accessMode: null, nativePrompt: '1' });
      assert.deepEqual(envs[1], { task: '1', accessMode: 'phone', nativePrompt: '1' });
      assert.equal(h.argvLines()[0][h.argvLines()[0].indexOf('--permission-prompt-tool') + 1],
        'mcp__files__permission_prompt');
      assert.equal(h.argvLines()[1][h.argvLines()[1].indexOf('--permission-prompt-tool') + 1],
        'mcp__files__permission_prompt');
    } finally { h.close(); }
  }
});

test('a missing Claude prompt runtime never grants unrestricted permissions', async () => {
  for (const engine of ['claude', 'claude-desktop']) {
    const h = await serve({}, null, engine);
    try {
      const turn = await h.launch('no tools', { accessMode: 'phone', phoneTools: false });
      assert.equal(turn.status, 200, turn.text);
      const argv = await wait(() => h.argvLines()[0]);
      assert.ok(!argv.includes('--permission-prompt-tool'));
      assert.ok(!argv.includes('--dangerously-skip-permissions'));
    } finally { h.close(); }
  }
});

test('Claude Desktop follows the shared claude hook record', async () => {
  const h = await serve({ AGENT_LINK_NATIVE_PROMPT: '1' }, null, 'claude-desktop');
  try {
    const turnEnvLog = join(h.state, 'turn-env.log');
    h.setConf({ turnEnvLog });
    // Link records one global Claude hook under `claude`; the desktop engine
    // spawns the same CLI and must resolve that record instead of missing it.
    stageHooks(h.home, 'claude');
    const hooked = await h.launch('shared hook record');
    assert.equal(hooked.status, 200, hooked.text);
    await wait(() => h.argvLines().length >= 1);
    assert.ok(h.argvLines()[0].includes('--settings'), 'resolved hook record injects the payload');
    assert.ok(!h.argvLines()[0].includes('--permission-prompt-tool'));
    stageHooks(h.home, 'claude', { channel: 'protocol' });
    const proto = await h.launch('protocol record');
    assert.equal(proto.status, 200, proto.text);
    await wait(() => h.argvLines().length >= 2);
    assert.equal(h.argvLines()[1][h.argvLines()[1].indexOf('--permission-prompt-tool') + 1],
      'mcp__files__permission_prompt');
    const envs = readFileSync(turnEnvLog, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(envs[0].nativePrompt, null, 'hook lane leaves the global hook in charge');
    assert.equal(envs[1].nativePrompt, '1', 'protocol lane defers the global hook');
  } finally { h.close(); }
});

test('packaged worker ignores another Link install hook record', async () => {
  const home = fixtureDir(join(tmpdir(), 'cb-beta-home-'));
  const root = fixtureDir(join(tmpdir(), 'cb-beta-app-'));
  const beta = join(realpathSync(root), 'xagt link Beta.app');
  const windows = process.platform === 'win32';
  const adapters = windows ? join(root, 'Link Beta', 'components', 'cli-bridge', 'adapters')
    : join(beta, 'Contents', 'Resources', 'adapters');
  mkdirSync(adapters, { recursive: true });
  copyFileSync(join(ROOT, '..', 'adapters', 'hook-command.mjs'), join(adapters, 'hook-command.mjs'));
  const mod = await import(pathToFileURL(join(adapters, 'hook-command.mjs')).href);
  const hook = name => [join(root, name, 'runtime', 'gateway-node.exe'),
    join(home, '.agent-gateway', 'hooks', 'agent_pre_tool.mjs'), 'claude'].map(s => '"' + s + '"').join(' ');
  const prod = windows ? hook('Link') : "'/Applications/xagt link.app/Contents/Resources/node' " +
    "'/Users/wuzf/.agent-gateway/hooks/agent_pre_tool.mjs' 'claude'";
  const own = windows ? hook('Link Beta') : `'${join(beta, 'Contents', 'Resources', 'node')}' ` +
    "'/Users/wuzf/.agent-gateway/hooks/agent_pre_tool.mjs' 'claude'";
  assert.equal(mod.hookRecordOwned({ command: prod }), false);
  assert.equal(mod.hookRecordOwned({ command: own }), true);
  assert.equal(mod.settingsHaveOwnHook(JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: prod }] }] } })), false);
  assert.equal(mod.settingsHaveOwnHook(JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: own }] }] } })), true);
  const mixed = JSON.stringify({ other: windows ? own : beta, hooks: { PreToolUse: [{ hooks: [{ command: prod }] }] } });
  assert.equal(mod.settingsHaveOwnHook(mixed), false);
  assert.equal(mod.settingsHaveOwnHook(JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: own }] }] } }), prod), false);
  assert.equal(mod.settingsHaveOwnHook(own), false);
  const gw = join(home, '.agent-gateway');
  mkdirSync(gw, { recursive: true });
  writeFileSync(join(gw, 'agent-hooks.json'), JSON.stringify({
    claude: { enabled: true, channel: 'hook', command: prod } }));
  const homeKey = windows ? 'USERPROFILE' : 'HOME';
  const previous = process.env[homeKey];
  process.env[homeKey] = home;
  try {
    assert.equal(mod.hookIntent('claude'), null);
    assert.equal(mod.hookIntent('claude-desktop'), null);
    writeFileSync(join(gw, 'agent-hooks.json'), JSON.stringify({
      'claude-desktop': { enabled: true, channel: 'hook', command: prod },
      claude: { enabled: true, channel: 'hook', command: own } }));
    assert.equal(mod.hookIntent('claude-desktop')?.command, own);
    assert.equal(mod.hookIntent('claude-desktop')?.channel, 'hook');
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.json'), mixed);
    for (const engine of ['claude', 'claude-desktop']) {
      assert.equal(mod.hookIntent(engine)?.channel, 'protocol');
    }
  } finally {
    if (previous === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previous;
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude Desktop phone sessions apply the picked mode to native permission prompts', async () => {
  // Advance only the test bridge's clock after it has posted the last card.
  // The MCP process must observe EXPIRED through the real input-request API.
  const clock = `
    import { existsSync } from 'node:fs';
    const now = Date.now;
    Date.now = () => now() + (existsSync(process.env.HOME + '/expire-card') ? 300000 : 0);
  `;
  const h = await serve({ NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(clock).toString('base64') },
    null, 'claude-desktop');
  const hold = join(h.state, 'hold');
  writeFileSync(hold, '');
  h.setConf({ hold });
  try {
    for (const accessMode of ['open', 'workspace', 'phone']) {
      const index = h.argvLines().length;
      const launch = await h.launch('Check the picked mode', { accessMode });
      assert.equal(launch.status, 200, launch.text);
      const id = launch.body.taskId;
      const argv = await wait(() => h.argvLines()[index]);
      const config = JSON.parse(readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.files;
      assert.equal(config.env.PAC_ACCESS_MODE, accessMode);
      assert.ok(config.env.PAC_WORKSPACE_ROOT);
      const proc = spawnFixture(config.command, [realpathSync(config.args[0])], { env: {
        ...process.env, HOME: process.platform === 'win32' ? undefined : h.home, USERPROFILE: h.home, ...config.env },
        stdio: ['pipe', 'pipe', 'inherit'] });
      const responses = [];
      const lines = createInterface({ input: proc.stdout });
      lines.on('line', line => responses.push(JSON.parse(line)));
      const send = (tool_name, input) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0',
        id: responses.length + 1, method: 'tools/call', params: { name: 'permission_prompt', arguments: { tool_name, input } } }) + '\n');
      const read = async index => {
        const result = (await wait(() => responses[index])).result;
        assert.equal(result.isError, undefined);
        return JSON.parse(result.content[0].text);
      };
      const route = `/local/v1/tasks/${id}/input-requests`;
      const pending = () => wait(async () => (await h.call(route)).body.items.find(row => row.state === 'PENDING'));
      const answer = async (row, decision) => {
        assert.equal((await h.call(`${route}/${row.inputRequestId}/responses`, { response: { decision } })).status, 200);
      };
      try {
        send('Bash', { command: 'pwd' });
        if (accessMode === 'phone') {
          const card = await pending();
          assert.equal(card.title, '运行 pwd');
          await answer(card, '拒绝');
          assert.equal((await read(0)).behavior, 'deny');
          send('Bash', { command: 'ls' });
          await answer(await pending(), '允许');
          assert.deepEqual(await read(1), { behavior: 'allow', updatedInput: { command: 'ls' } });
          send('Bash', { command: 'date' });
          const last = await pending();
          writeFileSync(join(h.home, 'expire-card'), '');
          assert.deepEqual(await read(2), { behavior: 'deny', message: 'approval timed out' });
          const cards = (await h.call(route)).body.items;
          assert.equal(cards.length, 3);
          assert.equal(cards.find(row => row.inputRequestId === last.inputRequestId)?.state, 'EXPIRED');
          assert.ok(cards.every(row => row.state !== 'PENDING'));
          assert.equal((await h.call(`${route}/${last.inputRequestId}/responses`,
            { response: { decision: '允许' } })).status, 409);
        } else if (accessMode === 'workspace') {
          assert.equal((await read(0)).behavior, 'allow');
          send('Write', { file_path: join(h.home, '.ssh', 'outside') });
          assert.equal((await read(1)).behavior, 'deny');
          send('Write', { file_path: join(config.env.PAC_WORKSPACE_ROOT, 'nested', 'fixture.txt') });
          assert.equal((await read(2)).behavior, 'allow');
          assert.deepEqual((await h.call(route)).body.items, []);
        } else {
          assert.equal((await read(0)).behavior, 'allow');
          assert.deepEqual((await h.call(route)).body.items, []);
        }
        if (accessMode === 'open') {
          const question = 'Which result do you want?';
          send('AskUserQuestion', { questions: [{ question, options: [{ label: 'Summary' }] }] });
          const card = await pending();
          assert.equal(card.title, question);
          await answer(card, 'Summary');
          assert.deepEqual((await read(1)).updatedInput.answers, { [question]: 'Summary' });
        }
      } finally { lines.close(); proc.kill(); }
    }
  } finally { rmSync(hold, { force: true }); h.close(); }
});

// A phone user with several workspaces picks where a new session lives:
// body.cwd lands on the task and the desktop thread is started under it —
// the app groups its recents by that cwd.
test('task cwd pins the session to a caller workspace', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const other = fixtureDir(join(tmpdir(), 'cb-otherproj-'));
    const t = await h.launch('other project turn', { cwd: other });
    assert.equal(t.status, 200, t.text);
    await wait(() => h.argvLines().length >= 1);
    const argv = h.argvLines()[0];
    assert.equal(argv[argv.indexOf('--cwd') + 1], other,
      'thread starts under the picked workspace');
    assert.equal((await h.facts(t.body.taskId)).cwd, resolve(other),
      'task records the pinned cwd');

    const bad = await h.launch('nowhere', { cwd: join(other, 'missing-xyz') });
    assert.equal(bad.status, 400, 'non-existent cwd is rejected');
    const rel = await h.launch('relative', { cwd: 'somewhere/else' });
    assert.equal(rel.status, 400, 'non-absolute cwd is rejected');
  } finally { h.close(); }
});

// The phone's create form offers workspace dirs for the session cwd pick:
// the bridge project first, then dirs earlier sessions were pinned to —
// newest first, deduped.
test('workspaces listing: bridge project first, pinned cwds follow', async () => {
  const h = await serve({}, null, 'codex-desktop');
  try {
    const before = (await h.call('/local/v1/identity')).body.workspaces;
    assert.deepEqual(before, [h.project], 'only the bridge project initially');

    const other = fixtureDir(join(tmpdir(), 'cb-ws-'));
    const t = await h.launch('pinned turn', { cwd: other });
    assert.equal(t.status, 200, t.text);

    const after = (await h.call('/local/v1/identity')).body.workspaces;
    assert.deepEqual(after, [resolve(h.project), resolve(other)],
      'pinned workspace joins the listing after the bridge project');
    const pre = await h.call('/local/v1/task-preflights',
      { projectId: 'workspace', engineId: 'codex-desktop' });
    assert.equal(pre.status, 200, pre.text);
    assert.deepEqual(pre.body.workspaces, after, 'preflight advertises the same listing');
  } finally { h.close(); }
});

// Escape-pod terminals: a raw host shell the phone drives over the bridge —
// spawn, stdin writes, polled seq'd output, close. Pipe-mode (no PTY), so
// the contract is command output, not full-screen TUI fidelity.
test('terminal escape pod: spawn, input, polled output, close', async () => {
  const h = await serve();
  try {
    const created = await h.call('/local/v1/terminals', {});
    assert.equal(created.status, 200, created.text);
    const id = created.body.terminalId;
    assert.ok(id.startsWith('term-'));
    assert.equal(created.body.cwd, h.project, 'pod lands in the bridge project dir');

    const nl = process.platform === 'win32' ? '\r\n' : '\n';
    const sent = await h.call(`/local/v1/terminals/${id}/input`, { data: `echo pod-ok-7f3${nl}` });
    assert.equal(sent.status, 200, sent.text);
    await wait(async () => {
      const ev = await h.call(`/local/v1/terminals/${id}/events?since=0`);
      return ev.body.items.some((c) => c.data.includes('pod-ok-7f3'));
    });

    // Incremental read: since=<seen> returns only newer chunks.
    const all = (await h.call(`/local/v1/terminals/${id}/events?since=0`)).body.items;
    const maxSeq = Math.max(...all.map((c) => c.seq));
    const none = await h.call(`/local/v1/terminals/${id}/events?since=${maxSeq}`);
    assert.equal(none.body.items.length, 0, 'since filter is incremental');

    const listed = await h.call('/local/v1/terminals');
    assert.ok(listed.body.items.some((x) => x.terminalId === id && x.alive === true));

    const dead = await h.call(`/local/v1/terminals/${id}/close`, {});
    assert.equal(dead.status, 200, dead.text);
    const inputAfterKill = await h.call(`/local/v1/terminals/${id}/input`, { data: 'x' });
    assert.equal(inputAfterKill.status, 409, 'closed pod refuses input');
    assert.equal(inputAfterKill.body.code, 'TERMINAL_CLOSED');
  } finally { h.close(); }
});

// The desktop app's session list is meta-driven — a bare transcript never
// surfaces there. A phone spawn must therefore register a local_*.json
// under the app's local-org bucket pointing at its transcript.
test('claude-desktop registers a session meta the app can list', async () => {
  const h = await serve({}, null, 'claude-desktop');
  try {
    const metaRoot = join(h.home,
      ...(process.platform === 'win32'
        ? ['AppData', 'Local', 'Claude-3p'] : ['Library', 'Application Support', 'Claude-3p']),
      'claude-code-sessions');
    const envId = randomUUID(), org = '00000000-0000-4000-8000-000000000001';
    const metaDir = join(metaRoot, envId, org);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaRoot, envId, org + '.profile-origin.json'),
      JSON.stringify({ mode: 'local', org }));

    const t = await h.launch('visible in the desktop app');
    assert.equal(t.status, 200, t.text);
    await h.terminal(t.body.taskId);
    const sid = (await h.facts(t.body.taskId)).nativeSessionId;
    assert.ok(sid, 'init carried a native session id');

    const files = readdirSync(metaDir).filter((f) => f.startsWith('local_'));
    assert.equal(files.length, 1, 'exactly one meta stub was written');
    const meta = JSON.parse(readFileSync(join(metaDir, files[0]), 'utf8'));
    assert.equal(meta.cliSessionId, sid, 'meta points at our transcript');
    assert.equal(meta.sessionId, files[0].replace(/\.json$/, ''));
    assert.equal(meta.cwd, h.project, 'meta cwd is the spawn cwd');
    assert.equal(meta.originCwd, h.project);
    assert.ok(meta.title.includes('visible in the desktop app'), 'title rides the first user text');
    assert.equal(meta.titleSource, 'auto');
    assert.equal(meta.isArchived, false);
    assert.ok(Number(meta.completedTurns) >= 1, 'result bumped the turn count');
    assert.ok(Number(meta.lastActivityAt) >= Number(meta.createdAt));
  } finally { h.close(); }
});

// A 'both' engine whose CLI is absent must not take the worker down: the
// store side still serves history, but a launch is rejected before creating a task.
test('opencode store-only degrade: dead bin keeps serve up, task fails honestly', async () => {
  // Windows also discovers the desktop binary outside PATH.
  const h = await serve({ PATH: '', APPDATA:'', LOCALAPPDATA:'' }, 'none', 'opencode');
  try {
    const id = await h.call('/local/v1/identity');
    assert.equal(id.status, 200);
    assert.equal(id.body.engine?.id, 'opencode');
    const catalog = await h.call('/local/v1/engines');
    assert.equal(catalog.body.items[0].available, false);
    assert.equal(catalog.body.items[0].reasonCode, 'CLI_NOT_INSTALLED');
    const t = await h.launch('list something');
    assert.equal(t.status, 409, t.text);
    assert.match(t.text, /CLI_NOT_INSTALLED/);
    const alive = await h.call('/local/v1/identity');
    assert.equal(alive.status, 200, 'worker survives the failed spawn');
  } finally { h.close(); }
});

// Informed consent: the files-MCP lane is declared, not hidden. A launch
// opt-out must skip both the server argv and the tool note, and facts must
// report the channel honestly in all three states.
test('phoneTools opt-out: no mcp argv, no note, facts report off vs attached', async () => {
  const h = await serve();
  try {
    const off = await h.launch('no phone tools', { phoneTools: false });
    assert.equal(off.status, 200, off.text);
    await wait(() => h.argvLines().length >= 1);
    const argv = h.argvLines()[0];
    assert.ok(!argv.includes('--mcp-config'));
    assert.doesNotMatch(argv[argv.indexOf('-p') + 1], /Phone tools/);
    assert.equal((await h.facts(off.body.taskId)).phoneTools, 'off');

    const on = await h.launch('with phone tools');
    assert.equal(on.status, 200, on.text);
    await wait(() => h.argvLines().length >= 2);
    const argv2 = h.argvLines()[1];
    assert.ok(argv2.includes('--mcp-config'));
    assert.match(argv2[argv2.indexOf('-p') + 1], /mcp__files__ask_user/);
    assert.equal((await h.facts(on.body.taskId)).phoneTools, 'attached');
  } finally { h.close(); }
});

// Agent mail: the task-scoped /mail/* leaf is a pure passthrough to the
// member API — files.key opens it, the member credential rides in host env,
// and an absent upstream link reports MAIL_CHANNEL_OFF instead of a hang.
test('mail proxy: files.key scoped passthrough, member token stays in env', async () => {
  const seen = [];
  const upstream = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url,
        auth: req.headers.authorization, body: raw });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url.includes('/send')
        ? { messageId: 'm1', from: 'a-x@agent.steercrew.com', to: 'bob@gmail.com' }
        : { addresses: [{ address: 'a-x@agent.steercrew.com' }] }));
    });
  });
  const uport = await new Promise((r) => upstream.listen(0, '127.0.0.1',
    () => r(upstream.address().port)));
  const h = await serve({ PAC_MEMBER_API: 'http://127.0.0.1:' + uport,
    PAC_MEMBER_TOKEN: 'member-secret' });
  try {
    const t = await h.launch('mail me');
    assert.equal(t.status, 200, t.text);
    const send = await h.call(`/local/v1/tasks/${t.body.taskId}/mail/send`,
      { to: 'bob@gmail.com', subject: 'done', body: 'report attached' });
    assert.equal(send.status, 200, send.text);
    assert.equal(send.body.messageId, 'm1');
    assert.equal(seen[0].url, '/api/daily/v1/member/mail/send');
    assert.equal(seen[0].auth, 'Bearer member-secret');
    assert.deepEqual(JSON.parse(seen[0].body),
      { to: 'bob@gmail.com', subject: 'done', body: 'report attached' });

    // files.key — the credential the spawned CLI's MCP children actually
    // hold — opens the same leaf; a random bearer does not.
    const filesKey = readFileSync(join(h.state, 'files.key'), 'utf8').trim();
    const viaFilesKey = await fetch(
      `http://127.0.0.1:${h.port}/local/v1/tasks/${t.body.taskId}/mail/addresses`,
      { headers: { authorization: 'Bearer ' + filesKey } });
    assert.equal(viaFilesKey.status, 200);
    const denied = await fetch(
      `http://127.0.0.1:${h.port}/local/v1/tasks/${t.body.taskId}/mail/addresses`,
      { headers: { authorization: 'Bearer nope' } });
    assert.equal(denied.status, 401);
  } finally { h.close(); upstream.close(); }
});

test('mail uses refreshed Link credentials only for the same active principal', async () => {
  const dir = fixtureDir(join(tmpdir(), 'link-mail-'));
  const file = join(dir, 'session.json');
  const save = overrides => writeFileSync(file, JSON.stringify({
    origin: 'https://dev-api.steercrew.com', memberId: 'member', workspaceId: 'workspace',
    instanceId: 'instance', bearer: 'fixture', expiresAt: Date.now() + 60000, ...overrides,
  }));
  save({});
  const stub = `
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://dev-api.steercrew.com/api/daily/v1/member/mail/addresses')
        throw Error('unexpected destination');
      return Response.json({ refreshed: options.headers.authorization === 'Bearer fixture2' });
    };
  `;
  const h = await serve({ PAC_MEMBER_SESSION_FILE: file,
    NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(stub).toString('base64')
  }, null, 'claude-desktop');
  const hold = join(h.state, 'hold');
  writeFileSync(hold, '');
  h.setConf({ hold });
  try {
    const launch = await h.launch('Read mailbox', { accessMode: 'phone' });
    const id = launch.body.taskId;
    await wait(async () => (await h.facts(id)).nativeSessionId);
    const read = () => h.call('/local/v1/tasks/' + id + '/mail/addresses');
    assert.equal((await read()).body.refreshed, false);
    save({ bearer: 'fixture2' });
    assert.equal((await read()).body.refreshed, true);
    for (const change of [{ memberId: 'other' }, { workspaceId: 'other' }, { instanceId: 'other' },
      { origin: 'https://api.steercrew.com' }, { expiresAt: 1 }]) {
      save(change);
      assert.equal((await read()).body.code, 'MAIL_CHANNEL_OFF');
    }
  } finally {
    h.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mail proxy: no member link answers MAIL_CHANNEL_OFF', async () => {
  const h = await serve({ PAC_MEMBER_API: '', PAC_MEMBER_TOKEN: '' });
  try {
    const t = await h.launch('mail me');
    assert.equal(t.status, 200, t.text);
    const r = await h.call(`/local/v1/tasks/${t.body.taskId}/mail/addresses`);
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'MAIL_CHANNEL_OFF');
  } finally { h.close(); }
});

for (const engine of ['claude', 'claude-desktop']) {
  test(engine + ' side answer grows after a complete block and seals only visible text once', async () => {
    const h = await serve({}, null, engine);
    try {
      const run = await h.launch('initial turn');
      await h.terminal(run.body.taskId);
      const path = '/local/v1/tasks/' + run.body.taskId + '/questions';
      const gate = join(h.home, 'finish-stream');
      h.setConf({ branchStream: gate });
      const receipt = await h.call(path, { requestKey: randomUUID(), question: '按日统计下' });
      assert.equal(receipt.status, 200, receipt.text);
      const read = async () => (await h.call(path)).body.items[0];
      await wait(async () => (await read()).progress?.includes('周一'));
      const live = await read();
      assert.equal(live.state, 'RUNNING');
      assert.equal(live.progress, '按日统计\n周一');
      assert.ok(!JSON.stringify(live).includes('private'));
      writeFileSync(gate, 'ok');
      await wait(async () => (await read()).state === 'SUCCEEDED');
      const result = await read();
      assert.equal(result.answer, '按日统计\n周一两次');
      assert.equal(result.progress, undefined);
    } finally { h.close(); }
  });
}

test('Devin daily follow-up uses dated frozen evidence and no Claude shell commands', async () => {
  const sessionId = randomUUID(), root = randomUUID(), other = randomUUID();
  const legacy = (id, text) => ({
    questionId: id, threadId: id, sourceEngine: 'devin', engine: 'claude-desktop',
    state: 'SUCCEEDED', question: '拉取了几次', answer: '两轮', threadSource: text,
  });
  const h = await serve({}, null, 'claude-desktop', { [sessionId]: [
    legacy(root, 'User: 同步仓库\n\nAssistant: 同步完成'),
    legacy(other, 'User: 原始内容'),
  ] });
  try {
    const folder = join(h.home, '.local', 'share', 'devin', 'cli');
    mkdirSync(folder, { recursive: true });
    const db = new DatabaseSync(join(folder, 'sessions.db'));
    db.exec('CREATE TABLE sessions (id, title, working_directory, last_activity_at, hidden); CREATE TABLE message_nodes (session_id, chat_message, created_at)');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, 0)').run(sessionId, 'qa', h.project, 1797493500);
    const insert = db.prepare('INSERT INTO message_nodes VALUES (?, ?, ?)');
    insert.run(sessionId, JSON.stringify({ role: 'user', content: '同步仓库' }), 1797493500);
    insert.run(sessionId, JSON.stringify({ role: 'assistant', content: '同步完成' }), 1797493600);
    db.close();
    const path = '/local/v1/history/questions';
    for (const parentQuestionId of [root, other, undefined]) {
      const receipt = await h.call(path, { sessionId, engine: 'claude-desktop', question: '按日统计下',
        requestKey: randomUUID(), parentQuestionId });
      assert.equal(receipt.status, 200, receipt.text);
      const answer = await wait(async () => {
        const row = (await h.call(path + '/' + receipt.body.result.questionId)).body;
        return row.state === 'SUCCEEDED' && row;
      });
      assert.equal(answer.answer, 'fixture reply');
      const args = h.argvLines().at(-1);
      const prompt = args[args.indexOf('-p') + 1];
      assert.equal(args[args.indexOf('--tools') + 1], 'WebSearch,WebFetch');
      assert.ok(args.includes('--strict-mcp-config'));
      if (parentQuestionId === other) {
        assert.match(prompt, /原始内容/);
        assert.doesNotMatch(prompt, /同步仓库/);
      } else {
        assert.match(prompt, /\[2026-12-1[67] .*?\] Assistant: 同步完成/);
      }
    }
    assert.doesNotMatch((await h.call(path)).text, /threadSource|datedSource/);
  } finally { h.close(); }
});

test('side search reports actual model, scopes cancellation to its attempt and retries cleanly', async () => {
  const h = await serve();
  try {
    const sessionId = randomUUID();
    writeClaudeSession(h.home, sessionId, h.project);
    const path = '/local/v1/history/questions';
    const ask = (requestKey, parentQuestionId) => h.call(path, { requestKey, sessionId, question: 'search', engine: 'claude', parentQuestionId });
    h.setConf({ search: true, delayMs: 8000 });
    const root = (await ask('begin')).body.result.questionId;
    const read = async () => (await h.call(path + '/' + root)).body;
    await wait(async () => (await read()).activity === 'WebSearch');
    const first = await read();
    assert.equal(first.actualModel, 'provider-model');
    const stop = { requestKey: 'stop', stopAttemptId: first.attemptId, sessionId };
    assert.equal((await h.call(path, { ...stop, sessionId: randomUUID() })).status, 409);
    assert.equal((await h.call(path, stop)).status, 200);
    await wait(async () => (await read()).failureCode === 'STOPPED');
    h.setConf({ search: 'unavailable', delayMs: 8000 });
    await ask('retry', root);
    assert.equal((await h.call(path, { ...stop, requestKey: 'stale' })).status, 409);
    await wait(async () => (await read()).failureCode === 'SEARCH_UNAVAILABLE');
    const failed = await read();
    assert.notEqual(first.askedAt, failed.askedAt);
    assert.notEqual(first.attemptId, failed.attemptId);
    assert.ok(!failed.answer.includes('diagnostic'));
    h.setConf({ reply: 'done' });
    await ask('again', root);
    await wait(async () => (await read()).state === 'SUCCEEDED');
    assert.equal((await read()).answer, 'done');
    assert.equal((await read()).failureCode, undefined);
  } finally { h.close(); }
});

test('side thread follows only its own answers and freezes the source transcript', async () => {
  const h = await serve();
  try {
    const source = randomUUID();
    writeClaudeSession(h.home, source, h.project);
    const endpoint = '/local/v1/history/questions';
    const ask = (key, question, parentQuestionId, sessionId = source) =>
      h.call(endpoint, { requestKey: key, question, sessionId, parentQuestionId, engine: 'claude' });
    h.setConf({ reply: 'answer-to-the-first-question' });
    const first = await ask('thread-root', 'first private question');
    assert.equal(first.status, 200, first.text);
    const root = first.body.result.questionId;
    const answered = async (id) => wait(async () => {
      const result = await h.call(endpoint + '/' + id);
      return result.body.state === 'SUCCEEDED';
    });
    await answered(root);
    const foreign = await ask('other-thread', 'unrelated sibling question');
    await answered(foreign.body.result.questionId);
    const path = join(h.home, '.claude', 'projects', 'proj-a', 'session-' + source + '.jsonl');
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('original user turn', 'source edit after the fork'));
    const second = await ask('thread-next', 'continue from that answer', root);
    assert.equal(second.body.result.threadId, root, second.text);
    await answered(second.body.result.questionId);
    const prompt = h.argvLines().at(-1).join(' ');
    for (const expected of ['original user turn', 'first private question', 'answer-to-the-first-question', 'continue from that answer']) assert.ok(prompt.includes(expected), expected);
    for (const excluded of ['unrelated sibling question', 'source edit after the fork']) assert.ok(!prompt.includes(excluded), excluded);
    assert.deepEqual((await ask('thread-next', 'continue from that answer', root)).body.result, second.body.result);
    assert.equal((await ask('thread-next', 'continue from that answer', foreign.body.result.questionId)).status, 409);
    assert.equal((await ask('stale-thread', 'racing submit', root)).status, 409);
    assert.equal((await ask('wrong-session', 'wrong source', root, randomUUID())).status, 404);
    const directory = await h.call(endpoint);
    assert.ok(!directory.text.includes('threadSource'));
    const sharedTurns = directory.body.items.filter(q => q.threadId === root);
    assert.equal(sharedTurns.length, 2);
    assert.ok(sharedTurns.every(q => q.sessionEngine === 'claude' && q.sessionId === source));
    assert.ok(!(await h.call(endpoint + '/' + root)).text.includes('threadSource'));

    const launched = await h.launch('source-task');
    const task = launched.body.result?.taskId ?? launched.body.taskId;
    await h.terminal(task);
    const taskPath = '/local/v1/tasks/' + task + '/questions';
    const result = await h.call(taskPath, { requestKey: 'task-first', question: 'task branch question', engine: 'claude' });
    const parent = result.body.result.questionId;
    await wait(async () => (await h.call(taskPath)).body.items.some(q => q.questionId === parent && q.state === 'SUCCEEDED'));
    const next = await h.call(taskPath, { requestKey: 'task-next', question: 'continue on the task branch', parentQuestionId: parent, engine: 'claude' });
    assert.equal(next.body.result.threadId, parent, next.text);
    assert.equal((await h.call(taskPath, { requestKey: 'task-wrong', question: 'cross source', parentQuestionId: root, engine: 'claude' })).status, 404);
  } finally { h.close(); }
});


test('Bot coordinator gets only its MCP on Codex launch and exposes the user goal', async () => {
  const h = await serve({}, null, 'codex');
  try {
    const sid = randomUUID();
    const botRpcLog = join(h.state, 'bot-rpc.jsonl');
    h.setConf({ codex: true, sessionId: sid, botRpcLog, requireCliIdentity:true });
    const script = join(h.project, 'xagt-collab-mcp.mjs');
    writeFileSync(script, '');
    mkdirSync(join(h.project, 'hooks'));
    writeFileSync(join(h.project, 'hooks', 'agent_pre_tool.py'), '');
    const token = 'xbot-' + 'a'.repeat(43);
    const launched = await h.launch('User goal', { accessMode: 'open', botMcp: {
      node: process.execPath, script, origin: 'http://127.0.0.1:1234', token, instructions: 'Use selected sessions',
    } });
    assert.equal(launched.status, 200, launched.text);
    await h.terminal(launched.body.taskId);
    const facts = await h.facts(launched.body.taskId);
    assert.equal(facts.nativeSessionId, sid);
    assert.equal(facts.output, 'Bot tool available');
    assert.equal(facts.goal, 'User goal');
    const botApprovals = ['classify', 'sessions', 'delegate', 'spawn', 'status', 'read_file','schedule','answer_approval'].map(
      tool => `mcp_servers.link_bot.tools.xagt_bot_${tool}.approval_mode="approve"`,
    );
    assert.deepEqual(h.argvLines()[0].filter(arg => arg.startsWith('mcp_servers.link_bot.') && arg.includes('approval_mode')), botApprovals);
    assert.equal(h.argvLines()[0][h.argvLines()[0].indexOf('-s') + 1], 'danger-full-access');
    assert.ok(h.argvLines()[0].some(arg => arg.startsWith('mcp_servers.link_bot.command=')));
    assert.ok(!h.argvLines()[0].some(arg => arg.includes(token)));
    const receipt = await h.call('/local/v1/tasks/' + launched.body.taskId + '/messages', {
      ...pins(facts), kind: 'NATIVE_FOLLOW_UP', requestKey: 'bot-follow-up', content: 'Next turn'
    });
    assert.equal(receipt.status, 200, receipt.text);
    await h.terminal(launched.body.taskId);
    assert.ok(h.argvLines().at(-1).some(arg => arg.startsWith('mcp_servers.link_bot.command=')));
    assert.deepEqual(h.argvLines().at(-1).filter(arg => arg.startsWith('mcp_servers.link_bot.') && arg.includes('approval_mode')), botApprovals);
    assert.ok(h.argvLines().at(-1).includes('sandbox_mode="danger-full-access"'));
    assert.ok(!h.argvLines().at(-1).some(arg => arg.includes('Use selected sessions')));
  } finally { h.close(); }
});

test('a phone-approved Bot starts and resumes the same scoped app-server thread', async () => {
  const h = await serve({}, null, 'codex');
  const sid = randomUUID();
  let decision = 'APPROVED';
  const requests = [];
  const gateway = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.end(JSON.stringify({ result: { state: decision } }));
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  try {
    h.setConf({ codex: true, sessionId: sid });
    const script = join(h.state, 'xagt-collab-mcp.mjs');
    writeFileSync(script, '');
    mkdirSync(join(h.state, 'hooks'));
    writeFileSync(join(h.state, 'hooks', 'agent_pre_tool.py'), '');
    const botMcp = { node: process.execPath, script, instructions: 'Coordinate', token: 'xbot-' + 'x'.repeat(43),
      origin: 'http://127.0.0.1:' + gateway.address().port };
    const denied = await h.launch('unlisted path', { accessMode: 'phone', cwd: h.home, botMcp });
    assert.equal(denied.status, 403);
    const launched = await h.launch('ask first', { accessMode: 'phone', cwd: h.project, botMcp });
    assert.equal(launched.status, 200, launched.text);
    const id = launched.body.taskId;
    await h.terminal(id);
    const facts = await h.facts(id);
    assert.equal(facts.nativeSessionId, sid);
    assert.equal(facts.output, 'accept');
    decision = 'DENIED';
    const follow = await h.call('/local/v1/tasks/' + id + '/messages',
      { ...pins(facts), kind: 'NATIVE_FOLLOW_UP', requestKey: 'second-write', content: 'ask again' });
    assert.equal(follow.status, 200);
    await h.terminal(id);
    assert.equal((await h.facts(id)).output, 'decline');
    assert.deepEqual(requests.map(row => [row.operation, row.threadId]), Array(2).fill(['workspace_approval',sid]));
    assert.notEqual(requests[0].arguments.requestKey, requests[1].arguments.requestKey);
  } finally { gateway.close(); h.close(); }
});

test('phone-mode Codex execution sends the native decision to its own phone task', async () => {
  const h = await serve({}, null, 'codex');
  try {
    h.setConf({ codex: true, sessionId: randomUUID() });
    const launched = await h.launch('Child permission', { botExecution: true, accessMode: 'phone' });
    assert.equal(launched.status, 200, launched.text);
    const task = launched.body.taskId;
    const route = '/local/v1/tasks/' + task + '/input-requests';
    const question = await wait(async () => (await h.call(route)).body.items?.[0]);
    assert.equal(question.method, 'item/requestApproval');
    const facts = await h.facts(task);
    const workbench = '/local/v1/workbench/run/' + facts.nativeSessionId + '?engine=codex&projectId=workspace&taskId=' + task;
    const work = (await h.call(workbench)).body.run;
    assert.equal(work.requests.find(q => q.id === question.inputRequestId)?.externalDecision, true);
    const desktopDecision = await h.call(workbench.replace('/run/', '/action/'), { taskId:task, commandId:facts.currentCommandId,
      generation:facts.generation, inputId:question.inputRequestId, requestKey:'desktop-cannot-answer', kind:'respond', answer:'允许' });
    assert.equal(desktopDecision.status, 409);
    assert.deepEqual(question.options, ['允许', '拒绝']);
    assert.equal(question.toolReview.complete, true);
    assert.equal(question.toolReview.withinWorkspace, false);
    const answer = route + '/' + question.inputRequestId + '/responses';
    const stale = await h.call(answer, { ...pins(await h.facts(task)), nativeTurnId: 'previous-turn',
      response: { decision: '允许' }, botReview: { actor: 'controller', reason: 'old round' } });
    assert.equal(stale.status, 409);
    assert.equal((await h.call(route)).body.items[0].state, 'PENDING');
    await h.call(answer, { response: { decision: '拒绝' } });
    assert.equal((await h.call(route)).body.items[0].reviewedBy, 'phone');
    await h.terminal(task);
    assert.equal((await h.facts(task)).output, 'decline');
    const receipt = (await h.call(workbench)).body.run.history.find(q => q.id === question.inputRequestId);
    assert.equal(receipt.state,'ANSWERED');
    assert.equal(receipt.answer,'拒绝');
    assert.equal(receipt.actor,'phone');
    assert.equal((await h.call(workbench.replace(facts.nativeSessionId,randomUUID()))).status,404);
    assert.ok(!h.argvLines().flat().some(arg => String(arg).includes('mcp_servers.link_bot')));
  } finally { await h.close(); }
});

test('Bot execution launch records completion on its original launch request', async () => {
  const h = await serve();
  try {
    const sid = randomUUID();
    h.setConf({ sessionId: sid, reply: 'Gave the draft to Codex' });
    const launch = await h.launch('Draw a sprite', { botExecution: true });
    assert.equal(launch.status, 200, launch.text);
    await h.terminal(launch.body.taskId);
    const response = await h.call('/local/v1/task-requests/' + launch.body.requestKey);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.result.round.nativeSessionId, sid);
    assert.equal(response.body.result.round.executionState, 'SUCCEEDED');
    assert.equal(response.body.result.round.summary, 'Gave the draft to Codex');
    writeFileSync(join(h.project, 'sprite.png'), Buffer.from([137, 80, 78, 71]));
    const route = '/local/v1/tasks/' + launch.body.taskId;
    const firstFile = await h.call(route + '/files', { path: 'sprite.png', mime: 'image/png' });
    assert.equal(firstFile.status, 200, firstFile.text);
    assert.equal(firstFile.body.workspacePath, 'sprite.png');
    assert.equal(firstFile.body.nativeTurnId, response.body.result.round.nativeTurnId);

    const facts = await h.facts(launch.body.taskId);
    const follow = await h.call(route + '/messages', {
      ...pins(facts), kind: 'NATIVE_FOLLOW_UP', requestKey: 'restage-sprite', content: 'Confirm the same sprite'
    });
    assert.equal(follow.status, 200, follow.text);
    await h.terminal(launch.body.taskId);
    const repeated = await h.call(route + '/files', { path: 'sprite.png', mime: 'image/png' });
    assert.equal(repeated.status, 200, repeated.text);
    assert.equal(repeated.body.fileId, firstFile.body.fileId);
    assert.equal(repeated.body.sha256, firstFile.body.sha256);
    assert.deepEqual(repeated.body.nativeTurnIds, [firstFile.body.nativeTurnId, repeated.body.nativeTurnId]);
  } finally { h.close(); }
});

test('Codex reports an inaccessible model once and can retry in the same conversation', async () => {
  const h = await serve({ CLI_BRIDGE_MODEL: 'fixture-supported-model' }, null, 'codex');
  try {
    const sessionId = randomUUID();
    h.setConf({ codex: true, sessionId, codexError: {
      code: 'model_not_found', subreason: 'model_not_in_accessible_catalog',
      message: "The 'fixture-unavailable-model' model is not supported when using Codex with a ChatGPT account.",
    } });
    const created = await h.launch('Run the fixture');
    assert.equal(created.status, 200, created.text);
    const path = '/local/v1/tasks/' + created.body.taskId;
    await h.terminal(created.body.taskId);
    const failed = await h.facts(created.body.taskId);
    assert.equal(failed.state, 'FAILED');
    const messages = (await h.call(path + '/messages')).body.items.filter(message => message.role === 'assistant');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].status, 'FAILED');
    assert.match(messages[0].text, /当前 Codex 账号无法使用所选模型/);
    assert.equal(failed.output, messages[0].text);

    h.setConf({ codex: true, sessionId });
    const retry = await h.call(path + '/messages', {
      ...pins(failed), kind: 'NATIVE_FOLLOW_UP', requestKey: 'retry-model', content: 'Retry the fixture',
    });
    assert.equal(retry.status, 200, retry.text);
    await h.terminal(created.body.taskId);
    const resumed = await h.facts(created.body.taskId);
    assert.equal(resumed.state, 'SUCCEEDED');
    assert.equal(resumed.nativeSessionId, sessionId);
    const argv = h.argvLines().at(-1);
    assert.equal(argv[argv.indexOf('--model') + 1], 'fixture-supported-model');
  } finally { h.close(); }
});

function ccFixture(h,engine) {
  const dir = join(h.home,'.cc-switch');
  mkdirSync(dir,{recursive:true});
  const db = new DatabaseSync(join(dir,'cc-switch.db'));
  db.exec('CREATE TABLE providers(id TEXT,app_type TEXT,name TEXT,is_current INTEGER,settings_config TEXT)');
  function config(label) {
    const host = 'https://' + label.toLowerCase() + '.invalid';
    return engine === 'claude'
      ? {env:{ANTHROPIC_BASE_URL:host,ANTHROPIC_AUTH_TOKEN:'fixture-'+label,
          ANTHROPIC_DEFAULT_SONNET_MODEL:'model-'+label,CC_TEST_UNTRUSTED:'1'}}
      : {auth:{OPENAI_API_KEY:'fixture-'+label},config:'model="test-model"\nmodel_provider="service"\n[model_providers.service]\nbase_url="'+host+'/v1"\nwire_api="responses"\n'};
  }
  const add = db.prepare('INSERT INTO providers VALUES(?,?,?,?,?)');
  for (const name of ['A','B','login']) add.run(name,engine,name,Number(name==='A'),JSON.stringify(name==='login'?{}:config(name)));
  const caps = async()=> (await h.call('/local/v1/workbench/capabilities?engine='+engine+'&projectId=workspace')).body;
  const launch = (pin,model,requestKey=randomUUID())=>h.call('/local/v1/provider-tasks',{
    engineId:engine,projectId:'workspace',sharedSession:true,accessMode:'workspace',workbenchPolicy:true,
    instruction:'Independent session',workbenchProvider:pin,model,requestKey});
  return {db,caps,launch,config};
}

test('Claude Desktop preflight reads the attached CC Switch model mappings and refreshes on edit', async () => {
  const h = await serve({}, null, 'claude-desktop');
  let db;
  try {
    const dir = join(h.home, '.cc-switch');
    mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(join(dir, 'cc-switch.db'));
    db.exec('CREATE TABLE providers(id TEXT,app_type TEXT,name TEXT,is_current INTEGER,settings_config TEXT,meta TEXT)');
    const meta = model => JSON.stringify({claudeDesktopModelRoutes:{
      'claude-sonnet-5':{model:'deepseek-v4.1-flash'},
      'claude-haiku-4-5':{model:'deepseek-v4.1-flash'},
      'claude-opus-5':{model:'hy4-flash'},
      'claude-fable-5':{model},
    }});
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)').run('desktop', 'claude-desktop', 'OpenCode Go', 0, '{}', meta('glm-5.3-flash'));
    db.prepare('INSERT INTO providers VALUES(?,?,?,?,?,?)').run('cli', 'claude', 'CLI', 1, '{}', meta('cli-only'));
    writeFileSync(join(dir, 'live-state.json'), JSON.stringify({apps:{
      'claude-desktop':{mode:'proxy',attached:true,proxy_route:'desktop'}
    }}));
    mkdirSync(join(h.home, '.claude'), {recursive:true});
    writeFileSync(join(h.home, '.claude', 'settings.json'), JSON.stringify({model:'cli-only'}));
    const read = async () => (await h.call('/local/v1/task-preflights', {projectId:'workspace',engineId:'claude-desktop'})).body;
    const first = await read();
    assert.equal(first.provider, 'OpenCode Go');
    assert.deepEqual(first.models.map(row => row.modelRef), ['deepseek-v4.1-flash','hy4-flash','glm-5.3-flash']);
    const launched = await h.launch('Use the new model', {model:'hy4-flash',optionsRevision:first.optionsRevision});
    assert.equal(launched.status, 200, launched.text);
    await h.terminal(launched.body.taskId);
    const argv = h.argvLines().at(-1);
    assert.equal(argv[argv.indexOf('--model') + 1], 'hy4-flash');
    db.prepare('UPDATE providers SET meta=? WHERE id=?').run(meta('glm-5.3'), 'desktop');
    const updated = await read();
    assert.notEqual(updated.optionsRevision, first.optionsRevision);
    assert.deepEqual(updated.models.map(row => row.modelRef), ['deepseek-v4.1-flash','hy4-flash','glm-5.3']);
    const stale = await h.launch('Stale selection', {model:'glm-5.3-flash',optionsRevision:first.optionsRevision});
    assert.equal(stale.body.code, 'PREFLIGHT_CHANGED');
  } finally {
    db?.close();
    h.close();
  }
});

for (const engine of ['claude','codex']) {
  test('CC Switch '+engine+' pins routes independently without exporting credentials',async()=>{
    const h=await serve({},null,engine);
    const {db,caps,launch}=ccFixture(h,engine);
    try {
      const ccLog=join(h.state,'cc-log'),botRpcLog=join(h.state,'cc-rpc');
      h.setConf({ccLog,botRpcLog,codex:engine==='codex'});
      const capabilities=await caps();
      assert.doesNotMatch(JSON.stringify(capabilities.ccSwitch),/fixture-|invalid|API_KEY|AUTH_TOKEN/);
      const {current,providers}=capabilities.ccSwitch;
      assert.equal(current,'A');
      const [a,b,login]=providers;
      const pin=({ref,revision})=>({ref,revision});
      assert.equal(login.models.length,0);
      assert.equal((await launch(pin(login),'any')).body.code,'CC_PROVIDER_CHANGED');
      assert.equal((await launch(pin(a),'unlisted')).body.code,'MODEL_REF_UNKNOWN');
      const start=(p,k)=>launch(pin(p),p.models[0].modelRef,k);
      const operations=await Promise.all([start(a,'use-a'),start(b,'use-b')]);
      for(const r of operations) {
        assert.equal(r.status,200);
        await h.quiescent(r.body.taskId);
        assert.equal((await h.facts(r.body.taskId)).state,'SUCCEEDED');
      }
      const sent=readFileSync(ccLog,'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(sent.map(x=>x.fixture).sort(),['A','B']);
      assert.ok(sent.every(x=>!x.unsafe && (engine!=='claude'||x.managed)));
      assert.doesNotMatch(readFileSync(join(h.state,'ledger.json'),'utf8')+readFileSync(h.argvLog,'utf8'),/fixture-[AB]/);
      if(engine==='codex'){
        const routed=h.argvLines().filter(args=>args.some(arg=>arg.includes('XAGT_CC_API_KEY')));
        assert.equal(routed.length,2);
        assert.ok(routed.every(args=>args.includes('shell_environment_policy.set.XAGT_CC_API_KEY=""')));
        const req=readFileSync(botRpcLog,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.method==='thread/start');
        assert.equal(new Set(req.map(x=>x.params.modelProvider)).size,2);
        assert.ok(req.every(x=>x.params.modelProvider.startsWith('xagt_cc_')));
      }
      db.exec("DELETE FROM providers WHERE id='A'");
      assert.equal((await start(a,'use-a')).body.taskId,operations[0].body.taskId);
      assert.equal((await start(a,'another-a')).body.code,'CC_PROVIDER_CHANGED');
      assert.equal((await start(b,'use-a')).body.code,'IDEMPOTENCY_PAYLOAD_MISMATCH');
      assert.equal((await caps()).ccSwitch.current,undefined);
    } finally { db.close();h.close(); }
  });
}

test('launch revision ignores unrelated CC database writes but rejects a changed active provider', async () => {
  const h = await serve();
  const { db, config } = ccFixture(h, 'claude');
  try {
    const info = () => h.call('/local/v1/task-preflights', { projectId: 'workspace', engineId: 'claude' });
    const { optionsRevision } = (await info()).body;
    assert.ok(optionsRevision);
    db.exec('CREATE TABLE usage_events(n INTEGER); INSERT INTO usage_events VALUES(1)');
    assert.equal((await info()).body.optionsRevision, optionsRevision);
    assert.equal((await h.launch('still valid', { optionsRevision })).status, 200);
    db.prepare("UPDATE providers SET settings_config=? WHERE id='A'").run(JSON.stringify(config('changed')));
    assert.notEqual((await info()).body.optionsRevision, optionsRevision);
    assert.equal((await h.launch('obsolete', { optionsRevision })).body.code, 'PREFLIGHT_CHANGED');
  } finally { db.close(); h.close(); }
});

test('CC Switch follow invalidates live models and refuses the previous alias snapshot',async()=>{
  const h=await serve();
  const {db,caps,config,launch}=ccFixture(h,'claude');
  try {
    mkdirSync(join(h.home,'.claude'),{recursive:true});
    const file=join(h.home,'.claude','settings.json');
    writeFileSync(file,JSON.stringify(config('A')));
    const before=await caps();
    db.exec("UPDATE providers SET is_current=(id='B')");
    writeFileSync(file,JSON.stringify(config('B'))+'\n');
    const after=await caps();
    assert.equal(after.ccSwitch.current,'B');
    assert.match(after.models.find(m=>m.modelRef==='sonnet').displayName,/model-B/);
    assert.notEqual(before.ccSwitch.revision,after.ccSwitch.revision);
    assert.equal((await launch({ref:'follow',revision:before.ccSwitch.revision},'sonnet')).body.code,'CC_PROVIDER_CHANGED');
    assert.equal((await launch({ref:'follow',revision:after.ccSwitch.revision},'sonnet')).status,200);
    assert.equal(readFileSync(file,'utf8'),JSON.stringify(config('B'))+'\n');
  } finally {db.close();h.close();}
});

function chatgptFixture(user, seconds = 3600) {
  const claims = { iss:'https://auth.openai.com', sub:'fixture-user-'+user, exp:Math.floor(Date.now()/1000)+seconds,
    'https://api.openai.com/auth':{chatgpt_account_id:'fixture-workspace',chatgpt_user_id:'user-'+user} };
  const access_token = ['fixture',Buffer.from(JSON.stringify(claims)).toString('base64url'),'test-signature'].join('.');
  return {config:'model="test-model"',auth:{auth_mode:'chatgpt',tokens:{
    account_id:'fixture-workspace',access_token,refresh_token:'fixture-do-not-consume'}}};
}

test('CC Switch ChatGPT pins two users in one workspace and keeps credentials out of tasks',async()=>{
  const h = await serve({CODEX_HOME:'',CODEX_API_KEY:'global',OPENAI_API_KEY:'global',OPENAI_BASE_URL:'https://other.invalid'},null,'codex');
  const {db,caps,launch} = ccFixture(h,'codex');
  const replace = (id,p)=>db.prepare('UPDATE providers SET settings_config=? WHERE id=?').run(JSON.stringify(p),id);
  const pin = ({ref,revision})=>({ref,revision});
  try {
    const accountLog = join(h.state,'account-log'),botRpcLog = join(h.state,'account-rpc');
    h.setConf({accountLog,botRpcLog,codex:true});
    const file = join(h.home,'.codex','auth.json');
    mkdirSync(dirname(file),{recursive:true});
    const original = JSON.stringify(chatgptFixture('A').auth);
    writeFileSync(file,original);
    replace('A',chatgptFixture('A',-3600));
    replace('B',chatgptFixture('B'));
    const catalog = await caps();
    const [a,b,blank] = catalog.ccSwitch.providers;
    assert.equal(a.kind,'chatgpt');
    assert.equal(a.models[0].modelRef,'test-model');
    assert.equal(blank.unavailableReason,'loginRequired');
    const launches = await Promise.all([launch(pin(a),'test-model'),launch(pin(b),'test-model')]);
    for(const r of launches) {
      assert.equal(r.status,200);
      await h.quiescent(r.body.taskId);
      assert.equal((await h.facts(r.body.taskId)).state,'SUCCEEDED');
    }
    const attempts = readFileSync(accountLog,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(attempts.map(a=>a.fixture).sort(),['A','B']);
    assert.ok(attempts.every(a=>a.login && a.isolated));
    // A cold-start retry is allowed before initialize, never after login.
    const coldStartLog = join(h.state,'cold-start');
    const first = await h.facts(launches[0].body.taskId);
    h.setConf({accountLog,botRpcLog,codex:true,coldStartLog,sessionId:first.nativeSessionId});
    const follow = await h.call('/local/v1/tasks/'+first.taskId+'/messages',{
      ...pins(first),kind:'NATIVE_FOLLOW_UP',content:'again',requestKey:randomUUID()});
    assert.equal(follow.status,200);
    await h.quiescent(first.taskId);
    assert.equal((await h.facts(first.taskId)).state,'SUCCEEDED');
    assert.ok(existsSync(coldStartLog));
    assert.equal(readFileSync(accountLog,'utf8').trim().split('\n').length,3);
    const methods=readFileSync(botRpcLog,'utf8').trim().split('\n').map(line=>JSON.parse(line).method);
    assert.equal(methods.filter(m=>m==='thread/resume').length,1);
    assert.equal(methods.filter(m=>m==='turn/start').length,3);
    assert.equal(readFileSync(file,'utf8'),original);
    const report = JSON.stringify(catalog)+[botRpcLog,h.argvLog,join(h.state,'ledger.json')].map(f=>readFileSync(f,'utf8')).join('')+h.stderr();
    assert.doesNotMatch(report,/fixture-workspace|fixture-user-|test-signature|fixture-do-not-consume|access_token|refresh_token/);
    // Same workspace alone never authorizes a different user.
    replace('B',chatgptFixture('B',-10));
    assert.equal((await caps()).ccSwitch.providers[1].unavailableReason,'loginExpired');
    assert.equal((await launch(pin(b),'test-model')).body.code,'CC_PROVIDER_CHANGED');
    replace('B',chatgptFixture('B',7200));
    assert.deepEqual(pin((await caps()).ccSwitch.providers[1]),pin(b));
    replace('B',chatgptFixture('A'));
    assert.equal((await launch(pin(b),'test-model')).body.code,'CC_PROVIDER_CHANGED');
    const invalid = chatgptFixture('A');
    invalid.auth.tokens.account_id = 'other';
    replace('B',invalid);
    assert.equal((await caps()).ccSwitch.providers[1].unavailableReason,'invalidLogin');
    replace('B',{...chatgptFixture('B'),config:'openai_base_url="https://other.invalid"\nmodel="test-model"'});
    assert.equal((await caps()).ccSwitch.providers[1].models.length,0);
  } finally { db.close();h.close(); }
});

test('CC Switch refuses a global login, an endpoint override, wrong login mode or a failed refresh',async()=>{
  const h = await serve({CODEX_HOME:''},null,'codex');
  const {db,caps,launch} = ccFixture(h,'codex');
  try {
    db.prepare("UPDATE providers SET settings_config=? WHERE id='A'").run(JSON.stringify(chatgptFixture('A')));
    const {ref,revision} = (await caps()).ccSwitch.providers[0];
    for (const fault of ['globalLogin','wrongEndpoint','wrongMode','requestRefresh']) {
      const botRpcLog=join(h.state,'rpc-'+fault),accountLog=join(h.state,'login-'+fault);
      h.setConf({codex:true,botRpcLog,accountLog,[fault]:true});
      const r=await launch({ref,revision},'test-model');
      assert.equal(r.status,200);
      await h.quiescent(r.body.taskId);
      const facts=await h.facts(r.body.taskId);
      assert.equal(facts.state,'FAILED',fault);
      const messages = await h.call('/local/v1/tasks/'+r.body.taskId+'/messages');
      assert.match(messages.body.items.find(m=>m.role==='assistant')?.text,/CC Switch/);
      if (fault!=='requestRefresh') assert.equal(existsSync(botRpcLog),false);
      if (fault==='globalLogin'||fault==='wrongEndpoint') assert.equal(existsSync(accountLog),false);
    }
  } finally { db.close();h.close(); }
});

test('Codex account picker reads per-user windows and paginated models, then enforces model and effort',async()=>{
  const h=await serve({CODEX_HOME:''},null,'codex');
  const {db,caps,launch}=ccFixture(h,'codex');
  const accountLog=join(h.state,'accounts'),botRpcLog=join(h.state,'turns');
  const request=(pin,refresh=false)=>h.call('/local/v1/workbench/cc-account?engine=codex&projectId=workspace',{pin,refresh});
  try {
    h.setConf({accountLog,botRpcLog,codex:true,quotaDelay:75});
    for (const id of ['A','B']) db.prepare('UPDATE providers SET settings_config=? WHERE id=?').run(JSON.stringify(chatgptFixture(id)),id);
    const [a,b,blank]=(await caps()).ccSwitch.providers.map(({ref,revision})=>({ref,revision}));
    assert.equal((await request(blank)).body.code,'CC_PROVIDER_CHANGED');
    assert.equal((await request({...a,revision:'stale'})).body.code,'CC_PROVIDER_CHANGED');
    const [one,duplicate,two]=await Promise.all([request(a),request(a),request(b)]);
    assert.equal(one.status,200);
    assert.equal(one.body.account.plan,'plus');
    assert.equal(duplicate.body.account.checkedAt,one.body.account.checkedAt);
    assert.deepEqual(one.body.account.windows,[{remainingPct:78,minutes:300,resetsAt:1900000000},{remainingPct:39,minutes:10080}]);
    assert.equal(two.body.account.windows[0].remainingPct,0);
    assert.deepEqual(one.body.models.map(m=>m.modelRef),['only-A','second']);
    assert.deepEqual(two.body.models[0].efforts,['medium','high']);
    assert.equal(two.body.models[0].modelRef,'only-B');
    assert.equal((await request(a)).body.account.checkedAt,one.body.account.checkedAt);
    assert.equal(readFileSync(accountLog,'utf8').trim().split('\n').length,2);
    assert.equal(existsSync(botRpcLog),false);
    const after=await caps();
    assert.equal(after.ccSwitch.providers[0].revision,a.revision);
    assert.equal(after.ccSwitch.providers[0].models[0].imageInput,true);
    assert.doesNotMatch(JSON.stringify(after)+one.text+two.text,/test-signature|private@|fixture-workspace|fixture-user|private-model|refresh_token/);
    assert.equal((await launch(a,'only-B')).body.code,'MODEL_REF_UNKNOWN');
    const bad=await h.call('/local/v1/provider-tasks',{projectId:'workspace',engineId:'codex',instruction:'try',requestKey:randomUUID(),
      workbenchProvider:a,sharedSession:true,workbenchPolicy:true,accessMode:'workspace',model:'only-A',effort:'xhigh'});
    assert.equal(bad.body.code,'MODEL_EFFORT_UNSUPPORTED');
    const sent=await launch(a,'only-A');
    assert.equal(sent.status,200);
    await h.quiescent(sent.body.taskId);
    assert.equal((await h.facts(sent.body.taskId)).state,'SUCCEEDED');
    const start=readFileSync(botRpcLog,'utf8').trim().split('\n').map(JSON.parse).find(m=>m.method==='thread/start');
    assert.equal(start.params.model,'only-A');
    h.setConf({codex:true,noQuota:true});
    const offline=(await request(a,true)).body;
    assert.equal(offline.account.status,'unavailable');
    assert.equal(offline.account.windows.length,0);
    assert.equal(offline.models[0].modelRef,'only-A');
    h.setConf({codex:true,noCatalog:true});
    const fallback=(await request(a,true)).body;
    assert.equal(fallback.account.modelList,false);
    assert.equal(fallback.models[0].modelRef,'test-model');
    h.setConf({codex:true,denied:true});
    const denied=(await request(a,true)).body;
    assert.equal(denied.account.status,'expired');
    assert.equal(denied.models.length,0);
    assert.equal((await launch(a,'test-model')).body.code,'CC_PROVIDER_CHANGED');
    assert.equal((await caps()).ccSwitch.providers[1].account.windows[0].remainingPct,0);
  } finally {db.close();h.close();}
});

test('an account switch during discovery rejects the late response and leaves the new account untouched',async()=>{
  const h=await serve({CODEX_HOME:''},null,'codex');
  const {db,caps}=ccFixture(h,'codex');
  try {
    const replace = value=>db.prepare("UPDATE providers SET settings_config=? WHERE id='A'").run(JSON.stringify(value));
    const log=join(h.state,'discovery-log');
    h.setConf({codex:true,quotaDelay:400,accountLog:log});
    const first=chatgptFixture('A');
    delete first.config;
    replace(first);
    const p=(await caps()).ccSwitch.providers[0];
    assert.equal(p.canInspect,true);
    assert.equal(p.models.length,0);
    const request=entry=>h.call('/local/v1/workbench/cc-account?engine=codex&projectId=workspace',
      {pin:{ref:entry.ref,revision:entry.revision}});
    const racing=request(p);
    await wait(()=>existsSync(log));
    replace(chatgptFixture('B'));
    assert.equal((await racing).body.code,'CC_PROVIDER_CHANGED');
    const next=(await caps()).ccSwitch.providers[0];
    assert.equal(next.account,undefined);
    assert.notEqual(next.revision,p.revision);
    assert.equal((await request(next)).body.models[0].modelRef,'only-B');
    replace(first);
    const updated=await request(p);
    assert.equal(updated.body.models[0].modelRef,'only-A');
    assert.equal(updated.body.unavailableReason,undefined);
    assert.equal(updated.body.revision,p.revision);
  }finally {db.close();h.close();}
});

test('OpenCode uses only run flags supported by the selected executable', async () => {
  const { default: adapter } = await import('../adapters/opencode/adapter.mjs');
  const dir = fixtureDir(join(tmpdir(), 'opencode-argv-'));
  try {
    for (const [i, flags] of [[], ['--standalone', '--archived', '--auto'], ['--archived']].entries()) {
      const file = join(dir, String(i)+'.cjs');
      writeFileSync(file, "if(process.argv.slice(2).join(' ')!=='run --help')process.exit(1);console.log(" +
        JSON.stringify(['--auto-update', '--standalone-mode', ...flags].join('  ')) + ");");
      const args = adapter.spawn.argv('hello', 'ses_1', {taskId:'t',model:'acme/m'}, {}, {cmd:process.execPath,pre:[file]});
      assert.deepEqual(args, ['run','hello','--format','json',...flags,'--title','agent-link t','--model','acme/m','--session','ses_1']);
    }
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('phone default isolates actual CLI cwd, Codex -C and pinned branch follow-ups', async () => {
  const h = await serve({},null,'codex',null,['--phone-default','1']);
  try {
    const cwdLog=join(h.state,'locations');
    h.setConf({cwdLog,codex:true});
    const first=(await h.launch('first')).body.taskId;
    await h.terminal(first);
    const second=(await h.launch('second')).body.taskId;
    await h.terminal(second);
    const root=realpathSync(h.project);
    const locations=()=>readFileSync(cwdLog,'utf8').trim().split('\n');
    assert.deepEqual(locations(),[join(root,first),join(root,second)]);
    const other=join(root,'other');
    mkdirSync(other);
    const override=await h.launch('must not run',{cwd:other});
    assert.equal(override.status,409);
    const info=await h.call('/local/v1/task-preflights',{projectId:'workspace',engineId:'codex'});
    assert.deepEqual(info.body.workspaces,[h.project]);
    const questionTarget={backendStoreId:'other',projectId:'other',engineId:'codex'};
    const path='/local/v1/tasks/'+first+'/questions';
    const ask=(parentQuestionId)=>h.call(path,{requestKey:randomUUID(),question:'branch',engine:'codex',
      questionTarget,resolvedQuestionWorkspace:{...questionTarget,root:other,isolated:true},parentQuestionId});
    const result=await ask();
    assert.equal(result.status,200,result.text);
    const id=result.body.result.questionId;
    await wait(async()=> (await h.call(path)).body.items[0]?.state==='SUCCEEDED');
    const branch=join(other,id);
    assert.equal(locations()[2],branch);
    const follow=await ask(id);
    assert.equal(follow.status,200,follow.text);
    await wait(async()=> (await h.call(path)).body.items.filter(q=>q.state==='SUCCEEDED').length===2);
    assert.equal(locations()[3],branch);
    assert.deepEqual(h.argvLines().map(args=>args[args.indexOf('-C')+1]),locations());
    rmSync(branch,{recursive:true});
    const missing=await ask(follow.body.result.questionId);
    assert.equal(missing.status,409,missing.text);
    assert.equal(missing.body.code,'WORKSPACE_UNAVAILABLE');
    assert.equal(locations().length,4);
  } finally { h.close(); }
});

for (const engine of ['codex','claude','codex-desktop','claude-desktop']) {
  test(engine + ' phone draft reuses one folder and refuses a missing cwd before dispatch', async () => {
    const h=await serve({},null,engine,null,['--phone-default','1']);
    try {
      const cwdLog=join(h.state,'cwd.log');
      h.setConf({cwdLog,codex:engine==='codex'});
      const requestKey=randomUUID();
      const draft=await h.launch('',{requestKey});
      assert.equal(draft.status,200,draft.text);
      const id=draft.body.taskId;
      const update = {operationId: randomUUID()};
      assert.equal((await h.call('/local/v1/update-reservation', update)).body.state, 'held');
      await h.restart();
      const restored = await h.facts(id);
      assert.equal(restored.draft, true);
      assert.equal(restored.state, 'PREPARING');
      assert.equal(restored.quiescent, true);
      assert.equal((await h.launch('',{requestKey})).body.taskId,id);
      const folder=join(realpathSync(h.project),id);
      assert.ok(existsSync(folder));
      assert.equal(existsSync(cwdLog),false);
      const send=async content=>h.call('/local/v1/tasks/'+id+'/messages',{
        ...pins(await h.facts(id)),kind:'NATIVE_FOLLOW_UP',requestKey:randomUUID(),content});
      const message=await send('start');
      assert.equal(message.status,200,message.text);
      await h.quiescent(id);
      assert.equal(readFileSync(cwdLog,'utf8').trim(),folder);
      rmSync(folder,{recursive:true});
      const rejected=await send('continue');
      assert.equal(rejected.status,409,rejected.text);
      assert.equal(rejected.body.code,'WORKSPACE_UNAVAILABLE');
      assert.equal(readFileSync(cwdLog,'utf8').trim(),folder);
    } finally { h.close(); }
  });
}

test('Codex uses the account catalog after a configured model becomes unavailable', async () => {
  const h = await serve({}, null, 'codex');
  try {
    const dir = join(h.home, '.codex');
    mkdirSync(dir, { recursive: true });
    const config = join(dir, 'config.toml');
    writeFileSync(config, 'model = "previous"\n[model_providers.inactive]\nbase_url = "http://localhost:8888"\n');
    const row = {slug:'available', visibility:'list', supported_in_api:true,
      supported_reasoning_levels:[{effort:'medium'}]};
    h.setConf({vendorModels:[row, {...row, slug:'previous', supported_in_api:false}]});
    const catalog = async () => (await h.call('/local/v1/task-preflights',
      {projectId:'workspace', engineId:'codex'})).body.models;
    assert.deepEqual((await catalog()).map(m => m.modelRef), ['available']);
    const preflight = await h.call('/local/v1/task-preflights', {projectId:'workspace', engineId:'codex'});
    assert.notEqual(preflight.body.provider, 'localhost:8888');
    const menu = await h.call('/local/v1/workbench/capabilities?engine=codex&projectId=workspace');
    assert.deepEqual(menu.body.models.map(m => m.modelRef), ['available']);
    assert.equal((await h.launch('explicit', {model:'previous'})).body.code, 'MODEL_REF_UNKNOWN');
    assert.equal(h.argvLines().length, 0);
    const launched = await h.launch('implicit');
    assert.equal(launched.status, 200);
    await h.terminal(launched.body.taskId);
    const argv = h.argvLines().at(-1);
    assert.equal(argv[argv.indexOf('--model') + 1], 'available');

    writeFileSync(config, 'model = "external"\nmodel_provider = "custom"\n');
    assert.equal((await catalog())[0].modelRef, 'external');
    h.setConf({vendorModels:[]});
    writeFileSync(config, 'model = "offline-default"\n');
    assert.equal((await catalog())[0].modelRef, 'offline-default');
  } finally { h.close(); }
});

test('Codex probes strip worker bearer and preserve only explicit hidden API model capabilities', async () => {
  const dir = fixtureDir(join(tmpdir(),'cb-probes-'));
  const log = join(dir,'events');
  const model = 'gpt-5.6-sol';
  const h = await serve({PROBE_AUDIT:log, CLI_BRIDGE_MODEL:model},null,'codex');
  try {
    const row = {slug:model, visibility:'hide', supported_in_api:true,
      default_reasoning_level:'medium', supported_reasoning_levels:[{effort:'medium'},{effort:'high'}]};
    h.setConf({vendorModels:[row,{...row,slug:'other'},{...row,visibility:'list',slug:'visible'},
      {...row,visibility:'list',supported_in_api:false,slug:'offline'}]});
    const {body} = await h.call('/local/v1/workbench/capabilities?engine=codex&projectId=workspace');
    const selected = body.models.filter(m=>m.modelRef===model);
    assert.equal(selected.length,1);
    assert.deepEqual(selected[0].efforts,['medium','high']);
    assert.equal(selected[0].defaultEffort,'medium');
    assert.ok(!body.models.some(m=>['other','offline'].includes(m.modelRef)));
    const probes=readFileSync(log,'utf8').trim().split('\n');
    assert.ok(probes.includes('--version:false') && probes.includes('debug:false'));
    assert.ok(probes.every(line=>line.endsWith(':false')));
  } finally { h.close(); rmSync(dir,{recursive:true,force:true}); }
});

for (const engine of ['claude', 'claude-desktop']) test(engine + ' manual compaction binds and deduplicates the native receipt', async () => {
  const h = await serve({}, null, engine);
  try {
    const sessionId = randomUUID(), boundary = randomUUID();
    const dir = join(h.home, '.claude', 'projects', 'fixture');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, sessionId + '.jsonl'), [
      { type: 'user', cwd: h.project, entrypoint: engine === 'claude-desktop' ? 'claude-desktop-3p' : 'cli' },
      { type: 'assistant', message: { model: 'original-model' } },
    ].map(row => JSON.stringify(row)).join('\n'));
    const command = (key = 'a') => h.call('/local/v1/history/sessions/' + sessionId + '/commands',
      { intent: 'COMPACT', requestKey: 'mobile-' + key.repeat(64), engine, projectId: 'workspace' });
    const poll = key => wait(async () => {
      const res = await command(key);
      return res.body.state !== 'RUNNING' && res.body;
    });
    const hold = join(h.state, 'compacting');
    writeFileSync(hold, '');
    h.setConf({ sessionId, boundary, hold });
    const first = await command();
    assert.equal(first.body.state, 'RUNNING', first.text);
    assert.equal((await command('b')).body.code, 'SHARED_SESSION_BUSY');
    rmSync(hold);
    const result = await poll('a');
    assert.equal(result.schemaVersion, 'claude-context-compaction/1');
    assert.equal(result.state, 'SUCCEEDED');
    assert.equal(result.turnId, boundary);
    assert.deepEqual((await command()).body, result);
    assert.deepEqual(h.argvLines(), [['-p', '/compact', '--resume', sessionId, '--output-format',
      'stream-json', '--verbose', '--tools', '', '--model', 'original-model']]);
    h.setConf({ sessionId });
    assert.equal((await poll('c')).state, 'UNKNOWN');
    h.setConf({ sessionId: randomUUID(), boundary });
    assert.equal((await poll('d')).state, 'UNKNOWN');
  } finally { h.close(); }
});

test('Claude Bot binds its MCP to the launched session and keeps phone approvals', async () => {
  const h = await serve();
  try {
    const spec = await h.call('/local/v1/task-preflights', {projectId:'workspace',engineId:'claude'});
    assert.equal(spec.body.botMcp, true);
    assert.ok(Array.isArray(spec.body.botSkills));
    const script = join(h.project, 'xagt-collab-mcp.mjs');
    writeFileSync(script, '');
    const token = 'xbot-' + 'z'.repeat(43);
    const botMcp = {node: process.execPath, script, origin:'http://127.0.0.1:1234', token, instructions:'Coordinate'};
    const launched = await h.launch('Goal', {accessMode:'phone', botMcp});
    assert.equal(launched.status, 200, launched.text);
    await h.terminal(launched.body.taskId);
    const argv = h.argvLines()[0];
    const arg = key => argv[argv.indexOf(key)+1];
    assert.match(arg('--session-id'), /^[a-f0-9-]{36}$/);
    assert.match(arg('-p'), /Coordinate/);
    assert.equal(arg('--permission-prompt-tool'), 'mcp__files__permission_prompt');
    assert.ok(!argv.includes('--dangerously-skip-permissions'));
    assert.ok(!argv.join(' ').includes(token));
    const servers = JSON.parse(readFileSync(arg('--mcp-config'))).mcpServers;
    assert.equal(servers.link_bot.env.XAGT_BOT_CLAUDE_SESSION_ID, arg('--session-id'));
    assert.equal(servers.link_bot.env.XAGT_BOT_TOKEN, token);
    assert.equal(servers.files.env.PAC_ACCESS_MODE, 'phone');
    assert.ok(!servers.files.env.XAGT_BOT_TOKEN);
  } finally { h.close(); }
});

test('Gemini Bot execution does not silently elevate restricted launches', async () => {
  const h = await serve({}, null, 'gemini');
  try {
    const spec = await h.call('/local/v1/task-preflights', {projectId:'workspace',engineId:'gemini'});
    assert.deepEqual(spec.body.botExecutionModes, ['open']);
    assert.ok(!spec.body.botMcp);
    const rejected = await h.launch('Goal', {accessMode:'workspace',botExecution:true});
    assert.equal(rejected.status, 409);
    assert.equal(h.argvLines().length, 0);
    const sessionId = randomUUID();
    h.setConf({sessionId, geminiReply:'Execution complete'});
    const launch = await h.launch('Explicit open task', {accessMode:'open', botExecution:true});
    assert.equal(launch.status, 200, launch.text);
    await h.terminal(launch.body.taskId);
    const receipt = await h.call('/local/v1/task-requests/' + launch.body.requestKey);
    assert.equal(receipt.body.result.round.nativeSessionId, sessionId);
    assert.equal(receipt.body.result.round.executionState, 'SUCCEEDED');
    assert.equal(receipt.body.result.round.summary, 'Execution complete');
  } finally { h.close(); }
});

for (const engine of ['codex','claude']) {
  test('additional workspaces reach '+engine+' without changing primary', async () => {
    const h=await serve({},null,engine);
    try {
      const path=realpathSync(h.home);
      const additionalWorkspaces=[{projectId:'other',backendStoreId:'secondary',engineId:engine,path}];
      const result=await h.launch('check directories',{additionalWorkspaces});
      assert.equal(result.status,200,result.text);
      await h.terminal(result.body.taskId);
      assert.deepEqual((await h.facts(result.body.taskId)).additionalWorkspaces,additionalWorkspaces);
      const argv=h.argvLines()[0];
      if (engine === 'codex') {
        const prefix = 'sandbox_workspace_write.writable_roots=';
        const roots = argv.find(value => value.startsWith(prefix));
        assert.deepEqual(JSON.parse(roots.slice(prefix.length)), [path]);
      } else {
        assert.ok(argv.includes('--add-dir'));
        assert.equal(argv[argv.indexOf('--add-dir') + 1], path);
      }
      const invalid=await h.launch('duplicate',{additionalWorkspaces:[...additionalWorkspaces,...additionalWorkspaces]});
      assert.equal(invalid.status,409);
    } finally { h.close(); }
  });
}

test('private session inherits launch mode, preserves changed mode and seals only new files', async () => {
  const h = await serve({}, null, 'claude', null, ['--phone-default', '1']);
  try {
    const sessionId = randomUUID(), hold = join(h.state, 'hold');
    h.setConf({sessionId});
    const first = await h.launch('initial', {accessMode:'open'});
    await h.terminal(first.body.taskId);
    const cwd = (await h.facts(first.body.taskId)).cwd;
    writeClaudeSession(h.home, sessionId, cwd);
    writeFileSync(join(cwd, 'hello.py'), 'first');
    writeFileSync(hold, '1');
    h.setConf({sessionId, hold});
    const resume = () => h.launch('continue', {sharedSession:true, adoptSessionId:sessionId});
    const next = await resume();
    assert.equal(next.status, 200, next.text);
    const id = next.body.taskId;
    await wait(async () => h.argvLines().length >= 2);
    assert.equal((await h.facts(id)).accessMode, 'open');
    writeFileSync(join(cwd, 'hello.js'), 'second');
    rmSync(hold);
    await h.terminal(id);
    const files = await h.call('/local/v1/tasks/' + id + '/artifacts');
    assert.deepEqual(files.body.items.map(x => x.path), ['hello.js']);
    // Recreate the pre-fix ledger after a restart. A different file in
    // the same time window must not be attributed to this reply.
    await h.restart(() => {
      const file = join(h.state, 'ledger.json');
      const ledger = JSON.parse(readFileSync(file));
      const old = ledger.tasks[id];
      delete ledger.sessionModes[sessionId];
      delete old.privateWorkspace;
      delete old.accessMode;
      delete old.artifactManifest;
      old.baseline = [];
      old.publicMessages.push({nativeTurnId:old.nativeTurnId, role:'tool', toolName:'Write',
        toolStatus:'COMPLETED', text:'Write ' + join(cwd, 'hello.js')});
      writeFileSync(file, JSON.stringify(ledger));
    });
    assert.equal((await h.facts(id)).accessMode, 'open');
    const recovered = await h.call('/local/v1/tasks/' + id + '/artifacts');
    assert.deepEqual(recovered.body.items.map(x => x.path), ['hello.js']);
    const mode = await h.call('/local/v1/tasks/' + id + '/commands',
      {requestKey:'change-mode', intent:'ACCESS_MODE', accessMode:'phone'});
    assert.equal(mode.body.state, 'APPLIED');
    const last = await resume();
    assert.equal(last.status, 200, last.text);
    await h.terminal(last.body.taskId);
    assert.equal((await h.facts(last.body.taskId)).accessMode, 'phone');
  } finally { h.close(); }
});

test('ordinary handoff snapshots one session, survives live appends and launches with local files', async () => {
  const source = await serve(), target = await serve({}, null, 'claude', null, ['--phone-default', '1']);
  try {
    const id = randomUUID();
    writeClaudeSession(source.home, id, source.project);
    const file = join(source.home, '.claude', 'projects', 'proj-a', 'session-' + id + '.jsonl');
    const append = (type, content) => appendFileSync(file, JSON.stringify({ type, message: { content } }) + '\n');
    const image = Buffer.alloc(145000, 7);
    append('user', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.toString('base64') } }]);
    append('assistant', [{ type: 'thinking', thinking: 'private' }, { type: 'tool_use', name: 'Read', input: { path: 'private' } }]);
    append('user', [{ type: 'tool_result', content: 'private' }]);
    append('assistant', 'done');
    const url = '/local/v1/history/sessions/' + id + '?engine=claude&handoffCount=20&handoffFiles=';
    const text = await source.call(url + '0');
    assert.equal(text.status, 200, text.text);
    assert.deepEqual(Object.keys(text.body.handoff), ['preview']);
    assert.match(text.body.handoff.preview, /done/);
    assert.doesNotMatch(text.body.handoff.preview, /private/);
    const localFile = join(source.project, 'original.txt');
    writeFileSync(localFile, 'unchanged');
    appendFileSync(file, JSON.stringify({type:'attachment', attachment:{type:'file', content:{
      file:{filePath:localFile, content:'unchanged', startLine:1, numLines:1, totalLines:1}
    }}}) + '\n');
    const all = url.replace('Count=20', 'Count=all');
    const plain = await source.call(all + '0&handoffFormat=md');
    assert.equal(plain.body.handoff.preview, 'conversation.md');
    const entries = handoffEntries(Buffer.from(plain.body.handoff.dataBase64, 'base64'));
    assert.deepEqual(entries.map(([name]) => name), ['conversation.md']);
    assert.match(entries[0][1].toString(), /original user turn[\s\S]*done/);
    const local = await source.call(all + '1&handoffFormat=local');
    assert.equal(local.body.handoff.format, 'local');
    assert.ok(Buffer.from(local.body.handoff.dataBase64, 'base64').includes(pathToFileURL(realpathSync(localFile)).href));
    const first = (await source.call(url + '1')).body.handoff;
    append('assistant', 'late');
    const tail = '&handoffIndex=1&handoffRef=' + first.sha256;
    assert.equal((await source.call(url + '0' + tail)).status, 400);
    assert.equal((await source.call(url.replace('handoffCount=20','handoffCount=10') + '1' + tail)).status, 409);
    const last = (await source.call(url + '1' + tail)).body.handoff;
    const bytes = Buffer.concat([first,last].map(r => Buffer.from(r.dataBase64, 'base64')));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), first.sha256);
    const path = '/local/v1/material-uploads', uploadKey = randomUUID(), sha256 = first.sha256;
    const begin = await target.call(path, { uploadKey, name:'session.zip', sha256, sizeBytes: bytes.length,
      mediaType: 'application/vnd.xagt.session+zip', target: {engineId:'claude', projectId:'workspace'} });
    assert.equal(begin.status, 200, begin.text);
    const up = path + '/' + uploadKey;
    assert.equal((await target.call(up + '/chunks/0', {dataBase64: bytes.toString('base64'), chunkDigest:sha256})).status, 200);
    const sealed = await target.call(up + '/seal', {sha256});
    assert.equal(sealed.body.handoffReady, true, sealed.text);
    const options = { accessMode: 'workspace', sharedSession: true,
      materials: [{materialRef: sealed.body.materialRef, sha256}] };
    const result = await target.launch('continue', options);
    assert.equal(result.status, 200, result.text);
    await target.quiescent(result.body.taskId);
    const prompt = target.argvLines()[0].join('\n');
    const md = prompt.match(/links before continuing: (.*conversation\.md)/)?.[1];
    assert.ok(md, prompt);
    const cwd = realpathSync((await target.facts(result.body.taskId)).cwd);
    assert.equal(dirname(dirname(realpathSync(md))), join(cwd, 'materials'));
    assert.deepEqual((await target.call('/local/v1/tasks/' + result.body.taskId + '/artifacts')).body.items, []);
    const body = readFileSync(md, 'utf8');
    assert.match(body, /操作 · Read/);
    assert.doesNotMatch(body, /late|private/);
    assert.deepEqual(readFileSync(join(dirname(md), 'images/1-session.png')), image);
    // The first agent owns its workspace copy, not the source for another turn.
    writeFileSync(md, 'edited locally');
    const again = await target.launch('reuse', options);
    assert.equal(again.status, 200, again.text);
    await target.quiescent(again.body.taskId);
    const second = target.argvLines()[1].join('\n').match(/links before continuing: (.*conversation\.md)/)?.[1];
    assert.notEqual(second, md);
    assert.equal(readFileSync(second, 'utf8'), body);
    writeFileSync(join(target.state, 'materials', uploadKey + '.zip'), Buffer.alloc(bytes.length));
    const changed = await target.launch('changed', options);
    assert.equal(changed.status, 409, changed.text);
    assert.equal(target.argvLines().length, 2);
  } finally { source.close(); target.close(); }
});

test('Devin handoff reads only the selected chain, including an image-only message', async () => {
  const h = await serve();
  try {
    const id = randomUUID(), folder = join(h.home,'.local','share','devin','cli');
    mkdirSync(folder,{recursive:true});
    const db = new DatabaseSync(join(folder,'sessions.db'));
    db.exec('CREATE TABLE sessions (id,title,working_directory,last_activity_at,hidden,main_chain_id); CREATE TABLE message_nodes(session_id,node_id,parent_node_id,chat_message,created_at)');
    db.prepare('INSERT INTO sessions VALUES (?,?,?,1,0,3)').run(id,'demo',h.project);
    const insert = db.prepare('INSERT INTO message_nodes VALUES (?,?,?,?,1)');
    insert.run(id,1,null,JSON.stringify({role:'user',images:[{base64_data:'cGhvdG8=',mime_type:'image/png'}]}));
    insert.run(id,2,1,JSON.stringify({role:'assistant',content:'abandoned'}));
    insert.run(id,3,1,JSON.stringify({role:'assistant',content:'current'}));
    db.close();
    const page = await h.call('/local/v1/history/sessions/' + id + '?engine=devin&handoffCount=10&handoffFiles=1');
    assert.equal(page.status, 200, page.text);
    const zip = Buffer.from(page.body.handoff.dataBase64,'base64');
    assert.ok(zip.includes('current') && zip.includes('photo') && !zip.includes('abandoned'));
  } finally { h.close(); }
});

test('Mac peer cards are current shared inputs only and the first valid response wins',
    {skip:process.platform !== 'darwin'}, async () => {
  const h = await serve();
  try {
    const hold = join(h.state,'hold');
    writeFileSync(hold,'');
    h.setConf({hold});
    const launch = await h.launch('shared input',{sharedSession:true});
    assert.equal(launch.status,200,launch.text);
    const id = launch.body.taskId, path = '/local/v1/tasks/'+id;
    await wait(async () => (await h.facts(id)).nativeSessionId);
    const current = await h.facts(id);
    const cards = async () => (await h.call(path+'?memberInputs=1')).body.memberInputs;
    const input = path+'/input-requests';
    const raised = await h.call(input,{inputRequestId:'q1',method:'item/requestApproval',
      title:'Continue?',options:['yes','no']});
    assert.equal(raised.status,200,raised.text);
    assert.equal((await h.facts(id)).memberInputs,undefined);
    assert.deepEqual((await cards()).map(q=>q.inputRequestId),['q1']);
    const send = (key,extra={}) => h.call(input+'/q1/responses',{
      requestKey:key,memberInput:true,...pins(current),response:{decision:'yes'},...extra});
    assert.equal((await send('stale',{targetCommandId:'old'})).body.code,'NATIVE_TARGET_CHANGED');
    const replies = await Promise.all([send('first'),send('second')]);
    assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
    assert.equal(replies.find(r=>r.status===409).body.code,'NATIVE_INPUT_EXPIRED');
    assert.equal((await send(replies[0].status===200?'first':'second')).body.state,'ACKNOWLEDGED');
    assert.deepEqual(await cards(),[]);
  } finally { await h.close(); }
});
