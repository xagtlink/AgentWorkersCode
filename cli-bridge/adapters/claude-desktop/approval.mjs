import { open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// A tool call by itself can also be running, cancelled or waiting on a hook.
// Only use it to describe a wait independently reported by the desktop.
function pendingTool(text, since) {
  const calls = new Map();
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || row.isSidechain) continue;
    const content = row.message?.content;
    if (row.type === 'user' && typeof content === 'string') calls.clear();
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item?.type === 'tool_result') calls.delete(item.tool_use_id);
      if (row.type === 'assistant' && item?.type === 'tool_use' && item.id &&
          (!since || Date.parse(row.timestamp) >= since)) calls.set(item.id, item);
    }
  }
  return calls.size === 1 ? calls.values().next().value : undefined;
}

function line(value) {
  return typeof value === 'string' && value.trim() && value.length <= 400 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ? value : undefined;
}

export function pendingCommand(text) {
  const tool = pendingTool(text);
  return tool?.name === 'Bash' ? line(tool.input?.command) : undefined;
}

async function tail(path) {
  if (!path) return '';
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, 65536));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await file.close(); }
}

// Per-process registrations survive tab switches. Neither a title nor the
// currently selected window identifies a session. Prompt clocks can differ
// by a few ms between the desktop parent and its child.
export async function desktopApproval(id, row, directory = join(homedir(), '.claude', 'sessions')) {
  const { desktopSession, desktopTurnOpen: start } = row ?? {};
  if (!desktopSession || !Number.isSafeInteger(start) || start <= 0) return;
  const files = (await readdir(directory)).filter(f => /^[1-9]\d{0,9}\.json$/.test(f));
  const read = async f => {
    try {
      const state = JSON.parse(await readFile(join(directory, f), 'utf8'));
      if (state.sessionId !== id || state.hostSessionId !== desktopSession ||
          !state.entrypoint?.startsWith('claude-desktop') || state.pid !== Number(f.slice(0, -5)) ||
          !Number.isSafeInteger(state.promptedAt) || Math.abs(state.promptedAt - start) > 1000 ||
          !(state.statusUpdatedAt >= state.promptedAt)) return;
      process.kill(state.pid, 0);
      return state;
    } catch { return; }
  };
  const matches = (await Promise.all(files.map(read))).filter(Boolean);
  if (matches.length !== 1 || matches[0].status !== 'waiting') return;
  const wait = matches[0];
  const tool = pendingTool(await tail(row.transcriptPath).catch(() => ''), start);
  const current = await read(wait.pid + '.json');
  if (current?.status !== 'waiting' || current.statusUpdatedAt !== wait.statusUpdatedAt ||
      current.promptedAt !== wait.promptedAt || current.waitingFor !== wait.waitingFor) return;
  const question = tool?.name === 'AskUserQuestion';
  const kind = question || wait.waitingFor === 'input needed' ? 'question'
    : wait.waitingFor === 'permission prompt' ? 'approval' : 'confirmation';
  let detail;
  if (question) detail = line(tool.input?.questions?.[0]?.question);
  else if (kind === 'approval') {
    if (tool?.name === 'Bash') detail = line(tool.input?.command);
    if (['Read', 'Edit', 'Write'].includes(tool?.name) && line(tool.input?.file_path)) {
      detail = tool.name + ' · ' + tool.input.file_path;
    }
  }
  return { kind, detail };
}
