import { readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { sessionIdValid } from './client.mjs';

export const configuration = () => join(homedir(), '.agent-gateway', 'acp-providers.json');
// Never persist identity fields or credentials in the Worker catalog.
export function accountScope(provider) {
  if (!provider.discovered) return 'configured';
  const hash = createHash('sha256').update(provider.id);
  const add = value => hash.update(JSON.stringify(value ?? null));
  const read = path => { try { return JSON.parse(readFileSync(isAbsolute(path) ? path : join(homedir(), path), 'utf8')); } catch { return null; } };
  if (provider.id === 'acp-cursor') {
    const auth = read('.cursor/cli-config.json')?.authInfo;
    add(auth?.userId); add(auth?.authId); add(process.env.CURSOR_API_KEY);
  } else if (provider.id === 'acp-gemini') {
    add(read('.gemini/google_accounts.json')?.active);
    add(process.env.GEMINI_API_KEY); add(process.env.GOOGLE_API_KEY);
  } else {
    const root = provider.authRoot ?? process.env.GROK_HOME ?? join(homedir(), '.grok');
    const auth = read(join(root, 'auth.json'));
    const entries = Object.values(auth ?? {}).filter(value => value && typeof value === 'object');
    add(entries.map(value => [value.user_id ?? value.userId, value.oidc_issuer, value.api_origin, value.auth_mode]));
    add(process.env.XAI_API_KEY);
    add(process.env.GROK_API_KEY);
    add(read(join(root, 'config.json'))?.account);
  }
  return hash.digest('hex');
}
const directory = provider => join(process.env.XAGT_ACP_STATE_ROOT ?? join(homedir(), '.agent-gateway', 'acp-sessions'), provider.id, provider.scope ?? accountScope(provider));
const file = (provider, id) => join(directory(provider), `${id}.json`);
export function readSession(provider, id) {
  if (!sessionIdValid(id)) return null;
  try { return JSON.parse(readFileSync(file(provider, id), 'utf8')); } catch { return null; }
}
export function writeSession(provider, row) {
  if (!sessionIdValid(row.id)) throw new Error('Invalid ACP session identity');
  mkdirSync(directory(provider), { recursive: true, mode: 0o700 });
  const target = file(provider, row.id), temporary = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(row), { mode: 0o600 });
  renameSync(temporary, target);
}
export function knownSessions(provider) {
  try {
    return readdirSync(directory(provider)).filter(name => name.endsWith('.json'))
      .map(name => readSession(provider, name.slice(0, -5))).filter(Boolean);
  } catch { return []; }
}
export function replayCollector() {
  const rows = [];
  return { rows, update(params) {
    const update = params?.update;
    const role = update?.sessionUpdate === 'user_message_chunk' ? 'user'
      : update?.sessionUpdate === 'agent_message_chunk' ? 'assistant' : null;
    if (!role || update.content?.type !== 'text' || typeof update.content.text !== 'string') return;
    const last = rows.at(-1);
    const id = typeof update.messageId === 'string' ? update.messageId : undefined;
    if (last?.role === role && last.messageId === id) last.text += update.content.text;
    else rows.push({ role, text: update.content.text, ...(id ? { messageId: id } : {}) });
  } };
}
