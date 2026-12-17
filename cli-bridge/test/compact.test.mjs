import test from 'node:test';
import assert from 'node:assert/strict';
import { compactContext } from '../adapters/codex/compact.mjs';

const cwd = process.cwd();

function vendor(compactionOutcome) {
  const program = `
    const { createInterface } = require('node:readline');
    const output = value => console.log(JSON.stringify(value));
    createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line);
      if (message.id === undefined) return;
      const threadId = 'session-id';
      if (message.method === 'thread/resume') {
        if ('${compactionOutcome}' === 'locked') return output({id:message.id,error:{message:'thread-store conflict: active writer'}});
        output({ id: message.id, result: { thread: { id: threadId } } });
      } else if (message.method === 'thread/compact/start') {
        output({ id: message.id, result: {} });
        output({ method: 'turn/started', params: { threadId, turn: { id: 'turn-1' } } });
        if (${JSON.stringify(compactionOutcome)} === 'compacted') {
          output({ method: 'item/completed', params: { threadId, turnId: 'turn-1',
            item: { type: 'contextCompaction' } } });
        } else {
          output({ method: 'item/completed', params: { threadId: 'foreign-session',
            turnId: 'turn-1', item: { type: 'contextCompaction' } } });
        }
        output({ method: 'turn/completed', params: { threadId,
          turn: { id: 'turn-1', status: 'completed' } } });
      } else {
        output({ id: message.id, result: {} });
      }
    });
  `;
  return { cmd: process.execPath, pre: ['--eval', program, '--'] };
}

test('returns the native turn only after matching context compaction completes', async () => {
  assert.equal(await compactContext(vendor('compacted'), { cwd, sessionId: 'session-id' }), 'turn-1');
});

test('admission and a completed turn do not prove compaction by themselves', async () => {
  await assert.rejects(compactContext(vendor('foreign'), { cwd, sessionId: 'session-id' }),
    { message: 'COMPACTION_FAILED' });
});

test('a writer conflict reports the owner and never admits compaction', async () => {
  await assert.rejects(compactContext(vendor('locked'), { cwd, sessionId: 'session-id' }),
    { message: 'CODEX_COMPACT_WRITER_BUSY' });
});
