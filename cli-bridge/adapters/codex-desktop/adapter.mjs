// worker-adapter/1 — codex-desktop adapter: OpenAI's ChatGPT.app ("Codex"
// desktop) writes its sessions into the same ~/.codex/sessions tree the CLI
// uses, stamped originator:"Codex Desktop" in session_meta. This adapter
// claims those rollouts out of the codex engine's surface (so each session
// lists exactly once) and runs turns through the app's own bundled
// codex-cli — the PATH codex can be an older generation that rejects the
// desktop's models. The desktop product is its own agent, not an alias of
// the codex CLI engine.
import { homedir } from 'node:os';
import { existsSync, readdirSync, readFileSync, lstatSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const SESSIONS = join(homedir(), '.codex', 'sessions');
// ChatGPT.app ships codex-cli inside the bundle — a desktop turn must spawn
// THAT binary, not whatever `codex` PATH resolves to (generation drift).
const APP_BIN = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const BIN = existsSync(APP_BIN) ? APP_BIN : 'codex';
// Matches the host's catalog-valid default for ChatGPT-account codex.
const DEFAULT_MODEL = 'gpt-5.6-sol';

const decode = (file) => file.endsWith('.zst')
  ? zstdDecompressSync(readFileSync(file)).toString('utf8')
  : readFileSync(file, 'utf8');

const isDesktop = (data) => /"originator"\s*:\s*"Codex Desktop"/.test(data.slice(0, 8192));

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

const sessions = ({ id, limit, before, mine } = {}) => {
  const out = [];
  for (const file of files()) {
    let stat, data;
    try {
      stat = lstatSync(file);
      if (!stat.isFile()) continue;
      data = decode(file);
    } catch { continue; }
    const m = meta(data);
    const sid = typeof m.id === 'string' && m.id ? m.id
      : (basename(file).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i) ?? [])[1];
    if (!sid || (id !== undefined && sid !== id)) continue;
    // Ours come back codex_exec-marked — `mine` carries the ledger ids.
    if (!isDesktop(data) && !mine?.has(sid)) continue;
    const at = stat.mtimeMs;
    if (before && (at > before.at || (at === before.at && sid <= before.id))) continue;
    out.push({
      id: sid, title: titleOf(file, data),
      cwd: typeof m.cwd === 'string' ? m.cwd : '',
      at: new Date(at).toISOString(), rawAt: at,
    });
    if (id !== undefined) break;
  }
  out.sort((a, b) => b.rawAt - a.rawAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return limit !== undefined ? out.slice(0, limit) : out;
};

const transcript = (id, mine) => {
  const file = files().find(f => {
    try {
      const data = decode(f);
      const m = meta(data);
      const hit = (typeof m.id === 'string' && m.id === id)
        || (basename(f).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/i) ?? [])[1] === id;
      return hit && (isDesktop(data) || mine?.has(id) === true);
    } catch { return false; }
  });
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
      if (text && !text.startsWith('<')) out.push({ role: p.role, text });
    }
    return out;
  } catch { return null; }
};

// ---- phone-permission hook (same convention as the host's session
// injection, keyed under this engine's own posture) ------------------------
const HOOK_DIR = join(homedir(), '.agent-gateway', 'hooks');
const STAGED_HOOK = join(HOOK_DIR, 'agent_pre_tool.py');
const hookIntent = () => {
  try {
    return JSON.parse(readFileSync(
      join(homedir(), '.agent-gateway', 'agent-hooks.json'), 'utf8'))?.['codex-desktop'] ?? null;
  } catch { return null; }
};
const agentMode = () => {
  try {
    const m = JSON.parse(readFileSync(
      join(homedir(), '.agent-gateway', 'agent-modes.json'), 'utf8'))?.['codex-desktop'];
    return m === 'workspace' || m === 'open' ? m : 'phone';
  } catch { return 'phone'; }
};
const globalEntryPresent = () => {
  try { return readFileSync(join(homedir(), '.codex', 'hooks.json'), 'utf8').includes('agent_pre_tool.py'); }
  catch { return false; }
};
const sessionHook = () => {
  const rec = hookIntent();
  if (rec?.enabled !== true || !existsSync(STAGED_HOOK) || globalEntryPresent()) return null;
  return {
    command: typeof rec.command === 'string' && rec.command
      ? rec.command : `python3 ${STAGED_HOOK} codex-desktop`,
    events: Array.isArray(rec.events) && rec.events.length
      ? rec.events : ['PreToolUse', 'PermissionRequest'],
    timeout: typeof rec.timeout === 'number' && rec.timeout > 0 ? rec.timeout : 360,
  };
};
const tomlStr = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const hooksToml = (inj) => 'hooks={' + inj.events.map(ev =>
  `${ev}=[{matcher="*",hooks=[{type="command",command="${tomlStr(inj.command)}",timeout=${inj.timeout}}]}]`
).join(',') + '}';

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
        excludeArgv: '\\s(exec|login|mcp)\\b',
      },
      binCandidates: () => existsSync(APP_BIN) ? [APP_BIN] : [],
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
  spawn: {
    bin: BIN,
    argv: (instruction, sessionId, task, ctx) => {
      const takenOver = hookIntent()?.enabled === true || globalEntryPresent();
      const mode = ctx?.skip === 'on' ? 'open'
        : ctx?.skip === 'off' ? 'workspace'
        : takenOver ? agentMode() : 'workspace';
      const inj = sessionHook();
      const sandbox = mode === 'workspace' ? 'workspace-write' : 'danger-full-access';
      return [
        ...(sessionId
          ? ['exec', 'resume', sessionId, instruction, '--json', '--skip-git-repo-check',
             '-c', `sandbox_mode="${sandbox}"`]
          : ['exec', instruction, '--json',
             ...(ctx?.projectDir ? ['-C', ctx.projectDir] : []),
             '-s', sandbox, '--skip-git-repo-check']),
        ...(inj ? ['-c', 'features={hooks=true}', '-c', hooksToml(inj)] : []),
        ...(mode === 'phone' ? ['-c', 'approval_policy="on-request"'] : []),
        '--dangerously-bypass-hook-trust',
        '--model', (task?.model ?? ctx?.model) || DEFAULT_MODEL,
        ...(task?.effort ? ['-c', `model_reasoning_effort=${task.effort}`] : []),
      ];
    },
    /** codex exec --json — same event stream as the codex CLI engine. */
    onEvent: (row, task, addMessage) => {
      if (row.type === 'thread.started' && typeof row.thread_id === 'string') {
        task.nativeSessionId = row.thread_id;
      }
      const item = row.item;
      if ((row.type === 'item.completed' || row.type === 'item.done') && item) {
        if ((item.type === 'agent_message' || item.type === 'assistant_message' || item.type === 'message')
            && typeof item.text === 'string' && item.text.trim()) {
          addMessage('assistant', item.text);
        }
      }
      if (row.type === 'turn.completed') return 'SUCCEEDED';
      if (row.type === 'turn.failed' || row.type === 'error') {
        const raw = String(row.error?.message ?? row.message ?? task.output ?? '').toLowerCase();
        if (['login expired', 'not logged in', 'authentication_failed', 'invalid credentials']
            .some(k => raw.includes(k))) {
          addMessage('assistant', '登录态失效：请在这台电脑上重新登录该 CLI（如 /login），然后重发消息。');
        }
        return 'FAILED';
      }
      return null;
    },
  },
  store: {
    sessions,
    transcript,
    row: (id, mine) => sessions({ id, limit: 1, mine })[0],
  },
};
