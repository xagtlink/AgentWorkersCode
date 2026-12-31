// An administrator configures each ACP command once on the host. Every
// provider shares this transport but gets its own engine/session namespace.
import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, parse, join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACPClient, executable, sessionIdValid, currentModel, currentEffort } from './client.mjs';
import { configuration, accountScope, knownSessions, readSession, replayCollector } from './state.mjs';

const WRAPPER = fileURLToPath(new URL('./turn.mjs', import.meta.url));
const marker = 'You are answering a side question';
function providers() {
  const roots = [...new Set([...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
    join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'])];
  const find = bin => roots.flatMap(root => process.platform === 'win32'
    ? [join(root, bin + '.exe'), join(root, bin)] : [join(root, bin)]).find(executable);
  const grok = find('grok');
  const legacy = find('cursor-agent');
  const gemini = find('gemini');
  // Grok Build unified CLI and the earlier Cursor CLI can have distinct
  // session stores. Keep enrolled engine IDs stable across a binary install.
  // On a new host prefer the official unified CLI; aliases of that binary
  // are a single candidate and must use its grok invocation name.
  const enrolled = new Set((process.env.XAGT_ACP_REGISTERED_ENGINES ?? '').split(','));
  const engineArg = process.argv.indexOf('--engine');
  if (engineArg >= 0) enrolled.add(process.argv[engineArg + 1]);
  const sameBinary = grok && legacy && (() => {
    if (realpathSync(grok) === realpathSync(legacy)) return true;
    const a = statSync(grok, { bigint: true }), b = statSync(legacy, { bigint: true });
    return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
  })();
  const variants = [];
  if (grok) {
    // The local managed launcher uses an isolated vendor profile so its
    // login and leader cannot overwrite Desktop or legacy CLI credentials.
    const managedRoot = join(homedir(), '.local', 'share', 'steercrew', 'grok-cli', 'home');
    const managed = grok === join(homedir(), '.local', 'bin', 'grok') && existsSync(join(managedRoot, 'auth.json'));
    variants.push({ id: 'acp-grok-cli', displayName: 'Grok Build CLI', command: grok,
      args: ['--no-auto-update', 'agent', 'stdio'], discovered: true, productId: 'grok-build-cli',
      ...(managed ? { authRoot: managedRoot } : {}) });
  }
  if (legacy && !sameBinary) variants.push({ id: 'acp-cursor', displayName: 'Grok Build CLI',
    command: realpathSync(legacy), args: ['acp'], discovered: true, productId: 'grok-build-cli' });
  const registered = variants.filter(row => enrolled.has(row.id));
  const discovered = registered.length ? registered : variants.slice(0, 1);
  if (gemini) discovered.push({ id: 'acp-gemini', displayName: 'Gemini CLI',
    command: realpathSync(gemini), args: ['--acp'], discovered: true, productId: 'gemini-cli' });
  // Explicit profiles are retained for standalone Worker tests and operators.
  if (!existsSync(configuration())) return discovered;
  let document;
  try { document = JSON.parse(readFileSync(configuration(), 'utf8')); } catch { return discovered; }
  if (!Array.isArray(document.providers)) return discovered;
  const ids = new Set();
  const valid = [];
  for (const provider of document.providers) {
    try {
      const { id, displayName, command, args, workspace } = provider ?? {};
      if (typeof id !== 'string' || !/^acp-[a-z0-9][a-z0-9-]{0,60}$/.test(id) || ids.has(id) || typeof displayName !== 'string' || !displayName.trim()
          || typeof command !== 'string' || !isAbsolute(command) || !Array.isArray(args) || !args.every(arg => typeof arg === 'string')
          || typeof workspace !== 'string' || !isAbsolute(workspace)) throw new Error('Invalid ACP provider configuration');
      const root = realpathSync(workspace);
      if (!statSync(root).isDirectory() || root === homedir() || root === parse(root).root) throw new Error('ACP provider needs a specific workspace');
      ids.add(id);
      valid.push({ id, displayName, command, args, workspace: root });
    } catch {
      // A moved workspace or malformed entry must not hide other providers.
      console.error('ACP provider configuration entry is invalid or its workspace is unavailable');
    }
  }
  return [...valid, ...discovered.filter(row => !ids.has(row.id))];
}
function adapter(provider) {
  const models = new Map(), modelFacts = new Map(), pendingModels = new Map();
  const liveTurns = new WeakMap();
  const defaultCwd = provider.workspace ?? process.cwd();
  let scope = accountScope(provider);
  let capability = null, diagnostic = null;
  function currentScope() {
    const next = accountScope(provider);
    if (scope !== next) {
      scope = next; models.clear(); modelFacts.clear(); pendingModels.clear();
      listCache = undefined; listing = undefined; replayCache.clear(); pendingReplay.clear();
      capability = null; diagnostic = null;
    }
    return scope;
  }
  const available = () => executable(provider.command);
  const withClient = async (options, fn) => {
    const client = new ACPClient(provider, options.cwd ?? defaultCwd, options);
    try { const capabilities = await client.initialize(); return await fn(client, capabilities); }
    finally { client.close(); }
  };
  let listing, listCache;
  async function nativeSessions() {
    currentScope();
    if (listCache && Date.now() - listCache.at < 1500) return listCache.rows;
    if (listing) return listing;
    const account = scope;
    listing = fetchSessions().then(rows => {
      if (currentScope() !== account) return [];
      listCache = { at: Date.now(), rows };
      return rows;
    }).finally(() => { listing = undefined; });
    return listing;
  }
  async function fetchSessions() {
    return withClient({}, async (client, capabilities) => {
      capability = capabilities;
      if (!capabilities.sessionCapabilities?.list) return null;
      const rows = []; const seen = new Set(); let cursor;
      let pages = 0;
      do {
        const page = await client.request('session/list', cursor ? { cursor } : {});
        rows.push(...(page.sessions ?? []));
        cursor = page.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      } while (rows.length < 10000 && ++pages < 40);
      return rows;
    });
  }
  const normalize = (native, cached) => {
    const id = native?.sessionId ?? cached?.id;
    const cwd = native?.cwd ?? cached?.cwd ?? '';
    const title = native?.title ?? cached?.title ?? '';
    if (!sessionIdValid(id) || !isAbsolute(cwd) || cached?.probe || cached?.sideQuestion || title.startsWith(marker)) return null;
    // ACP load/resume spawns in the vendor session's exact workspace.
    // Deleted QA or moved directories cannot be resumed safely.
    try { if (!statSync(cwd).isDirectory()) return null; } catch { return null; }
    const stamp = native?.updatedAt ?? cached?.at ?? '';
    const rawAt = Date.parse(stamp) || 0;
    if (cached?.model) modelFacts.set(id, { model: cached.model, effort: cached.effort });
    return { id, cwd, title, at: rawAt ? new Date(rawAt).toISOString() : '', rawAt };
  };
  async function sessions({ id, limit, before, acceptCwd } = {}) {
    if (id !== undefined && !sessionIdValid(id)) return [];
    const account = currentScope();
    const local = knownSessions({...provider, scope: account}), byId = new Map(local.map(row => [row.id, row]));
    const native = available() ? await nativeSessions() : null;
    if (currentScope() !== account) return [];
    let rows = (native === null ? local.map(row => normalize(null, row)) : [...native.map(row => normalize(row, byId.get(row.sessionId))), ...local.filter(row => !native.some(item => item.sessionId === row.id) && Date.now() - Date.parse(row.at) < 15000).map(row => normalize(null, row))])
      .filter(row => row && (!id || row.id === id) && (!acceptCwd || acceptCwd(row.cwd))
        && (!before || row.rawAt < before.at || (row.rawAt === before.at && row.id > before.id)))
      .sort((a, b) => b.rawAt - a.rawAt || a.id.localeCompare(b.id));
    if (limit !== undefined) rows = rows.slice(0, limit);
    return rows;
  }
  const row = async id => {
    if (!sessionIdValid(id)) return undefined;
    try { return (await sessions({ id, limit: 1 }))[0]; } catch { return undefined; }
  };
  const replayCache = new Map(), pendingReplay = new Map();
  async function transcript(id) {
    const account = currentScope();
    const cached = replayCache.get(id);
    if (cached && Date.now() - cached.at < 1000) return cached.rows;
    if (pendingReplay.has(id)) return pendingReplay.get(id);
    const work = fetchTranscript(id).then(rows => {
      if (currentScope() !== account) return null;
      if (replayCache.size >= 32) replayCache.delete(replayCache.keys().next().value);
      replayCache.set(id, { at: Date.now(), rows });
      return rows;
    }).finally(() => pendingReplay.delete(id));
    pendingReplay.set(id, work);
    return work;
  }
  async function fetchTranscript(id) {
    const record = await row(id);
    if (!record) return null;
    const saved = readSession(provider, id);
    if (!available()) return saved?.messages ?? null;
    const replay = replayCollector();
    return withClient({ cwd: record.cwd, update: value => { if (value?.sessionId === id) replay.update(value); } }, async (client, capabilities) => {
      if (!capabilities.loadSession) return saved?.messages ?? null;
      const state = await client.open(record.cwd, id, { replay: true });
      const model = currentModel(state);
      if (model) modelFacts.set(id, { model: saved?.model ?? model, effort: saved?.effort ?? currentEffort(state) });
      return replay.rows;
    });
  }
  function modelCatalog(cwd = defaultCwd) {
    currentScope();
    return models.get(cwd)?.rows ?? [];
  }
  async function refreshModels(cwd = defaultCwd) {
    if (!available()) return [];
    const account = currentScope();
    const cached = models.get(cwd);
    // A catalog probe starts a separate provider process. Reuse successful
    // account/workspace results across turns. Failed probes retry sooner.
    // The native session still confirms model and effort before prompting.
    if (cached && Date.now() - cached.at < cached.ttl) return cached.rows;
    if (pendingModels.has(cwd)) return pendingModels.get(cwd);
    const work = new Promise(resolve => {
      execFile(process.execPath, [WRAPPER, JSON.stringify({ provider: {...provider, scope: account}, mode: 'catalog' })],
        { cwd, encoding: 'utf8', timeout: 30000 }, (error, stdout) => {
          if (currentScope() !== account) return resolve([]);
          let rows = [];
          try {
            const result = JSON.parse(stdout);
            rows = result.models ?? [];
            capability = result.capabilities ?? null;
            diagnostic = result.error ?? null;
          } catch { diagnostic = 'ACP_PROBE_FAILED'; }
          if (error && !diagnostic) diagnostic = 'ACP_PROBE_FAILED';
          models.set(cwd, { at: Date.now(), rows, ttl: !diagnostic && rows.length ? 300_000 : 30_000 });
          resolve(rows);
        });
    }).finally(() => {
      if (pendingModels.get(cwd) === work) pendingModels.delete(cwd);
    });
    pendingModels.set(cwd, work);
    return work;
  }
  return {
    manifest: { id: provider.id, kind: 'both', displayName: provider.displayName,
      detect: { present: available, providerCommand: provider.command, productId: provider.productId, providerFingerprint: () => { const info = statSync(provider.command); return [info.dev, info.ino, info.size, info.mtimeMs].join(":"); }, autoDiscovered: provider.discovered === true, configDirs: provider.discovered ? [] : [configuration()], workspace: provider.workspace } },
    spawn: {
      bin: process.execPath, nativeTransport: true, cancelOverIpc: true, protocolVersion: 'acp/1', sharedSessions: true, available,
      unavailableReason: 'CLI_NOT_INSTALLED', modelCatalog, refreshModels,
      nativeCapabilities() { currentScope(); return capability; },
      nativeDiagnostic() { currentScope(); return diagnostic; },
      liveHistory(task) {
        const turn = liveTurns.get(task);
        if (turn && turn.id === task.nativeTurnId && turn.account === currentScope()) return turn;
      },
      argv() { return [WRAPPER]; },
      input(prompt, sessionId, task, ctx) {
        const sideQuestion = task?.sideQuestion === true;
        return JSON.stringify({ provider: {...provider, scope: currentScope()}, prompt, sessionId, model: task?.model ?? (sessionId ? undefined : ctx?.model),
          effort: task?.effort, sideQuestion,
          ...(!sideQuestion && task?.taskId && ctx?.files ? { approval: ctx.files.env(task.taskId) } : {}) });
      },
      onEvent(event, task, add, ctx) {
        if (event.type === 'init' && sessionIdValid(event.session_id)) {
          listCache = undefined; replayCache.delete(event.session_id);
          task.nativeSessionId = event.session_id;
          if (event.model) task.model = event.model;
          if (event.effort) task.effort = event.effort;
          // The prompt process has already replayed the prior turns. Another
          // session/load can wait behind its running prompt or approval.
          const account = currentScope();
          const saved = readSession({ ...provider, scope: account }, event.session_id);
          const row = saved && normalize(null, saved);
          const user = task.publicMessages.at(-1);
          if (row && user?.role === 'user' && user.nativeTurnId === task.nativeTurnId) {
            liveTurns.set(task, { id: task.nativeTurnId, account, row,
              messages: [...saved.messages, { role: 'user', text: user.text, occurredAt: user.occurredAt }] });
          }
        }
        if (event.type === 'text' && typeof event.text === 'string') ctx.protocolText(task, event.text);
        if (event.type === 'tool') ctx.protocolTool(task, event);
        if (event.type !== 'result') return null;
        listCache = undefined; replayCache.delete(task.nativeSessionId);
        if (event.ok === true) {
          task.output = event.text || '';
          ctx.protocolText(task, task.output, true);
          return 'SUCCEEDED';
        }
        add('assistant', event.text || 'ACP execution failed', 'FAILED');
        return 'FAILED';
      },
    },
    store: { sessions, row, transcript, generationFacts: id => { currentScope(); return modelFacts.get(id) ?? readSession(provider, id); } },
  };
}
export default providers().map(adapter);
