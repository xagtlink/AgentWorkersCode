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
export async function readTurnReview(file, cwd, selected, engine = 'codex') {
  const { start, raw } = await tail(file);
  const turns = new Map();
  let current;
  const tools = new Map();
  for (const line of (start ? raw.slice(raw.indexOf('\n') + 1) : raw).split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (engine === 'claude') {
      // A user prompt starts a turn. Tool-result envelopes also have role user
      // but belong to the prompt that caused the tool call.
      const content = row.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      const results = blocks.filter(b => b?.type === 'tool_result');
      if (row.type === 'user' && !results.length && !row.isMeta && !row.isSidechain
          && (typeof content === 'string' || blocks.some(b => b?.type === 'text'))) {
        tools.clear();
        row = { type: 'turn_context', timestamp: row.timestamp, payload: { turn_id: row.uuid } };
      } else if (row.type === 'assistant' && current && !row.isSidechain) {
        for (const b of blocks) {
          if (b?.type === 'tool_use' && ['Edit','Write','MultiEdit'].includes(b.name)
              && typeof b.id === 'string' && typeof b.input?.file_path === 'string') tools.set(b.id, b.input.file_path);
        }
        continue;
      } else if (current && row.type === 'user' && !row.isSidechain && results.length === 1) {
        const result = results[0], name = tools.get(result.tool_use_id);
        tools.delete(result.tool_use_id);
        if (!name || result.is_error) continue;
        const receipt = row.toolUseResult;
        // A path or command in prose is never a diff. Only use the native
        // successful write receipt, paired by the tool invocation ID.
        const hunks = receipt?.structuredPatch;
        let change = {};
        if (receipt?.filePath && resolve(cwd, receipt.filePath) !== resolve(cwd, name)) continue;
        if (Array.isArray(hunks) && hunks.length && hunks.every(h =>
          [h.oldStart,h.oldLines,h.newStart,h.newLines].every(Number.isSafeInteger) && Array.isArray(h.lines)
          && h.lines.every(l => typeof l === 'string'))) {
          change = { type:'update', unified_diff:hunks.map(h =>
            '@@ -' + h.oldStart + ',' + h.oldLines + ' +' + h.newStart + ',' + h.newLines + ' @@\n' + h.lines.join('\n')).join('\n') };
        } else if (receipt?.type === 'create' && typeof receipt.content === 'string') change = { type:'add', content:receipt.content };
        row = { type:'event_msg', payload:{ turn_id:current, type:'patch_apply_end', success:true,
          call_id:result.tool_use_id, changes:{[name]:change} } };
      } else continue;
    }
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
    appendReviewChanges(turn, cwd, item);
  }
  const list = [...turns.values()].reverse();
  const turn = selected ? turns.get(selected) : list[0];
  return { turns: list.map(t => ({ id: t.id, at: t.at })), turnId: turn?.id ?? null,
    files: turn?.files ?? [], partial: !!turn?.partial, limitedHistory: start > 0 };
}

export function reviewPathLabel(cwd, name, displayPath) {
  return typeof name === 'string' && name.length > 0 && name.length <= 1024 && !name.includes('\0')
    ? displayPath(resolve(cwd, name)) : null;
}

// Workbench uses workspace-relative labels. A desktop session review can
// also display paths recorded for changes in its other workspaces.
export function appendReviewChanges(turn, cwd, item, displayPath = file => relativeFile(cwd, file)) {
  const eventId = item.id ?? item.call_id;
  if (eventId && turn.nativeIds.has(eventId)) return false;
  if (eventId) turn.nativeIds.add(eventId);
  const label = name => reviewPathLabel(cwd, name, displayPath);
  for (const [name, change] of Object.entries(item.changes ?? {})) {
    const path = label(name);
    if (!path || !change || typeof change !== 'object') { turn.partial = true; continue; }
    const movedTo = change.move_path ? label(change.move_path) : null;
    if (change.move_path && !movedTo) { turn.partial = true; continue; }
    const patch = patchFor(change);
    if (typeof patch !== 'string' || turn.files.length >= 24 || turn.length >= maxText) { turn.partial = true; continue; }
    const normalized = patch.replace(/\r\n/g,'\n').replace(/\n$/, '');
    // Account for names as well as text in the bounded response.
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
  return true;
}
