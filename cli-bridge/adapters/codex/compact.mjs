import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/// The start RPC only acknowledges admission. A matching completed
/// ContextCompaction item and successful turn confirm the actual operation.
export async function compactContext(binary, { sessionId, cwd, model, effort, desktop = false }) {
  if (desktop) {
    const { sharedEnabled } = await import('../codex-desktop/shared/endpoint.mjs');
    if (sharedEnabled()) {
      const { sharedCompact } = await import('../codex-desktop/shared/client.mjs');
      return sharedCompact(sessionId);
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(binary.cmd, [...binary.pre, 'app-server'], {
      cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let settled = false, started = false, acknowledged = false;
    let turnId, compacted = false, completed = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.end();
      child.kill();
      if (code) reject(new Error(code));
      else resolve(turnId);
    };
    const timeout = setTimeout(() => finish('COMPACTION_UNCONFIRMED'), 120_000);
    const write = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const call = (id, method, params) => write({ id, method, params });
    function resume() {
      call(2, 'thread/resume', { threadId: sessionId, excludeTurns: true,
          ...(model ? { model } : {}),
          ...(effort ? { config: { model_reasoning_effort: effort } } : {}) });
    }
    function startCompact() {
      started = true;
      call(3, 'thread/compact/start', { threadId: sessionId });
    }
    child.on('error', () => finish('COMPACTION_UNAVAILABLE'));
    child.on('exit', () => finish(started ? 'COMPACTION_UNCONFIRMED' : 'COMPACTION_UNAVAILABLE'));
    child.stdin.on('error', () => finish(started ? 'COMPACTION_UNCONFIRMED' : 'COMPACTION_UNAVAILABLE'));
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id === 1 && !message.method) {
        if (message.error) return finish('COMPACTION_UNAVAILABLE');
        write({ method: 'initialized' });
        if (desktop) call(6, 'thread/queue/list', { threadId: sessionId });
        else resume();
      } else if (message.id === 2 && !message.method) {
        if (message.error || message.result?.thread?.id !== sessionId) {
          if (/active writer|live local writer|thread-store conflict/i.test(message.error?.message ?? '')) {
            return finish('CODEX_COMPACT_WRITER_BUSY');
          }
          return finish(/active turn/i.test(message.error?.message ?? '')
            ? 'SHARED_SESSION_BUSY' : 'COMPACTION_UNAVAILABLE');
        }
        if (desktop) {
          if (message.result.thread.status?.type !== 'idle') return finish('SHARED_SESSION_BUSY');
          call(4, 'thread/queue/list', { threadId: sessionId });
        } else startCompact();
      } else if ([4, 6].includes(message.id) && !message.method) {
        if (!Array.isArray(message.result?.data)) return finish('COMPACTION_UNAVAILABLE');
        if (message.result.data.length || message.result.nextCursor) return finish('SHARED_SESSION_BUSY');
        if (message.id === 6) return resume();
        call(5, 'thread/read', { threadId: sessionId });
      } else if (message.id === 5 && !message.method) {
        const thread = message.result?.thread;
        if (thread?.id !== sessionId || thread.status?.type !== 'idle') return finish('SHARED_SESSION_BUSY');
        startCompact();
      } else if (message.id === 3 && !message.method) {
        if (message.error) return finish(message.error.code === -32601
          ? 'COMPACTION_UNAVAILABLE' : 'COMPACTION_FAILED');
        acknowledged = true;
      } else if (message.id !== undefined && message.method) {
        write({ id: message.id, error: { code: -32601, message: 'Unsupported during context compaction' } });
      } else if (started && message.params?.threadId === sessionId) {
        const params = message.params;
        if (message.method === 'turn/started' && !turnId) turnId = params.turn?.id;
        if (message.method === 'item/completed' && params.turnId === turnId
            && params.item?.type === 'contextCompaction') compacted = true;
        if (message.method === 'turn/completed' && turnId && params.turn?.id === turnId) {
          if (!compacted || params.turn.status !== 'completed') return finish('COMPACTION_FAILED');
          completed = true;
        }
      }
      if (acknowledged && turnId && compacted && completed) finish();
    });
    call(1, 'initialize', {
      clientInfo: { name: 'agent-link', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
  });
}
