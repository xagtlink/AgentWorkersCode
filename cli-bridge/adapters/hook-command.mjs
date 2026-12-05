import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../hooks/', import.meta.url));
const staged = join(homedir(), '.agent-gateway', 'hooks');
export const quoteHookArg = value => process.platform === 'win32'
  ? '"' + value.replaceAll('"', '""') + '"' : "'" + value.replaceAll("'", "'\\''") + "'";

export function hookPath(dir) {
  const nodeScript = join(dir, 'agent_pre_tool.mjs');
  return existsSync(nodeScript) ? nodeScript : join(dir, 'agent_pre_tool.py');
}

export function hookCommand(script, ...args) {
  const runtime = script.endsWith('.mjs') ? process.execPath
    : process.env.AGENT_LINK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  return [runtime, script, ...args].map(quoteHookArg).join(' ');
}

export function sessionHookCommand(engine, registered) {
  const bundled = join(bundle, 'agent_pre_tool.mjs');
  let path = hookPath(staged);
  if (!path.endsWith('.mjs') && existsSync(bundled)) path = bundled;
  if (!existsSync(path)) return null;
  if (typeof registered === 'string' && registered && (!path.endsWith('.mjs') || registered.includes('agent_pre_tool.mjs'))) return registered;
  return hookCommand(path, engine);
}
