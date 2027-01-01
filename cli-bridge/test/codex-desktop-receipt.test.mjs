import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { receiptReader, keepWaitingForReceipt } from '../adapters/codex-desktop/receipt.mjs';

function fixture() {
  const state = { now: 0, reads: [], compact: [], full: [] };
  state.poll = receiptReader(async (method, params) => {
    assert.equal(method, 'thread/turns/list');
    assert.equal(params.threadId, 'thread');
    assert.equal(params.sortDirection, 'desc');
    const full = params.itemsView === 'full';
    state.reads.push(full ? 'full' : 'summary');
    if (full) {
      assert.equal(params.limit, 4);
      if (state.error) throw new Error('read failed');
    }
    return { data: full ? state.full : state.compact };
  }, 'thread', 'mine', () => state.now);
  return state;
}

const turn = (id, status, items = []) => ({ id, status, items });
test('most recent exact message wins over an interrupted run without extra reads', async () => {
  const f = fixture();
  f.compact = [turn('new', 'completed', [{ clientId: 'mine' }]),
    turn('old', 'interrupted', [{ clientUserMessageId: 'mine' }])];
  assert.equal((await f.poll()).id, 'new');
  assert.deepEqual(f.reads, ['summary']);
});

test('steering id missing from summary binds the right turn and keeps the display projection', async () => {
  const f = fixture();
  f.compact = [turn('other', 'completed'), turn('target', 'inProgress')];
  f.full = [turn('target', 'inProgress', [{ clientUserMessageId: 'mine' }, { type: 'agentMessage', text: 'commentary' }])];
  assert.deepEqual(await f.poll(), f.compact[1]);
  f.compact[1] = turn('target', 'completed', [{ type: 'agentMessage', text: 'final' }]);
  assert.deepEqual(await f.poll(), f.compact[1]);
  assert.deepEqual(f.reads, ['summary', 'full', 'summary']);
});

test('a different user message is never accepted, and a slow turn gets a bounded recheck', async () => {
  const f = fixture();
  f.compact = [turn('a', 'inProgress')];
  f.full = [turn('a', 'inProgress', [{ clientId: 'other' }])];
  assert.equal(await f.poll(), undefined);
  assert.equal(await f.poll(), undefined);
  f.now = 5500;
  f.full[0].items.push({ clientId: 'mine' });
  assert.equal((await f.poll()).id, 'a');
  assert.deepEqual(f.reads, ['summary', 'full', 'summary', 'summary', 'full']);
});

test('a rejected detail read cannot prevent a later summary match', async () => {
  const f = fixture();
  f.compact = [turn('a', 'inProgress')];
  f.error = true;
  await assert.rejects(f.poll(), /read failed/);
  f.compact = [turn('a', 'completed', [{ clientId: 'mine' }])];
  assert.equal((await f.poll()).status, 'completed');
  assert.deepEqual(f.reads, ['summary', 'full', 'summary']);
});

test('a new turn appearing between reads waits for its compact projection', async () => {
  const f = fixture();
  f.compact = [turn('old', 'completed')];
  f.full = [turn('next', 'completed', [{ clientId: 'mine' }, { type: 'agentMessage', text: 'internal' }])];
  assert.equal(await f.poll(), undefined);
  f.compact = [turn('next', 'completed', [{ type: 'agentMessage', text: 'final' }])];
  assert.equal(await f.poll(), f.compact[0]);
});

// Exercise the actual stdio wrapper with an isolated fake CLI and wake handler.
function dispatch(t, errorCode = 0, scenario = '') {
  const home = mkdtempSync(join(tmpdir(), 'codex-receipt-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 }));
  const windows = process.platform === 'win32';
  // Windows cannot execute a shebang. Have node.exe run the app-server
  // argument as a script in the isolated cwd. Never open a real codex: URL.
  const codex = windows ? process.execPath : join(home, 'codex');
  if (!windows) writeFileSync(join(home, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(windows ? join(home, 'app-server') : codex, `#!/usr/bin/env node
const trace = s => require('node:fs').appendFileSync('trace', s+'\\n');
if (process.argv[2] === 'queue') { trace('cli-queue'); process.exit(1); }
let cid;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if (!id) return;
  trace(method);
  let result = {}, error;
  const mode = process.env.SCENARIO;
  const fs = require('node:fs');
  if (method === 'turn/start' || method === 'thread/queue/add') fs.writeFileSync('input', JSON.stringify(params.input));
  if (method === 'thread/start') {
    result.thread = {id:'test', model:params.model};
  } else if (method === 'turn/start') {
    cid = params.clientUserMessageId;
    if (mode === 'fresh' && (params.effort !== 'high' || params.input[1]?.type !== 'localImage' || params.input[1]?.path !== '/fixture.png')) {
      error = {code:-32602,message:'missing native model effort or image'};
    }
    result.turn = {id:'turn'};
  } else if (method === 'thread/read') {
    result.thread = {id:'test', model:'old', reasoningEffort:'low', status:{type: !mode || mode === 'wrong' || mode === 'audio-queue' ? 'active' : 'idle'}};
    if (mode !== 'mismatch' && fs.existsSync('settings')) {
      const settings = JSON.parse(fs.readFileSync('settings'));
      result.thread = {id:settings.threadId, model:settings.model, reasoningEffort:settings.effort};
    }
  } else if (method === 'thread/queue/list') {
    result.data = mode === 'busy' ? [{}] : [];
  } else if (method === 'thread/resume') {
    if (mode === 'change') fs.writeFileSync('resume-config', JSON.stringify(params.config ?? null));
    if (mode === 'locked' || mode === 'mismatch') error = {code:-32600,message:'active writer'};
    result.thread = {id:params.threadId};
  } else if (method === 'thread/settings/update') {
    fs.writeFileSync('settings', JSON.stringify(params));
  } else if (method === 'thread/queue/add') {
    cid = params.clientUserMessageId;
    result.queuedSubmission = {clientUserMessageId: mode === 'wrong' ? 'foreign' : cid};
    if (+process.env.ERROR_CODE) error = { code: +process.env.ERROR_CODE, message: 'store error' };
  } else if (method === 'thread/turns/list') {
    const full = params.itemsView === 'full';
    result.data = [{id:'turn',status:'completed',items:[
      {type:'userMessage',clientId: full ? cid : 'other'},
      {type:'agentMessage',id:'msg',text:full ? 'internal' : '完成'}
    ]}];
  }
  console.log(JSON.stringify({id,result,error}));
});
`, { mode: 0o700 });
  const wrapper = fileURLToPath(new URL('../adapters/codex-desktop/app-server-turn.mjs', import.meta.url));
  const preload = windows ? ['--import', new URL('./fixture-codex-wake.mjs', import.meta.url).href] : [];
  const run = spawnSync(process.execPath, [...preload, wrapper, '--codex', codex, ...(scenario === 'fresh' ? ['--image','/fixture.png'] : ['--session', 'test']), '--prompt', scenario.startsWith('audio-') ? 'file header: voice' : 'fixture',
    ...(scenario.startsWith('audio-') ? ['--audio','/note.wav','--audio-model',
      scenario === 'audio-fallback' ? 'other' : 'old', '--audio-header', 'file header: '] : []),
    ...(scenario === 'change' ? ['--config-json', JSON.stringify({
      hooks: {}, mcp_servers: { files: { command: '/fixture', env: { PAC_TASK_ID: 't1' } } },
    })] : []),
    ...(scenario && scenario !== 'wrong' && !scenario.startsWith('audio-') ? ['--model', 'model-one', '--effort', 'high'] : [])], {
    cwd: home, encoding: 'utf8', timeout: 7000,
    env: { PATH: home + delimiter + dirname(process.execPath), HOME: home, USERPROFILE: home,
      SCENARIO: scenario, ERROR_CODE: String(errorCode) },
  });
  assert.equal(run.status, 0, run.stderr);
  if (windows) {
    const wake = join(home, 'wake');
    if (scenario !== 'audio-queue' && (scenario || errorCode)) assert.equal(existsSync(wake), false);
    else assert.deepEqual(JSON.parse(readFileSync(wake, 'utf8')), ['/c', 'start', '""', 'codex://threads/wake/test']);
  }
  if (scenario === 'change') assert.deepEqual(JSON.parse(readFileSync(join(home, 'resume-config'), 'utf8')), {
    mcp_servers: { files: { command: '/fixture', env: { PAC_TASK_ID: 't1' } } },
  });
  return {
    input: existsSync(join(home, 'input')) && JSON.parse(readFileSync(join(home, 'input'), 'utf8')),
    calls: readFileSync(join(home, 'trace'), 'utf8').trim().split('\n'),
    events: run.stdout.trim().split('\n').map(line => JSON.parse(line)),
  };
}

test('the stdio wrapper queues once and emits only the matching compact reply', t => {
  const { calls, events } = dispatch(t);
  assert.deepEqual(calls, ['initialize', 'thread/read', 'thread/queue/list', 'thread/queue/add', 'thread/turns/list', 'thread/turns/list']);
  assert.deepEqual(events.map(e => e.type), ['init', 'queued', 'turn_started', 'delta', 'result']);
  assert.equal(events[3].text, '完成');
  assert.equal(events[4].subtype, 'success');
  assert.equal(events[4].result, '完成');
});

test('queue RPC failures never retry via a second protocol', t => {
  const failure = dispatch(t, -32000);
  assert.deepEqual(failure.calls, ['initialize', 'thread/read', 'thread/queue/list', 'thread/queue/add']);
  assert.equal(failure.events.at(-1).subtype, 'error');
  assert.deepEqual(dispatch(t, -32601).calls, ['initialize', 'thread/read', 'thread/queue/list', 'thread/queue/add']);
  const wrong = dispatch(t, 0, 'wrong');
  assert.equal(wrong.events.at(-1).admission, 'UNCONFIRMED');
  assert.equal(wrong.events.some(e => e.type === 'queued'), false);
});

test('an idle desktop resume starts one native turn on the original thread', t => {
  const {calls,events} = dispatch(t, 0, 'change');
  assert.deepEqual(calls, ['initialize','thread/read','thread/queue/list','thread/resume',
    'turn/start','thread/turns/list','thread/turns/list']);
  assert.equal(events.at(-1).subtype, 'success');
});

for (const scenario of ['busy','locked','mismatch']) {
  test('no enqueue or fallback with an unconfirmed desktop override: ' + scenario, t => {
    const {calls, events} = dispatch(t, 0, scenario);
    assert.equal(calls.includes('thread/queue/add'), false);
    assert.equal(calls.includes('cli-queue'), false);
    assert.equal(events.at(-1).admission, 'PREPARING');
    if (scenario !== 'mismatch') assert.equal(calls.includes('thread/settings/update'), false);
    assert.equal(events.at(-1).subtype, scenario === 'busy' ? 'error' : 'locked');
  });
}


test('fresh desktop thread starts native first turn with image and effort before releasing the server', t => {
  const { calls, events } = dispatch(t, 0, 'fresh');
  assert.deepEqual(calls, ['initialize', 'thread/start', 'turn/start', 'thread/turns/list', 'thread/turns/list']);
  assert.equal(events.at(-1).subtype, 'success');
});

test('receipt timeout extends for a running turn or our exact message behind an open turn', async () => {
  const active = { status: 'inProgress' };
  const projected = { status: 'interrupted', completedAt: null };
  for (const turn of [active, projected]) {
    assert.equal(await keepWaitingForReceipt(turn), true);
    assert.equal(await keepWaitingForReceipt(null, async () => true, async () => ({data:[turn]})), true);
  }
  assert.equal(await keepWaitingForReceipt(null, async () => false, async () => ({data:[active]})), false);
  for (const turn of [{status:'completed'}, {...projected, error:'failed'}, {...projected, completedAt:1}]) {
    assert.equal(await keepWaitingForReceipt(turn), false);
    assert.equal(await keepWaitingForReceipt(null, async () => true, async () => ({data:[turn]})), false);
  }
  assert.equal(await keepWaitingForReceipt(null, async () => true, async () => { throw Error(); }), false);
});

for (const scenario of ['audio-idle', 'audio-queue', 'audio-fallback']) {
  test('desktop audio follows the current model, with a single submission: ' + scenario, t => {
    const { input, calls, events } = dispatch(t, 0, scenario);
    assert.equal(events.at(-1).subtype, 'success');
    assert.deepEqual(calls.filter(c => c === 'turn/start' || c === 'thread/queue/add'),
      [scenario === 'audio-queue' ? 'thread/queue/add' : 'turn/start']);
    assert.deepEqual(input, scenario === 'audio-fallback'
      ? [{ type:'text', text:'file header: voice' }]
      : [{ type:'text', text:'voice' }, { type:'localAudio', path:'/note.wav' }]);
  });
}
