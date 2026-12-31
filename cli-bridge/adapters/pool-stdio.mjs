// Managed desktop launcher. Configuration and per-child environment are
// received only on the parent-owned pipe, never on a TCP management API.
import { createInterface } from 'node:readline';
import { createWorkerPool } from './worker-pool.mjs';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const pool = await createWorkerPool();
const slots = new Map();
const script = fileURLToPath(new URL('../cli-bridge.mjs',import.meta.url));
try {
  for await (const line of createInterface({ input:process.stdin, crlfDelay:Infinity })) {
    let id;
    try {
      const msg = JSON.parse(line.replace(/^\uFEFF/,''));
      id = msg.id;
      const {key,lease} = msg;
      const old = slots.get(key);
      if (old) {
        if (!await old.retire(lease)) throw Error('BUSY');
        slots.delete(key);
      }
      if (msg.add) {
        const options = msg.add;
        mkdirSync(options.state,{recursive:true});
        slots.set(key, await pool.add({...options, script}));
      }
      console.log(JSON.stringify({id,ok:true,port:Number(new URL(pool.url).port)}));
    } catch {
      console.log(JSON.stringify({id,ok:false}));
    }
  }
} finally {
  pool.close();
}
