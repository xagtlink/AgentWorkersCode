#!/usr/bin/env node
// Deterministic stand-in for `devin acp`: speaks line-JSON-RPC on stdio.
// Behaviour via env: FIXTURE_DEVIN_LOCK=1 → session/load fails -32015;
// FIXTURE_DEVIN_AUTH=1 → session/* fails -32000 unless authenticate ran.
import { createInterface } from 'node:readline';

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let completePermission;
let authenticated = false;

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.id === 'permission' && completePermission) return completePermission(msg.result.outcome);
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  if (msg.method === 'initialize') {
    reply({ protocolVersion: 1, authMethods: [], agentCapabilities: {} });
  } else if (msg.method === 'authenticate') {
    authenticated = true; reply({});
  } else if (msg.method === 'session/new') {
    if (process.env.FIXTURE_DEVIN_AUTH && !authenticated) return fail(-32000, 'auth required');
    reply({ sessionId: 'fixture-new-sid' });
  } else if (msg.method === 'session/load') {
    if (process.env.FIXTURE_DEVIN_LOCK) return fail(-32015, 'session locked');
    if (process.env.FIXTURE_DEVIN_AUTH && !authenticated) return fail(-32000, 'auth required');
    reply({ sessionId: msg.params?.sessionId });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId;
    if (process.env.FIXTURE_DEVIN_PERMISSION) {
      completePermission = result => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.optionId ?? result.outcome } } } });
        reply({ stopReason: 'end_turn' });
      };
      return send({ jsonrpc: '2.0', method: 'session/request_permission', id: 'permission', params: {
        sessionId: process.env.FIXTURE_DEVIN_PERMISSION === 'wrong' ? 'other' : sid,
        toolCall: { title: 'Read example' }, options: [
          { kind: 'allow_always', optionId: 'forever' }, { kind: 'allow_once', optionId: 'once' },
          { kind: 'reject_once', optionId: 'deny' },
        ],
      } });
    }
    for (const text of ['DEVIN-', 'FIXTURE-OK']) {
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    }
    reply({ stopReason: 'end_turn' });
  } else {
    fail(-32601, 'unsupported');
  }
});
