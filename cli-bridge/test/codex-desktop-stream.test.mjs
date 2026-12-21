import test from 'node:test';
import assert from 'node:assert/strict';
import { answerStream } from '../adapters/codex-desktop/receipt.mjs';

import desktop from '../adapters/codex-desktop/adapter.mjs';

test('turn start emits no answer and queue acknowledgement stays on the main task', () => {
  const messages = [];
  const emit = (...args) => messages.push(args);
  for (const sideQuestion of [true, false]) {
    for (const type of ['turn_started', 'queued']) {
      assert.equal(desktop.spawn.onEvent({type}, {sideQuestion}, emit), null);
    }
  }
  assert.deepEqual(messages, [['assistant', '已排入 Codex 桌面会话队列…']]);
});

function setup() {
  const parts = [];
  const stream = answerStream('thread', s => parts.push(s));
  const item = (text, phase = 'final_answer') => ({type:'agentMessage', id:'msg', text, phase});
  const event = (method, extra) => stream.observe({method, params:{threadId:'thread', turnId:'a', ...extra}});
  const start = extra => event('item/started', {item:item(''), ...extra});
  const add = (delta, extra) => event('item/agentMessage/delta', {itemId:'msg', delta, ...extra});
  const poll = (text, status = 'inProgress') => stream.receipt({id:'a', status, items:text == null ? [] : [item(text)]});
  return {stream, parts, item, event, start, add, poll};
}

test('early answer waits for the matching receipt and never crosses threads or turns', () => {
  const {parts, start, add, poll} = setup();
  start({turnId:'foreign'});
  add('not ours', {turnId:'foreign'});
  start();
  add('你好');
  assert.deepEqual(parts, []);
  poll();
  add('wrong', {threadId:'other'});
  add('wrong', {itemId:'other'});
  add('wrong', {turnId:'foreign'});
  add('世界');
  assert.deepEqual(parts, ['你好','世界']);
  assert.equal(poll('你好世界','completed'), '你好世界');
});

test('ahead and stale snapshots never duplicate live text, completion fills a gap', () => {
  const {parts, start, add, poll, event, item} = setup();
  poll(); start(); add('ab'); poll('abcd'); add('c'); poll('a'); add('de');
  event('item/completed', {item:item('abcdef')});
  assert.equal(poll('abcdef','completed'), 'abcdef');
  assert.deepEqual(parts, ['ab','cd','e','f']);
});

test('exclude commentary, reasoning and unclassified notifications, retain summary fallback', () => {
  const {parts, start, add, poll, item, stream} = setup();
  poll();
  for (const type of ['reasoning','commandExecution','agentMessage']) {
    start({item:{type,id:'msg',phase:'commentary'}}); add('hidden');
  }
  stream.receipt({id:'a',items:[item('hidden','commentary')]});
  assert.deepEqual(parts, []);
  stream.receipt({id:'a',items:[item('legacy', null)]});
  assert.deepEqual(parts, ['legacy']);
});
