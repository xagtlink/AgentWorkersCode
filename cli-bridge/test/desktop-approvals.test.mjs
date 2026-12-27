import test from 'node:test';
import assert from 'node:assert/strict';
import { privateApprovals, commandTitle } from '../adapters/codex-desktop/approvals.mjs';
import { pendingCommand } from '../adapters/claude-desktop/approval.mjs';

const params = { threadId: 'thread', turnId: 'turn', itemId: 'item', command: 'printf test',
  cwd: '/work', availableDecisions: ['accept', 'decline'] };
function fixture() {
  const sent = [], rows = [];
  let target = params;
  const channel = privateApprovals({ current: () => target, write: (...a) => sent.push(a), emit: row => rows.push(row) });
  return { sent, rows, channel, rotate: () => { target = { ...params, turnId: 'next' }; },
    send: (extra = {}) => channel.receive({ method: 'item/commandExecution/requestApproval', id: 0, params: { ...params, ...extra } }),
    finish: () => channel.receive({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 0 } }) };
}

test('Codex binds a single phone decision to a command, even with numeric request ID zero', () => {
  for (const decision of ['允许', '拒绝']) {
    const f = fixture();
    f.send(); f.send();
    assert.equal(f.rows.length, 1);
    assert.match(f.rows[0].title, /printf test/);
    assert.equal(f.channel.decide(f.rows[0].id, decision), true);
    assert.equal(f.channel.decide(f.rows[0].id, '允许'), false);
    assert.deepEqual(f.sent, [[0, decision === '允许' ? 'accept' : 'decline']]);
    assert.equal(f.rows[1].type, 'interaction_closed');
  }
});

test('Codex never approves an ambiguous command or a different or resolved turn', () => {
  for (const extra of [{ threadId: 'wrong' }, { turnId: 'wrong' }, { additionalPermissions: {} },
    { command: 'x'.repeat(512) }, { command: 'x\u202ey' }, { availableDecisions: ['acceptForSession'] },
    { availableDecisions: {} }, { environmentId: 'remote' }, { kind: 'network' }]) {
    const f = fixture();
    f.send(extra);
    assert.deepEqual(f.sent, [[0, 'decline']]);
    assert.equal(f.rows.length, 0);
  }
  const f = fixture();
  f.send(); f.rotate();
  assert.equal(f.channel.decide(f.rows[0].id, '允许'), false);
  f.finish();
  assert.equal(f.rows.at(-1).type, 'interaction_closed');
  assert.equal(f.channel.decide(f.rows[0].id, '允许'), false);
  assert.deepEqual(f.sent, []);
  assert.equal(commandTitle({ ...params, networkApprovalContext: {} }), null);
});

test('Claude review can only name one outstanding Bash command from the authorized transcript', () => {
  const call = id => JSON.stringify({type:'assistant', message:{content:[{type:'tool_use', id, name:'Bash', input:{command:'pwd'}}]}});
  const result = JSON.stringify({type:'user', message:{content:[{type:'tool_result',tool_use_id:'a'}]}});
  assert.equal(pendingCommand(call('a')), 'pwd');
  assert.equal(pendingCommand([call('a'), call('b')].join('\n')), undefined);
  assert.equal(pendingCommand([call('a'), result].join('\n')), undefined);
});

test('Codex maps a negative answer to cancel when decline is unavailable', () => {
  const f = fixture();
  f.send({ kind: 'command', environmentId: 'local', availableDecisions: [
    'accept', { acceptWithExecpolicyAmendment: {} }, 'cancel',
  ] });
  assert.equal(f.channel.decide(f.rows[0].id, '拒绝'), true);
  assert.deepEqual(f.sent, [[0, 'cancel']]);
});
