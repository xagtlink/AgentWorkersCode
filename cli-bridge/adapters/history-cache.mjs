// Private pool IPC. Share bounded file summaries and Windows badge hashes. Children
// retain all file I/O, ledger lookups, workspace checks and cursor selection.
// Neither side can ask the other to open a supplied path.
import { randomUUID } from 'node:crypto';

const channel = 'native-history/1';
// A CIM probe can take longer than the file cache's entire lifetime.
// Keep its timeout and freshness separate from native file pagination.
export const windowsBadges = 'win32-badges/1';
const timeout = key => key === windowsBadges ? 8500 : 1500;
const send = (target, msg) => {
  if (target.connected) target.send({ channel, ...msg }, () => {});
};

export function historyBroker() {
  const cache = new Map();
  // Paging through a large catalog must not evict the pool's single probe.
  let badges;
  const pending = new Map();
  function finish(key, value) {
    const job = pending.get(key);
    pending.delete(key);
    clearTimeout(job.timer);
    if (key === windowsBadges) {
      if (value) badges = { value, until: Date.now() + 8000 };
    } else if (value) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(key, { value, until: Date.now() + 1500 });
    }
    for (const reply of job.waiters) reply({ value });
  }
  return child => {
    child.on('message', msg => {
      if (msg?.channel !== channel || (msg.key !== windowsBadges && !/^[a-f0-9]{64}$/.test(msg.key))) return;
      const {key, id} = msg;
      const job = pending.get(key);
      if (msg.done) {
        if (job?.child === child && job.id === id) finish(key, msg.value);
        return;
      }
      const reply = body => send(child, { id, ...body });
      const hit = key === windowsBadges ? badges : cache.get(key);
      if (hit && hit.until > Date.now()) return reply({value:hit.value});
      if (job) { job.waiters.push(reply); return; }
      if (pending.size >= 64) return reply({});
      const timer = setTimeout(() => finish(key), timeout(key));
      pending.set(key, { child, id, timer, waiters:[] });
      reply({ produce:true });
    });
    child.once('exit', () => {
      for (const [key, job] of pending) if (job.child === child) finish(key);
    });
  };
}

export function historyReader() {
  const replies = new Map();
  process.on('message', msg => {
    if (msg?.channel === channel) replies.get(msg.id)?.(msg);
  });
  return async (key, load) => {
    const id = randomUUID();
    const reply = await new Promise(resolve => {
      const timer = setTimeout(() => resolve({}), timeout(key) + 100);
      replies.set(id, msg => { clearTimeout(timer); resolve(msg); });
      send(process, { id, key });
    });
    replies.delete(id);
    // A failed badge probe is best effort. Don't make every waiter start
    // another PowerShell process or wait for a second probe deadline.
    if (!reply.produce) return reply.value ?? (key === windowsBadges ? [] : load());
    let value;
    try {
      const rows = await load();
      if (Buffer.byteLength(JSON.stringify(rows)) <= 65536) value = rows;
      return rows;
    } finally {
      send(process, { id, key, done:true, value });
    }
  };
}
