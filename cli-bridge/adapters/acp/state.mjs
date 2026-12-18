import { readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sessionIdValid } from './client.mjs';

export const configuration = () => join(homedir(), '.agent-gateway', 'acp-providers.json');
const directory = provider => join(process.env.XAGT_ACP_STATE_ROOT ?? join(homedir(), '.agent-gateway', 'acp-sessions'), provider.id);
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
