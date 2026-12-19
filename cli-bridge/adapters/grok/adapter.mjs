// Grok Build: the desktop daemon owns both the native history and the writer.
import { existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, isAbsolute } from 'node:path';
import { compactGrok } from './compact.mjs';
import { available, root, validId, handshake, listSessions, snapshot, blobReader, decodeTurns } from './daemon.mjs';

const WRAPPER = fileURLToPath(new URL('./daemon-turn.mjs', import.meta.url));
const APP = '/Applications/Grok Build.app';
const models = { at: 0, rows: [] };
let listCache = new Map();
function catalog() {
  if (!available()) return [];
  if (Date.now() - models.at < 15000) return models.rows;
  try {
    models.rows = JSON.parse(execFileSync(process.execPath, [WRAPPER, '--models'], { encoding: 'utf8', timeout: 20000 }));
  } catch { models.rows = []; }
  models.at = Date.now();
  return models.rows;
}
const mark = 'You are answering a side question';
function workspacePresent(cwd) {
  try { return isAbsolute(cwd) && statSync(cwd).isDirectory(); } catch { return false; }
}
async function nativeRows() {
  await handshake();
  const rows = await listSessions();
  listCache = new Map(rows.map(row => [row.sessionId, row]));
  return rows;
}
async function transcript(id) {
  if (!validId(id)) return null;
  const state = await snapshot(id);
  return decodeTurns(state, blobReader(id));
}
async function sessions({ id, limit, before, acceptCwd } = {}) {
  if (id !== undefined && !validId(id)) return [];
  const rows = (await nativeRows()).filter(row => !row.isArchived && validId(row.sessionId) && (!id || id === row.sessionId))
    .map(row => {
      const at = row.updatedAt || row.createdAt || '';
      return { id: row.sessionId, title: row.title || '', cwd: row.workspace?.workspacePaths?.[0] || '', at,
        rawAt: Date.parse(at) || 0, ...(id ? { queueRevision: row.queueRevision } : {}),
        ...(row.status === 'AGENT_HOST_SESSION_STATUS_RUNNING' ? { runState: 'RUNNING' } : {}),
        ...(row.requestedModel?.modelId && row.requestedModel.modelId !== 'default' ? { actualModel: row.requestedModel.modelId } : {}) };
    }).filter(row => workspacePresent(row.cwd) && (!acceptCwd || acceptCwd(row.cwd)) && !row.title.startsWith(mark));
  const ordered = rows.filter(row => !before || row.rawAt < before.at || (row.rawAt === before.at && row.id > before.id))
    .sort((a, b) => b.rawAt - a.rawAt || a.id.localeCompare(b.id));
  const page = limit === undefined ? ordered : ordered.slice(0, limit);
  for (const row of page) {
    if (row.title) continue;
    try { row.title = (await transcript(row.id)).find(message => message.role === 'user')?.text.split('\n', 1)[0].slice(0, 160) || ''; }
    catch { /* A session may be removed between listing and attaching. */ }
  }
  return page.filter(row => !row.title.startsWith(mark));
}

export default {
  manifest: {
    id: 'grok', kind: 'both', displayName: 'Grok Build Desktop',
    detect: {
      present: () => process.platform !== 'win32' && (existsSync(APP) || existsSync(root())),
      process: { exe: 'Cursor', posix: 'Grok Build\\.app/Contents/MacOS/' },
      configDirs: [root()], installDirs: [APP],
    },
  },
  supported: () => true,
  spawn: {
    bin: process.execPath, nativeTransport: true, available,
    version: () => execFileSync(process.execPath, [WRAPPER, '--version'], { encoding: 'utf8', timeout: 20000 }).trim(),
    modelCatalog: catalog, compact: compactGrok,
    argv: (instruction, sessionId, task, ctx) => [WRAPPER, JSON.stringify({
      prompt: instruction, sessionId, model: task?.model ?? (sessionId ? undefined : ctx?.model), sideQuestion: task?.sideQuestion === true,
    })],
    onEvent(row, task, addMessage, ctx) {
      if (row.type === 'init' && validId(row.session_id)) {
        task.nativeSessionId = row.session_id;
        if (row.model) task.model = row.model;
      }
      if (row.type === 'progress' && typeof row.text === 'string' && row.text) ctx.updateLiveText(task, row.text);
      if (row.type !== 'result') return null;
      if (row.subtype === 'success') {
        task.output = row.result || '';
        if (!ctx.sealLiveText(task, task.output) && task.output) addMessage('assistant', task.output);
        return 'SUCCEEDED';
      }
      ctx.sealLiveText(task);
      addMessage('assistant', row.result || 'Grok Build 执行失败', 'FAILED');
      return 'FAILED';
    },
  },
  store: {
    sessions, transcript,
    row: async id => available() ? (await sessions({ id, limit: 1 }))[0] : undefined,
    generationModel: id => {
      const model = listCache.get(id)?.requestedModel?.modelId;
      return model && model !== 'default' ? model : undefined;
    },
  },
};
