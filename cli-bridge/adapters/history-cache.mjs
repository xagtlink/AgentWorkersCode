// Private pool IPC. Share only bounded, unfiltered file summaries. Children
// retain all file I/O, ledger lookups, workspace checks and cursor selection.
// Neither side can ask the other to open a supplied path.
import { randomUUID } from 'node:crypto';

const channel = 'native-history/1';
const send = (target, msg) => {
  if (target.connected) target.send({ channel, ...msg }, () => {});
};

export function historyBroker() {
  const cache = new Map();
  const pending = new Map();
  function finish(key, value) {
    const job = pending.get(key);
    pending.delete(key);
    clearTimeout(job.timer);
    if (value) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(key, { value, until: Date.now() + 1500 });
    }
    for (const reply of job.waiters) reply({ value });
  }
  return child => {
    child.on('message', msg => {
      if (msg?.channel !== channel || !/^[a-f0-9]{64}$/.test(msg.key)) return;
      const {key, id} = msg;
      const job = pending.get(key);
      if (msg.done) {
        if (job?.child === child && job.id === id) finish(key, msg.value);
        return;
      }
      const reply = body => send(child, { id, ...body });
      const hit = cache.get(key);
      if (hit && hit.until > Date.now()) return reply({value:hit.value});
      if (job) { job.waiters.push(reply); return; }
      if (pending.size >= 64) return reply({});
      const timer = setTimeout(() => finish(key), 1500);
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
      const timer = setTimeout(() => resolve({}), 1600);
      replies.set(id, msg => { clearTimeout(timer); resolve(msg); });
      send(process, { id, key });
    });
    replies.delete(id);
    if (!reply.produce) return reply.value ?? load();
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
