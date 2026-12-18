// An administrator configures each ACP command once on the host. Every
// provider shares this transport but gets its own engine/session namespace.
import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACPClient, executable, sessionIdValid, currentModel, currentEffort } from './client.mjs';
import { configuration, knownSessions, readSession, replayCollector } from './state.mjs';

const WRAPPER = fileURLToPath(new URL('./turn.mjs', import.meta.url));
const marker = 'You are answering a side question';
function providers() {
  if (!existsSync(configuration())) return [];
  const document = JSON.parse(readFileSync(configuration(), 'utf8'));
  if (!Array.isArray(document.providers)) throw new Error('ACP configuration requires a providers array');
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
  return valid;
}
function adapter(provider) {
  const models = new Map(), modelFacts = new Map();
  const available = () => executable(provider.command);
  const withClient = async (options, fn) => {
    const client = new ACPClient(provider, options.cwd ?? provider.workspace, options);
    try { const capabilities = await client.initialize(); return await fn(client, capabilities); }
    finally { client.close(); }
  };
  async function nativeSessions() {
    return withClient({}, async (client, capabilities) => {
      if (!capabilities.sessionCapabilities?.list) return null;
      const rows = []; const seen = new Set(); let cursor;
      do {
        const page = await client.request('session/list', cursor ? { cursor } : {});
        rows.push(...(page.sessions ?? []));
        cursor = page.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      } while (rows.length < 10000);
      return rows;
    });
  }
  const normalize = (native, cached) => {
    const id = native?.sessionId ?? cached?.id;
    const cwd = native?.cwd ?? cached?.cwd ?? '';
    const title = native?.title ?? cached?.title ?? '';
    if (!sessionIdValid(id) || !isAbsolute(cwd) || cached?.probe || cached?.sideQuestion || title.startsWith(marker)) return null;
    const stamp = native?.updatedAt ?? cached?.at ?? '';
    const rawAt = Date.parse(stamp) || 0;
    if (cached?.model) modelFacts.set(id, { model: cached.model, effort: cached.effort });
    return { id, cwd, title, at: rawAt ? new Date(rawAt).toISOString() : '', rawAt };
  };
  async function sessions({ id, limit, before, acceptCwd } = {}) {
    if (id !== undefined && !sessionIdValid(id)) return [];
    const local = knownSessions(provider), byId = new Map(local.map(row => [row.id, row]));
    const native = available() ? await nativeSessions() : null;
    let rows = (native === null ? local.map(row => normalize(null, row)) : native.map(row => normalize(row, byId.get(row.sessionId))))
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
  async function transcript(id) {
    const record = await row(id);
    if (!record) return null;
    const saved = readSession(provider, id);
    if (!available()) return saved?.messages ?? null;
    const replay = replayCollector();
    return withClient({ cwd: record.cwd, update: value => { if (value?.sessionId === id) replay.update(value); } }, async (client, capabilities) => {
      if (!capabilities.loadSession) return saved?.messages ?? null;
      const state = await client.open(record.cwd, id, { replay: true });
      const model = currentModel(state);
      if (model) modelFacts.set(id, { model, effort: currentEffort(state) });
      return replay.rows;
    });
  }
  function modelCatalog(cwd = provider.workspace) {
    const cached = models.get(cwd);
    if (!available()) return [];
    if (cached && Date.now() - cached.at < 30000) return cached.rows;
    let rows = [];
    try { rows = JSON.parse(execFileSync(process.execPath, [WRAPPER, JSON.stringify({ provider, mode: 'catalog' })],
      { cwd, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch {}
    models.set(cwd, { at: Date.now(), rows });
    return rows;
  }
  return {
    manifest: { id: provider.id, kind: 'both', displayName: provider.displayName,
      detect: { configDirs: [configuration()], workspace: provider.workspace } },
    spawn: {
      bin: process.execPath, nativeTransport: true, protocolVersion: 'acp/1', sharedSessions: true, available,
      unavailableReason: 'CLI_NOT_INSTALLED', modelCatalog,
      argv(prompt, sessionId, task, ctx) {
        const sideQuestion = task?.sideQuestion === true;
        return [WRAPPER, JSON.stringify({ provider, prompt, sessionId, model: task?.model ?? (sessionId ? undefined : ctx?.model),
          effort: task?.effort, sideQuestion,
          ...(!sideQuestion && task?.taskId && ctx?.files ? { approval: ctx.files.env(task.taskId) } : {}) })];
      },
      onEvent(event, task, add, ctx) {
        if (event.type === 'init' && sessionIdValid(event.session_id)) {
          task.nativeSessionId = event.session_id;
          if (event.model) task.model = event.model;
          if (event.effort) task.effort = event.effort;
        }
        if (event.type === 'text' && typeof event.text === 'string') ctx.protocolText(task, event.text);
        if (event.type === 'tool') ctx.protocolTool(task, event);
        if (event.type !== 'result') return null;
        if (event.ok === true) {
          task.output = event.text || '';
          ctx.protocolText(task, task.output, true);
          return 'SUCCEEDED';
        }
        add('assistant', event.text || 'ACP execution failed', 'FAILED');
        return 'FAILED';
      },
    },
    store: { sessions, row, transcript, generationFacts: id => modelFacts.get(id) ?? readSession(provider, id) },
  };
}
export default providers().map(adapter);
