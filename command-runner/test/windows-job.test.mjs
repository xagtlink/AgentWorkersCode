import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CommandRunner } from '../runner.mjs';

async function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'job-test-'));
  const runner = new CommandRunner({ state: join(workspace, 'state'), token: randomUUID() });
  t.after(async () => {
    await runner.close();
    await rm(workspace, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 });
  });
  runner.register({ contextId: 'job', workspace, binding: { generation: 'test' } });
  const run = async (script, expected = 'UNKNOWN') => {
    const request = { contextId: 'job', requestKey: randomUUID(), argv: [process.execPath, '-e', script] };
    const { commandId } = runner.create(request);
    for (let i = 0; i < 500; i++) {
      await delay(20);
      const result = runner.command(commandId);
      if (result.finishedAt) {
        assert.equal(result.status, expected);
        assert.equal(runner.create(request).commandId, commandId);
        assert.equal((await runner.stopContext('job', 'stop')).quiescent, expected === 'SUCCEEDED');
        return result;
      }
    }
    assert.fail('command did not settle');
  };
  return { workspace, run };
}

if (process.platform === 'win32') {
  const { WindowsJob } = await import('../../pi/dist/control/ownership.js');

  test('brief Job accounting lag after a normal exit settles before the final query', async t => {
    const { run } = await fixture(t);
    const active = WindowsJob.prototype.active;
    let queries = 0;
    t.mock.method(WindowsJob.prototype, 'active', function () {
      // The first query gates dispatch. Delay the first post-exit observation.
      if (++queries === 2) return 2;
      return active.call(this);
    });
    const result = await run('process.exit(0)', 'SUCCEEDED');
    assert.equal(result.stopProof.groupExited, true);
    assert.ok(queries >= 4);
  });

  test('a failed Job query cannot release the input gate', async t => {
    const { workspace, run } = await fixture(t);
    t.mock.method(WindowsJob.prototype, 'active', () => { throw new Error('query unavailable'); });
    const result = await run("require('node:fs').writeFileSync('should-not-run', 'x')");
    assert.equal(result.stopProof.observationFailed, true);
    assert.equal(result.stopProof.groupExited, false);
    assert.equal(existsSync(join(workspace, 'should-not-run')), false);
  });

  test('a successful parent exit with a live descendant stays uncertain even after draining', async t => {
    const { workspace, run } = await fixture(t);
    const writer = "setInterval(() => require('node:fs').appendFileSync('beat', 'x'), 15)";
    const result = await run(`
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}],
        { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      setInterval(() => { if (require('node:fs').existsSync('beat')) process.exit(0); }, 20);
    `);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stopProof.groupExited, true);
    const path = join(workspace, 'beat');
    const length = readFileSync(path).length;
    await delay(120);
    assert.equal(readFileSync(path).length, length);
  });
}
