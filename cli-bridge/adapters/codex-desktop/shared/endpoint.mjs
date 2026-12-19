import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { lstatSync, statSync } from 'node:fs';

export const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
export const directory = join(home, 'agent-link');
export const native = join(directory, 'native.sock');
export const endpoint = join(directory, 'desktop.sock');

export function sharedEnabled() {
  if (process.platform !== 'darwin' || process.env.AGENT_LINK_CODEX_SHARED === '0') return false;
  const dir = lstatSync(directory, { throwIfNoEntry: false });
  if (!dir) return false;
  const socket = lstatSync(endpoint, { throwIfNoEntry: false });
  // The bundled CLI may publish a symlink to its short per-user socket.
  // Follow only the native endpoint, never the worker-facing socket.
  const upstream = statSync(native, { throwIfNoEntry: false });
  if (!socket || !upstream) return false;
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
      ![socket, upstream].every(s => s.isSocket() && s.uid === process.getuid())) throw new Error('COMPACTION_UNAVAILABLE');
  return true;
}
