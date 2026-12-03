
import assert from 'node:assert/strict';
import test from 'node:test';
import {taskLlmHeaderValue} from '../dist/host/llm-headers.js';

test('derives a distinct opencode session value per conversation scope',()=>{
  const a=taskLlmHeaderValue('LLM_HEADER_x_opencode_session','dsh-local-001','native-1');
  const b=taskLlmHeaderValue('LLM_HEADER_x_opencode_session','dsh-local-001','native-2');
  assert.notEqual(a,b);
  assert.equal(a,'dsh-local-001-native-1');
  assert.equal(b,'dsh-local-001-native-2');
  const aux=taskLlmHeaderValue('LLM_HEADER_x_opencode_session','dsh-local-001','aux-99');
  assert.equal(aux,'dsh-local-001-aux-99');
});

test('expands {taskId} placeholders in any LLM_HEADER_* value',()=>{
  assert.equal(taskLlmHeaderValue('LLM_HEADER_x_opencode_session','dsh-{taskId}','native-9'),'dsh-native-9');
  assert.equal(taskLlmHeaderValue('LLM_HEADER_x_other','pre-{taskId}-post','aux-7'),'pre-aux-7-post');
});

test('leaves unrelated headers untouched',()=>{
  assert.equal(taskLlmHeaderValue('LLM_HEADER_x_api_version','2024-01','native-1'),'2024-01');
  assert.equal(taskLlmHeaderValue('LLM_HEADER_x_opencode_session','{taskId}','native-3'),'native-3');
});
