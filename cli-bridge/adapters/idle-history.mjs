// Private, optional pool transport. The reader has no listener, task token,
// member credentials or command interface. Only the parent selects bindings.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

const channel = 'parked-history/1';
const allowed = ['HOME','USERPROFILE','USER','LOGNAME','TMPDIR','LANG','LC_ALL','PATH','CODEX_HOME','CLAUDE_CONFIG_DIR'];
// Match the serving worker's Claude catalog (including roaming metadata)
// and locate the system PowerShell without inheriting provider credentials.
if (process.platform === 'win32') allowed.push('APPDATA','LOCALAPPDATA','SystemRoot');

export function idleListings({attachHistory, onChild, idleMs, maxStarting}) {
  const groups = new Map();
  const pool = randomUUID(), tickets = new Map();
  // A one-use ticket authorizes only a first page for an already pinned
  // slot. Never forward the other slots' bearer tokens to the batch anchor.
  function forget(ticket) {
    clearTimeout(tickets.get(ticket)?.timer);
    tickets.delete(ticket);
  }
  function issue(slot, binding, acquire) {
    const ticket = randomUUID();
    if (tickets.size >= 256) forget(tickets.keys().next().value);
    const timer = setTimeout(() => forget(ticket),5000).unref();
    tickets.set(ticket, {slot, binding, acquire, until:Date.now()+5000, timer});
    return {pool, ticket, nativeStore:binding.nativeStore, projectId:binding.registeredId};
  }
  async function batch(anchor, req, res, send) {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 16384) return send(res,413,{code:'REQUEST_TOO_LARGE'});
    }
    let body;
    try { body = JSON.parse(raw); } catch { /* rejected below */ }
    const {items, q} = body ?? {};
    if (body?.pool !== pool || body.schemaVersion !== 'worker-project-pages/1' ||
        !Array.isArray(items) || items.length < 2 || items.length > 20 ||
        (q !== undefined && (typeof q !== 'string' || !q.trim() || Buffer.byteLength(q) > 200)))
      return send(res,400,{code:'INVALID_REQUEST'});
    const leases = [];
    try {
      const pages = [];
      for (const [i, item] of items.entries()) {
        const grant = tickets.get(item?.ticket);
        if (!grant || grant.until <= Date.now() || grant.binding.storeId !== item.storeId ||
            grant.binding.registeredId !== item.projectId || grant.binding.nativeStore !== body.nativeStore ||
            (!i && (grant.slot !== anchor || req.headers['x-worker-local-store'] !== item.storeId)))
          return send(res,409,{code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
        forget(item.ticket);
        pages.push({storeId:item.storeId, projectId:item.projectId});
        const lease = grant.acquire();
        if (lease) leases.push({...lease, i, binding:grant.binding});
      }
      const first = leases[0];
      if (first && leases.every(row => row.key === first.key)) {
        const values = await read(first.config, leases.map(row => row.binding), q);
        let budget = 900000;
        for (const [index,lease] of leases.entries()) {
          const page = values?.[index];
          if (!page || page.projectId !== lease.binding.registeredId || !Array.isArray(page.items)) continue;
          const bytes = Buffer.byteLength(JSON.stringify(page));
          if (bytes > budget || !lease.accept(page)) continue;
          budget -= bytes;
          pages[lease.i].page = page;
        }
      }
      send(res,200,{schemaVersion:'worker-project-pages/1',items:pages});
    } finally {
      for (const lease of leases) lease.release();
    }
  }
  function start(key, script, engine, cwd, env) {
    const child = spawn(process.execPath, [script,'history-reader','--engine',engine,'--managed-ipc','1','--history-cache','1'],
      {cwd, env, windowsHide:true, stdio:['ignore','ignore','ignore','ipc']});
    const jobs = new Map();
    let ready = false, timer;
    function stop() {
      if (groups.get(key) !== group) return;
      groups.delete(key);
      clearTimeout(timer);
      for (const job of jobs.values()) {
        clearTimeout(job.timeout);
        job.resolve();
      }
      jobs.clear();
      child.kill();
    }
    function send(job) {
      child.send(job.message, error => { if (error) stop(); });
    }
    const group = {stop, read(binding, search, sessionId) {
      if (jobs.size >= 32) return;
      clearTimeout(timer);
      return new Promise(resolve => {
        const id = randomUUID();
        // Cold Windows lists may be waiting for the same bounded CIM probe
        // as the foreground worker. Don't kill its producer at four seconds.
        const deadline = process.platform === 'win32' && !sessionId ? 9500 : 4000;
        const job = {resolve, message:{channel, id, binding, search, sessionId}, timeout:setTimeout(stop, deadline)};
        jobs.set(id, job);
        if (ready) send(job);
      });
    }};
    groups.set(key, group);
    child.once('exit', stop);
    child.once('error', stop);
    child.once('disconnect', stop);
    child.on('message', msg => {
      if (msg?.channel !== channel) return;
      if (msg.ready && !ready) {
        ready = true;
        for (const job of jobs.values()) send(job);
        return;
      }
      const job = jobs.get(msg.id);
      if (!job) return;
      jobs.delete(msg.id);
      clearTimeout(job.timeout);
      job.resolve(msg.result);
      if (!jobs.size) timer = setTimeout(stop, Math.min(15000, idleMs)).unref();
    });
    attachHistory(child);
    onChild(child);
    return group;
  }
  function config({script, version, engine, cwd, env, fingerprint}, state) {
    const safe = Object.fromEntries(allowed.filter(k => env[k] !== undefined).map(k => [k, env[k]]));
    // Windows launches each execution worker in its own project. Use the
    // common state parent for the read-only child, never the first project.
    // Projects remain pinned and checked independently on every request.
    if (process.platform === 'win32') cwd = dirname(state);
    const key = JSON.stringify([script, version, engine, cwd, dirname(state), fingerprint, safe]);
    return {key, script, engine, cwd, safe};
  }
  function read({key, script, engine, cwd, safe}, binding, search, sessionId) {
    let group = groups.get(key);
    if (!group) {
      if (sessionId || groups.size >= Math.min(4, maxStarting)) return;
      group = start(key, script, engine, cwd, safe);
    }
    return group.read(binding, search, sessionId);
  }
  return {config, read, issue, batch,
    close() {
      for (const ticket of tickets.keys()) forget(ticket);
      for (const group of groups.values()) group.stop();
    },
  };
}
