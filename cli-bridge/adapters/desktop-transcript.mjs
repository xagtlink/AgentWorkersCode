import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { appendReviewChanges, reviewPathLabel } from './turn-review.mjs';

export const desktopProjection = 'codex-desktop-timeline/1';
const maxRollout = 96 * 1024 * 1024;
const maxScan = 512 * 1024 * 1024;

// Keep row ordinals stable across appends and image re-reads. Split the
// snapshot on byte boundaries, decoding UTF-8 only after a complete line.
function* records(file, stamp) {
  const fd = openSync(file, 'r');
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (!actual.isFile() || actual.ino !== stamp.ino || actual.dev !== stamp.dev ||
        actual.size < stamp.size) throw new Error('DESKTOP_TIMELINE_CHANGED');
    let remaining = Number(stamp.size);
    let fragments = [], length = 0;
    while (remaining > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(remaining, 1024 * 1024));
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) throw new Error('DESKTOP_TIMELINE_CHANGED');
      remaining -= n;
      let start = 0;
      while (start < n) {
        const newline = chunk.subarray(0, n).indexOf(10, start);
        const end = newline < 0 ? n : newline;
        length += end - start;
        if (length > maxRollout) throw new Error('DESKTOP_TIMELINE_TOO_LARGE');
        const part = chunk.subarray(start, end);
        if (newline < 0) {
          fragments.push(part);
          break;
        }
        if (fragments.length) {
          fragments.push(part);
          yield Buffer.concat(fragments, length).toString('utf8');
          fragments = [];
        } else if (length) {
          yield part.toString('utf8');
        }
        length = 0;
        start = end + 1;
      }
    }
    if (length) yield Buffer.concat(fragments, length).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
const maxImage = 4 * 1024 * 1024;
const maxCachedImages = 8 * 1024 * 1024;
const imageChunkBytes = 96 * 1024;
const boundedID = /^[\w.-]{1,128}$/;
const cache = new Map();

const shellNames = new Set(['zsh', 'bash', 'sh', 'dash', 'fish', 'ksh']);
const executableName = value => value.split(/[/\\]/).at(-1);
const credentialPrefixes = [
  /\b(?:proxy-)?authorization[ \t]*:[ \t]*(?:bearer|basic)[ \t]+/,
  /\b(?:[A-Z0-9]+_)*(?:TOKEN|PASSWORD|PASSWD|PASSPHRASE|SECRET(?:_KEY)?|API_KEY|ACCESS_KEY|PRIVATE_KEY|DATABASE_URL|CONNECTION_STRING)\b["']?[ \t]*[:=][ \t]*/,
  /--(?:access-token|refresh-token|token|password|passwd|passphrase|secret|api-key|client-secret|authorization)(?:=|[ \t]+)/,
];
const credentialValue = /(?:"(?:\\.|[^"\r\n\\])*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s;|&"']+)/;
const inlineCredential = new RegExp('(' + credentialPrefixes.map(p => p.source).join('|') + ')' + credentialValue.source, 'gi');

function splitCommand(line) {
  const first = /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\w./-]+))(?=\s|$)/.exec(line);
  if (!first) return null;
  const name = executableName(first[1] ?? first[2] ?? first[3]);
  return { name, args: line.slice(first[0].length).trimStart() };
}

function visibleArguments(args) {
  // Command lines are public to this session reader. Mask credential values
  // before bounding the display, including values passed via headers or URLs.
  const clean = args.slice(0, 16_384)
    .replace(inlineCredential, '$1•••')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s\/@"']+:[^\s\/@"']+@/gi, '$1•••@');
  const chars = Array.from(clean);
  return (chars.length > 1600 || args.length > 16_384) ? chars.slice(0, 1600).join('') + '…' : clean;
}

function commandPresentation(source) {
  let command;
  if (typeof source === 'string') {
    command = splitCommand(source) ?? { args: source };
  } else if (Array.isArray(source) && source.length && source.every(v => typeof v === 'string')) {
    const [exec, ...argv] = source;
    const name = executableName(exec);
    if (shellNames.has(name) && argv.length === 2 && /^-[a-z]*c$/.test(argv[0])) {
      command = splitCommand(argv[1]) ?? { name, args: argv[1] };
    } else {
      command = { name, args: argv.map(arg => /^[\w@%+:=,./~-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(' ') };
    }
  } else {
    return {};
  }
  const name = command.name?.trim();
  const args = visibleArguments(command.args.trim());
  return { ...(name ? { commandName: name.slice(0, 96) } : {}), ...(args ? { commandArguments: args } : {}) };
}

function imageBytes(part) {
  if (part?.type !== 'input_image' || typeof part.image_url !== 'string'
      || part.image_url.length > Math.ceil(maxImage / 3) * 4 + 32) return null;
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.image_url);
  if (!match || match[2].length % 4 !== 0) return null;
  const bytes = Buffer.from(match[2], 'base64');
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.length <= maxImage && (match[1] === 'image/png' ? png : jpeg)
    ? { bytes, mediaType: match[1], digest: createHash('sha256').update(bytes).digest('hex') } : null;
}

function reviewSummary(review) {
  const names = new Set(review.files.map(file => file.movedTo ?? file.path));
  const repeated = new Set(review.files.flatMap(file => [file.path, file.movedTo].filter(Boolean))).size
    !== review.files.reduce((count, file) => count + (file.movedTo ? 2 : 1), 0);
  let added = 0, removed = 0;
  for (const { patch } of review.files) {
    let old = 0, next = 0;
    for (const line of patch.split('\n')) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) { old = Number(hunk[1] ?? 1); next = Number(hunk[2] ?? 1); }
      else if (line.startsWith('+') && next > 0) { added++; next--; }
      else if (line.startsWith('-') && old > 0) { removed++; old--; }
      else if (line.startsWith(' ') && old > 0 && next > 0) { old--; next--; }
    }
  }
  return { files: names.size, partial: review.partial,
    ...(!review.partial && !repeated ? { added, removed } : {}) };
}

function editPreview(changes, cwd, displayPath) {
  const paths = new Set();
  let partial = false;
  for (const [name, change] of Object.entries(changes)) {
    const path = reviewPathLabel(cwd, change?.move_path || name, displayPath);
    if (!path || Buffer.byteLength(path) > 1024 || !change || typeof change !== 'object') {
      partial = true;
      continue;
    }
    if (paths.has(path)) continue;
    if (paths.size === 12) {
      partial = true;
      break;
    }
    paths.add(path);
  }
  return { editPaths: [...paths], editPartial: partial || paths.size === 0 };
}

export function projectDesktopTranscript(raw, cwd, requestedImage) {
  // The selected session's native events already contain the patches. The
  // recorded path is a label, including for files in another workspace.
  const displayPath = file => {
    const path = relative(cwd, file);
    if (!path) return null;
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return file;
    return path.split(sep).join('/');
  };
  const rows = [], reviews = new Map(), images = new Map(), seen = new Set();
  const calls = new Map();
  let turn, turnStartedAt, turnCwd = cwd, cachedBytes = 0, turnFinished = false;
  function rememberImage(ref, data) {
    // Leave room for the requested image when rebuilding an evicted entry.
    const budget = requestedImage && requestedImage !== ref ? maxCachedImages - maxImage : maxCachedImages;
    if (cachedBytes + data.bytes.length <= budget) {
      images.set(ref, data);
      cachedBytes += data.bytes.length;
    } else {
      images.set(ref, null);
    }
  }
  let retained = 0;
  for (const line of typeof raw === 'string' ? raw.split('\n') : raw) {
    if (!line) continue;
    // Only the last record can disprove the recent-write hint. A new
    // turn, partial write or unrecognized event restores the fallback.
    turnFinished = false;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
    if (!p) continue;
    // Bound the retained projection even when the source is mostly text.
    if (row.type === 'event_msg' || (row.type === 'response_item' && p.type === 'message')) {
      if (row.type === 'event_msg' && (p.type === 'patch_apply_end' || p.item?.type === 'FileChange')) {
        retained += Buffer.byteLength(line);
      }
      if (rows.length >= 250000 || retained > maxRollout) throw new Error('DESKTOP_TIMELINE_TOO_LARGE');
    }
    if ((row.type === 'turn_context' || row.type === 'event_msg' && p.type === 'task_started')
        && typeof p.turn_id === 'string' && boundedID.test(p.turn_id) && p.turn_id !== turn) {
      turn = p.turn_id;
      turnStartedAt = typeof row.timestamp === 'string' ? row.timestamp : undefined;
      turnCwd = cwd;
      calls.clear();
    }
    if (row.type === 'turn_context' && p.turn_id === turn && typeof p.cwd === 'string' && isAbsolute(p.cwd)) turnCwd = p.cwd;
    if (row.type === 'response_item' && p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
      const content = Array.isArray(p.content) ? p.content : [];
      // Codex wraps native pictures in two input_text parts. Keep the original
      // content indices for image references, but omit the transport markup.
      const parts = [];
      for (let i = 0; i < content.length; i++) {
        const c = content[i];
        if (p.role === 'user' && c?.type === 'input_text' &&
            /^<image name=\[Image #\d+\] path="[^"\r\n]+">$/.test(c.text) &&
            content[i + 1]?.type === 'input_image' && content[i + 2]?.type === 'input_text' &&
            content[i + 2].text === '</image>') {
          i += 2;
          continue;
        }
        if (typeof c?.text === 'string') parts.push(c.text);
      }
      const text = parts.join('\n');
      const clean = text.trim();
      if (clean.startsWith('<') || (p.role === 'user' && clean.startsWith('# AGENTS.md'))) continue;
      const userImages = [];
      if (p.role === 'user') {
        for (const [index, part] of content.entries()) {
          if (userImages.length >= 8) break;
          const data = imageBytes(part);
          if (!data) continue;
          const ref = createHash('sha256').update(JSON.stringify(['user-input', rows.length, index, data.digest])).digest('hex');
          rememberImage(ref, data);
          userImages.push(ref);
        }
      }
      if (clean || userImages.length) {
        if (turn && p.role === 'user' && typeof row.timestamp === 'string') turnStartedAt = row.timestamp;
        retained += Buffer.byteLength(text);
        if (retained > maxRollout) throw new Error('DESKTOP_TIMELINE_TOO_LARGE');
        rows.push({ role: p.role, text,
          ...(userImages.length ? { userImages } : {}),
          ...(p.role === 'assistant' && turnStartedAt ? { turnStartedAt } : {}),
          ...(typeof row.timestamp === 'string' ? { occurredAt: row.timestamp } : {}),
          ...(p.phase === 'final_answer' ? { final: true } : {}) });
      }
    } else if (row.type === 'response_item' && ['function_call','custom_tool_call'].includes(p.type)
        && typeof p.call_id === 'string' && boundedID.test(p.call_id)) {
      if (calls.size >= 64) calls.clear();
      calls.set(p.call_id, []);
    } else if (row.type === 'response_item' && ['function_call_output','custom_tool_call_output'].includes(p.type)) {
      const pending = calls.get(p.call_id);
      calls.delete(p.call_id);
      // ImageView events have neither pixels nor call IDs. Bind a single
      // unambiguous call's batch in returned-image order. Paths are never read.
      if (!pending?.length || !Array.isArray(p.output)) continue;
      const parts = p.output.filter(part => part?.type === 'input_image');
      if (parts.length !== pending.length) continue;
      for (const [index, part] of parts.entries()) {
        const data = imageBytes(part);
        if (!data) continue;
        const { ref, imageRow } = pending[index];
        imageRow.imageRef = ref;
        rememberImage(ref, data);
      }
    } else if (row.type === 'event_msg') {
      const item = p.type === 'item_completed' ? p.item : null;
      const nativeID = typeof item?.id === 'string' && boundedID.test(item.id) ? item.id : null;
      if (item?.type === 'CommandExecution' || item?.type === 'ImageView') {
        const key = nativeID && JSON.stringify([p.turn_id ?? turn, item.type, nativeID]);
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
      }
      if (item?.type === 'CommandExecution') {
        const exitCode = Number.isSafeInteger(item.exit_code) ? item.exit_code : undefined;
        const types = new Set((Array.isArray(item.parsed_cmd) ? item.parsed_cmd : []).map(c => c?.type));
        const action = types.size === 1 && ['search','read','list_files'].includes([...types][0]) ? [...types][0] : 'command';
        const status = item.status === 'failed' || exitCode !== undefined && exitCode !== 0 ? 'failed'
          : ['declined','cancelled','canceled'].includes(item.status) ? 'cancelled'
          : item.status === 'completed' || exitCode === 0 ? 'completed' : 'unknown';
        rows.push({ role: 'tool', kind: 'command', text: '', action, status, exitCode,
          ...commandPresentation(item.command) });
      } else if (item?.type === 'ImageView') {
        const ref = createHash('sha256').update(JSON.stringify([p.turn_id ?? turn, nativeID, rows.length])).digest('hex');
        const imageRow = { role: 'tool', kind: 'image_view', text: '', turnId: p.turn_id ?? turn };
        rows.push(imageRow);
        if (calls.size === 1) calls.values().next().value.push({ ref, imageRow });
      } else if (item?.type === 'FileChange' && ['completed','succeeded'].includes(item.status)
          || p.type === 'patch_apply_end' && p.success === true) {
        const id = p.turn_id ?? turn;
        if (typeof id !== 'string' || !boundedID.test(id)) continue;
        if (!reviews.has(id)) reviews.set(id, { files: [], length: 0, partial: false, nativeIds: new Set() });
        const review = reviews.get(id);
        if (review.sealed) continue;
        const change = item ?? p;
        const hasChanges = change.changes && typeof change.changes === 'object' && !Array.isArray(change.changes);
        if (!hasChanges) review.partial = true;
        const executionCwd = id === turn ? turnCwd : cwd;
        if (appendReviewChanges(review, executionCwd, change, displayPath)) {
          const preview = editPreview(hasChanges ? change.changes : {}, executionCwd, displayPath);
          rows.push({ role: 'tool', kind: 'edit', text: '', turnId: id, ...preview });
        }
      } else if (['task_complete','turn_complete','turn_aborted'].includes(p.type)) {
        const id = p.turn_id ?? turn;
        const review = reviews.get(id);
        if (review && !review.sealed) {
          review.sealed = true;
          rows.push({ role: 'tool', kind: 'change_summary', text: '', turnId: id, review: reviewSummary(review) });
        }
        turnFinished = !!turn && p.turn_id === turn;
        if (id === turn) calls.clear();
      }
    }
  }
  return { rows, reviews, images, turnFinished };
}

export function readDesktopTranscript(file, cwd, requestedImage) {
  const stamp = statSync(file, { bigint: true });
  const compressed = file.endsWith('.zst');
  if (stamp.size > BigInt(compressed ? maxRollout : maxScan)) throw new Error('DESKTOP_TIMELINE_TOO_LARGE');
  const key = JSON.stringify([file, cwd]);
  const fingerprint = [stamp.ino, stamp.size, stamp.mtimeNs, stamp.ctimeNs].join(':');
  const existing = cache.get(key);
  if (existing?.fingerprint === fingerprint && existing.value.images.get(requestedImage) !== null) return existing.value;
  let source;
  if (compressed) {
    const raw = readFileSync(file);
    if (raw.length > maxRollout) throw new Error('DESKTOP_TIMELINE_TOO_LARGE');
    source = zstdDecompressSync(raw, { maxOutputLength: maxRollout }).toString('utf8');
  } else {
    source = records(file, stamp);
  }
  const value = projectDesktopTranscript(source, cwd, requestedImage);
  cache.delete(key);
  cache.set(key, { fingerprint, value });
  if (cache.size > 4) cache.delete(cache.keys().next().value);
  return value;
}

export function desktopReview(value, id) {
  const review = value.reviews.get(id);
  if (!review?.sealed) return null;
  return { turnId: id, ...reviewSummary(review), changes: review.files };
}

export function desktopImage(value, ref, index) {
  const image = value.images.get(ref);
  const start = index * imageChunkBytes;
  if (!image || start >= image.bytes.length) return null;
  const slice = image.bytes.subarray(start, start + imageChunkBytes);
  return { ref, index, bytes: image.bytes.length, mediaType: image.mediaType, sha256: image.digest,
    data: slice.toString('base64'), hasMore: start + slice.length < image.bytes.length };
}
