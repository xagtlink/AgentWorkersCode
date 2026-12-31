// worker-adapter/1 — devin adapter: the Devin.app session store plus
// ACP-spawned turns. Sessions live in one SQLite store the CLI owns (read
// side); each spawned turn runs `devin acp` through acp-turn.mjs —
// initialize → session/load|new → prompt — so adoption of a desktop
// session continues it natively when the desktop is not holding the lock.
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

/** Devin CLI's sessions.db lives under the platform user-data dir: Windows
 * `%APPDATA%\Devin\cli`, macOS under Application Support, Linux/other XDG
 * under ~/.local/share — first existing file wins. */
const DBS = process.platform === 'win32'
  ? [join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Devin', 'cli', 'sessions.db'),
     join(homedir(), '.local', 'share', 'devin', 'cli', 'sessions.db')]
  : [join(homedir(), '.local', 'share', 'devin', 'cli', 'sessions.db'),
     join(homedir(), 'Library', 'Application Support', 'Devin', 'cli', 'sessions.db')];
const db = () => {
  for (const file of DBS) {
    if (!existsSync(file)) continue;
    try { return new DatabaseSync(file, { readOnly: true }); } catch { continue; }
  }
  return null;
};

const at = (value) => {
  const n = Number(value);
  const date = value == null || value === '' ? new Date(NaN)
    : new Date(Number.isFinite(n) ? (Math.abs(n) < 1e11 ? n * 1000 : n) : value);
  return Number.isFinite(+date) ? date.toISOString() : '';
};

const sessions = ({ id, limit, before } = {}) => {
  const handle = db();
  if (!handle) return [];
  try {
    const args = [];
    let sql = 'SELECT id, title, working_directory, last_activity_at FROM sessions WHERE hidden = 0';
    if (id !== undefined) { sql += ' AND id = ?'; args.push(id); }
    if (before) {
      sql += ' AND (COALESCE(last_activity_at, 0) < ? OR (COALESCE(last_activity_at, 0) = ? AND id > ?))';
      args.push(before.at, before.at, before.id);
    }
    sql += ' ORDER BY COALESCE(last_activity_at, 0) DESC, id';
    if (limit !== undefined) { sql += ' LIMIT ?'; args.push(limit); }
    return handle.prepare(sql).all(...args).map(r => ({
      id: String(r.id), title: String(r.title ?? ''), cwd: String(r.working_directory ?? ''),
      at: at(r.last_activity_at), rawAt: r.last_activity_at ?? 0,
    }));
  } catch { return []; }
  finally { try { handle.close(); } catch {} }
};

// The current chain, including image-only messages. Never attach images from
// abandoned alternatives or tool nodes merely because the session id matches.
const handoffRows = (id, files) => {
  const handle = db();
  if (!handle) return null;
  try {
    if (!handle.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='main_chain_id'").get()) {
      return transcript(id, false, true);
    }
    let node = handle.prepare('SELECT main_chain_id FROM sessions WHERE id=? AND hidden=0').get(id)?.main_chain_id;
    const read = handle.prepare('SELECT chat_message, created_at, parent_node_id FROM message_nodes WHERE session_id=? AND node_id=?');
    const rows = [], seen = new Set();
    while (node && !seen.has(node)) {
      seen.add(node);
      const row = read.get(id, node);
      if (!row) break;
      node = row.parent_node_id;
      const m = JSON.parse(row.chat_message);
      if (!['user','assistant'].includes(m.role)) continue;
      const images = m.role === 'user' && Array.isArray(m.images) ? m.images : [];
      const text = String(m.content ?? '').trim();
      if (!text && !images.length) continue;
      rows.push({ role: m.role, text, occurredAt: at(row.created_at), hasFiles: !!images.length,
        parts: files ? images.map(i => ({ data: i.base64_data, mime: i.mime_type,
          name: 'session.' + ({ 'image/jpeg':'jpg', 'image/webp':'webp' }[i.mime_type] ?? 'png'), copy: true })) : [] });
    }
    return rows.reverse();
  } catch { return null; }
  finally { handle.close(); }
};

const transcript = (id, _mine, dated = false) => {
  const handle = db();
  if (!handle) return null;
  try {
    const rows = handle.prepare(
      `SELECT chat_message, created_at FROM message_nodes WHERE session_id = ? ORDER BY created_at, rowid`).all(id)
      .map((r) => { try { const m = JSON.parse(r.chat_message);
        return { role: m.role, text: String(m.content ?? ''), ...(dated ? { occurredAt: at(r.created_at) } : {}) }; }
      catch { return null; } })
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.text.trim());
    // The CLI sometimes double-writes a node — collapse consecutive
    // identical messages so adopted transcripts don't show every line twice.
    return rows.filter((m, i) => i === 0 || m.role !== rows[i - 1].role || m.text !== rows[i - 1].text);
  } catch { return null; }
  finally { try { handle.close(); } catch {} }
};

// growLive/sealLive mirror the host's streaming-row convention so ACP
// message chunks render as one in-progress assistant row on the phone.
const msgId = () => 'msg-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
const growLive = (task, delta) => {
  const m = task.publicMessages?.[task.publicMessages.length - 1];
  if (m && m.role === 'assistant' && m.textComplete === false) {
    m.text += delta; m.updatedAt = new Date().toISOString(); return;
  }
  const at = new Date().toISOString();
  task.publicMessages.push({
    messageId: msgId(), sequence: String(task.publicMessages.length + 1), revision: '0',
    role: 'assistant', text: delta, textTruncated: false,
    status: 'IN_PROGRESS', occurredAt: at, updatedAt: at, textComplete: false,
  });
};
const sealLive = (task) => {
  const m = task.publicMessages?.[task.publicMessages.length - 1];
  if (!m || m.role !== 'assistant' || m.textComplete !== false) return false;
  m.textComplete = true; m.status = 'COMPLETED'; m.updatedAt = new Date().toISOString();
  return true;
};

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), 'acp-turn.mjs');
const desktopBin = process.platform === 'win32' ? process.env.XAGT_DEVIN_DESKTOP_BIN : undefined;
const DEVIN_BIN = desktopBin || (existsSync('/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin')
  ? '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin' : 'devin');

export default {
  manifest: {
    id: 'devin',
    kind: 'both',
    displayName: 'Devin Desktop',
    detect: {
      // The app holds the ACP session lock while a session is open — the
      // live badge reflects it; spawned acp-turn children stay excluded.
      process: {
        exe: 'Devin|Windsurf',
        posix: 'Devin\\.app|devin\\s+acp',
        excludeArgv: 'acp-turn',
      },
      configDirs: DBS,
    },
  },
  /** devin-db/1: sessions + message_nodes are the two tables we read. An
   * absent store means Devin is not installed (store reports empty); a
   * present-but-unrecognizable one is a schema upgrade → UNSUPPORTED. */
  supported: (ctx) => {
    for (const file of DBS) {
      if (!ctx.exists(file)) continue;
      try {
        const handle = ctx.openSqlite(file);
        const has = (name) => handle.prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
        const ok = has('sessions') && has('message_nodes');
        handle.close();
        return ok || 'sessions.db 表结构不识（可能 Devin 新版改了格式）';
      } catch { return 'sessions.db 打开失败'; }
    }
    return true;
  },
  // ACP turns run through the bundled wrapper under this same node — the
  // devin binary itself speaks JSON-RPC on stdin, which the host's
  // spawn model (argv in, JSONL out, stdin ignored) cannot drive.
  spawn: {
    sharedSessions: !!desktopBin && existsSync(desktopBin),
    bin: process.execPath,
    argv: (instruction, sessionId, task, ctx) => {
      const files = task?.taskId && task.phoneTools !== false && !task.sideQuestion && ctx?.files;
      const servers = [];
      if (files) {
        servers.push({ name: 'files', command: files.node(), args: [files.entry()],
          env: Object.entries(files.env(task.taskId)).map(([name, value]) => ({ name, value })) });
        task.filesMcp = true;
        if (!task.mcpToolsAnnounced) {
          task.mcpToolsAnnounced = true;
          instruction += '\n\n[Phone tools] Use the files server ask_user tool for questions and choices.';
        }
      }
      return [WRAPPER, '--devin', DEVIN_BIN, ...(sessionId ? ['--session', sessionId] : []),
        ...(servers.length ? ['--servers', JSON.stringify(servers)] : []), '--prompt', instruction];
    },
    /** acp-turn rows: init carries session_id; deltas grow one live row;
     * result carries the terminal verdict. */
    onEvent: (row, task, addMessage, ctx) => {
      if (row.type === 'init' && typeof row.session_id === 'string') {
        task.nativeSessionId = row.session_id;
      }
      if (row.type === 'permission' && !task.sideQuestion && row.sessionId === task.nativeSessionId) {
        ctx.nativeInput(task, row.id, { method: 'item/requestApproval', title: row.title, options: ['允许', '拒绝'] },
          decision => ctx.desktopDecision(task, row.id, decision));
        return null;
      }
      if (row.type === 'tool' && row.sessionId === task.nativeSessionId) {
        ctx.protocolTool(task, row);
        return null;
      }
      if (row.type === 'delta' && typeof row.text === 'string' && row.text) {
        growLive(task, row.text);
        return null;
      }
      if (row.type === 'result') {
        sealLive(task);
        if (typeof row.session_id === 'string') task.nativeSessionId = row.session_id;
        if (typeof row.result === 'string' && row.result.trim()) task.output = row.result;
        if (row.subtype !== 'success') {
          const raw = String(row.result ?? '');
          addMessage('assistant', raw || 'Devin 会话执行失败', 'FAILED');
          return 'FAILED';
        }
        // No live row arrived (empty reply) — still record the verdict text.
        if (!task.publicMessages.some(m => m.role === 'assistant' && m.textComplete === false)
            && typeof row.result === 'string' && row.result.trim()
            && !task.publicMessages.some(m => m.role === 'assistant' && m.text === row.result)) {
          addMessage('assistant', row.result);
        }
        return 'SUCCEEDED';
      }
      return null;
    },
  },
  store: {
    generationModel(id) {
      const handle = db();
      if (!handle) return;
      try {
        // Order row IDs first so SQLite never sorts large message bodies.
        const nodes = handle.prepare('SELECT rowid AS id FROM message_nodes WHERE session_id = ? ORDER BY created_at DESC, rowid DESC');
        const read = handle.prepare('SELECT chat_message FROM message_nodes WHERE rowid = ?');
        for (const node of nodes.iterate(id)) {
          let message;
          try { message = JSON.parse(read.get(node.id).chat_message); } catch { continue; }
          const model = message?.metadata?.generation_model;
          if (message?.role === 'assistant' && typeof model === 'string' && model.trim()) return model;
        }
      } catch { /* Older stores may lack generation metadata. */ }
      finally { handle.close(); }
    },
    sessions,
    handoffRows,
    transcript,
    row: (id) => sessions({ id, limit: 1 })[0],
  },
};
