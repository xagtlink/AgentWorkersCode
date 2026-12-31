// Exercise the Windows entry point with disposable state and no vendor CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../Run-NativeWorker.ps1', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'windows-launcher-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 }));
  const state = join(root, '状态 state');
  const project = join(root, '项目 source $(echo hello)');
  await mkdir(state);
  await mkdir(project);
  const token = randomBytes(32).toString('hex');
  const env = {
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    TEMP: root, TMP: root, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
    GATEWAY_WORKER_DROP_DIR: join(root, 'cards'),
    WORKER_LOCAL_TOKEN: token, MODEL_NAME: 'fixture', MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
  };
  const shell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const options = { cwd: root, env, windowsHide: true };
  function run(args, extra = {}) {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', script, ...args],
      { ...options, env: { ...env, ...extra }, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert(!result.stdout.includes(token) && !result.stderr.includes(token));
    return result;
  }
  return { root, state, project, token, shell, options, run };
}

if (process.platform === 'win32') {
  test('Windows launcher rejects invalid ports, missing credentials and incomplete bindings', async t => {
    const { run, state, project } = await fixture(t);
    for (const [args, env, pattern] of [
      [['-Port', '-1'], {}, /Port must be between/],
      [['-Port', '65536'], {}, /Port must be between/],
      [[], { WORKER_LOCAL_TOKEN: '' }, /Configure WORKER_LOCAL_TOKEN/],
      [['-Initialize'], {}, /Initialize requires/],
      [['-Initialize', '-Project', project], { MODEL_BASE_URL: '' }, /Explicit model/],
    ]) {
      const result = run(['-Engine', 'pi', '-State', state, ...args], env);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, pattern);
    }
  });

  test('Windows launcher preserves argv, refuses reinitialization and starts the selected host', async t => {
    const { run, root, state, project } = await fixture(t);
    const host = join(root, 'fixture host.ps1');
    const calls = join(root, 'calls.jsonl');
    await writeFile(host, [
      '$row = @{ argv = $args; tokenPresent = [bool]$env:WORKER_LOCAL_TOKEN }',
      '$row | ConvertTo-Json -Compress | Add-Content -Encoding UTF8 -LiteralPath $env:FIXTURE_CALLS',
      "if ($args[0] -eq 'init') { New-Item -Path (Join-Path $args[2] 'registry.json') -ItemType File | Out-Null }",
      '$global:LASTEXITCODE = 0',
    ].join('\r\n'));
    const readCalls = async () => (await readFile(calls, 'utf8')).replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(JSON.parse);
    const args = ['-Engine', 'codex', '-State', state, '-CodexHostExecutable', host];
    const init = [...args, '-Initialize', '-Project', project, '-ProjectId', 'fixture', '-CodexExecutable', 'fake codex.exe'];
    const env = { FIXTURE_CALLS: calls };
    const result = run(init, env);
    assert.equal(result.status, 0, result.stderr);
    const rows = await readCalls();
    assert.deepEqual(rows.map(row => row.argv[0]), ['init', 'serve']);
    assert(rows.every(row => row.tokenPresent));
    assert.equal(rows[0].argv[rows[0].argv.indexOf('--project') + 1], project);
    assert.equal(rows[0].argv[rows[0].argv.indexOf('--executable') + 1], 'fake codex.exe');
    const repeat = run(init, env);
    assert.notEqual(repeat.status, 0);
    assert.match(repeat.stderr, /State is already initialized/);
    assert.equal((await readCalls()).length, 2);
    assert.equal(run(args, env).status, 0);
    assert.deepEqual((await readCalls()).map(row => row.argv[0]), ['init', 'serve', 'serve']);
  });

  test('Windows launcher initializes real Pi and serves matching native identities', async t => {
    const { WindowsJob } = await import('../pi/dist/control/ownership.js');
    const { state, project, token, shell, options } = await fixture(t);
    await writeFile(join(project, 'README.md'), 'launcher fixture\n');
    for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']]) {
      execFileSync('git', ['-C', project, ...args], { ...options, stdio: 'ignore' });
    }
    // Gate the launcher until it belongs to the test Job. Closing it cannot
    // leave a listening descendant or touch a pre-existing Link process.
    const job = new WindowsJob();
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "if ([Console]::ReadLine() -ne 'go') { exit 1 }; & $env:FIXTURE_SCRIPT -Engine pi -State $env:FIXTURE_STATE -Initialize -Project $env:FIXTURE_PROJECT -ProjectId fixture"],
    { ...options, env: { ...options.env, FIXTURE_SCRIPT: script, FIXTURE_STATE: state, FIXTURE_PROJECT: project } });
    let output = '', error = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
    try {
      job.assign(child.pid);
      child.stdin.end('go\n');
      let url;
      for (let n = 0; n < 1500 && !url; n++) {
        assert.equal(child.exitCode, null, error);
        const ready = output.match(/^LOCAL_TASK_READY (.+)\r?\n/m);
        if (ready) url = JSON.parse(ready[1]).url;
        else await delay(20);
      }
      assert.match(url ?? '', /^http:\/\/127\.0\.0\.1:\d+$/, error);
      const headers = { authorization: 'Bearer ' + token };
      const get = async path => {
        const result = await fetch(url + path, { headers, signal: AbortSignal.timeout(5000) });
        assert.equal(result.status, 200);
        return result.json();
      };
      const identity = await get('/local/v1/identity');
      const manifest = await get('/worker-host/v1/manifest');
      assert.ok(identity.storeId);
      assert.equal(manifest.storeId, identity.storeId);
      assert.equal(manifest.executionProfile, 'native');
      assert(!output.includes(token) && !error.includes(token));
    } finally {
      child.stdin.destroy();
      try { assert.equal(await job.stop(), true); }
      finally {
        job.close();
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
      }
    }
  });
}
