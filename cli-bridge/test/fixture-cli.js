#!/usr/bin/env node
// Deterministic stand-in for a stream-json vendor CLI (claude shape), used by
// host.test.mjs — no model, no network, no real agent.
// Behaviour is read per invocation from FIXTURE_CONF (JSON file, rewritten by
// the test between turns):
//   hold        — keep running silently while this file exists
//   delayMs     — wait this long before the terminal result row
//   pipeHoldMs  — spawn a detached survivor that inherits our stdout/stderr,
//                 delaying the host's 'close' after we are killed
//   sessionId   — session_id to report (default: fresh uuid)
//   argvLog     — append our argv (one JSON line) to this file
//   queued      — emit a Codex desktop result with no observed execution
//   desktopReply — emit a Codex desktop queued, delta, and success sequence
//   reply       — assistant text to emit (default 'fixture reply')
//   deltas      — emit stream_event text_delta rows, deltaMs apart, before
//                 the sealed assistant row (mimics --include-partial-messages)
//   sessionDir  — when set, the transcript file <sessionDir>/<sid>.jsonl gets
//                 a user row at start and the assistant row just before result
const { appendFileSync, writeFileSync, mkdirSync, existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

let conf = {};
try { conf = JSON.parse(readFileSync(process.env.FIXTURE_CONF ?? '', 'utf8')); } catch {}
const argv = process.argv.slice(2);
// The bridge's startup engineVersion probe also runs us — keep the log to
// real turn invocations so tests can count dispatches.
if (conf.argvLog && !argv.includes('--version')) appendFileSync(conf.argvLog, JSON.stringify(argv) + '\n');
if (argv.includes('--version')) { console.log('fixture-cli 0.0.0'); process.exit(0); }
if (conf.ccLog) {
  // Only record which synthetic test credential matched. Never log actual env.
  const fixture = ['A','B'].find(k => (conf.codex ? process.env.XAGT_CC_API_KEY : process.env.ANTHROPIC_AUTH_TOKEN) === 'fixture-' + k);
  appendFileSync(conf.ccLog, JSON.stringify({ fixture, managed: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST === '1',
    unsafe: process.env.CC_TEST_UNTRUSTED === '1' }) + '\n');
}
if (conf.approvalEnvLog) appendFileSync(conf.approvalEnvLog, JSON.stringify({
  requestKey: process.env.AGENT_LINK_APPROVAL_REQUEST_KEY,
  backendStoreId: process.env.AGENT_LINK_APPROVAL_STORE_ID,
  sessionTitle: process.env.AGENT_LINK_APPROVAL_SESSION_TITLE,
}) + '\n');
if (conf.pipeHoldMs) {
  spawn(process.execPath, ['-e', `setTimeout(() => {}, ${Number(conf.pipeHoldMs)})`],
    { stdio: ['ignore', 1, 2], detached: true, windowsHide: true }).unref();
}
const session = conf.sessionId || randomUUID();
// noSession — emit init/result rows without session_id so the bridge never
// gains a resumable native id (engine emitted none).
const sid = conf.noSession ? undefined : session;
const emit = (row) => process.stdout.write(JSON.stringify(row) + '\n');
if (argv.includes('app-server') && conf.codex) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line);
    if (conf.botRpcLog && ['thread/start', 'thread/resume', 'turn/start'].includes(m.method)) {
      appendFileSync(conf.botRpcLog, JSON.stringify(m) + '\n');
    }
    if (conf.ccLog && m.method === 'initialize' && m.params.clientInfo.name !== 'agent-link-workbench') {
      return emit({ id:m.id, error:{message:'Session would be claimed by Codex Desktop'} });
    }
    if (m.method === 'initialize') return emit({ id: m.id, result: {} });
    if (['thread/start','thread/resume'].includes(m.method)) {
      return emit({ id: m.id, result: { thread: { id: m.params.threadId ?? sid },
        modelProvider: m.params.modelProvider, cwd: m.params.cwd, approvalPolicy: m.params.approvalPolicy, approvalsReviewer: m.params.approvalsReviewer,
        sandbox: { type: m.params.sandbox === 'workspace-write' ? 'workspaceWrite' : 'unexpected' } } });
    }
    if (m.method === 'turn/start') {
      emit({ id: m.id, result: {} });
      if (conf.botRpcLog) {
        const text = process.env.XAGT_BOT_TOKEN?.startsWith('xbot-') ? 'Bot tool available' : 'No Bot tool';
        emit({ method: 'item/completed', params: { threadId: sid, item: { id: 'answer', type: 'agentMessage', text } } });
        return emit({ method: 'turn/completed', params: { threadId: sid, turn: { status: 'completed' } } });
      }
      return emit({ id: 70, method: 'item/commandExecution/requestApproval', params: {
        threadId: sid, command: 'write QA marker', cwd: process.cwd() } });
    }
    if (m.id === 70) {
      emit({ method: 'item/completed', params: { threadId: sid, item: { id: 'answer', type: 'agentMessage', text: m.result.decision } } });
      emit({ method: 'turn/completed', params: { threadId: sid, turn: { status: 'completed' } } });
    }
  });
  return;
}
if (conf.codex) {
  emit({ type: 'thread.started', thread_id: sid });
  if (conf.codexError) {
    const message = JSON.stringify({ type: 'error', status: 400, error: conf.codexError });
    emit({ type: 'error', message });
    emit({ type: 'turn.failed', error: { message } });
    console.error('Reading additional input from stdin...');
    process.exit(1);
  }
  emit({ type: 'item.completed', item: { type: 'agent_message',
    text: process.env.XAGT_BOT_TOKEN?.startsWith('xbot-') ? 'Bot tool available' : 'No Bot tool' } });
  emit({ type: 'turn.completed' });
  process.exit(0);
}
if (conf.queued) {
  emit({ type: 'queued' });
  emit({ type: 'result', subtype: 'queued', session_id: sid });
  process.exit(0);
}
if (conf.desktopReply) {
  emit({ type: 'queued' });
  emit({ type: 'delta', text: conf.desktopReply });
  emit({ type: 'result', subtype: 'success', session_id: sid, result: conf.desktopReply });
  process.exit(0);
}
const done = () => {
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: conf.reply ?? 'fixture reply' }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'fixture done' });
  process.exit(0);
};
emit({ type: 'system', subtype: 'init', session_id: sid });
if (Array.isArray(conf.deltas) && conf.deltas.length) {
  // A transcript file with the user row exists from the start (as a real CLI
  // writes); the sealed assistant row lands just before the result emit.
  const file = conf.sessionDir && sid ? join(conf.sessionDir, sid + '.jsonl') : null;
  const line = (type, content) => JSON.stringify({ type, cwd: conf.cwd ?? '', entrypoint: 'sdk-cli',
    message: { role: type, content } }) + '\n';
  if (file) {
    mkdirSync(conf.sessionDir, { recursive: true });
    writeFileSync(file, line('user', [{ type: 'text', text: 'fixture prompt' }]));
  }
  let i = 0;
  const events = [{ type: 'stream_event', event: { type: 'message_start' } }];
  const content = [];
  if (Array.isArray(conf.thinkDeltas) && conf.thinkDeltas.length) {
    events.push({ type: 'stream_event', event: { type: 'content_block_start', index: 0,
      content_block: { type: 'thinking', thinking: '' } } });
    for (const d of conf.thinkDeltas) events.push({ type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: d } } });
    events.push({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    content.push({ type: 'thinking', thinking: conf.thinkDeltas.join('') });
  }
  if (conf.streamTool) {
    const toolIndex = content.length;
    const tool = { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'sample.txt' } };
    events.push({ type: 'stream_event', event: { type: 'content_block_start', index: toolIndex,
      content_block: { ...tool, input: {} } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: toolIndex,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } } },
    { type: 'stream_event', event: { type: 'content_block_stop', index: toolIndex } });
    content.push(tool);
  }
  const textIndex = content.length;
  events.push({ type: 'stream_event', event: { type: 'content_block_start', index: textIndex,
    content_block: { type: 'text', text: '' } } });
  for (const d of conf.deltas) events.push({ type: 'stream_event',
    event: { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: d } } });
  events.push({ type: 'stream_event', event: { type: 'content_block_stop', index: textIndex } });
  content.push({ type: 'text', text: conf.reply ?? 'fixture reply' });
  const tick = setInterval(() => {
    if (i < events.length) {
      emit(events[i++]);
    } else {
      clearInterval(tick);
      // Claude Code may deliver one completed assistant record per block.
      for (const block of content) {
        if (file) appendFileSync(file, line('assistant', [block]));
        emit({ type: 'assistant', message: { content: [block] } });
      }
      emit({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'fixture done' });
      process.exit(0);
    }
  }, conf.deltaMs ?? 80);
} else if (conf.hold) {
  setInterval(() => { if (!existsSync(conf.hold)) done(); }, 25);
} else if (conf.delayMs) {
  setTimeout(done, Number(conf.delayMs));
} else {
  done();
}
