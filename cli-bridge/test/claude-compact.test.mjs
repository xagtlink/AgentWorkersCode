import test from 'node:test';
import assert from 'node:assert/strict';
import { compactClaude } from '../adapters/claude-compact.mjs';

const sessionId = 'native-session';
const boundary = { type: 'system', subtype: 'compact_boundary', session_id: sessionId,
  uuid: 'boundary-id', compact_metadata: { trigger: 'manual' } };
const result = { type: 'result', subtype: 'success', session_id: sessionId, is_error: false };
function replay(rows, exitCode = 0) {
  const program = `for (const row of ${JSON.stringify(rows)}) console.log(JSON.stringify(row));
    process.exitCode = ${exitCode};`;
  return compactClaude({ cmd: process.execPath, pre: ['--eval', program, '--'] }, { sessionId, cwd: process.cwd() });
}

test('manual Claude compaction requires same-session ordered evidence and a clean exit', async () => {
  for (const rows of [
    [{ ...boundary, compact_metadata: { trigger: 'auto' } }, result],
    [{ ...boundary, session_id: 'another' }, result],
    [boundary, { ...result, session_id: 'another' }],
    [result, boundary],
    [boundary, { ...result, is_error: true }],
    [{ ...boundary, uuid: '' }, result],
  ]) await assert.rejects(replay(rows), { message: 'COMPACTION_UNCONFIRMED' });
  await assert.rejects(replay([boundary, result], 1), { message: 'COMPACTION_UNCONFIRMED' });
  await assert.rejects(replay([{ ...result, is_error: true }]), { message: 'CLAUDE_COMPACTION_FAILED' });
});
