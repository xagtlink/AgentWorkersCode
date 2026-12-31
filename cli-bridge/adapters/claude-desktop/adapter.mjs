// worker-adapter/1 — claude-desktop adapter: Claude.app's Code surface keeps
// per-session metadata under "Application Support/Claude*/claude-code-
// sessions/<env>/<project>/local_*.json" while the actual transcript lands
// in the standard CLI store ~/.claude/projects keyed by cliSessionId. This
// adapter claims those transcripts out of the claude engine's surface and
// runs turns through `claude --resume` — the desktop product is its own
// agent, not an alias of the claude CLI engine.
//
// Sessions we spawn write CLI-marked transcripts. Their desktop registration
// (or the spawning worker's ledger) identifies them as Claude Desktop sessions.
import { hookIntent, sessionHookCommand, settingsHaveOwnHook } from '../hook-command.mjs';
import { desktopApproval } from './approval.mjs';
import { homedir } from 'node:os';
import { closeSync, openSync, readSync, existsSync, readdirSync, readFileSync, lstatSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const PROJECTS = join(homedir(), '.claude', 'projects');
const META_ROOTS = [
  join(homedir(), 'Library', 'Application Support', 'Claude-3p', 'claude-code-sessions'),
  join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'),
  // Windows keeps the meta under LOCALAPPDATA — derive it from homedir()
  // rather than the env var so sandboxed HOME in tests stays hermetic.
  ...(process.platform === 'win32'
    ? [join(homedir(), 'AppData', 'Local', 'Claude-3p', 'claude-code-sessions'),
       join(homedir(), 'AppData', 'Local', 'Claude', 'claude-code-sessions')]
    : []),
  // Roaming APPDATA stays a fallback for portable/roaming-profile setups.
  ...(process.env.APPDATA
    ? [join(process.env.APPDATA, 'Claude-3p', 'claude-code-sessions'),
       join(process.env.APPDATA, 'Claude', 'claude-code-sessions')]
    : []),
];
// Transcripts the desktop app wrote carry entrypoint:"claude-desktop*" —
// the same marker the host's claude listing uses for its desktop badge.
// Match fileClaimedBy's 256KB head — queue-operation noise can bury the
// first entrypoint row past 64KB on resumed sessions.
const isDesktop = (data) => /"entrypoint"\s*:\s*"claude-desktop/.test(data.slice(0, 262144));

const metaFiles = () => {
  const out = [];
  for (const root of META_ROOTS) {
    const walk = (dir, depth) => {
      if (depth > 4) return;
      let items; try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const it of items) {
        const p = join(dir, it.name);
        if (it.isDirectory()) walk(p, depth + 1);
        else if (/^local_.*\.json$/.test(it.name)) out.push(p);
      }
    };
    if (existsSync(root)) walk(root, 0);
  }
  return out;
};

const desktopRegistrations = function* () {
  for (const file of metaFiles()) {
    try {
      const meta = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof meta?.cliSessionId === 'string' && meta.cliSessionId) yield { file, meta };
    } catch { /* Ignore unreadable registrations. */ }
  }
};

const transcripts = () => {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let items; try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = join(dir, it.name);
      if (it.isDirectory()) walk(p, depth + 1);
      else if (/^[0-9a-f-]{36}\.jsonl$/.test(it.name)) out.push(p);
    }
  };
  if (existsSync(PROJECTS)) walk(PROJECTS, 0);
  return out;
};

const transcriptFile = (id) => transcripts().find(f => basename(f, '.jsonl') === id);

const firstUserText = (data) => {
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row?.type !== 'user' || row.isSidechain) continue;
    const c = row.message?.content;
    const text = (typeof c === 'string' ? [c] : (c ?? [])
      .filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text))
      .join('\n').trim();
    if (text && !text.startsWith('<') && !text.startsWith('# AGENTS.md')) return text;
  }
  return '';
};

// The desktop registration can lag a CLI continuation. Use complete, dated
// conversation rows, never a copy/restore mtime. Keep only timestamps in memory.
const activity = new Map();
function latestMessage(file, stat) {
  const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  const cached = activity.get(file);
  if (cached?.stamp === stamp) return cached.at;
  let at = 0;
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, 131072));
    const length = readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
    for (const line of buffer.toString('utf8', 0, length).split(/\r?\n/)) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || row.isSidechain || !['assistant', 'user'].includes(row.type)) continue;
      const time = Date.parse(row.timestamp);
      if (Number.isFinite(time) && time <= Date.now() + 300000) at = Math.max(at, time);
    }
  } finally { closeSync(fd); }
  if (activity.size >= 4096) activity.delete(activity.keys().next().value);
  activity.set(file, {stamp, at});
  return at;
}

const sessions = ({ id, limit, before, mine, acceptCwd } = {}) => {
  const archived = new Set();
  const rows = new Map(); // cliSessionId -> record
  for (const { meta: m } of desktopRegistrations()) {
    const sid = m.cliSessionId;
    if (m.isArchived === true) { archived.add(sid); continue; }
    if (id !== undefined && sid !== id) continue;
    const at = Number(m.lastActivityAt ?? m.createdAt ?? 0);
    if (!rows.has(sid) || (rows.get(sid).rawAt ?? 0) < at) {
      rows.set(sid, {
        id: sid,
        ...(id && m.turnOpenAt ? { desktopTurnOpen: m.turnOpenAt, desktopSession: m.sessionId } : {}),
        title: String(m.title ?? '').slice(0, 512),
        cwd: String(m.cwd ?? m.originCwd ?? ''),
        at: at ? new Date(at).toISOString() : '',
        rawAt: at,
      });
    }
  }
  // Fallback: a desktop transcript the app's metadata no longer lists still
  // belongs to this engine (the claim already pulled it out of `claude`).
  for (const file of transcripts()) {
    const sid = basename(file, '.jsonl');
    if (id !== undefined && sid !== id) continue;
    if (archived.has(sid) && !rows.has(sid)) continue;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) continue;
      if (rows.has(sid)) {
        const current = rows.get(sid);
        current.transcriptPath = file;
        const at = latestMessage(file, stat);
        if (at > current.rawAt) {
          current.rawAt = at;
          current.at = new Date(at).toISOString();
        }
        continue;
      }
      const data = readFileSync(file, 'utf8');
      // Ours write entrypoint:"cli" — `mine` carries the ledger ids.
      if (!isDesktop(data) && !mine?.has(sid)) continue;
      let cwd = '';
      for (const line of data.split('\n')) {
        try { const r = JSON.parse(line); if (typeof r?.cwd === 'string' && r.cwd) { cwd = r.cwd; break; } } catch { /* partial row */ }
      }
      rows.set(sid, {
        id: sid, transcriptPath: file, title: firstUserText(data).slice(0, 80), cwd,
        at: stat.mtime.toISOString(), rawAt: stat.mtimeMs,
      });
    } catch { /* Unreadable transcript. */ }
  }
  let out = [...rows.values()];
  if (acceptCwd) out = out.filter(r => acceptCwd(r.cwd));
  if (before) out = out.filter(r =>
    r.rawAt < before.at || (r.rawAt === before.at && r.id > before.id));
  out.sort((a, b) => b.rawAt - a.rawAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (limit !== undefined) out = out.slice(0, limit);
  if (!id) for (const r of out) if (!r.title) {
    try { r.title = firstUserText(readFileSync(r.transcriptPath ?? '', 'utf8')).slice(0, 80); }
    catch { /* Title stays empty. */ }
  }
  return out;
};

const transcript = (id, mine, dated = false) => {
  const file = transcriptFile(id);
  if (!file) return null;
  try {
    const body = readFileSync(file, 'utf8');
    // Not ours: the claude CLI engine owns unmarked transcripts — answering
    // here would shadow it on a bridge that only claims desktop files.
    if (!isDesktop(body) && !mine?.has(id) && !metaFileFor(id)) return null;
    const out = [];
    for (const line of body.split('\n')) {
      if (!line.trim()) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if ((row?.type !== 'user' && row?.type !== 'assistant') || row.isSidechain) continue;
      const c = row.message?.content;
      const text = (typeof c === 'string' ? [c] : (c ?? [])
        .filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text))
        .join('\n').trim();
      if (text && !text.startsWith('<')) out.push({ role: row.type, text, ...(dated ? { occurredAt: row.timestamp } : {}) });
    }
    return out;
  } catch { return null; }
};

// ---- desktop session registration (local_*.json meta) ----
// The app's session list is meta-driven — it never scans ~/.claude/projects
// for meta-less transcripts, so a headless `claude -p` spawn stays invisible
// there no matter how often the app restarts. Writing a minimal
// local_<uuid>.json under the app's "local" org bucket — cliSessionId
// pointing at our transcript — makes the session first-class: it lists,
// opens, resumes, and the app maintains the meta from then on.
let metaDirCache;
const localMetaDir = () => {
  if (metaDirCache !== undefined) return metaDirCache;
  metaDirCache = '';
  for (const root of META_ROOTS) {
    let envs; try { envs = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const env of envs) {
      if (!env.isDirectory()) continue;
      const envDir = join(root, env.name);
      let orgs; try { orgs = readdirSync(envDir, { withFileTypes: true }); } catch { continue; }
      for (const org of orgs) {
        if (!org.isDirectory()) continue;
        try {
          const p = JSON.parse(readFileSync(join(envDir, org.name + '.profile-origin.json'), 'utf8'));
          if (p?.mode === 'local') { metaDirCache = join(envDir, org.name); return metaDirCache; }
        } catch {}
      }
    }
  }
  return metaDirCache;
};

const gitAnchors = (cwd) => {
  for (let dir = cwd, i = 0; dir && i < 8; i += 1) {
    if (existsSync(join(dir, '.git'))) {
      return [{ gitRoot: dir, commonDir: join(dir, '.git'), trustedAt: Date.now() }];
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return [];
};

const metaFileFor = (cliSessionId) => {
  for (const { file, meta } of desktopRegistrations()) if (meta.cliSessionId === cliSessionId) return file;
  return '';
};

const writeMeta = (file, meta) => {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(meta));
    renameSync(tmp, file);
  } catch {}
};

// Record only the permissions actually granted to this turn. A desktop
// transcript must not turn into blanket approval when reopened in the app.
const openTurns = new WeakSet();
const registerMeta = (task, cliSessionId, cwd) => {
  const dir = localMetaDir();
  if (!dir || !cliSessionId || !cwd || metaFileFor(cliSessionId)) return;
  const id = 'local_' + randomUUID();
  const now = Date.now();
  const title = String(
    task?.publicMessages?.find(m => m?.role === 'user' && typeof m.text === 'string')?.text ?? ''
  ).slice(0, 512);
  writeMeta(join(dir, id + '.json'), {
    sessionId: id,
    cliSessionId,
    cwd, originCwd: cwd,
    gitAnchors: gitAnchors(cwd),
    lastFocusedAt: now, createdAt: now, lastActivityAt: now, lastTurnEdgeAt: now,
    model: task?.model ?? '',
    effort: task?.effort ?? 'medium',
    isArchived: false,
    title, titleSource: 'auto',
    permissionMode: openTurns.has(task) ? 'bypassPermissions' : 'default',
    enabledMcpTools: {}, remoteMcpServersConfig: [],
    ...(openTurns.has(task) ? { chromePermissionMode: 'skip_all_permission_checks' } : {}),
    completedTurns: 0,
  });
};

const touchMeta = (cliSessionId) => {
  const file = metaFileFor(cliSessionId);
  if (!file) return;
  try {
    const m = JSON.parse(readFileSync(file, 'utf8'));
    m.lastActivityAt = m.lastTurnEdgeAt = Date.now();
    m.completedTurns = (Number(m.completedTurns) || 0) + 1;
    writeMeta(file, m);
  } catch {}
};

// ---- phone-permission hook (session injection under this engine's key) ---
const HOOK_DIR = join(homedir(), '.agent-gateway', 'hooks');
const globalEntryPresent = command => {
  try {
    return settingsHaveOwnHook(readFileSync(join(homedir(), ".claude/settings.json"), 'utf8'), command);
  } catch { return false; }
};
/** Approval channel for this engine — the same lanes the host picks for
 * managed claude spawns (this adapter's turns are the same headless -p):
 * an enabled intent rides 'hook' unless it names a non-hook lane ('off'
 * silences managed approval); with no intent at all the managed default is
 * 'protocol' — the vendor permission prompt tool on our files MCP cards
 * the phone with zero config writes. */
const approvalChannel = () => {
  const rec = hookIntent('claude-desktop');
  if (rec?.enabled !== true) return 'protocol';
  if (rec.channel === 'off') return null;
  return rec.channel === 'protocol' ? 'protocol' : 'hook';
};
const sessionHook = () => {
  const rec = hookIntent('claude-desktop');
  if (rec?.enabled !== true) return null;
  // Non-hook channels want no config entry: 'protocol' rides the spawn-time
  // permission surface, 'off' silences managed approval (same lanes the
  // host's sessionHook honors).
  if (rec.channel === 'protocol' || rec.channel === 'off') return null;
  const command = sessionHookCommand('claude-desktop', rec.command);
  if (!command || globalEntryPresent(command)) return null;
  return {
    command,
    events: Array.isArray(rec.events) && rec.events.length ? rec.events : ['PreToolUse'],
    timeout: typeof rec.timeout === 'number' && rec.timeout > 0 ? rec.timeout : 360,
  };
};
const hookPayloadFile = (inj) => {
  const hooks = {};
  for (const ev of inj.events) {
    hooks[ev] = [{ matcher: '*',
      hooks: [{ type: 'command', command: inj.command, timeout: inj.timeout }] }];
  }
  const body = JSON.stringify({ hooks }, null, 2) + '\n';
  const file = join(HOOK_DIR, 'session-claude-desktop.json');
  try {
    mkdirSync(HOOK_DIR, { recursive: true });
    if (!existsSync(file) || readFileSync(file, 'utf8') !== body) {
      const tmp = file + '.tmp';
      writeFileSync(tmp, body);
      renameSync(tmp, file);
    }
  } catch { return null; }
  return file;
};

// Per-task --mcp-config payload — same shape the host writes for the claude
// CLI engine: a stdio `files` server bound to this task's PAC credentials.
const filesConfig = (task, files) => {
  const cfg = join(files.dir(), `files-${task.taskId}.json`);
  try {
    mkdirSync(files.dir(), { recursive: true });
    writeFileSync(cfg, JSON.stringify({
      mcpServers: { files: { command: files.node(), args: [files.entry()], env: files.env(task.taskId) } },
    }));
  } catch { return []; }
  return ['--mcp-config', cfg];
};

export default {
  manifest: {
    id: 'claude-desktop',
    kind: 'both',
    displayName: 'Claude Desktop',
    detect: {
      process: {
        exe: 'Claude',
        posix: 'Claude\\.app|claude-desktop',
        excludeArgv: '\\s(-p|login)\\b',
      },
      binCandidates: () => [],
      configDirs: [...META_ROOTS, PROJECTS],
    },
  },
  claims: {
    engine: 'claude',
    test: (head) => isDesktop(head),
    sessionIds: () => Array.from(desktopRegistrations(), ({ meta }) => meta.cliSessionId),
  },
  supported: () => true,
  spawn: {
    bin: 'claude',
    argv: (instruction, sessionId, task, ctx) => {
      const inj = !task?.botExecution && sessionHook();
      const injFile = inj && hookPayloadFile(inj);
      // Turns are fresh `claude -p` processes (even on --resume), so the
      // files MCP config lands on every dispatch — the phone card channel
      // is always attached. On the protocol lane the vendor permission
      // surface forwards every prompt — the native AskUserQuestion card
      // included — to mcp__files__permission_prompt, so nothing is banned
      // and the permission layer stays live (no skip flag). Off the
      // protocol lane the headless card fires into a void: deny it
      // outright like the claude CLI engine does.
      if (task) task.desktopCwd = task.cwd || ctx?.projectDir || '';
      const files = ctx?.files && task?.taskId && task.phoneTools !== false
        ? filesConfig(task, ctx.files) : [];
      if (files.length && task) task.filesMcp = true;
      const needsPrompt = approvalChannel() === 'protocol';
      const protocol = needsPrompt && files.length > 0;
      const prompt = files.length && task && !task.mcpToolsAnnounced
        ? (task.mcpToolsAnnounced = true, instruction + ctx.files.note())
        : instruction;
      const model = task?.model ?? (task?.sharedSession && sessionId ? undefined : ctx?.model);
      const permissions = task?.botExecution ? ctx.botClaudePermissions(task, files) : protocol
        ? ['--permission-prompt-tool', 'mcp__files__permission_prompt']
        : [
          ...((ctx?.skip === 'on' || (!ctx?.skip && task?.accessMode === 'open')) &&
            (!needsPrompt || task?.accessMode === 'open') ? ['--dangerously-skip-permissions'] : []),
          '--disallowedTools', 'AskUserQuestion',
        ];
      if (task && permissions.includes('--dangerously-skip-permissions')) openTurns.add(task);
      else if (task) openTurns.delete(task);
      return [
        '-p', prompt, '--output-format', 'stream-json', '--verbose',
        '--include-partial-messages',
        ...(injFile ? ['--settings', injFile] : []),
        ...permissions,
        ...(model ? ['--model', model] : []),
        ...(task?.effort ? ['--effort', task.effort] : []),
        ...(sessionId ? ['--resume', sessionId] : []),
        ...files,
      ];
    },
    onEvent: (row, task, addMessage, ctx) => {
      const verdict = ctx.claudeEvent(row, task, addMessage);
      if (task.taskId && row.type === 'system' && row.subtype === 'init' && typeof row.session_id === 'string') {
        registerMeta(task, row.session_id, task.desktopCwd || task.cwd || '');
      }
      if (task.taskId && verdict === 'SUCCEEDED') touchMeta(task.nativeSessionId);
      return verdict;
    },
  },
  store: {
    desktopApproval,
    sessions,
    transcript,
    sessionFile: transcriptFile,
    row: (id, mine) => sessions({ id, limit: 1, mine })[0],
  },
};
