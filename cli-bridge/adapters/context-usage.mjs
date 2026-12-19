import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const tailBytes = 4 * 1024 * 1024;

// Only the last model exchange estimates current occupancy. Cumulative billing
// totals and model picker sizes are not measurements of this session.
export function latestContext(data, engine, partialHead = false) {
  const codex = engine === 'codex' || engine === 'codex-desktop';
  if (!codex && engine !== 'claude' && engine !== 'claude-desktop') return;
  const lines = data.split('\n');
  for (let i = lines.length - 1; i >= (partialHead ? 1 : 0); i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if (!row || row.isSidechain) continue;
    if (codex) {
      if (row.type === 'compacted' || (row.type === 'event_msg' &&
          ['context_compacted', 'thread_rolled_back'].includes(row.payload?.type))) return;
      if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') continue;
      const info = row.payload.info;
      if (!info) continue; // rate-limit-only update
      const used = info.last_token_usage?.total_tokens;
      const limit = info.model_context_window;
      if (!count(used) || used === 0) return;
      return { usedTokens: used, ...(count(limit) && limit > 0 ? { windowTokens: limit } : {}) };
    }
    if (row.type === 'system' && row.subtype === 'compact_boundary') {
      const used = row.compactMetadata?.postTokens;
      return count(used) && used > 0 ? { usedTokens: used } : undefined;
    }
    if (row.type !== 'assistant') continue;
    const usage = row.message?.usage;
    if (!usage) return;
    const parts = [usage.input_tokens, usage.cache_read_input_tokens ?? 0,
      usage.cache_creation_input_tokens ?? 0, usage.output_tokens];
    if (!parts.every(count)) return;
    const used = parts.reduce((a, b) => a + b, 0);
    if (count(used) && used > 0) return { usedTokens: used };
    return;
  }
}

export function sessionContext(file, engine, decode) {
  if (!file) return;
  try {
    if (file.endsWith('.zst')) return latestContext(decode(file), engine);
    const fd = openSync(file, 'r');
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - tailBytes);
      const buf = Buffer.allocUnsafe(size - start);
      const n = readSync(fd, buf, 0, buf.length, start);
      if (n === buf.length) return latestContext(buf.toString('utf8'), engine, start > 0);
    } finally { closeSync(fd); }
  } catch { /* No measurement available. Never infer zero from missing data. */ }
}
