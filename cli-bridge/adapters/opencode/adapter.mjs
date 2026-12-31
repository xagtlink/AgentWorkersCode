// worker-adapter/1 — opencode adapter: headless `run` turns plus the shared
// SQLite session store the desktop app and this CLI write side by side.
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** OpenCode keeps sessions in one XDG-data SQLite store on every platform —
 * ~/.local/share/opencode/opencode.db (the desktop app shares it). Read-only
 * open; absent store reports empty. */
const DBS = [join(homedir(), '.local', 'share', 'opencode', 'opencode.db')];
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

/** The store has two generations side by side: pre-v2 rows in
 * session/message/part and the current schema session_v2/session_message
 * (session_part exists but stays empty; content lives inline in
 * session_message.data). Reads union both, deduped by id — the exact "old
 * and new data structures coexist" case adapters are expected to own. */
const tableExists = (handle, name) =>
  handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

const sessions = ({ id, limit, before } = {}) => {
  const handle = db();
  if (!handle) return [];
  try {
    // parent_id rows are sub-agent side sessions; time_archived rows are our
    // own --archived headless runs — neither is a "native session" to offer.
    const rows = new Map();
    for (const table of ['session_v2', 'session']) {
      if (!tableExists(handle, table)) continue;
      const args = [];
      let sql = `SELECT id, title, directory AS cwd, time_updated FROM ${table}
                 WHERE parent_id IS NULL AND time_archived IS NULL`;
      if (id !== undefined) { sql += ' AND id = ?'; args.push(id); }
      for (const r of handle.prepare(sql).all(...args)) {
        if (!rows.has(r.id)) rows.set(r.id, r);
      }
    }
    let out = [...rows.values()];
    if (before) out = out.filter(r =>
      (r.time_updated ?? 0) < before.at || ((r.time_updated ?? 0) === before.at && r.id > before.id));
    out.sort((a, b) => (b.time_updated ?? 0) - (a.time_updated ?? 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (limit !== undefined) out = out.slice(0, limit);
    return out.map(r => ({
      id: String(r.id), title: String(r.title ?? ''), cwd: String(r.cwd ?? ''),
      at: at(r.time_updated), rawAt: r.time_updated ?? 0,
    }));
  } catch { return []; }
  finally { try { handle.close(); } catch {} }
};

const inlinePart = p => {
  const url = typeof p.url === 'string' ? p.url : '';
  const mime = p.mime || url.split(';',1)[0].slice(5);
  return { name: p.filename || 'session.' + ({'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}[mime] ?? 'bin'),
    mime, copy: true, data: url.startsWith('data:') ? url.split(';base64,')[1] : undefined };
};

const transcript = (id, handoff = false, files = false) => {
  const handle = db();
  if (!handle) return null;
  try {
    const items = [];
    // v1: message.data carries role; part.data carries typed blocks — text
    // parts only. part.session_id denormalizes the join key.
    if (tableExists(handle, 'message') && tableExists(handle, 'part')) {
      if (handoff) {
        const byMessage = new Map();
        const parts = handle.prepare(`SELECT m.id, p.time_created AS t, json_extract(m.data, '$.role') AS role, p.data
          FROM part p JOIN message m ON m.id = p.message_id AND m.session_id=p.session_id
          WHERE p.session_id = ? AND json_extract(p.data, '$.type') IN ('text','file') ORDER BY p.time_created, p.id`);
        for (const r of parts.iterate(id)) {
          if (!['user','assistant'].includes(r.role)) continue;
          const p = JSON.parse(r.data);
          if (p.synthetic || p.ignored) continue;
          const row = byMessage.get(r.id) ?? { t: r.t, role: r.role, text: '', parts: [] };
          if (p.type === 'file') {
            row.hasFiles = true;
            if (files) row.parts.push(inlinePart(p));
          } else if (typeof p.text === 'string') row.text += (row.text ? '\n' : '') + p.text;
          byMessage.set(r.id, row);
        }
        items.push(...byMessage.values());
      } else for (const r of handle.prepare(
        `SELECT p.time_created AS t,
                json_extract(m.data, '$.role') AS role,
                json_extract(p.data, '$.text') AS text
         FROM part p JOIN message m ON m.id = p.message_id
         WHERE p.session_id = ? AND json_extract(p.data, '$.type') = 'text'
         ORDER BY p.time_created, p.id`).all(id)) {
        if ((r.role === 'user' || r.role === 'assistant')
            && typeof r.text === 'string' && r.text.trim())
          items.push({ t: r.t ?? 0, role: r.role, text: r.text });
      }
    }
    // v2: session_message.type carries the role; user data holds .text,
    // assistant data holds a content[] array whose 'text' items carry prose
    // ('reasoning' and 'tool' items are skipped, matching the v1 filter).
    if (tableExists(handle, 'session_message')) {
      for (const r of handle.prepare(
        `SELECT time_created AS t, type, data
         FROM session_message WHERE session_id = ?
         ORDER BY COALESCE(seq, time_created), id`).all(id)) {
        let d;
        try { d = JSON.parse(r.data); } catch { continue; }
        if (handoff && r.type === 'user' && Array.isArray(d.files) && d.files.length) {
          items.push({ t: r.t ?? 0, role: 'user', text: String(d.text ?? ''), hasFiles: true,
            parts: files ? d.files.map(inlinePart) : [] });
        } else if (r.type === 'user' && typeof d.text === 'string' && d.text.trim()) {
          items.push({ t: r.t ?? 0, role: 'user', text: d.text });
        } else if (r.type === 'assistant') {
          for (const c of d.content ?? []) {
            if (c.type === 'text' && typeof c.text === 'string' && c.text.trim())
              items.push({ t: r.t ?? 0, role: 'assistant', text: c.text });
          }
        }
      }
    }
    items.sort((a, b) => a.t - b.t);
    return handoff ? items : items.map(({ role, text }) => ({ role, text }));
  } catch { return null; }
  finally { try { handle.close(); } catch {} }
};

// The desktop build and standalone npm distribution expose different
// run switches. Probe the executable that will actually receive the turn.
const runFlags = new Map();
function supportedFlags(bin) {
  if (!bin) return [];
  const key = JSON.stringify([bin.cmd, bin.pre]);
  if (!runFlags.has(key)) {
    try {
      const help = execFileSync(bin.cmd, [...bin.pre, 'run', '--help'], {
        encoding: 'utf8', timeout: 4000, maxBuffer: 256 * 1024, windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const flags = new Set([...help.matchAll(/(?:^|[\s,])(--[a-z][a-z0-9-]*)(?=[\s,=]|$)/gm)].map(m => m[1]));
      runFlags.set(key, ['--standalone', '--archived', '--auto'].filter(flag => flags.has(flag)));
    } catch {
      // Old or localized CLIs may have no usable help. Use only core flags.
      return [];
    }
  }
  return runFlags.get(key);
}

export default {
  manifest: {
    id: 'opencode',
    kind: 'both',
    displayName: 'OpenCode',
    detect: {
      // Live badge: desktop app or interactive CLI the user started. The
      // headless subcommands we spawn ourselves stay out.
      process: {
        exe: 'opencode|opencode-cli|OpenCode',
        excludeArgv: '\\s(run|serve|mcp|auth|upgrade|export|import|stats|models|agent)\\b',
      },
      // No standalone CLI install on Windows — the desktop app ships
      // resources\opencode-cli.exe under %LOCALAPPDATA%\Programs\@opencode-*,
      // including side-by-side .update-<hash> folders from the updater.
      binCandidates: () => {
        if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return [];
        const root = join(process.env.LOCALAPPDATA, 'Programs');
        const out = [];
        try {
          for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
            if (!e.isDirectory() || !e.name.startsWith('@opencode')) continue;
            const p = join(root, e.name, 'resources', 'opencode-cli.exe');
            if (existsSync(p)) out.push(p);
          }
        } catch {}
        return out;
      },
      configDirs: DBS,
    },
  },
  /** opencode-db/2 (session_v2) or /1 (session+message+part) — either
   * generation counts as understood since the store unions both. An absent
   * db just means no sessions yet; a present one with neither generation
   * is a schema break → UNSUPPORTED instead of silently listing nothing. */
  supported: (ctx) => {
    for (const file of DBS) {
      if (!ctx.exists(file)) continue;
      try {
        const handle = ctx.openSqlite(file);
        const has = (name) => handle.prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
        const ok = has('session_v2') || (has('session') && has('message') && has('part'));
        handle.close();
        return ok || 'opencode.db 表结构不识（可能新版改了存储格式）';
      } catch { return 'opencode.db 打开失败'; }
    }
    return true;
  },
  spawn: {
    bin: 'opencode',
    argv: (instruction, sessionId, task, ctx, bin) => [
      'run', instruction, '--format', 'json',
      ...supportedFlags(bin),
      ...(task?.taskId ? ['--title', `agent-link ${task.taskId}`] : []),
      ...(task?.model ?? ctx?.model ? ['--model', task?.model ?? ctx?.model] : []),
      ...(sessionId ? ['--session', sessionId] : []),
    ],
    /** opencode run --format json: every event carries sessionID; `text` parts
     * arrive complete per block; step_finish ends the turn; `error` fails it. */
    onEvent: (row, task, addMessage) => {
      if (typeof row.sessionID === 'string') task.nativeSessionId = row.sessionID;
      if (row.type === 'text' && typeof row.part?.text === 'string' && row.part.text.trim()) {
        addMessage('assistant', row.part.text);
      }
      if (row.type === 'error') {
        task.output = String(row.error?.data?.message ?? row.error?.message ?? 'opencode 运行失败');
        return 'FAILED';
      }
      if (row.type === 'step_finish') return 'SUCCEEDED';
      return null;
    },
  },
  store: {
    generationModel(id) { return this.generationFacts(id)?.model; },
    generationFacts(id) {
      const handle = db();
      if (!handle) return;
      try {
        const latest = [];
        for (const table of ['session_message', 'message']) {
          if (!tableExists(handle, table)) continue;
          const role = table === 'message' ? "json_extract(data, '$.role')" : 'type';
          const row = handle.prepare(`SELECT time_created, COALESCE(json_extract(data, '$.modelID'),
              json_extract(data, '$.model.modelID'), json_extract(data, '$.model.id'), json_extract(data, '$.model')) AS model,
              COALESCE(json_extract(data, '$.model.variant'), json_extract(data, '$.variant')) AS variant
            FROM ${table} WHERE session_id = ? AND json_valid(data) AND ${role} = 'assistant'
            AND typeof(model) = 'text' AND model != '' AND substr(model, 1, 1) != '{'
            ORDER BY time_created DESC, id DESC LIMIT 1`).get(id);
          if (row) latest.push(row);
        }
        const reply = latest.sort((a, b) => b.time_created - a.time_created)[0];
        if (!reply) return;
        // A variant can also name a custom provider preset, unrelated to reasoning.
        const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(reply.variant)
          ? reply.variant : undefined;
        return { model: reply.model, effort };
      } catch { /* Store version without reply model metadata. */ }
      finally { handle.close(); }
    },
    sessions,
    transcript: id => transcript(id),
    handoffRows: (id, files) => transcript(id, true, files),
    row: (id) => sessions({ id, limit: 1 })[0],
  },
};
