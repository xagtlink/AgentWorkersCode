// worker-adapter/1 — grok adapter: Grok Build. Turns run through the agent
// CLI the app routes `grok-build agent` to (cursor-agent, headless -p with
// stream-json). The read side lists the desktop app's own conversations from
// the agent-host-daemon store (read-only: the app owns them through a private
// daemon socket) plus the CLI chats those turns create under ~/.cursor.
import { homedir } from 'node:os';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(homedir(), '.grok', 'agent-host-daemon');
const SESSIONS = join(ROOT, 'sessions');
const PROJECTS = join(ROOT, 'projects');
// cursor-agent chats (phone-spawned turns and terminal runs) keep a meta file
// per chat and a transcript in the same jsonl shape the desktop app writes.
const CLI_CHATS = join(homedir(), '.cursor', 'chats');
const CLI_PROJECTS = join(homedir(), '.cursor', 'projects');
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

const at = (ms) => {
  const date = new Date(Number(ms));
  return Number.isFinite(+date) ? date.toISOString() : '';
};

const readJson = (file) => {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
};
const subdirs = (dir) => {
  try { return readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); }
  catch { return []; }
};

/** Desktop app conversation meta (read-only, owned by the app). */
const readMeta = (id) => readJson(join(SESSIONS, id, 'meta.json'));

/** CLI chat meta, normalized to the desktop shape. */
const readCliMeta = (id) => {
  for (const bucket of subdirs(CLI_CHATS)) {
    const meta = readJson(join(CLI_CHATS, bucket, id, 'meta.json'));
    if (!meta) continue;
    return { ...meta, workspacePaths: meta.cwd ? [meta.cwd] : [], isArchived: meta.hasConversation === false };
  }
  return null;
};

const transcriptFile = (id) => {
  if (!SESSION_ID.test(id)) return null;
  for (const root of [PROJECTS, CLI_PROJECTS]) {
    for (const project of subdirs(root)) {
      const file = join(root, project, 'agent-transcripts', id, id + '.jsonl');
      if (existsSync(file)) return file;
    }
  }
  return null;
};

/** The app wraps each user turn in context tags; the phone wants the words
 * the owner typed. */
const userText = (text) => {
  const query = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  if (query) return query[1];
  return text.replace(/<(timestamp|message_address)>[\s\S]*?<\/\1>\s*/g, '').trim();
};

const transcript = (id) => {
  const file = transcriptFile(id);
  if (!file) return null;
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
    const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n');
    const clean = row.role === 'user' ? userText(text) : text.trim();
    if (!clean) continue;
    // Tool calls split one assistant reply into several text rows.
    const last = out.at(-1);
    if (last && last.role === 'assistant' && row.role === 'assistant') last.text += '\n\n' + clean;
    else out.push({ role: row.role, text: clean });
  }
  return out;
};

const firstUserText = (id) => transcript(id)?.find(m => m.role === 'user')?.text ?? '';

const sessions = ({ id, limit, before } = {}) => {
  const found = new Map();
  const add = (sid, meta) => {
    if (!meta || meta.isArchived === true || found.has(sid)) return;
    const rawAt = Number(meta.updatedAtMs ?? meta.createdAtMs ?? 0) || 0;
    const cwd = Array.isArray(meta.workspacePaths) ? String(meta.workspacePaths[0] ?? '') : '';
    found.set(sid, { id: sid, title: String(meta.title ?? ''), cwd, at: at(rawAt), rawAt });
  };
  if (id !== undefined) {
    if (SESSION_ID.test(id)) add(id, readMeta(id) ?? readCliMeta(id));
  } else {
    for (const sid of subdirs(SESSIONS)) if (SESSION_ID.test(sid)) add(sid, readMeta(sid));
    for (const bucket of subdirs(CLI_CHATS)) {
      for (const sid of subdirs(join(CLI_CHATS, bucket))) if (SESSION_ID.test(sid)) add(sid, readCliMeta(sid));
    }
  }
  let rows = [...found.values()];
  if (before) rows = rows.filter(r => r.rawAt < before.at || (r.rawAt === before.at && r.id > before.id));
  rows.sort((a, b) => b.rawAt - a.rawAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (limit !== undefined) rows = rows.slice(0, limit);
  for (const r of rows) if (!r.title) r.title = firstUserText(r.id).split('\n', 1)[0].slice(0, 160);
  return rows;
};

/** Sandbox keeps non-open turns inside the workspace; --force only answers
 * prompts headless -p cannot show. */
const permissionArgs = (task) => task?.accessMode === 'open'
  ? ['--force', '--sandbox', 'disabled']
  : ['--force', '--sandbox', 'enabled'];

/** A desktop conversation id means nothing to the CLI's own chat store, so
 * continuing one starts a fresh chat seeded with the recent transcript; the
 * init row then repoints the task at that chat for later turns. */
const desktopHandoff = (sessionId, instruction) => {
  if (!sessionId || !readMeta(sessionId)) return null;
  const recent = (transcript(sessionId) ?? []).slice(-40)
    .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.slice(0, 3000)}`);
  return 'You are continuing a conversation previously held in the Grok Build desktop app. '
    + 'Recent messages:\n\n' + recent.join('\n\n') + '\n\nUser: ' + instruction;
};

/** `--` stops option parsing but the CLI still dispatches a lone word like
 * `status` or `logout` to its subcommand; a trailing newline keeps it a prompt. */
const promptArg = (instruction) => /\s/.test(instruction) ? instruction : instruction + '\n';

const resultText = (row) => typeof row.result === 'string' ? row.result : '';

export default {
  manifest: {
    id: 'grok',
    kind: 'both',
    displayName: 'Grok Build',
    detect: {
      process: {
        exe: 'cursor-agent',
        posix: 'Grok Build\\.app/Contents/MacOS/|(?:^|[/\\s])cursor-agent(?:\\s|$)',
        excludeArgv: '\\s(-p|--print|status|whoami|login|logout|models|mcp|worker|persist)(\\s|$)',
      },
      configDirs: [ROOT],
    },
  },
  /** host-native/1: meta.json schemaVersion 1. Absent store just means the
   * desktop app was never opened. */
  supported: (ctx) => {
    if (!ctx.exists(SESSIONS)) return true;
    let dirs;
    try { dirs = readdirSync(SESSIONS, { withFileTypes: true }).filter(d => d.isDirectory()); }
    catch { return 'Grok Build 会话目录无法读取'; }
    for (const d of dirs) {
      const meta = readMeta(d.name);
      if (!meta) continue;
      return meta.schemaVersion === 1 || `Grok Build 会话格式版本 ${meta.schemaVersion} 不识（可能新版改了存储格式）`;
    }
    return true;
  },
  spawn: {
    bin: 'cursor-agent',
    argv: (instruction, sessionId, task, ctx) => {
      const model = task?.model || ctx?.model;
      const handoff = desktopHandoff(sessionId, instruction);
      return [
        '-p', '--output-format', 'stream-json', '--trust',
        ...permissionArgs(task),
        ...(model ? ['--model', model] : []),
        ...(sessionId && !handoff ? ['--resume', sessionId] : []),
        '--', handoff ?? promptArg(instruction),
      ];
    },
    /** stream-json: system/init carries session_id; each assistant row is one
     * complete text segment between tool calls; result ends the turn. */
    onEvent: (row, task, addMessage) => {
      if (typeof row.session_id === 'string' && row.session_id) task.nativeSessionId = row.session_id;
      if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
        const text = row.message.content
          .filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
        if (text.trim()) addMessage('assistant', text);
        return null;
      }
      if (row.type === 'result') {
        if (resultText(row).trim()) task.output = resultText(row);
        if (row.subtype === 'success' && row.is_error !== true) return 'SUCCEEDED';
        addMessage('assistant', resultText(row).trim() || 'Grok Build 执行失败', 'FAILED');
        return 'FAILED';
      }
      return null;
    },
  },
  store: {
    sessions,
    transcript,
    row: (id) => sessions({ id, limit: 1 })[0],
  },
};
