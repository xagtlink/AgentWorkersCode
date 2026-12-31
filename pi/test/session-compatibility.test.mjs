import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../dist/host/server.js';
import { hash } from '../dist/host/store.js';
import { compatibleSession, sessionCompatibility } from '../dist/host/session-compatibility.js';

const guard = t => ({ generation: t.generation, nativeSessionId: t.nativeSessionId, targetCommandId: t.currentCommandId });
async function settled(host, id, command) {
  for (let n = 0; n < 500; n++) {
    const t = host.store.task(id);
    if (t.currentCommandId === command && t.nativeIdle) {
      assert.equal(t.state, 'SUCCEEDED');
      return t;
    }
    await delay(50);
  }
  assert.fail('turn did not settle');
}

test('Pi session contract distinguishes a reader-compatible SDK update from an unknown format', () => {
  const task = { taskId: 'task', nativeSessionId: 'session', generation: 'gen', segmentId: 'seg',
    engineId: 'sage-pi', engineVersion: '1.4.0', engineBindingDigest: hash('old build') };
  const stamp = sessionCompatibility(task, 'store');
  const seal = { segmentId: 'seg', nativeSessionId: 'session', engineVersion: task.engineVersion, sessionCompatibility: stamp };
  assert.ok(compatibleSession(task, seal, 'store', '1.5.0'));
  assert.equal(compatibleSession(task, seal, 'store', '2.0.0'), false);
  assert.equal(compatibleSession(task, seal, 'different-store', '1.5.0'), false);
  for (const edit of [{ generation: 'wrong' }, { engineId: 'other' }, { executionMode: 'CONTEXT_ONLY' },
    { engineBindingDigest: hash('substitution') }, { executionProfile: 'other' }]) {
    assert.equal(compatibleSession({ ...task, ...edit }, seal, 'store', '1.5.0'), false);
  }
  for (const edit of [{ schemaVersion: 'future' }, { fileVersion: 99 }, { writerDigest: hash('substitution') }]) {
    assert.equal(compatibleSession(task, { ...seal, sessionCompatibility: { ...stamp, ...edit } }, 'store', '1.5.0'), false);
  }
  const unknown = { ...task, engineVersion: '1.0.0' };
  assert.equal(compatibleSession(unknown, { ...seal, engineVersion: '1.0.0', sessionCompatibility: undefined }, 'store', '1.5.0'), false);
});

test('real SDK reads a legacy seal and the next idle seal across different immutable host builds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-upgrade-'));
  const source = fileURLToPath(new URL('../', import.meta.url));
  const project = join(root, 'project');
  const config = { state: join(root, 'state'), token: 'isolated-session-upgrade-fixture' };
  const requests = [];
  const api = createServer(async (req, res) => {
    let body = '';
    for await (const buf of req) body += buf;
    requests.push(JSON.parse(body).messages);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const choice of [{ delta: { role: 'assistant', content: 'answer-' + requests.length }, finish_reason: null },
      { delta: {}, finish_reason: 'stop' }]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: 'fixture-model', choices: [{ index: 0, ...choice }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const saved = { ...process.env };
  let host;
  try {
    await new Promise(done => api.listen(0, '127.0.0.1', done));
    process.env.MODEL_API_KEY = 'fixture-only';
    process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + api.address().port + '/v1';
    process.env.MODEL_NAME = 'fixture-model';
    execFileSync('git', ['init', project], { stdio: 'ignore' });
    execFileSync('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--allow-empty', '-m', 'initial'], { stdio: 'ignore' });
    host = new PiHost(config);
    host.register('fixture', project);
    const spec = { projectId: 'fixture', engineId: 'sage-pi' };
    const { taskId } = host.create({ ...spec, requestKey: 'one', instruction: 'first',
      optionsRevision: host.preflight(spec).optionsRevision });
    const first = await settled(host, taskId, 'one');
    await host.stop(taskId, { ...guard(first), requestKey: 'seal-first', intent: 'STOP' });
    const legacy = host.store.task(taskId);
    delete legacy.completedSessionSeal.sessionCompatibility; // On-disk shape before the contract.
    host.store.save(legacy);
    await host.close();

    // Change the actual host program, not the digest stored in the task.
    const build = join(root, 'upgrade');
    for (const entry of ['dist', 'package-lock.json', 'package.json']) {
      cpSync(join(source, entry), join(build, entry), { recursive: true });
    }
    symlinkSync(join(source, 'node_modules'), join(build, 'node_modules'), 'junction');
    const entry = join(build, 'dist/host/main.js');
    const installed = readFileSync(entry, 'utf8') + '\n// upgraded host\n';
    writeFileSync(entry, installed);
    const { PiHost: Upgraded } = await import(pathToFileURL(join(build, 'dist/host/server.js')).href);
    host = new Upgraded(config);
    assert.notEqual(host.engineBinding.digest, first.engineBindingDigest);
    const follow = { ...guard(legacy), kind: 'NATIVE_FOLLOW_UP', content: 'continue', requestKey: 'two' };
    const submit = () => host.interact(taskId, follow);
    writeFileSync(entry, installed + '// replaced while running\n');
    assert.throws(submit, /ENGINE_BINDING_CHANGED/);
    writeFileSync(entry, installed);
    const bytes = readFileSync(legacy.nativeSessionFile);
    writeFileSync(legacy.nativeSessionFile, Buffer.concat([bytes, Buffer.from('x')]));
    assert.throws(submit, /NATIVE_SESSION_SEAL_CHANGED/);
    const lines = bytes.toString().split('\n');
    for (const edit of [{ version: 99 }, { id: 'unrelated' }, { cwd: project }]) {
      const invalid = [JSON.stringify({ ...JSON.parse(lines[0]), ...edit }), ...lines.slice(1)].join('\n');
      writeFileSync(legacy.nativeSessionFile, invalid);
      const changed = structuredClone(legacy);
      changed.completedSessionSeal.sessionSha256 = hash(invalid);
      host.store.save(changed);
      assert.throws(submit, /SESSION_FORMAT_INCOMPATIBLE/);
    }
    writeFileSync(legacy.nativeSessionFile, bytes);
    host.store.save(legacy);
    const originalBase = process.env.MODEL_BASE_URL;
    process.env.MODEL_BASE_URL += '/changed';
    assert.throws(submit, /MODEL_BINDING_CHANGED/);
    process.env.MODEL_BASE_URL = originalBase;
    assert.equal(requests.length, 1);
    assert.equal(host.store.operation('two'), null);
    assert.equal(submit().reopenedCompletedSession, true);
    const second = await settled(host, taskId, 'two');
    assert.equal(submit().requestKey, 'two');
    assert.equal(second.nativeSessionId, first.nativeSessionId);
    assert.equal(second.engineBindingDigest, host.engineBinding.digest);
    assert.notEqual(second.generation, first.generation);
    assert.ok(requests[1].some(m => m.role === 'assistant' && m.content.includes('answer-1')));
    await host.sweepIdleSessions(Date.parse(second.completedAt) + 600000);
    const parked = host.store.task(taskId);
    assert.equal(parked.completedSessionSeal.sessionCompatibility.writerDigest, host.engineBinding.digest);
    await host.close();
    host = new PiHost(config);
    host.interact(taskId, { ...guard(parked), kind: 'NATIVE_FOLLOW_UP', content: 'again', requestKey: 'three' });
    const third = await settled(host, taskId, 'three');
    assert.equal(third.nativeSessionId, first.nativeSessionId);
    assert.equal(requests.length, 3);
    for (const answer of ['answer-1','answer-2']) {
      assert.ok(requests[2].some(m => m.role === 'assistant' && m.content.includes(answer)));
    }
    const migrations = host.store.events(taskId, '0', 100).items.filter(e => e.kind === 'SESSION_RUNTIME_UPGRADED');
    assert.deepEqual(migrations.map(e => e.fromBinding), [first.engineBindingDigest, second.engineBindingDigest]);
    // The same contract protects paused checkpoints and assignment transitions.
    const pause = await host.command(taskId, { ...guard(third), requestKey: 'pause', intent: 'PAUSE' });
    assert.equal(pause.state, 'APPLIED');
    await host.close();
    host = new Upgraded(config);
    const paused = host.store.task(taskId);
    const resume = { ...guard(paused), requestKey: 'four', intent: 'RESUME' };
    const unsafe = structuredClone(paused);
    unsafe.checkpointManifest.pendingEffects = [{ toolCallId: 'uncertain' }];
    host.store.save(unsafe);
    await assert.rejects(host.command(taskId, resume), /CHECKPOINT_INCOMPATIBLE/);
    host.store.save(paused);
    assert.equal((await host.command(taskId, resume)).resumeVia, 'SESSION_REOPEN');
    const fourth = await settled(host, taskId, 'four');
    assert.equal(fourth.nativeSessionId, first.nativeSessionId);
    await host.sweepIdleSessions(Date.parse(fourth.completedAt) + 600000);
    await host.close();
    host = new PiHost(config);
    await host.transition(taskId, { ...guard(fourth), requestKey: 'five' });
    const fifth = await settled(host, taskId, 'five');
    assert.equal(fifth.nativeSessionId, first.nativeSessionId);
    assert.equal(requests.length, 5);
  } finally {
    await host?.close();
    await new Promise(done => api.close(done));
    for (const key of ['MODEL_API_KEY','MODEL_BASE_URL','MODEL_NAME']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});
