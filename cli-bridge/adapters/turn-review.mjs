import { open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { relative, resolve, isAbsolute, sep } from 'node:path';

const scanBytes = 4 * 1024 * 1024;
const maxText = 12000;
function relativeFile(cwd, name) {
  if (typeof name !== 'string' || !name || name.length > 1024) return null;
  const path = relative(cwd, resolve(cwd, name));
  return path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path) ? path.split(sep).join('/') : null;
}

function patchFor(change) {
  if (change.type === 'update') return change.unified_diff;
  if (typeof change.content !== 'string' || !['add','delete'].includes(change.type)) return null;
  const lines = change.content.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const add = change.type === 'add';
  return (add ? '@@ -0,0 +1,' + lines.length : '@@ -1,' + lines.length + ' +0,0') + ' @@\n'
    + lines.map(line => (add ? '+' : '-') + line).join('\n');
}

async function tail(file) {
  if (file.endsWith('.zst')) {
    const ring = Buffer.alloc(scanBytes);
    let count = 0;
    await pipeline(createReadStream(file), createZstdDecompress(), async source => {
      for await (const chunk of source) {
        if (count + chunk.length > 64 * 1024 * 1024) throw new Error('REVIEW_TOO_LARGE');
        const offset = count % scanBytes;
        const n = chunk.copy(ring, offset);
        if (n < chunk.length) chunk.copy(ring, 0, n);
        count += chunk.length;
      }
    });
    const offset = count % scanBytes;
    const raw = count <= scanBytes ? ring.subarray(0, count) : Buffer.concat([ring.subarray(offset),ring.subarray(0,offset)]);
    return { start: Math.max(0, count - scanBytes), raw: raw.toString('utf8') };
  }
  const handle = await open(file, 'r');
  let start, raw;
  try {
    const { size } = await handle.stat();
    start = Math.max(0, size - scanBytes);
    const buf = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf,offset,buf.length-offset,start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    raw = buf.toString('utf8',0,offset);
  } finally { await handle.close(); }
  return { start, raw };
}

// Consume completed native file events only. A shell write has no attributed patch.
export async function readTurnReview(file, cwd, selected) {
  const { start, raw } = await tail(file);
  const turns = new Map();
  let current;
  for (const line of (start ? raw.slice(raw.indexOf('\n') + 1) : raw).split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type !== 'event_msg' && row.type !== 'turn_context') continue;
    const p = row.payload;
    const id = p?.turn_id ?? (p?.type === 'patch_apply_end' ? current : undefined);
    if (typeof id !== 'string' || !/^[\w.-]{1,128}$/.test(id)) continue;
    current = id;
    if (!turns.has(id)) {
      if (turns.size === 8) turns.delete(turns.keys().next().value);
      turns.set(id, { id, at: row.timestamp ?? '', files: [], length: 0, partial: !!start && !turns.size,
        nativeIds: new Set() });
    }
    const turn = turns.get(id);
    const item = p.type === 'item_completed' && p.item?.type === 'FileChange' ? p.item
      : p.type === 'patch_apply_end' && p.success === true ? p : null;
    if (!item || (item !== p && !['completed','succeeded'].includes(item.status))) continue;
    const eventId = item.id ?? item.call_id;
    if (eventId && turn.nativeIds.has(eventId)) continue;
    if (eventId) turn.nativeIds.add(eventId);
    for (const [name, change] of Object.entries(item.changes ?? {})) {
      const path = relativeFile(cwd, name);
      if (!path || !change || typeof change !== 'object') { turn.partial = true; continue; }
      const movedTo = relativeFile(cwd, change.move_path);
      if (change.move_path && !movedTo) { turn.partial = true; continue; }
      const patch = patchFor(change);
      if (typeof patch !== 'string' || turn.files.length >= 24 || turn.length >= maxText) { turn.partial = true; continue; }
      const normalized = patch.replace(/\r\n/g,'\n').replace(/\n$/, '');
      // Account for names as well as text. The Windows pipe UTF-8 frame
      // may encode each Unicode character as a six-byte JSON escape.
      const remaining = Math.max(0, maxText - turn.length - path.length - (movedTo?.length ?? 0));
      if (!remaining) { turn.partial = true; continue; }
      let text = normalized.slice(0,remaining);
      if (text.length < normalized.length) {
        turn.partial = true;
        text = text.slice(0,Math.max(0,text.lastIndexOf('\n')));
      }
      turn.length += path.length + (movedTo?.length ?? 0) + Math.min(normalized.length,remaining);
      turn.files.push({ path, kind: change.type, patch: text, movedTo: movedTo ?? undefined });
    }
  }
  const list = [...turns.values()].reverse();
  const turn = selected ? turns.get(selected) : list[0];
  return { turns: list.map(t => ({ id: t.id, at: t.at })), turnId: turn?.id ?? null,
    files: turn?.files ?? [], partial: !!turn?.partial, limitedHistory: start > 0 };
}
