// A line-delimited ACP agent that persists sessions across process launches.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
const [database, log, behavior] = process.argv.slice(2);
const sessions = JSON.parse(readFileSync(database, 'utf8'));
const save = () => writeFileSync(database, JSON.stringify(sessions));
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const reply = (id, result) => send({ id, result });
const error = (id, message) => send({ id, error: { code: -32602, message } });
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } });
const chunk = (sessionId, role, text) => update(sessionId, { sessionUpdate: `${role}_message_chunk`, content: { type: 'text', text } });
const config = session => [{ id: 'model', category: 'model', type: 'select', currentValue: session.model ?? 'model-a', options: [
  { group: 'family', options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }] },
] }, { id: 'effort', category: 'thought_level', type: 'select', currentValue: session.effort ?? 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }];
const approvals = new Map(), running = new Map();
let serial = 0;
function permission(sessionId, toolCall, options) {
  const id = 'permission-' + ++serial;
  return new Promise(resolve => {
    approvals.set(id, resolve);
    send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
  });
}
async function prompt(id, p, session) {
  const text = p.prompt[0].text;
  chunk(p.sessionId, 'user', text);
  if (text === 'ask permission') {
    const tool = { toolCallId: 'tool1', title: 'Read test file' };
    if (behavior === 'live-transcript') {
      update(p.sessionId, { sessionUpdate: 'tool_call', ...tool, status: 'pending' });
    }
    const outcome = await permission(p.sessionId, tool, [
      { optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
    ]);
    if (outcome?.outcome !== 'selected' || outcome.optionId !== 'once') { reply(id, { stopReason: 'refusal' }); return; }
  }
  if (text === 'wait for cancel') { running.set(p.sessionId, id); return; }
  if (text === 'disconnect') { process.exit(3); }
  update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool1', title: 'Inspect fixture', status: 'in_progress' });
  update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool1', status: 'completed' });
  const answer = text.includes('Side question') ? 'side answer TOKEN-42' : text.includes('PRIOR-TRANSCRIPT') ? 'handoff TOKEN-42' : `answer:${text}`;
  chunk(p.sessionId, 'agent', answer.slice(0, 7));
  if (behavior === 'live-transcript') {
    const outcome = await permission(p.sessionId, { toolCallId: 'tool2', title: 'Check another file' }, [
      { optionId: 'remember-file-scope', name: 'Always allow this scope', kind: 'allow_always' },
    ]);
    if (outcome?.outcome !== 'selected' || outcome.optionId !== 'remember-file-scope') {
      reply(id, { stopReason: 'refusal' }); return;
    }
  }
  chunk(p.sessionId, 'agent', answer.slice(7));
  session.messages.push({ role: 'user', text }, { role: 'agent', text: answer });
  session.updatedAt = new Date().toISOString(); save(); reply(id, { stopReason: 'end_turn' });
}
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line), { id, method, params: p } = message;
  if (!method) { const resolve = approvals.get(id); if (resolve) { approvals.delete(id); resolve(message.result?.outcome); } return; }
  appendFileSync(log, JSON.stringify({ method, params: p, leakedBearer: !!process.env.WORKER_LOCAL_TOKEN }) + '\n');
  const session = sessions[p.sessionId];
  switch (method) {
    case 'initialize': return reply(id, { protocolVersion: behavior === 'incompatible' ? 2 : 1, agentCapabilities: { loadSession: !['no-resume', 'resume-only'].includes(behavior), sessionCapabilities: { list: behavior !== 'resume-only', resume: behavior === 'resume-only', options: true, close: true } } });
    case 'session/options': return reply(id, { configOptions: config({}) });
    case 'session/list': return reply(id, { sessions: Object.entries(sessions).map(([sessionId, value]) => ({ sessionId, cwd: value.cwd, title: value.title, updatedAt: value.updatedAt })) });
    case 'session/new': {
      const sessionId = randomUUID(); sessions[sessionId] = { cwd: p.cwd, title: '', messages: [], model: 'model-a', effort: 'low', updatedAt: new Date().toISOString() }; save();
      return reply(id, { sessionId, configOptions: config(sessions[sessionId]) });
    }
    case 'session/resume': if (!session || session.cwd !== p.cwd) return error(id, 'unknown session or cwd');
      return reply(id, { configOptions: config(session) });
    case 'session/load': if (!session || session.cwd !== p.cwd) return error(id, 'unknown session or cwd');
      for (const message of session.messages) chunk(p.sessionId, message.role, message.text);
      return reply(id, { configOptions: config(session) });
    case 'session/set_config_option': if (behavior === 'reject-model') return reply(id, { configOptions: config(session) });
      session[p.configId] = p.value; save(); return reply(id, { configOptions: config(session) });
    case 'session/prompt': return void prompt(id, p, session);
    case 'session/cancel': if (running.has(p.sessionId)) { reply(running.get(p.sessionId), { stopReason: 'cancelled' }); running.delete(p.sessionId); } return;
    case 'session/close': return reply(id, {});
    default: return error(id, 'unsupported');
  }
});
