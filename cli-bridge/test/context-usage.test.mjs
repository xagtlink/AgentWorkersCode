import test from 'node:test';
import assert from 'node:assert/strict';
import { latestContext } from '../adapters/context-usage.mjs';

const codex = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
  last_token_usage: { total_tokens: 20844, cached_input_tokens: 19968 },
  total_token_usage: { total_tokens: 900000 }, model_context_window: 258400 } } });
const assistant = JSON.stringify({ type: 'assistant', message: { usage: {
  input_tokens: 30, cache_read_input_tokens: 17, cache_creation_input_tokens: 9, output_tokens: 4 } } });

test('Codex keeps the latest scope measurement across rate-limit-only events', () => {
  const update = JSON.stringify({type:'event_msg',payload:{type:'token_count',info:null}});
  for (const engine of ['codex', 'codex-desktop']) {
    assert.deepEqual(latestContext([codex,update].join('\n'), engine), {usedTokens:20844, windowTokens:258400});
    assert.equal(latestContext(codex + '\n{"type":"compacted"}', engine), undefined);
    assert.equal(latestContext(codex, engine, true), undefined);
    assert.equal(latestContext(codex.replace('20844', '-1'), engine), undefined);
    assert.equal(latestContext(codex.replace('20844', '0'), engine), undefined);
  }
});

test('Claude counts cache only once and never guesses a window size or uses sidechains', () => {
  for (const engine of ['claude','claude-desktop']) {
    const branch = JSON.stringify({...JSON.parse(assistant),isSidechain:true,message:{usage:{input_tokens:5000,output_tokens:6}}});
    assert.deepEqual(latestContext(assistant + '\n' + branch,engine),{usedTokens:60});
    assert.equal(latestContext(assistant+'\n{"type":"system","subtype":"compact_boundary"}',engine),undefined);
    assert.equal(latestContext(assistant.replace('30','-1'),engine),undefined);
  }
  assert.equal(latestContext(assistant,'other'),undefined);
});

test('Claude reports only the measured post-compaction size until a newer exchange', () => {
  const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { postTokens: 925 } });
  for (const engine of ['claude', 'claude-desktop']) {
    assert.deepEqual(latestContext([assistant, boundary].join('\n'), engine), { usedTokens: 925 });
    assert.deepEqual(latestContext([boundary, assistant].join('\n'), engine), { usedTokens: 60 });
    assert.equal(latestContext([assistant, boundary.replace('925', '-1')].join('\n'), engine), undefined);
  }
});
