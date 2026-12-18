import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { handshake, listSessions, rpc, attach, blobReader, decodeTurns, modelCatalog, validId } from './daemon.mjs';

const emit = row => console.log(JSON.stringify(row));
let sessionId, turnId, stopped = false;
const controller = new AbortController();
async function stop() {
  if (stopped) return;
  stopped = true;
  // Interrupt only the turn acknowledged for this exact request. A signal
  // while SendMessage is in flight is handled as soon as the receipt arrives.
  if (turnId) {
    try { await rpc('InterruptTurn', { sessionId, turnId }, 2000); } catch {}
    controller.abort();
  }
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
try {
  if (process.argv[2] === '--models') {
    await handshake(); emit(await modelCatalog());
  } else if (process.argv[2] === '--version') {
    const info = await handshake(); console.log(`grok-daemon/${info.apiSchemaRevision} ${info.daemonVersion || ''}`.trim());
  } else {
    const input = JSON.parse(process.argv[2]);
    await handshake();
    sessionId = input.sessionId || randomUUID();
    if (!validId(sessionId)) throw new Error('Invalid Grok Build session');
    const cwd = realpathSync(process.cwd());
    let current;
    if (input.sessionId) {
      current = (await listSessions()).find(row => row.sessionId === sessionId);
      if (!current || !current.workspace?.workspacePaths?.some(path => {
        try { return realpathSync(path) === cwd; } catch { return false; }
      })) throw new Error('Grok Build session or workspace no longer available');
    } else {
      await rpc('CreateSession', { sessionId, sessionOptions: { workspacePaths: [cwd] } });
      await rpc('SetSessionTitle', { sessionId, title: input.prompt.split('\n', 1)[0].slice(0, 160) }).catch(() => {});
    }
    if (stopped) throw new Error('Grok Build request cancelled before sending');
    const model = input.model || current?.requestedModel?.modelId;
    if (input.model && !(await modelCatalog()).some(row => row.modelRef === input.model)) throw new Error('Grok Build model no longer available');
    emit({ type: 'init', session_id: sessionId, model });
    const sent = await rpc('SendMessage', { sessionId, messageId: randomUUID(), text: input.prompt,
      ...(model ? { requestedModel: input.model ? { modelId: model } : current.requestedModel } : {}),
      ...(input.sideQuestion ? { turnOptions: { excludeWorkspaceContext: true, allowedTools: ['web_search_tool_call', 'web_fetch_tool_call'] } } : {}) });
    if (!validId(sent.turnId)) throw new Error('Grok Build did not acknowledge the turn');
    turnId = sent.turnId;
    if (stopped) { stopped = false; await stop(); throw new Error('Grok Build request cancelled'); }
    const getBlobs = blobReader(sessionId);
    let reply = '', settled = false;
    for await (const event of attach(sessionId, { turnId, signal: controller.signal, timeout: 120000 })) {
      if (event.conversationState) {
        const rows = await decodeTurns(event.conversationState, getBlobs, turnId);
        const text = rows.filter(row => row.role === 'assistant').map(row => row.text).join('\n\n');
        if (text && text !== reply) { reply = text; emit({ type: 'progress', text }); }
      }
      if (event.turnSettled?.turnId !== turnId) continue;
      settled = true;
      if (event.turnSettled.outcome !== 'AGENT_HOST_TURN_OUTCOME_COMPLETED') throw new Error(event.turnSettled.detail || 'Grok Build turn failed');
      emit({ type: 'result', subtype: 'success', result: reply, session_id: sessionId });
      break;
    }
    if (!settled) throw new Error('Grok Build turn completion was not confirmed');
  }
} catch (err) {
  emit({ type: 'result', subtype: 'error', result: String(err.message || 'Grok Build execution failed'), ...(sessionId ? { session_id: sessionId } : {}) });
  process.exitCode = 1;
}
