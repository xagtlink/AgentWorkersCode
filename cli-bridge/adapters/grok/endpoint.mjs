import { createConnection } from 'node:net';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const root = () => join(homedir(), '.grok', 'agent-host-daemon');
const socket = () => join(root(), 'daemon.sock');
export function available() {
  try {
    const stat = lstatSync(socket());
    return stat.isSocket() && (process.getuid === undefined || stat.uid === process.getuid());
  } catch { return false; }
}
export const openSocket = () => createConnection(socket());
