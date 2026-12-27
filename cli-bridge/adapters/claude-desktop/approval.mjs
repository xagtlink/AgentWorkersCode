import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const executable = fileURLToPath(new URL('../../desktop-approval', import.meta.url));
let inFlight;

export function pendingCommand(text) {
  const calls = new Map();
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.isSidechain) continue;
    const content = row.message?.content;
    if (row.type === 'user' && typeof content === 'string') calls.clear();
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item?.type === 'tool_result') calls.delete(item.tool_use_id);
      if (row.type === 'assistant' && item?.type === 'tool_use' && item.name === 'Bash' && item.id) {
        calls.set(item.id, item.input?.command);
      }
    }
  }
  const [command] = calls.values();
  return calls.size === 1 && typeof command === 'string' && command.length <= 400 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command) ? command : undefined;
}

async function readCommand(path) {
  if (!path) return;
  const file = await open(path, 'r');
  try {
    const size = (await file.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, 65536));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    return pendingCommand(buffer.toString());
  } finally { await file.close(); }
}

// The signed helper checks the application and the current window. It only
// returns a signal. The displayed command must come from this very session.
export async function desktopApproval(id, row, registrations) {
  if (process.platform !== 'darwin' || !row?.title || !existsSync(executable)) return;
  const matches = [...registrations()].filter(({ meta }) => !meta.isArchived && meta.title === row.title);
  if (matches.length !== 1 || matches[0].meta.cliSessionId !== id || !matches[0].meta.turnOpenAt) return;
  if (inFlight?.id === id) return inFlight.promise;
  const promise = (async () => {
    const command = await readCommand(row.transcriptPath);
    const signal = await new Promise(resolve => {
      const child = execFile(executable, [], { timeout: 1800, maxBuffer: 64 },
        (error, output) => resolve(error ? '' : output.trim()));
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify({ title: row.title, command }));
    });
    if (signal === 'command' && command) return 'Claude · ' + command;
    if (signal === 'review') return 'Claude';
  })();
  inFlight = { id, promise };
  try { return await promise; } finally { if (inFlight?.promise === promise) inFlight = null; }
}
