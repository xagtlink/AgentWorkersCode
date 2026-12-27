// worker-adapter/1 — codex-desktop adapter: OpenAI's ChatGPT.app ("Codex"
// desktop) writes its sessions into the same ~/.codex/sessions tree the CLI
// uses, stamped originator:"Codex Desktop" in session_meta. This adapter
// claims those rollouts out of the codex engine's surface (so each session
// lists exactly once) and runs turns through `codex app-server` — the same
// engine the app itself uses. Threads started there register
// source:'vscode', so phone-spawned sessions appear in the app's recents
// natively. Shared launches use the desktop's own service. Ordinary
// launches keep private stdio and the same-settings queue fallback.
import { rolloutWait } from './prompts.mjs';
import { hookIntent, sessionHookCommand, settingsHaveOwnHook } from '../hook-command.mjs';
import { homedir } from 'node:os';
import { existsSync, readdirSync, readFileSync, lstatSync, writeFileSync, renameSync, mkdirSync, createReadStream, openSync, readSync, closeSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync, createZstdDecompress } from 'node:zlib';

const CODEX_DIR = join(homedir(), '.codex');
const SESSIONS = join(CODEX_DIR, 'sessions');
// A desktop turn must spawn the app's OWN bundled engine, not whatever
// `codex` PATH resolves to: the bundled app-server stamps threads
// originator:"agent-link"/source:"vscode" — first-class in the app's
// recents — while a standalone CLI stamps codex_exec/exec, which the app
// never lists (phone-spawned sessions would be invisible there).
const windowsAppBins = () => {
  if (process.platform !== 'win32') return [];
  const out = [];
  try {
    // The Windows Codex app (WindowsApps package) registers its bundled
    // engine as CODEX_CLI_PATH in ~/.codex/config.toml.
    const cfg = readFileSync(join(homedir(), '.codex', 'config.toml'), 'utf8');
    const m = cfg.match(/CODEX_CLI_PATH\s*=\s*'([^'\r\n]+)'|CODEX_CLI_PATH\s*=\s*"([^"\r\n]+)"/);
    if (m?.[1] ?? m?.[2]) out.push(m[1] ?? m[2]);
  } catch {}
  try {
    const root = 'C:/Program Files/WindowsApps';
    for (const d of readdirSync(root)) {
      if (d.startsWith('OpenAI.Codex_')) out.push(join(root, d, 'app', 'resources', 'codex.exe'));
    }
  } catch { /* WindowsApps needs admin to enumerate — CODEX_CLI_PATH is the primary path. */ }
  return out;
};
const APP_BINS = [
  // ChatGPT.app ships codex-cli inside the bundle (generation drift if we
  // spawned a PATH codex instead).
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  ...windowsAppBins(),
];
const BIN = APP_BINS.find((p) => existsSync(p)) || 'codex';
// Matches the host's catalog-valid default for ChatGPT-account codex.
const DEFAULT_MODEL = 'gpt-6.2-sol';

const decode = (file) => file.endsWith('.zst')
  ? zstdDecompressSync(readFileSync(file)).toString('utf8')
  : readFileSync(file, 'utf8');

// 'Codex Desktop' = the app's own sessions; 'agent-link' = sessions we
// spawned through app-server (source:'vscode', first-class in the app).
const isDesktop = (data) => /"originator"\s*:\s*"(?:Codex Desktop|agent-link)"/.test(data.slice(0, 8192));

const files = () => {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let items; try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = join(dir, it.name);
      if (it.isDirectory()) walk(p, depth + 1);
      else if (/^rollout-.*\.jsonl(\.zst)?$/.test(it.name)) out.push(p);
    }
  };
  if (existsSync(SESSIONS)) walk(SESSIONS, 0);
  return out;
};

/** session_meta is the first row of every rollout — id/cwd/originator all
 * live there, so the head line alone classifies and locates a session. */
const meta = (data) => {
  const line = data.split('\n', 1)[0] ?? '';
  try {
    const row = JSON.parse(line);
    return row?.type === 'session_meta' ? row.payload ?? {} : {};
  } catch { return {}; }
};

/** First real user instruction — the session's de-facto title (injected
 * AGENTS.md context blocks are not titles). */
const firstUserText = (data) => {
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
    if (p?.type !== 'message' || p.role !== 'user') continue;
    const text = (p.content ?? []).filter(c => typeof c?.text === 'string')
      .map(c => c.text).join('\n').trim();
    if (text && !text.startsWith('<') && !text.startsWith('# AGENTS.md')) return text;
  }
  return '';
};

const titleOf = (file, data) => {
  try {
    const custom = JSON.parse(readFileSync(
      join(dirname(file), basename(file, '.jsonl'), 'custom-title.json'), 'utf8'));
    if (typeof custom?.customTitle === 'string' && custom.customTitle) {
      return custom.customTitle.slice(0, 512);
    }
  } catch { /* No user title. */ }
  return firstUserText(data).slice(0, 80);
};

/** Bounded head read — session_meta (id/cwd/originator) and the first user
 * turn live at the top of a rollout, so a 256KB head classifies and titles
 * a session without decoding multi-MB transcripts. The store's claim test
 * only ever inspects the first 8KB. .zst decompresses a bounded input
 * slice and stops once the output window fills; plain .jsonl reads a
 * fixed prefix. Full decode stays for the single-file transcript path. */
const HEAD_BYTES = 262144;
const headText = (file) => new Promise((resolveHead) => {
  try {
    if (!file.endsWith('.zst')) {
      const fd = openSync(file, 'r');
      try {
        const buf = Buffer.alloc(HEAD_BYTES);
        const n = readSync(fd, buf, 0, buf.length, 0);
        resolveHead(buf.toString('utf8', 0, n));
      } finally { closeSync(fd); }
      return;
    }
    const chunks = [];
    let got = 0;
    const z = createZstdDecompress();
    const rs = createReadStream(file, { start: 0, end: HEAD_BYTES - 1 });
    const done = () => resolveHead(Buffer.concat(chunks).toString('utf8', 0, HEAD_BYTES));
    z.on('data', (c) => {
      chunks.push(c); got += c.length;
      if (got >= HEAD_BYTES) { rs.destroy(); z.destroy(); done(); }
    });
    z.on('end', done); z.on('error', done); rs.on('error', done);
    rs.pipe(z);
  } catch { resolveHead(''); }
});

// Use the desktop's persisted names and activity dates when its local
// index is available. Rollout metadata still determines engine and scope.
function desktopThreadMetadata(id) {
  const items = new Map();
  let db;
  try {
    const candidates = readdirSync(CODEX_DIR).filter(name => /^state_\d+\.sqlite$/.test(name));
    const latest = candidates.sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
    if (!latest) return items;
    db = new DatabaseSync(join(CODEX_DIR, latest), { readOnly: true });
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(row => row.name));
    const optional = ['name', 'recency_at_ms', 'updated_at_ms', 'updated_at', 'archived']
      .map(name => columns.has(name) ? name : 'NULL AS ' + name);
    const select = 'SELECT id, rollout_path, title, ' + optional.join(', ') + ' FROM threads';
    const rows = id === undefined ? db.prepare(select).iterate() : db.prepare(select + ' WHERE id = ?').iterate(id);
    for (const row of rows) {
      if (typeof row.rollout_path === 'string' && row.rollout_path) items.set(resolve(row.rollout_path), row);
    }
  } catch { /* Older or unavailable desktop index: use the rollout. */ }
  finally { db?.close(); }
  return items;
}

const sessions = async ({ id, limit, before, mine, acceptCwd } = {}) => {
  const out = [];
  const metadata = desktopThreadMetadata(id);
  const sorted = files().flatMap(file => {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile()) return [];
      const thread = metadata.get(resolve(file));
      const at = [thread?.recency_at_ms, thread?.updated_at_ms, thread?.updated_at * 1000, stat.mtimeMs]
        .find(value => Number.isFinite(value) && value > 0 && value <= 8.64e15) ?? 0;
      return [{ file, at, thread }];
    } catch { return []; }
  }).sort((a, b) => b.at - a.at);
  const seen = new Set();
  for (const { file, at, thread } of sorted) {
    if (limit !== undefined && out.length >= limit && at < out[limit - 1].rawAt) break;
    const data = await headText(file);
    const m = meta(data);
    const sid = typeof m.id === 'string' && m.id ? m.id
      : (basename(file).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i) ?? [])[1];
    if (!sid || (id !== undefined && sid !== id) || seen.has(sid)) continue;
    if (!isDesktop(data) && !mine?.has(sid)) continue;
    const indexed = thread?.id === sid ? thread : null;
    if (id === undefined && indexed?.archived === 1) continue;
    if (acceptCwd && !acceptCwd(m.cwd)) continue;
    // The newest representation owns the ID, including on following pages.
    seen.add(sid);
    if (before && (at > before.at || (at === before.at && sid <= before.id))) continue;
    const name = [indexed?.name, indexed?.title].find(value =>
      typeof value === 'string' && value.trim() && !value.startsWith('<') && !value.startsWith('# AGENTS.md'));
    out.push({
      id: sid, transcriptPath: file, title: name?.trim().slice(0, 512) ?? titleOf(file, data),
      cwd: typeof m.cwd === 'string' ? m.cwd : '',
      at: new Date(at).toISOString(), rawAt: at,
    });
    if (id !== undefined) break;
  }
  out.sort((a, b) => b.rawAt - a.rawAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return limit !== undefined ? out.slice(0, limit) : out;
};

const sessionFile = async (id, mine) => {
  for (const f of files()) {
    try {
      const head = await headText(f);
      const m = meta(head);
      const hit = (typeof m.id === 'string' && m.id === id)
        || (basename(f).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i) ?? [])[1] === id;
      if (hit && (isDesktop(head) || mine?.has(id) === true)) return f;
    } catch { /* keep looking */ }
  }
};

const transcript = async (id, mine, dated = false) => {
  const file = await sessionFile(id, mine);
  if (!file) return null;
  try {
    const out = [];
    for (const line of decode(file).split('\n')) {
      if (!line.trim()) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      const p = row?.payload;
      if (p?.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) continue;
      const text = (p.content ?? []).filter(c => typeof c?.text === 'string')
        .map(c => c.text).join('\n').trim();
      if (text && !text.startsWith('<') && !(p.role === 'user' && text.startsWith('# AGENTS.md'))) {
        out.push({ role: p.role, text, ...(dated ? { occurredAt: row.timestamp } : {}) });
      }
    }
    return out;
  } catch { return null; }
};

// ---- phone-permission hook (same convention as the host's session
// injection, keyed under this engine's own posture) ------------------------
const agentMode = () => {
  try {
    const m = JSON.parse(readFileSync(
      join(homedir(), '.agent-gateway', 'agent-modes.json'), 'utf8'))?.['codex-desktop'];
    return m === 'workspace' || m === 'open' ? m : 'phone';
  } catch { return 'phone'; }
};
const globalEntryPresent = command => {
  try {
    return settingsHaveOwnHook(readFileSync(join(homedir(), ".codex/hooks.json"), 'utf8'), command);
  } catch { return false; }
};
/** Approval channel for this engine — the same lanes the host picks: an
 * enabled intent rides 'hook' unless it names a non-hook lane ('off'
 * silences managed approval; 'protocol' has no vendor prompt surface on
 * app-server, so like the codex engine it counts as untaken-over). No
 * intent at all stays unmanaged: workspace confinement. */
const approvalChannel = () => {
  const rec = hookIntent('codex-desktop');
  if (rec?.enabled !== true) return null;
  return rec.channel === 'off' || rec.channel === 'protocol' ? null : 'hook';
};
const sessionHook = () => {
  const rec = hookIntent('codex-desktop');
  if (rec?.enabled !== true) return null;
  // Non-hook channels want no config entry — 'protocol' cannot reach a
  // vendor prompt surface here, 'off' stops cards rather than silently
  // reviving them (same lanes the host's sessionHook honors).
  if (rec.channel === 'off' || rec.channel === 'protocol') return null;
  const command = sessionHookCommand('codex-desktop', rec.command);
  if (!command || globalEntryPresent(command)) return null;
  return {
    command,
    events: Array.isArray(rec.events) && rec.events.length
      ? rec.events : ['PreToolUse', 'PermissionRequest'],
    timeout: typeof rec.timeout === 'number' && rec.timeout > 0 ? rec.timeout : 360,
  };
};
// Hook spec as a JSON `config` object for `thread/start` — the
// app-server takes config overrides as structured data, not `-c` flags.
const hooksCfg = (inj) => ({
  features: { hooks: true },
  hooks: Object.fromEntries(inj.events.map(ev => [ev,
    [{ matcher: '*', hooks: [{ type: 'command', command: inj.command, timeout: inj.timeout }] }]])),
});

// The `mcp_servers.files` stanza as structured config — same table the CLI
// engine passes via `-c`, plus the per-tool approvals that keep headless
// exec from auto-declining our card tools.
// Rebuild it from the current task on resume. Queue submissions cannot
// change the active writer's configuration.
const filesCfg = (task, files) => ({
  mcp_servers: { files: {
    command: files.node(),
    args: [files.entry()],
    env: files.env(task.taskId),
    tool_timeout_sec: 90,
    tools: {
      files_stage: { approval_mode: 'approve' },
      ask_user: { approval_mode: 'approve' },
      ask_user_check: { approval_mode: 'approve' },
    },
  }},
});

// growLive/sealLive mirror the host's streaming-row convention so
// item/agentMessage/delta chunks render as one in-progress assistant row.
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
    ...(task.nativeTurnId ? { nativeTurnId: task.nativeTurnId } : {}),
  });
};
const sealLive = (task, finalText) => {
  const m = task.publicMessages?.[task.publicMessages.length - 1];
  if (!m || m.role !== 'assistant' || m.textComplete !== false) return false;
  if (typeof finalText === 'string' && finalText.trim()) m.text = finalText;
  m.textComplete = true; m.status = 'COMPLETED'; m.updatedAt = new Date().toISOString();
  return true;
};

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), 'app-server-turn.mjs');

export default {
  manifest: {
    id: 'codex-desktop',
    kind: 'both',
    displayName: 'Codex Desktop',
    detect: {
      // The app itself (and interactive sessions inside it) lights the live
      // badge; headless codex exec children stay excluded.
      process: {
        exe: 'ChatGPT|Codex',
        posix: 'codex-cli/bin/codex(?:\\s|$)',
        excludeArgv: '\\s(exec|login|mcp|app-server)\\b',
      },
      binCandidates: () => APP_BINS.filter((p) => existsSync(p)),
      configDirs: [SESSIONS],
    },
  },
  // Rollouts carrying the desktop originator belong to this engine — the
  // codex CLI engine's file listing drops them via claims.
  claims: {
    engine: 'codex',
    test: (head) => isDesktop(head),
  },
  supported: () => true,
  // Turns run through app-server-turn.mjs: `codex app-server` speaks
  // JSON-RPC on stdin, which the host's spawn model (argv in, JSONL out,
  // stdin ignored) cannot drive. Threads register source:'vscode' —
  // visible in the Codex app's recents after its next list refresh —
  // queued fallback uses the wake deeplink only on the private transport.
  spawn: {
    nativeCli: BIN,
    bin: process.execPath,
    argv: (instruction, sessionId, task, ctx) => {
      // Channel parity with the host: 'protocol' cannot card anyone on
      // app-server and 'off' silences managed approval — both count as
      // untaken-over so the turn falls to workspace confinement instead of
      // on-request with nobody answering. An installed global hook entry
      // still counts as an answerer.
      const takenOver = approvalChannel() === 'hook' || globalEntryPresent();
      const mode = task?.accessMode ?? (ctx?.skip === 'on' ? 'open'
        : ctx?.skip === 'off' ? 'workspace'
        : takenOver ? agentMode() : 'workspace');
      const inj = sessionHook();
      const sandbox = mode === 'workspace' ? 'workspace-write' : 'danger-full-access';
      // A phone-created thread may be resumed under a new task ID.
      const ownsFiles = !sessionId || task?.filesMcp === true || ctx?.files?.startedWithFiles?.(sessionId);
      const files = ownsFiles && task?.taskId && ctx?.files && task.phoneTools !== false
        ? filesCfg(task, ctx.files) : null;
      if (files && task) task.filesMcp = true;
      const cfg = { ...(task?.additionalWorkspaces ? {'sandbox_workspace_write.writable_roots':task.additionalWorkspaces.map(w=>w.path)} : {}), ...(inj ? hooksCfg(inj) : {}), ...(files ?? {}) };
      const prompt = files && !sessionId && task && !task.mcpToolsAnnounced
        ? (task.mcpToolsAnnounced = true, instruction + ctx.files.note())
        : instruction;
      return [
        WRAPPER, '--codex', BIN,
        '--prompt', prompt,
        ...(sessionId ? ['--session', sessionId] : []),
        // The task's own cwd (phone-picked workspace at create) wins over
        // the bridge project — the app groups recents by thread cwd.
        ...((task?.cwd || ctx?.projectDir) ? ['--cwd', task?.cwd || ctx?.projectDir] : []),
        '--sandbox', sandbox,
        ...(mode === 'phone' ? ['--approval', 'on-request'] : []),
        ...(Object.keys(cfg).length ? ['--config-json', JSON.stringify(cfg)] : []),
        ...(sessionId && !task?.model ? [] : ['--model', (task?.model ?? ctx?.model) || DEFAULT_MODEL]),
        ...(task?.effort ? ['--effort', task.effort] : []),
      ];
    },
    /** app-server-turn rows: init carries session_id; 'queued' confirms
     * the native queue accepted the message. Deltas grow one live row.
     * A queued result means no matching desktop turn was observed in time. */
    onEvent: (row, task, addMessage, ctx) => {
      if (!task.sideQuestion) {
        if (row.type === 'interaction_closed') ctx.closeNativeInput(task, row.id);
        if (row.type === 'execution_approval') {
          ctx.nativeInput(task, row.id, { method: 'item/requestApproval', title: row.title,
            options: ['允许', '拒绝'] }, decision => ctx.desktopDecision(task, row.id, decision));
        }
        if (row.type === 'native_prompt') {
          ctx.nativeInput(task, row.id, row, value => ctx.desktopDecision(task, row.id, value));
        }
        if (row.type === 'desktop_approval') {
          ctx.nativeInput(task, row.id, { method: 'codex/desktop', interactionKind: row.kind, title: row.title }, () => null);
        }
      }
      if (row.type === 'init' && typeof row.session_id === 'string') {
        task.nativeSessionId = row.session_id;
      }
      // The side-question collector treats assistant messages as answers.
      // Queue acknowledgements belong only in the main task timeline.
      // A start event is activity, never answer text.
      if (row.type === 'turn_started' || (task.sideQuestion && row.type === 'queued')) return null;
      if (row.type === 'queued') {
        addMessage('assistant', '已排入 Codex 桌面会话队列…');
        return null;
      }
      if (row.type === 'delta' && typeof row.text === 'string' && row.text) {
        growLive(task, row.text);
        return null;
      }
      if (row.type === 'result') {
        const streamed = sealLive(task, row.subtype === 'success' ? row.result : undefined);
        if (typeof row.session_id === 'string') task.nativeSessionId = row.session_id;
        if (typeof row.result === 'string' && row.result.trim()) task.output = row.result;
        if (row.subtype === 'queued') {
          addMessage('assistant', row.result || '消息还在 Codex 桌面会话队列里，等待原会话处理。');
          return 'QUEUED';
        }
        if (row.subtype === 'locked') {
          addMessage('assistant', row.result || '这条会话正在 Codex 桌面版里打开，无法从手机写入。', 'FAILED');
          return 'FAILED';
        }
        if (row.subtype !== 'success') {
          const raw = String(row.result ?? '');
          const low = raw.toLowerCase();
          addMessage('assistant',
            ['login expired', 'not logged in', 'authentication_failed', 'invalid credentials']
              .some(k => low.includes(k))
              ? '登录态失效：请在这台电脑上重新登录该 CLI（如 /login），然后重发消息。'
              : raw || 'Codex 会话执行失败', 'FAILED');
          return 'FAILED';
        }
        if (!streamed && typeof row.result === 'string' && row.result.trim()) {
          addMessage('assistant', row.result);
        }
        return 'SUCCEEDED';
      }
      return null;
    },
  },
  store: {
    async desktopApproval(id, row) {
      if (!(await import('./shared/endpoint.mjs')).sharedEnabled()) {
        return rolloutWait(row?.transcriptPath, id);
      }
      return (await import('./shared/client.mjs')).desktopApproval(id);
    },
    sessions,
    transcript,
    sessionFile,
    row: async (id, mine) => (await sessions({ id, limit: 1, mine }))[0],
  },
};
