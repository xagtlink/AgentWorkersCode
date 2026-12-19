import test from 'node:test';
import assert from 'node:assert/strict';
import { interruptTurn } from '../adapters/codex-desktop/interrupt.mjs';

test('interrupt only terminates commands from the exact turn, including later pages', async () => {
  const calls = [];
  await interruptTurn(async (method, params) => {
    assert.equal(params.threadId, 'thread');
    calls.push(method);
    if (method === 'thread/turns/list') return { data: ['other', 'mine'].map(id => ({
      id, status: 'inProgress', items: [{ type: 'commandExecution', id }],
    })) };
    if (method === 'turn/interrupt') return assert.equal(params.turnId, 'mine');
    if (method === 'thread/backgroundTerminals/list') return params.cursor
      ? { data: [{ itemId: 'mine', processId: '42' }] }
      : { data: [{ itemId: 'other', processId: '77' }], nextCursor: 'next' };
    assert.equal(method, 'thread/backgroundTerminals/terminate');
    assert.equal(params.processId, '42');
    return { terminated: true };
  }, 'thread', 'mine');
  assert.equal(calls.filter(m => m.endsWith('/terminate')).length, 1);
  assert.equal(calls.filter(m => m === 'turn/interrupt').length, 1);
});

test('a failed ownership read still interrupts the turn without cleaning other terminals', async () => {
  const calls = [];
  await assert.rejects(interruptTurn(async method => {
    calls.push(method);
    if (method === 'thread/turns/list') throw Error('offline');
  }, 'thread', 'mine'), /Missing command history/);
  assert.deepEqual(calls, ['thread/turns/list', 'turn/interrupt']);
});

test('live command IDs survive a lagging history and a rejected termination stays unconfirmed', async () => {
  const stopped = [];
  await assert.rejects(interruptTurn(async (method, params) => {
    if (method === 'thread/turns/list') return { data: [{ id: 'mine', status: 'inProgress', items: [] }] };
    if (method === 'turn/interrupt') return {};
    if (method === 'thread/backgroundTerminals/list') return { data: [
      { itemId: 'old', processId: '21' }, { itemId: 'new', processId: '22' },
    ] };
    stopped.push(params.processId);
    return { terminated: false };
  }, 'thread', 'mine', new Set(['new'])), /unconfirmed/);
  assert.deepEqual(stopped, ['22']);
});
