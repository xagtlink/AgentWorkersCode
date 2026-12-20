import { readFileSync, statSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const limit = 96 * 1024 * 1024;
const states = new Map([
  ['task_started','RUNNING'], ['turn_started','RUNNING'],
  ['task_complete','TURN_COMPLETED'], ['turn_complete','TURN_COMPLETED'],
  ['turn_aborted','INTERRUPTED'], ['task_failed','FAILED'], ['turn_failed','FAILED'],
  ['turn_waiting_for_input','WAITING_INPUT'], ['turn_waiting_for_approval','WAITING_APPROVAL'],
  ['turn_resumed','RUNNING'],
]);

// A rollout is evidence of a turn, never proof of successful task delivery.
export function turnStatus(file, sessionId, now = Date.now()) {
  if (!file) return;
  try {
    const before = statSync(file);
    if (!before.isFile() || before.size > limit) return;
    const raw = readFileSync(file);
    const bytes = file.endsWith('.zst') ? zstdDecompressSync(raw,{maxOutputLength:limit}) : raw;
    if (bytes.length > limit || bytes.at(-1) !== 10) return;
    let turn, state, eventAt, latest, matched = false;
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line);
      const p = row.payload;
      if (row.type === 'session_meta') {
        if (p.id !== sessionId) return;
        matched = true;
      }
      if (row.type !== 'event_msg' || !p) continue;
      const time = Date.parse(row.timestamp);
      if (!Number.isFinite(time) || time > now + 30000) return;
      if (p.type === 'task_started' || p.type === 'turn_started') {
        turn = p.turn_id;
        if (typeof turn !== 'string' || !turn) return;
      }
      if (!turn || (p.turn_id && p.turn_id !== turn)) continue;
      latest = time;
      if (states.has(p.type)) {
        if (p.turn_id !== turn || time < eventAt) return;
        state = states.get(p.type);
        eventAt = time;
      }
    }
    const after = statSync(file);
    if (!matched || !state || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return;
    if (['RUNNING','WAITING_INPUT','WAITING_APPROVAL'].includes(state) && now - latest > 300000) return;
    return {state, eventAt:new Date(eventAt).toISOString()};
  } catch { return undefined; }
}
