import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloudFileAllowed } from '../dist/engine/cloud-files.js';

test('hosted Pi edits only ordinary files in the selected GitHub checkout', t => {
  const root = mkdtempSync(join(tmpdir(), 'sage-cloud-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const operation = '1c58e703-9009-4845-be79-9293d456fde1';
  const checkout = 'jobs/' + operation;
  mkdirSync(join(root, checkout), { recursive: true });
  writeFileSync(join(root, checkout, 'README.md'), 'project');
  const admit = (tool, file) => cloudFileAllowed(root, operation, tool, file);
  assert.ok(admit('read', checkout + '/README.md'));
  assert.ok(admit('write', checkout + '/src/main/java/Editor.java'));
  assert.equal(admit('read', 'README.md'), false);
  assert.equal(admit('write', checkout + '/.git/config'), false);
  assert.equal(admit('bash', checkout + '/README.md'), false);
  assert.equal(admit('read', join(root, checkout, 'README.md')), false);
});
