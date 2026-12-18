#!/usr/bin/env node
// Deterministic stand-in for `cursor-agent -p --output-format stream-json`.
// Logs argv to $FIXTURE_ARGV_LOG; FIXTURE_AGENT_FAIL=1 ends with an error result.
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2026.12.15-fixture'); process.exit(0); }
if (process.env.FIXTURE_ARGV_LOG) appendFileSync(process.env.FIXTURE_ARGV_LOG, JSON.stringify(args) + '\n');

const at = args.indexOf('--resume');
const sid = at >= 0 ? args[at + 1] : 'fixture-chat-1';
const prompt = args.at(-1).trim();
const emit = (row) => process.stdout.write(JSON.stringify({ ...row, session_id: sid }) + '\n');

emit({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'fixture-model', permissionMode: 'default' });
emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'checking ' }] } });
emit({ type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a' } } } });
emit({ type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a' } } } });
emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'echo: ' + prompt }] } });
if (process.env.FIXTURE_AGENT_FAIL) {
  emit({ type: 'result', subtype: 'error', is_error: true, result: 'model unavailable' });
} else {
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'checking echo: ' + prompt });
}
