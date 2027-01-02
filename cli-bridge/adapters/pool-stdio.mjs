// Managed desktop launcher. Configuration and per-child environment are
// received only on the parent-owned pipe, never on a TCP management API.
import { createInterface } from 'node:readline';
import { createWorkerPool } from './worker-pool.mjs';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const pool = await createWorkerPool({idleHistory:process.platform === 'win32'});
const slots = new Map();
const script = fileURLToPath(new URL('../cli-bridge.mjs',import.meta.url));
async function apply({id, key, lease, add}) {
  try {
    const old = slots.get(key);
    if (old) {
      if (!await old.retire(lease)) throw Error('BUSY');
      slots.delete(key);
    }
    if (add) {
      mkdirSync(add.state,{recursive:true});
      slots.set(key, await pool.add({...add, script}));
    }
    console.log(JSON.stringify({id,ok:true,port:Number(new URL(pool.url).port)}));
  } catch {
    console.log(JSON.stringify({id,ok:false}));
  }
}

// The Windows host can pipeline independent cold registrations. Keep each
// key sequential, including retire/re-add, and bound filesystem work too.
const pending = new Map();
try {
  for await (const line of createInterface({ input:process.stdin, crlfDelay:Infinity })) {
    let msg;
    try { msg = JSON.parse(line.replace(/^\uFEFF/,'')); } catch { /* rejected below */ }
    if (!msg || typeof msg.key !== 'string') {
      console.log(JSON.stringify({id:msg?.id,ok:false}));
      continue;
    }
    if (pending.has(msg.key)) await pending.get(msg.key);
    if (pending.size >= 3) await Promise.race(pending.values());
    pending.set(msg.key, apply(msg).finally(() => pending.delete(msg.key)));
  }
} finally {
  await Promise.all(pending.values());
  pool.close();
}
