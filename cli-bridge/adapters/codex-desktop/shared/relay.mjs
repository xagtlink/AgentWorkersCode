import { WebSocket, WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';

// Never expose the native app-server itself over TCP. Only the desktop uses
// the per-launch capability URL. Worker connections use a private Unix socket.
export async function relay(nativeSocket, endpoint) {
  const desktop = createServer((_, res) => res.writeHead(404).end());
  const workers = createServer();
  const path = '/' + randomUUID();
  const hub = new WebSocketServer({ noServer: true });
  const leases = new Map(), pending = new Map(), desktops = new Set();
  function attach(peer, worker) {
    const upstream = new WebSocket('ws+unix://' + nativeSocket + ':/rpc', { handshakeTimeout: 5000 });
    const inflight = new Map();
    const release = id => { if (leases.get(id) === peer) leases.delete(id); };
    const settle = key => {
      const id = inflight.get(key);
      if (!id) return;
      inflight.delete(key);
      const n = pending.get(id) - 1;
      if (n) pending.set(id, n); else pending.delete(id);
    };
    peer.pause();
    upstream.once('open', () => peer.resume());
    const cleanup = () => {
      desktops.delete(peer);
      for (const key of inflight.keys()) settle(key);
      for (const id of leases.keys()) release(id);
      peer.terminate();
      upstream.terminate();
    };
    for (const socket of [peer, upstream]) {
      socket.on('error', cleanup);
      socket.on('close', cleanup);
    }
    upstream.on('message', bytes => {
      let msg;
      try { msg = JSON.parse(bytes); } catch { return cleanup(); }
      if (!msg.method) settle(msg.id);
      if (!worker && msg.result?.codexHome) desktops.add(peer);
      peer.send(bytes, { binary: false });
    });
    peer.on('message', bytes => {
      let msg;
      try { msg = JSON.parse(bytes); } catch { return cleanup(); }
      const { id, method, params } = msg;
      const thread = params?.threadId;
      const busy = () => peer.send(JSON.stringify({ id, error: { code: -32001, message: 'SHARED_SESSION_BUSY' } }));
      if (worker && method === 'link/begin') {
        if (!thread || !desktops.size || leases.has(thread) || pending.has(thread)) return busy();
        leases.set(thread, peer);
        return peer.send(JSON.stringify({ id, result: {} }));
      }
      if (worker && method === 'link/end') {
        release(thread);
        return peer.send(JSON.stringify({ id, result: {} }));
      }
      // Replies and unrelated threads must keep flowing during a compaction.
      if (thread && /^(turn\/(start|steer|settings\/update)|thread\/(resume|compact\/start|queue\/.+|settings\/update|inject_items|revert|archive|delete|shellCommand))$/.test(method)
          && method !== 'thread/queue/list') {
        if (leases.has(thread) && leases.get(thread) !== peer) return busy();
        if (id != null) {
          inflight.set(id, thread);
          pending.set(thread, (pending.get(thread) || 0) + 1);
        }
      }
      upstream.send(bytes, { binary: false });
    });
  }
  for (const server of [desktop, workers]) {
    server.on('upgrade', (req, socket, head) => {
      if (req.headers.origin || (server === desktop && req.url !== path)) return socket.destroy();
      hub.handleUpgrade(req, socket, head, peer => attach(peer, server === workers));
    });
  }
  workers.listen(endpoint);
  await once(workers, 'listening');
  desktop.listen(0, '127.0.0.1');
  await once(desktop, 'listening');
  let closed = false;
  return {
    url: 'ws://127.0.0.1:' + desktop.address().port + path,
    close() {
      if (closed) return;
      closed = true;
      for (const peer of hub.clients) peer.terminate();
      desktop.close();
      workers.close();
      hub.close();
    },
  };
}
