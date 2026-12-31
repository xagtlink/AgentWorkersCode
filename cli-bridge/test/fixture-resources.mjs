import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { afterEach } from 'node:test';

// These suites run sequentially in separate test workers. Track exact paths
// from creation, even when setup fails before a fixture can return close().
const directories = new Set();
const children = new Set();

export function fixtureDir(prefix) {
  const dir = mkdtempSync(prefix);
  directories.add(dir);
  return dir;
}

export function spawnFixture(...args) {
  return trackFixtureChild(spawn(...args));
}

export function trackFixtureChild(child) {
  children.add(child);
  child.once('close', () => children.delete(child));
  return child;
}

function removeDirectories() {
  for (const dir of directories) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    directories.delete(dir);
  }
}

async function cleanup() {
  // Wait for open handles to close before removing HOME, state and project.
  await Promise.all([...children].map(child => new Promise(resolve => {
    child.once('close', resolve);
    child.kill('SIGKILL');
  })));
  removeDirectories();
}

afterEach(cleanup);

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, async () => {
    try { await cleanup(); } finally { process.exit(code); }
  });
}
