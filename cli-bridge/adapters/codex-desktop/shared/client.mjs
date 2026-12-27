import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { WebSocket } from 'ws';
import { endpoint, home } from './endpoint.mjs';

const fail = code => new Error(code);
export async function connectShared(threadId, { observeOnly = false } = {}) {
  const socket = new WebSocket('ws+unix://' + endpoint + ':/rpc', { handshakeTimeout: 3000 });
  const pending = new Map();
  let next = 0, notify = () => {}, disconnect = () => {};
  const closed = () => {
    for (const { reject } of pending.values()) reject(fail('COMPACTION_UNAVAILABLE'));
    pending.clear();
    disconnect();
  };
  socket.on('close', closed);
  socket.on('error', closed);
  socket.on('message', bytes => {
    let msg;
    try { msg = JSON.parse(bytes); } catch { return socket.terminate(); }
    if (msg.method) {
      // The desktop owns approvals. Never auto-answer on the observer.
      if (msg.id == null && msg.params?.threadId === threadId) notify(msg);
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.error) p.reject(Object.assign(fail(msg.error.message), { rpcCode: msg.error.code }));
    else p.resolve(msg.result);
  });
  const call = async (method, params) => {
    if (socket.readyState !== WebSocket.OPEN) throw fail('COMPACTION_UNAVAILABLE');
    const id = ++next;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(fail('COMPACTION_UNAVAILABLE')), 15000);
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    } finally { clearTimeout(timer); pending.delete(id); }
  };
  const key = { threadId };
  const check = async () => {
    const thread = (await call('thread/read', key)).thread;
    if (thread?.id !== threadId) throw fail('COMPACTION_UNAVAILABLE');
    const queue = await call('thread/queue/list', key);
    if (!Array.isArray(queue.data)) throw fail('COMPACTION_UNAVAILABLE');
    return { thread, queued: !!(queue.data.length || queue.nextCursor) };
  };
  const idle = async () => {
    const { thread, queued } = await check();
    if (queued || thread.status?.type !== 'idle') throw fail('SHARED_SESSION_BUSY');
    return thread;
  };
  try {
    await once(socket, 'open');
    const init = await call('initialize', {
      clientInfo: { name: 'agent-link', version: '1.0.0' }, capabilities: { experimentalApi: true },
    });
    if (realpathSync(init.codexHome) !== realpathSync(home)) throw fail('COMPACTION_UNAVAILABLE');
    socket.send(JSON.stringify({ method: 'initialized' }));
    if (!observeOnly) await call('link/begin', key);
    return {
      call, check, idle,
      connected: () => socket.readyState === WebSocket.OPEN,
      release: () => call('link/end', key),
      close: () => socket.terminate(),
      observe: (onMessage, onClose) => { notify = onMessage; disconnect = onClose; },
    };
  } catch (error) { socket.terminate(); throw error; }
}

// A history read must not acquire a writer lease or resume a desktop thread.
export async function desktopApproval(threadId) {
  const client = await connectShared(threadId, { observeOnly: true });
  try {
    const { thread } = await client.call('thread/read', { threadId, includeTurns: false });
    if (thread?.id === threadId && thread.status?.type === 'active' &&
        thread.status.activeFlags?.includes('waitingOnApproval')) return 'Codex';
  } finally { client.close(); }
}

export async function sharedCompact(threadId) {
  let client, timer, sent = false;
  try {
    client = await connectShared(threadId);
    const key = { threadId };
    const { thread, queued } = await client.check();
    if (queued || !['idle', 'notLoaded'].includes(thread.status?.type)) throw fail('SHARED_SESSION_BUSY');
    const resumed = await client.call('thread/resume', { ...key, excludeTurns: true });
    if (resumed.thread?.id !== threadId) throw fail('COMPACTION_UNAVAILABLE');
    await client.idle();
    let turnId, compacted = false;
    const receipt = new Promise((resolve, reject) => {
      const unknown = () => reject(fail('COMPACTION_UNCONFIRMED'));
      timer = setTimeout(unknown, 120000);
      client.observe(({ method, params }) => {
        if (method === 'turn/started' && !turnId) turnId = params.turn?.id;
        if (!turnId) return;
        if (method === 'item/completed' && params.turnId === turnId &&
            params.item?.type === 'contextCompaction') compacted = true;
        if (method === 'turn/completed' && params.turn?.id === turnId) {
          if (compacted && params.turn.status === 'completed') resolve(turnId);
          else reject(fail('COMPACTION_FAILED'));
        }
      }, unknown);
    });
    sent = true;
    const [, id] = await Promise.all([client.call('thread/compact/start', key), receipt]);
    return id;
  } catch (error) {
    if (error.message === 'SHARED_SESSION_BUSY') throw error;
    if (!sent && /active writer|live local writer|thread-store conflict/i.test(error.message))
      throw fail('CODEX_COMPACT_WRITER_BUSY');
    if (!sent || error.rpcCode === -32601) throw fail('COMPACTION_UNAVAILABLE');
    if (error.rpcCode != null || error.message === 'COMPACTION_FAILED') throw fail('COMPACTION_FAILED');
    throw fail('COMPACTION_UNCONFIRMED');
  } finally { clearTimeout(timer); client?.close(); }
}
