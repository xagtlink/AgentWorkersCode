import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('failed setup removes its Grok runtime before the next test and preserves other homes', () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-cleanup-'));
  try {
    mkdirSync(join(root, 'cb-home-unrelated'));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import test from 'node:test';
      import { mkdirSync, readdirSync } from 'node:fs';
      import { join } from 'node:path';
      import { fixtureDir, spawnFixture } from './fixture-resources.mjs';
      const root = process.argv[1];
      test('fail during setup', () => {
        const home = fixtureDir(join(root, 'cb-home-'));
        mkdirSync(join(home, '.grok', 'runtime'), { recursive: true });
        spawnFixture(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
        throw new Error('intentional setup failure');
      });
      test('check teardown', () => {
        console.log('remaining=' + JSON.stringify(readdirSync(root)));
      });
    `, root], { cwd: import.meta.dirname, env, encoding: 'utf8', timeout: 10000 });
    assert.ifError(probe.error);
    assert.equal(probe.status, 1);
    assert.match(probe.stdout, /intentional setup failure/);
    assert.ok(probe.stdout.includes('remaining=["cb-home-unrelated"]'), probe.stdout);
    assert.deepEqual(readdirSync(root), ['cb-home-unrelated']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
