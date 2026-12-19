import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../hooks/', import.meta.url));
const staged = join(homedir(), '.agent-gateway', 'hooks');
// Packaged Link apps keep their worker under <App>.app/Contents/Resources;
// repository/test runs have no bundle. Only a packaged worker compares its
// own bundle so a Beta/dev worker can never adopt production's global hooks
// (they would card the production gateway while the task waits on Beta).
const appBundle = (() => {
  const match = /^(.*\.app)\/Contents\/Resources\//.exec(fileURLToPath(import.meta.url));
  return match ? match[1] : null;
})();

export const hookRecordOwned = (record) => {
  if (!record || typeof record !== 'object') return false;
  if (!appBundle) return true;
  return typeof record.command === 'string' && record.command.includes(appBundle);
};

/** Whether hook JSON text carries a Link hook registered by this app install. */
export const settingsHaveOwnHook = (text) => {
  if (typeof text !== 'string' || !/agent_pre_tool\.(?:py|mjs)\b/.test(text)) return false;
  if (!appBundle) return true;
  return text.includes(appBundle);
};

/** Read our record of hook intent for an engine. Desktop engines share the
 * vendor CLI's global hook surface, so they resolve the CLI record unless
 * they carry an explicit desktop record of their own. */
export const hookIntent = (engine) => {
  try {
    const intents = JSON.parse(readFileSync(
      join(homedir(), '.agent-gateway', 'agent-hooks.json'), 'utf8')) ?? {};
    const rec = intents[engine]
      ?? (engine === 'claude-desktop' ? intents.claude
        : engine === 'codex-desktop' ? intents.codex : null)
      ?? null;
    return hookRecordOwned(rec) ? rec : null;
  } catch { return null; }
};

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
  // Packaged installs must only trust a registered command from this bundle;
  // another environment's command would post approvals to its gateway.
  const ownRegistered = typeof registered === 'string' && registered
    && (!appBundle || registered.includes(appBundle));
  if (ownRegistered && (!path.endsWith('.mjs') || registered.includes('agent_pre_tool.mjs'))) return registered;
  return hookCommand(path, engine);
}
