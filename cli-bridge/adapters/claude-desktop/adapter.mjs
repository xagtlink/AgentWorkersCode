// worker-adapter/1 — claude-desktop adapter: Claude.app's Code surface keeps
// per-session metadata under "Application Support/Claude*/claude-code-
// sessions/<env>/<project>/local_*.json" while the actual transcript lands
// in the standard CLI store ~/.claude/projects keyed by cliSessionId. This
// adapter claims those transcripts out of the claude engine's surface and
// runs turns through `claude --resume` — the desktop product is its own
// agent, not an alias of the claude CLI engine.
//
// Sessions WE spawn write entrypoint:"cli" transcripts like any headless
// claude turn — they are ledger-owned and surface under the `claude`
// engine's listing with the usual 'phone' badge, exactly like sessions a
// phone-launched claude turn creates today.
import { sessionHookCommand } from '../hook-command.mjs';
import { homedir } from 'node:os';
import { existsSync, readdirSync, readFileSync, lstatSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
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

const sessions = ({ id, limit, before, mine } = {}) => {
  const rows = new Map(); // cliSessionId -> record
  for (const file of metaFiles()) {
    let m;
    try { m = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    const sid = typeof m?.cliSessionId === 'string' ? m.cliSessionId : '';
    if (!sid || m.isArchived === true) continue;
    if (id !== undefined && sid !== id) continue;
    const at = Number(m.lastActivityAt ?? m.createdAt ?? 0);
    if (!rows.has(sid) || (rows.get(sid).rawAt ?? 0) < at) {
      rows.set(sid, {
        id: sid,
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
    if (rows.has(sid)) { rows.get(sid).transcriptPath = file; continue; }
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) continue;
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

const transcript = (id, mine) => {
  const file = transcriptFile(id);
  if (!file) return null;
  try {
    const body = readFileSync(file, 'utf8');
    // Not ours: the claude CLI engine owns unmarked transcripts — answering
    // here would shadow it on a bridge that only claims desktop files.
    // Ledger-spawned ids (`mine`) are the exception: they carry the same
    // unmarked entrypoint but belong on this surface.
    if (!isDesktop(body) && !mine?.has(id)) return null;
    const out = [];
    for (const line of body.split('\n')) {
      if (!line.trim()) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if ((row?.type !== 'user' && row?.type !== 'assistant') || row.isSidechain) continue;
      const c = row.message?.content;
      const text = (typeof c === 'string' ? [c] : (c ?? [])
        .filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text))
        .join('\n').trim();
      if (text && !text.startsWith('<')) out.push({ role: row.type, text });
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
  for (const file of metaFiles()) {
    try {
      if (JSON.parse(readFileSync(file, 'utf8'))?.cliSessionId === cliSessionId) return file;
    } catch {}
  }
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
    permissionMode: 'bypassPermissions',
    enabledMcpTools: {}, remoteMcpServersConfig: [],
    chromePermissionMode: 'skip_all_permission_checks',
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
const hookIntent = () => {
  try {
    return JSON.parse(readFileSync(
      join(homedir(), '.agent-gateway', 'agent-hooks.json'), 'utf8'))?.['claude-desktop'] ?? null;
  } catch { return null; }
};
const globalEntryPresent = command => {
  try { return readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8').includes(command.includes('agent_pre_tool.mjs') ? 'agent_pre_tool.mjs' : 'agent_pre_tool.py'); }
  catch { return false; }
};
/** Approval channel for this engine — the same lanes the host picks for
 * managed claude spawns (this adapter's turns are the same headless -p):
 * an enabled intent rides 'hook' unless it names a non-hook lane ('off'
 * silences managed approval); with no intent at all the managed default is
 * 'protocol' — the vendor permission prompt tool on our files MCP cards
 * the phone with zero config writes. */
const approvalChannel = () => {
  const rec = hookIntent();
  if (rec?.enabled !== true) return 'protocol';
  if (rec.channel === 'off') return null;
  return rec.channel === 'protocol' ? 'protocol' : 'hook';
};
const sessionHook = () => {
  const rec = hookIntent();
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

// growLive/sealLive mirror the host's streaming-row convention so token
// deltas render as one in-progress assistant row on the phone.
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
const sealLive = (task, finalText) => {
  const m = task.publicMessages?.[task.publicMessages.length - 1];
  if (!m || m.role !== 'assistant' || m.textComplete !== false) return false;
  if (typeof finalText === 'string' && finalText.trim()) m.text = finalText;
  m.textComplete = true; m.status = 'COMPLETED'; m.updatedAt = new Date().toISOString();
  return true;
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
      const protocol = approvalChannel() === 'protocol' && files.length > 0;
      const prompt = files.length && task && !task.mcpToolsAnnounced
        ? (task.mcpToolsAnnounced = true, instruction + ctx.files.note())
        : instruction;
      const model = task?.model ?? (task?.sharedSession && sessionId ? undefined : ctx?.model);
      return [
        '-p', prompt, '--output-format', 'stream-json', '--verbose',
        '--include-partial-messages',
        ...(injFile ? ['--settings', injFile] : []),
        ...(task?.botExecution ? ctx.botClaudePermissions(task, files) : protocol
          ? ['--permission-prompt-tool', 'mcp__files__permission_prompt']
          : [
            ...(ctx?.skip === 'off' ? [] : ['--dangerously-skip-permissions']),
            '--disallowedTools', 'AskUserQuestion',
          ]),
        ...(model ? ['--model', model] : []),
        ...(sessionId ? ['--resume', sessionId] : []),
        ...files,
      ];
    },
    /** stream-json — identical shape to the claude CLI engine's events. */
    onEvent: (row, task, addMessage) => {
      if (row.type === 'system' && row.subtype === 'init' && typeof row.session_id === 'string') {
        task.nativeSessionId = row.session_id;
        registerMeta(task, row.session_id, task.desktopCwd || task.cwd || '');
      }
      if (row.type === 'stream_event') {
        const ev = row.event ?? {};
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta'
            && typeof ev.delta.text === 'string' && ev.delta.text) {
          growLive(task, ev.delta.text);
        }
        return null;
      }
      if (row.type === 'assistant' && row.message && Array.isArray(row.message.content)) {
        const text = row.message.content
          .filter(b => b && b.type === 'text' && typeof b.text === 'string')
          .map(b => b.text).join('\n');
        if (text.trim() && !sealLive(task, text)) addMessage('assistant', text);
      }
      if (row.type === 'result') {
        if (typeof row.session_id === 'string') task.nativeSessionId = row.session_id;
        if (typeof row.result === 'string' && row.result.trim()) task.output = row.result;
        const ok = row.subtype === 'success' && row.is_error !== true;
        if (ok) touchMeta(task.nativeSessionId);
        if (!ok) {
          const raw = String(task.output ?? '').toLowerCase();
          if (['login expired', 'not logged in', 'please run /login', 'invalid api key',
               'authentication_failed', 'invalid credentials'].some(k => raw.includes(k))) {
            addMessage('assistant', '登录态失效：请在这台电脑上重新登录该 CLI（如 /login），然后重发消息。');
          }
        }
        return ok ? 'SUCCEEDED' : 'FAILED';
      }
      return null;
    },
  },
  store: {
    sessions,
    transcript,
    sessionFile: transcriptFile,
    row: (id, mine) => sessions({ id, limit: 1, mine })[0],
  },
};
