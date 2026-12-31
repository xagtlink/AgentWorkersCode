import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = fileURLToPath(new URL('../hooks/', import.meta.url));
const staged = join(homedir(), '.agent-gateway', 'hooks');
// Packaged Link apps keep their worker under Contents/Resources or components/cli-bridge;
// repository/test runs have no bundle. Only a packaged worker compares its
// own bundle so a Beta/dev worker can never adopt production's global hooks
// (they would card the production gateway while the task waits on Beta).
const modulePath = fileURLToPath(import.meta.url);
const appBundle = /^(.*\.app)\/Contents\/Resources\//.exec(modulePath)?.[1];
const windowsRoot = process.platform === 'win32'
  && /^(.*)\\components\\cli-bridge\\adapters\\hook-command\.mjs$/i.exec(modulePath)?.[1];
const packaged = !!(appBundle || windowsRoot);

function ownCommand(command) {
  if (typeof command !== 'string') return false;
  if (windowsRoot) {
    // The Windows installer records a quoted runtime followed by the shared script.
    const runtime = /^"([^"]+)"\s/.exec(command)?.[1];
    return runtime?.toLowerCase() === join(windowsRoot, 'runtime', 'gateway-node.exe').toLowerCase();
  }
  return !appBundle || command.includes(appBundle + '/Contents/Resources/');
}

export const hookRecordOwned = record => !!record && typeof record === 'object'
  && (!packaged || ownCommand(record.command));

function preToolCommands(text) {
  try {
    const groups = JSON.parse(text)?.hooks?.PreToolUse;
    if (!Array.isArray(groups)) return [];
    return groups.flatMap(group => Array.isArray(group?.hooks) ? group.hooks : [])
      .filter(h => (!h?.type || h.type === 'command') && typeof h?.command === 'string'
        && /agent_pre_tool\.(?:py|mjs)\b/.test(h.command))
      .map(h => h.command);
  } catch { return []; }
}

// Both the script and the bundle must occur in the same live command.
export const settingsHaveOwnHook = (text, expected) =>
  preToolCommands(text).some(command => ownCommand(command) && (!expected || command === expected));

function foreignClaudeHook() {
  if (!packaged) return false;
  try {
    const text = readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8');
    return preToolCommands(text).some(command => !ownCommand(command));
  } catch { return false; }
}

/** Read our record of hook intent for an engine. Desktop engines share the
 * vendor CLI's global hook surface, so they resolve the CLI record unless
 * they carry an explicit desktop record of their own. */
export const hookIntent = (engine) => {
  try {
    const intents = JSON.parse(readFileSync(
      join(homedir(), '.agent-gateway', 'agent-hooks.json'), 'utf8')) ?? {};
    const cli = engine === 'claude-desktop' ? 'claude' : engine === 'codex-desktop' ? 'codex' : engine;
    const rec = [intents[engine], intents[cli]].find(hookRecordOwned);
    if (!rec) return null;
    // Claude merges global and injected hooks. If another install is still
    // present, use the protocol and suppress both copies of the Link hook.
    if (cli === 'claude' && rec.enabled && rec.channel !== 'off' && foreignClaudeHook()) {
      return { ...rec, channel: 'protocol' };
    }
    return rec;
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
  const ownRegistered = registered && ownCommand(registered);
  if (ownRegistered && (!path.endsWith('.mjs') || registered.includes('agent_pre_tool.mjs'))) return registered;
  return hookCommand(path, engine);
}
