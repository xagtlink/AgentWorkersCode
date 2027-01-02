// One loopback listener per Link. Each bearer names exactly one isolated ledger.
// The listener owns discovery while the execution process sleeps. It never
// retries forwarded writes: a lost response must be reconciled by requestKey.
import { historyBroker } from './history-cache.mjs';
import { createServer, request } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync, renameSync } from 'node:fs';

const catalog = ['/local/v1/identity', '/local/v1/projects', '/local/v1/engines'];
const send = (res, status, data) => {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type':'application/json' });
  res.end(JSON.stringify(data));
};
const stamp = file => {
  const s = statSync(file);
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs];
};

export async function createWorkerPool({ idleMs = 600000, maxStarting = 3, warmReaders = 6, idleHistory = false, onChild = () => {} } = {}) {
  const slots = new Map();
  const attachHistory = historyBroker();
  const listings = idleHistory
    ? (await import('./idle-history.mjs')).idleListings({attachHistory, onChild, idleMs, maxStarting})
    : undefined;
  const projectPages = listings && process.platform === 'darwin';
  const historyRequests = new Map();
  const pending = [];
  // A background scan across hundreds of projects should not accumulate
  // hundreds of idle readers. Busy tasks and recently written slots are exempt.
  const readers = new Set();
  const states = new Set();
  let starting = 0, closed = false;
  const server = createServer((req, res) => {
    const slot = slots.get(req.headers.authorization);
    if (!slot) return send(res, 401, {code:'LOCAL_AUTH_REQUIRED'});
    const work = projectPages && req.method === 'POST' && req.url === '/local/v1/history-pages'
      ? listings.batch(slot, req, res, send) : slot.handle(req, res);
    work.catch(() => send(res, 503, {code:'LOCAL_SOURCE_UNAVAILABLE'}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const sweep = () => Promise.all([...slots.values()].map(s => s.park(false)));
  const timer = setInterval(() => void sweep(), 5000);
  timer.unref();

  async function add({ script, args, env, cwd, state, engine, project, fingerprint = '' }) {
    const auth = 'Bearer ' + env.WORKER_LOCAL_TOKEN;
    const location = realpathSync(state);
    if (closed || !env.WORKER_LOCAL_TOKEN || slots.has(auth) || states.has(location)) throw Error('INVALID_WORKER_BINDING');
    let child, ready, sleeping, retired = false, users = 0, failures = 0, retryAfter = 0;
    let manifest, lastUse = 0, writtenUntil = 0, endpoint, boot, hold, recovering = false;
    const projectId = args.includes('--project-id') ? args[args.indexOf('--project-id')+1] : 'workspace';
    const supportsListing = listings && (engine === 'codex' || engine === 'claude');
    const phoneDefault = args.includes('--phone-default') && args[args.indexOf('--phone-default')+1] === '1';
    function reserved() {
      if (hold && hold.expiresAt <= Date.now()) hold = undefined;
      return !!hold;
    }
    // Updating a sleeping slot must not wake it or change the boot id
    // observed by the supervisor between prepare, verification and release.
    async function reserve(path, req, res) {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 2048) return send(res,413,{code:'REQUEST_TOO_LARGE'});
      }
      let operationId;
      try { operationId = JSON.parse(raw)?.operationId; } catch { /* rejected below */ }
      if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId))
        return send(res,400,{code:'INVALID_UPDATE_OPERATION'});
      const result = {schemaVersion:'worker-update-reservation/1', operationId,
        storeId:manifest[0].storeId, bootId:manifest[0].bootId};
      if (retired || child || ready || sleeping || users > 1) return send(res,200,{...result,state:'busy'});
      if (reserved() && hold.operationId !== operationId) return send(res,409,{code:'UPDATE_RESERVED'});
      if (path.endsWith('/release')) {
        hold = undefined;
        return send(res,200,{...result,state:'released'});
      }
      hold = {operationId, expiresAt:Date.now()+30000};
      send(res,200,{...result,state:'held',expiresAt:hold.expiresAt});
    }
    const ledger = join(state, 'ledger.json');
    const snapshot = join(state, 'idle-catalog.json');
    let parkedSignature, listing, listed;
    const signature = () => JSON.stringify([args, fingerprint, stamp(script), stamp(ledger),
      args.includes('--executable') ? stamp(args[args.indexOf('--executable')+1]) : null]);
    const checkPath = () => {
      const actual = realpathSync(project);
      const same = process.platform === 'win32' ? actual.toLowerCase() === project.toLowerCase() : actual === project;
      if (!same || !statSync(project).isDirectory()) throw Error('PROJECT_CHANGED');
    };
    try {
      const saved = JSON.parse(readFileSync(snapshot, 'utf8'));
      if (saved.signature === signature() && saved.catalog?.length === 3 &&
          saved.catalog[0]?.engine?.id === engine && saved.catalog[0]?.storeId &&
          saved.catalog.every(x => x.storeId === saved.catalog[0].storeId)) {
        manifest = saved.catalog;
        parkedSignature = saved.signature;
        listing = saved.listing;
      }
    } catch { /* First registration or a changed ledger needs a fresh probe. */ }

    async function probe(path, body) {
      const response = await fetch(endpoint + path, {
        method: body ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(3000),
        headers: {authorization:auth, 'content-type':'application/json'},
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) throw Error('PROBE_FAILED');
      return response.json();
    }
    async function start() {
      if (starting >= maxStarting) await new Promise(resolve => pending.push(resolve));
      else starting++;
      try {
        if (retired || closed || Date.now() < retryAfter) throw Error('NOT_READY');
        checkPath();
        const pin = manifest ? ['--expected-store', manifest[0].storeId] : [];
        const owned = spawn(process.execPath, [script, ...args, ...pin,
          ...(supportsListing ? ['--idle-history','1'] : []), '--managed-ipc', '1', '--history-cache', '1', '--port', '0'],
          { cwd, env, windowsHide:true, stdio:['ignore','ignore','ignore','ipc'] });
        child = owned;
        attachHistory(owned);
        const exited = new Promise(resolve => {
          function gone() {
            if (child === owned) {
              readers.delete(slot);
              if (endpoint && !owned.parking && !closed && !retired) recovering = true;
              child = undefined;
              endpoint = undefined;
            }
            resolve();
          }
          owned.once('error', gone);
          owned.once('exit', gone);
        });
        owned.ended = exited;
        onChild(owned);
        try {
          const [msg] = await Promise.race([
            once(owned, 'message', { signal:AbortSignal.timeout(15000) }),
            exited.then(() => { throw Error('WORKER_EXITED'); }),
          ]);
          if (retired || closed || !msg.ready || !Number.isInteger(msg.port) || !msg.bootId ||
              !msg.storeId || (manifest && manifest[0].storeId !== msg.storeId)) throw Error('STORE_CHANGED');
          endpoint = 'http://127.0.0.1:' + msg.port;
          boot = msg.bootId;
          const rows = await Promise.all(catalog.map(path => probe(path)));
          if (child !== owned || !rows.every(x => x.storeId === msg.storeId && x.bootId === boot &&
              x.engine?.id === engine)) throw Error('IDENTITY_CHANGED');
          manifest = rows;
          listing = msg.listing;
          listed = undefined;
          recovering = false;
          // Expensive history and preflight requests must not pin a worker
          // simply because Link polls the catalog.
          lastUse = 0;
          failures = retryAfter = 0;
        } catch (e) {
          if (child === owned) owned.kill();
          await exited;
          retryAfter = Date.now() + Math.min(30000, 250 * 2 ** Math.min(7, failures++));
          throw e;
        }
      } finally {
        if (pending.length) pending.shift()();
        else starting--;
      }
    }

    async function wake() {
      if (sleeping) await sleeping;
      if (closed || retired || reserved()) throw Error('RETIRED');
      if (!ready && !child) ready = start().finally(() => { ready = undefined; });
      if (ready) await ready;
      if (!child || retired || !endpoint) throw Error('NOT_READY');
    }

    // A read may race a real wake, script upgrade or ledger replacement.
    // Only return a result for the exact quiescent snapshot that requested it.
    function canList(binding, revision) {
      return !phoneDefault && binding?.version === 1 && binding.isolated === false &&
        binding.state === state && binding.project === project &&
        binding.registeredId === projectId && !closed && !retired && !child && !ready && !recovering && !sleeping &&
        listing === binding && !reserved() && parkedSignature === revision && revision === signature() &&
        realpathSync(state) === location && !existsSync(join(state, '..', 'adapters'));
    }

    const readerConfig = () => listings.config({script, version:stamp(script), engine, cwd, env, fingerprint}, state);
    function remember(page) {
      listed = {until:Date.now()+Math.min(idleMs,15000), ids:new Set(page.items.map(item => item.id))};
    }
    function historyTicket() {
      const binding = listing, revision = parkedSignature, storeId = manifest[0].storeId;
      if (!supportsListing || !binding?.nativeStore || !canList(binding, revision)) return;
      // Keep unusually large task histories off the shared IPC reader.
      if (statSync(ledger).size > 8 * 1024 * 1024) return;
      const current = () => {
        try {
          checkPath();
          return canList(binding, revision) && manifest[0].storeId === storeId;
        } catch { return false; }
      };
      return listings.issue(slot, {...binding, storeId}, () => {
        if (!current()) return;
        const config = readerConfig();
        users++;
        return {key:config.key, config, release() { users--; }, accept(page) {
          if (!current()) return false;
          remember(page);
          return true;
        }};
      });
    }

    async function handle(req, res) {
      const path = req.url;
      if (!/^\/(local|worker-host)\/v1\//.test(path)) return send(res, 404, {code:'NOT_FOUND'});
      const expected = req.headers['x-worker-local-store'];
      if (expected && manifest && expected !== manifest[0].storeId) {
        return send(res,409,{code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
      }
      const index = req.method === 'GET' ? catalog.indexOf(path) : -1;
      if (index >= 0 && manifest && (!child || ready || sleeping)) {
        checkPath();
        // A changed ledger or an in-flight restart cannot validate a
        // previous inbox result. Keep discovery but force a real task read.
        if (index === 0 && manifest[0].inboxRevision &&
            (child || ready || sleeping || recovering || parkedSignature !== signature())) {
          return send(res,200,{...manifest[0],inboxRevision:undefined});
        }
        if (projectPages && index === 0 && req.headers['x-worker-project-pages'] === '1') {
          const historyBatch = historyTicket();
          if (historyBatch) return send(res,200,{...manifest[0],historyBatch});
        }
        return send(res,200,manifest[index]);
      }
      // Attention lists only live execution requests. A dormant store has
      // none. Bind to the exact same engine and project as the real route.
      if (!child && !ready && !recovering && !sleeping && req.method === 'GET' &&
          path.startsWith('/local/v1/workbench/attention?')) {
        const q = new URL(path,url).searchParams;
        if (q.get('projectId') === projectId && q.get('engine') === engine)
          return send(res,200,{items:[]});
      }
      // Keep the first/foreground worker warm for a subsequent transcript.
      // Only overlapping project lists can use a shared reader. In particular
      // the owner's default and unscoped desktop routes retain their warm path.
      const page = supportsListing && req.method === 'GET' && /^\/local\/v1\/history\?/.test(path)
        ? new URL(path, url) : undefined;
      const concurrent = page ? historyRequests.get(engine) ?? 0 : 0;
      if (page) historyRequests.set(engine, concurrent + 1);
      users++;
      try {
        if (sleeping) await sleeping;
        if (!child && !ready && !recovering && manifest && req.method === 'POST' &&
            ['/local/v1/update-reservation','/local/v1/update-reservation/release'].includes(path))
          return await reserve(path,req,res);
        if (reserved()) return send(res,409,{code:'UPDATE_RESERVED'});
        // Do not move the cold start from the list to a tap on a recent row.
        // Only reuse an existing reader for the last page of this binding.
        const sessionId = supportsListing && listed?.until > Date.now() && req.method === 'GET'
          ? /^\/local\/v1\/history\/sessions\/([0-9A-Za-z][0-9A-Za-z._-]{5,127})\?/.exec(path)?.[1] : undefined;
        const sharedPage = page && concurrent && page.searchParams.has('projectId') && !page.searchParams.has('memberHistory');
        if ((sharedPage || (sessionId && listed.ids.has(sessionId))) && manifest && canList(listing, parkedSignature)) {
          if (expected !== undefined && expected !== manifest[0].storeId)
            return send(res,409,{code:'LOCAL_SOURCE_IDENTITY_CHANGED'});
          checkPath();
          const binding = listing, revision = parkedSignature, storeId = manifest[0].storeId;
          const result = await listings.read(readerConfig(),
            {...binding, storeId}, (page ?? new URL(path, url)).search, sessionId);
          if (res.destroyed || req.aborted) return;
          if (result && canList(binding, revision) && manifest[0].storeId === storeId) {
            checkPath();
            if (page && result.status === 200) remember(result.body);
            return send(res, result.status, result.body);
          }
        }
        await wake();
        if (res.destroyed || req.aborted) return;
        // Do not accept arbitrary proxy destinations or hop-by-hop headers.
        const headers = {authorization:auth};
        for (const k of ['content-type','content-length','idempotency-key','x-worker-local-store']) {
          if (req.headers[k] !== undefined) headers[k] = req.headers[k];
        }
        await new Promise((resolve,reject) => {
          const upstream = request(endpoint + path, {method:req.method, headers}, reply => {
            res.writeHead(reply.statusCode, {'content-type':reply.headers['content-type'] ?? 'application/json'});
            reply.once('error',reject);
            reply.pipe(res);
          });
          upstream.once('error', reject);
          res.once('close', () => { upstream.destroy(); resolve(); });
          req.pipe(upstream);
        });
      } finally {
        if (page) {
          const count = historyRequests.get(engine) - 1;
          if (count) historyRequests.set(engine, count);
          else historyRequests.delete(engine);
        }
        users--;
        if (index < 0 && child && !path.startsWith('/local/v1/update-reservation') &&
            !(req.method === 'GET' && path.startsWith('/local/v1/workbench/attention?'))) {
          const read = req.method === 'GET' || path === '/local/v1/task-preflights';
          const now = Date.now();
          if (!read) writtenUntil = now + idleMs;
          lastUse = Math.max(lastUse, now - idleMs + (read ? Math.min(15000, idleMs) : idleMs));
          readers.delete(slot);
          if (read && writtenUntil <= now && !users) {
            readers.add(slot);
            if (readers.size > warmReaders) {
              const oldest = readers.values().next().value;
              readers.delete(oldest);
              void oldest.park(true);
            }
          }
        }
      }
    }

    // Admission is fenced inside the worker. Requests arriving during this
    // operation wait for the old writer to exit before opening the same store.
    async function park(force, lease) {
      if (sleeping) return sleeping;
      if (users || ready || (reserved() && hold.operationId !== lease)) return false;
      if (!child) {
        // An unexpected exit can leave non-quiescent ledger entries. Let
        // the bridge reconcile them before any idle/upgrade decision.
        if (!recovering || closed || retired) return true;
        try { await wake(); } catch { return false; }
        if (users || !child) return false;
        if (sleeping) return sleeping;
      }
      if (!force && Date.now() - lastUse < idleMs) return false;
      const owned = child;
      sleeping = (async () => {
        const operationId = lease || 'idle-' + randomUUID();
        const hold = await probe('/local/v1/update-reservation', {operationId});
        if (hold.state !== 'held' || hold.operationId !== operationId ||
            hold.bootId !== boot || hold.storeId !== manifest[0].storeId || owned !== child) return false;
        // Capture current workspace metadata after the final write. Never
        // persist a stale pre-launch catalog alongside a newer ledger stamp.
        try {
          const current = await Promise.all(catalog.map(path => probe(path)));
          if (child !== owned || !current.every(row => row.storeId === hold.storeId && row.bootId === boot))
            throw Error('STORE_CHANGED');
          manifest = current;
        } catch {
          await probe('/local/v1/update-reservation/release', {operationId}).catch(() => {});
          return false;
        }
        owned.parking = true;
        owned.kill();
        await owned.ended;
        try {
          const tmp = snapshot + '.' + randomUUID();
          parkedSignature = signature();
          writeFileSync(tmp, JSON.stringify({signature:parkedSignature,catalog:manifest,listing}), {mode:0o600});
          renameSync(tmp, snapshot);
        } catch { /* Invalid or missing cache will be probed on restart. */ }
        return true;
      })().catch(() => false).finally(() => { sleeping = undefined; });
      return sleeping;
    }
    const slot = {
      url, handle, park,
      get status() { return ready ? 'starting' : sleeping ? 'parking' : child ? 'running' : 'sleeping'; },
      async retire(lease) {
        if (!(await park(true, lease)) || users || ready || child) return false;
        retired = true;
        slots.delete(auth);
        states.delete(location);
        return true;
      },
      close() {
        retired = true;
        slots.delete(auth);
        states.delete(location);
        child?.kill();
      },
    };
    states.add(location);
    slots.set(auth, slot);
    try {
      checkPath();
      if (!manifest) {
        await wake();
        // One-time legacy migration probes are not ongoing execution demand.
        await park(true);
      }
      return slot;
    } catch (e) { slot.close(); throw e; }
  }
  return {url, add, sweep, close() {
    closed = true;
    clearInterval(timer);
    listings?.close();
    for (const slot of slots.values()) slot.close();
    server.close();
    server.closeAllConnections();
  }};
}
