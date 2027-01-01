import { createHash } from 'node:crypto';
import { realpathSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, join, isAbsolute, relative, sep } from 'node:path';
import { archive, maxBytes, tooLarge } from './handoff-zip.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const chunkSize = 128 << 10;
const snapshots = new Map();

export function handoffQuery(query, fail) {
  const keys = [...query.keys()];
  if (!keys.some(k => k.startsWith('handoff'))) return;
  const format = query.get('handoffFormat');
  const count = query.get('handoffCount') === 'all' ? 'all' : Number(query.get('handoffCount'));
  const files = query.get('handoffFiles');
  const ref = query.get('handoffRef');
  const index = query.get('handoffIndex');
  if (!query.has('engine') || new Set(keys).size !== keys.length ||
      keys.some(k => !['engine','projectId','hostSession','handoffCount','handoffFiles','handoffFormat','handoffRef','handoffIndex'].includes(k)) ||
      (format !== null && !['md','local'].includes(format)) ||
      (format === 'local' && files !== '1') ||
      (!(format && count === 'all') && !/^(10|20|50)$/.test(query.get('handoffCount'))) || !/^[01]$/.test(files) ||
      ((ref !== null || index !== null) && ((!format && files !== '1') || !/^[a-f0-9]{64}$/.test(ref) ||
        !/^[1-9]\d{0,2}$/.test(index) || Number(index) >= maxBytes / chunkSize))) fail('INVALID_REQUEST', 400);
  return { count, files: files === '1', ref, index: Number(index), ...(format ? { format } : {}) };
}

function embedded(part) {
  const url = part.image_url ?? part.url;
  const source = part.source ?? part.inlineData;
  const mime = source?.media_type ?? source?.mimeType ?? url?.split?.(';', 1)[0].slice(5);
  const data = source?.data ?? (typeof url === 'string' && url.startsWith('data:') ? url.split(';base64,')[1] : null);
  const ext = { 'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/gif':'gif',
    'application/pdf':'pdf', 'text/plain':'txt' }[mime] ?? 'bin';
  return { name: part.title || part.filename || 'session.' + ext, mime, data, copy: true };
}

// Use the user/assistant content blocks once. Tool output, injected context,
// private reasoning and the event mirror of a message are never conversation rows.
export function logRows(data, files, json = false) {
  if (json) {
    const messages = JSON.parse(data)?.messages;
    return (Array.isArray(messages) ? messages : []).flatMap(m => {
      if (!['user','gemini'].includes(m?.type)) return [];
      const blocks = Array.isArray(m.content) ? m.content : [{ text: m.content }];
      const images = m.type === 'user' ? blocks.filter(b => b?.inlineData) : [];
      const text = blocks.filter(b => typeof b?.text === 'string').map(b => b.text).join('\n');
      return text.trim() || images.length ? [{ role: m.type === 'user' ? 'user' : 'assistant',
        text, hasFiles: !!images.length, parts: files ? images.map(embedded) : [] }] : [];
    });
  }
  const rows = [], created = new Map();
  let turn;
  for (const line of data.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
    if (p?.turn_id) turn = p.turn_id;
    if (row?.isSidechain || row?.isMeta) continue;
    const attachment = row?.attachment;
    if (files && attachment?.type === 'file') {
      const file = attachment.content?.file;
      const user = rows.findLast(r => r.role === 'user');
      if (user && file && typeof file.content === 'string') {
        user.parts.push({ name: basename(attachment.filename || file.filePath || 'excerpt.txt'),
          original: file.filePath, snapshot: file.content, copy: true, partial: file.startLine !== 1 || file.numLines !== file.totalLines });
      }
    }
    const result = row?.toolUseResult;
    if (files && result?.type === 'create' && typeof result.filePath === 'string' && typeof result.content === 'string') {
      created.set(result.filePath, result.content);
    }
    if (p?.type === 'function_call' || p?.type === 'custom_tool_call') {
      rows.push({ kind: 'tool_use', tool: p.name, turn });
    } else if (p?.type === 'image_generation_call') {
      rows.push({ role: 'assistant', text: '', turn, hasFiles: true, parts: files ? [{ name: 'generated.png',
        mime: 'image/png', data: p.result, generated: true }] : [] });
    } else if (files && p?.type === 'function_call_output' && Array.isArray(p.output)) {
      // Only match a tool image to a generated delivery by digest below.
      for (const part of p.output) if (part?.type === 'input_image') {
        rows.push({ kind: 'candidate', part: embedded(part), turn });
      }
    }
    const message = p?.type === 'message' ? p : row?.message;
    const role = p?.type === 'message' ? p.role : row?.type;
    if (!['user','assistant'].includes(role)) continue;
    const blocks = Array.isArray(message?.content) ? message.content : [{ text: message?.content }];
    if (role === 'user' && blocks.some(b => b?.type === 'tool_result')) continue;
    const parts = role === 'user' ? blocks.filter(b => ['image','input_image','document','input_file'].includes(b?.type)) : [];
    const text = blocks.filter(b => typeof b?.text === 'string' && (!b.type || ['text','input_text','output_text'].includes(b.type)))
      .map(b => b.text).filter(t => !/^<\/?image(?: [^\n]*)?>$/.test(t)).join('\n').trim();
    if (role === 'user' && (text.startsWith('# AGENTS.md') || /^<(environment_context|app-context|permissions instructions|turn_aborted|system-reminder)>/.test(text))) continue;
    if (text || parts.length) rows.push({ role, text, turn, occurredAt: row.timestamp,
      parts: files ? parts.map(embedded) : [], hasFiles: !!parts.length });
    if (files && role === 'assistant' && text) {
      for (const match of text.matchAll(/\]\(([^)\n]+)\)/g)) {
        if (created.has(match[1])) rows.at(-1).parts.push({ name: basename(match[1]),
          original: match[1], snapshot: created.get(match[1]), copy: true });
      }
    }
    for (const b of blocks) if (b?.type === 'tool_use') rows.push({ kind: 'tool_use', tool: b.name, turn });
  }
  return rows;
}

function bytesOf(part) {
  if (typeof part.snapshot === 'string') return Buffer.from(part.snapshot);
  if (part.data && typeof part.data === 'string') {
    if (part.data.length > Math.ceil(maxBytes / 3) * 4) tooLarge();
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(part.data)) return Buffer.from(part.data, 'base64');
    return;
  }
  if (!part.path || !part.sha256) return;
  if (part.size > maxBytes) tooLarge();
  try {
    const stat = lstatSync(part.path);
    if (stat.isFile() && stat.size === part.size) {
      const bytes = readFileSync(part.path);
      if (hash(bytes) === part.sha256) return bytes;
    }
  } catch { /* describe unavailable originals in the transcript */ }
}

function matchGenerated(rows, dir) {
  if (!dir || !rows.some(r => r.kind === 'candidate')) return;
  const originals = new Set();
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const name of readdirSync(dir)) {
      if (!/^exec-[a-f0-9-]{8,}\.(png|jpe?g|webp)$/i.test(name)) continue;
      const file = join(dir, name), stat = lstatSync(file);
      if (stat.isFile() && stat.size <= maxBytes) originals.add(hash(readFileSync(file)));
    }
  } catch { return; }
  for (const row of rows) {
    if (row.kind !== 'candidate' || !row.part.data || row.part.data.length > maxBytes * 1.34) continue;
    const bytes = bytesOf(row.part);
    if (bytes && originals.delete(hash(bytes))) {
      Object.assign(row, { role: 'assistant', kind: undefined, text: '', parts: [row.part] });
    }
  }
}

function bindFiles(rows, { tasks, uploads, deliveries, artifactRoot }) {
  const users = rows.filter(r => r.role === 'user');
  const answers = rows.filter(r => r.role === 'assistant' && !r.kind);
  for (const t of tasks) {
    for (const binding of t.materialTurns ?? []) {
      const message = t.publicMessages.find(m => m.role === 'user' && m.sourceRequestKey === binding.key);
      if (!message) continue;
      const items = binding.refs.map(ref => {
        const u = uploads[ref.key];
        return u?.state === 'SEALED' && u.sha256 === ref.sha256 ? { ...ref, path: u.path } : ref;
      });
      const row = users.find(r => !r.bound && items.some(u => u.path && r.text.includes(u.path))) ??
        users.find(r => !r.bound && message.text && cleanText(r.text) === message.text.trim());
      if (!row) continue;
      row.bound = true;
      row.parts = [...items, ...(row.parts ?? [])];
    }
    for (const a of t.artifactManifest?.items ?? []) {
      if (!a.sha256 || !a.path) continue;
      const row = answers.findLast(r => r.text.includes(a.path) && /\]\([^)]+\)/.test(r.text));
      if (row && [...row.text.matchAll(/\]\(([^)\n]+)\)/g)].some(m => m[1] === a.path ||
          m[1] === join(t.pinnedCwd || t.cwd || '', a.path))) {
        (row.parts ??= []).push({ name: basename(a.path), path: join(artifactRoot, t.taskId, a.artifactId),
          sha256: a.sha256, size: a.size });
      }
    }
  }
  for (const f of deliveries) {
    const row = answers.findLast(r => r.turn && (f.nativeTurnId === r.turn || f.nativeTurnIds?.includes(r.turn))) ??
      answers.findLast(r => r.text.includes(f.id) || r.text.includes(f.name)) ??
      rows.findLast(r => r.occurredAt && Date.parse(r.occurredAt) <= f.stagedAtMs && !r.kind) ??
      answers.at(-1) ?? users.at(-1);
    if (row) (row.parts ??= []).push({ name: f.name, mime: f.mime, path: f.staged,
      sha256: f.sha256, size: f.size, generated: true });
  }
}

function cleanName(name) {
  const safe = String(name || 'file').normalize('NFC').replace(/[^\p{L}\p{N}_.-]+/gu, '_').replace(/\.{2,}/g, '_');
  return [...safe].slice(-64).join('').replace(/\.+$/, '') || 'file';
}

function cleanText(text) {
  return String(text ?? '')
    .replace(/The user attached \d+ file\(s\) to this message, staged locally [^\n]*\n(?:- [^\n]*\n)+\n?/g, '')
    .replace(/\n\n\[Phone tools\] To ask the user anything [^\n]*when the card fits\.$/, '').trim();
}

// Only use a complete, unchanged source snapshot within this workspace.
// Private uploads and embedded data stay in the locally staged package.
function originalLink(part, bytes, cwd) {
  if (!cwd || !part.original || part.partial || typeof part.original !== 'string' ||
      !isAbsolute(part.original) || bytes.length > maxBytes) return;
  try {
    const path = realpathSync(part.original);
    const child = relative(realpathSync(cwd), path);
    if (!child || isAbsolute(child) || child.split(sep).some(s => !s || s.startsWith('.'))) return;
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size === bytes.length && readFileSync(path).equals(bytes)) {
      return pathToFileURL(path).href.replaceAll('(', '%28').replaceAll(')', '%29');
    }
  } catch { /* fall back to the evidenced content */ }
}

function prepare(rows, request, context, fail) {
  if (request.files) {
    matchGenerated(rows, context.generatedDir);
    bindFiles(rows, context);
  }
  const messages = [];
  for (const r of rows) {
    if (r.kind === 'tool_use' && messages.length && request.files) {
      (messages.at(-1).tools ??= new Set()).add(cleanName(r.tool ?? 'tool'));
    }
    if (!['user','assistant'].includes(r.role) || r.kind && !['message','live'].includes(r.kind)) continue;
    const text = r.role === 'user' ? cleanText(r.text) : String(r.text ?? '').trim();
    if (text || r.hasFiles || r.parts?.length || r.text?.includes('The user attached ')) {
      messages.push({ ...r, text: text || (r.role === 'user' ? '[附件]' : '[生成文件]'),
        missing: text !== r.text && !r.parts?.length && r.text?.includes('The user attached ') });
    }
  }
  const selected = request.count === 'all' ? messages : messages.slice(-request.count);
  const earlierCount = messages.length - selected.length;
  if (!selected.length) fail('SOURCE_READ_INTERRUPTED', 409);
  // Legacy clients consume an inline preview. New exports never expose a
  // second copy of the history in the control message.
  let preview = 'conversation.md';
  if (!request.format) {
    const body = Buffer.from(selected.map(r => r.role + ': ' + r.text).join('\n'));
    preview = (body.length > 16000 ? '…\n' : '') + body.subarray(-16000).toString('utf8').replace(/^\uFFFD/, '');
    if (!request.files) return { preview };
  }
  const files = [], known = new Map();
  let total = 0, missing = 0;
  const markdown = ['# ' + context.engine + ' · ' + context.sessionId];
  if (request.format) markdown.unshift('<!-- xagt-handoff:2 -->');
  const references = earlierCount && request.files ? selected.map(r => r.text).join('\n') : '';
  for (const [ordinal, r] of messages.entries()) {
    const earlier = ordinal < earlierCount;
    const parts = !request.files ? [] : (r.parts ?? []).filter(p => !earlier || p.name && !p.copy && references.includes(p.name));
    if (earlier && !parts.length) continue;
    const date = Date.parse(r.occurredAt);
    markdown.push('## ' + r.role + (Number.isFinite(date) ? ' · ' + new Date(date).toISOString() : '') +
      (earlier ? ' · 先前引用的材料' : ''));
    if (!earlier) markdown.push(r.text);
    if (r.tools?.size && !earlier) markdown.push('操作 · ' + [...r.tools].join(', '));
    if (request.files && r.missing) { markdown.push('附件原件不可用'); missing++; }
    const linked = new Set();
    for (const p of parts) {
      const name = cleanName(p.name), bytes = bytesOf(p);
      if (!bytes) { markdown.push('原件不可用 · ' + name); missing++; continue; }
      const digest = hash(bytes);
      if (linked.has(digest)) continue;
      linked.add(digest);
      const image = String(p.mime).startsWith('image/');
      const local = request.format === 'local' && originalLink(p, bytes, context.cwd);
      if (local) {
        markdown.push((image ? '!' : '') + '[' + name + '](' + local + ')');
        continue;
      }
      const dir = r.role === 'assistant' || p.generated ? 'outputs' : image ? 'images' : 'attachments';
      const key = dir + '/' + digest;
      if (!known.has(key)) {
        total += bytes.length;
        if (total > maxBytes || files.length >= 511) tooLarge();
        const path = dir + '/' + (files.length + 1) + '-' + name;
        known.set(key, path);
        files.push([path, bytes]);
      }
      markdown.push((image ? '!' : '') + '[' + name + '](' + known.get(key) + ')' + (p.partial ? '（仅保留会话片段）' : p.copy ? '（会话副本）' : ''));
    }
  }
  const bytes = archive([['conversation.md', Buffer.from(markdown.join('\n\n') + '\n')], ...files]);
  return { preview, bytes, sha256: hash(bytes), missing };
}

// One immutable snapshot per transfer. A live transcript may grow between reads.
// Only the original session scope can retrieve a chunk, after normal history auth.
export async function handoffPage(request, envelope, load, fail) {
  const { count, files, ref, index } = request;
  const scope = JSON.stringify([envelope.engine, envelope.sessionId, envelope.projectId, count, files, request.format]);
  let snapshot;
  if (ref) {
    snapshot = snapshots.get(scope + ref);
    if (!snapshot || index * chunkSize >= snapshot.bytes.length) fail('SOURCE_READ_INTERRUPTED', 409);
  } else {
    const context = await load();
    snapshot = prepare(context.rows, request, { ...context, ...envelope }, fail);
  }
  const { preview, bytes, sha256, missing } = snapshot;
  if (!files && !request.format) return { preview };
  if (bytes.length > chunkSize) {
    const key = scope + sha256;
    clearTimeout(snapshots.get(key)?.timer);
    snapshots.delete(key);
    if (snapshots.size >= 4) {
      const oldest = snapshots.keys().next().value;
      clearTimeout(snapshots.get(oldest).timer);
      snapshots.delete(oldest);
    }
    snapshots.set(key, snapshot);
    snapshot.timer = setTimeout(() => snapshots.delete(key), 120000);
    snapshot.timer.unref();
  }
  return { ...(request.format ? { format: request.format } : {}), ...(index === 0 ? { preview, missing } : {}), sizeBytes: bytes.length, sha256, index,
    dataBase64: bytes.subarray(index * chunkSize, (index + 1) * chunkSize).toString('base64') };
}

// Use the same evidence as export. Never infer an attachment from a path in prose.
// An ordinary transcript can fold tools or drop image-only messages. Only attach
// a message ordinal when the corresponding visible message is unambiguous.
export function materialRequest(query, fail) {
  const keys = [...query.keys()];
  if (!keys.some(k => k.startsWith('material'))) return;
  const sha256 = query.get('materialSha256');
  const index = query.get('materialIndex');
  if (!query.has('engine') || query.get('linkQuery') !== '1' || new Set(keys).size !== keys.length ||
      keys.some(k => !['engine','linkQuery','materialOffset','materialSha256','materialIndex'].includes(k)) ||
      !/^[0-9]{1,7}$/.test(query.get('materialOffset')) ||
      ((sha256 !== null || index !== null) && (!/^[a-f0-9]{64}$/.test(sha256) ||
        !/^[0-9]{1,3}$/.test(index) || Number(index) >= maxBytes / chunkSize))) fail('INVALID_REQUEST', 400);
  return { offset: Number(query.get('materialOffset')), chunk: sha256 ? { sha256, index: Number(index) } : undefined };
}

export function queryMaterials(context, visible, offset, chunk, fail) {
  const { rows } = context;
  matchGenerated(rows, context.generatedDir);
  bindFiles(rows, context);
  const indices = new Map();
  const identity = m => [m.role, String(m.text ?? '').trim()].join(':');
  visible.forEach((row, i) => {
    const key = identity(row);
    indices.set(key, indices.has(key) ? null : 'v' + (i + 1));
  });
  const items = [];
  let index = 0;
  for (const row of rows) {
    for (const part of row.parts ?? []) {
      if (index++ < offset) continue;
      if (items.length === 50) return { items, next: offset + items.length };
      const messageRef = indices.get(identity(row));
      const name = cleanName(basename(String(part.name || 'file'))).slice(0, 256);
      const kind = part.generated || row.role === 'assistant' ? 'output'
        : String(part.mime).startsWith('image/') ? 'image' : 'attachment';
      let bytes;
      try { bytes = bytesOf(part); } catch { /* outside the export size limit */ }
      if (chunk) {
        // Re-bind the ordinal to the authorized session on each request. Never accept a path.
        const start = chunk.index * chunkSize;
        if (!bytes || bytes.length > maxBytes || hash(bytes) !== chunk.sha256 ||
            (start > 0 && start >= bytes.length)) fail('MATERIAL_CHANGED', 409);
        return { name, size: bytes.length, sha256: chunk.sha256, index: chunk.index,
          dataBase64: bytes.subarray(start, start + chunkSize).toString('base64') };
      }
      items.push({ name, kind, ...(messageRef ? {messageRef} : {}),
        state: bytes ? part.copy || part.snapshot || part.generated ? 'copy' : 'original' : 'unavailable',
        ...(bytes ? {size: bytes.length, sha256: hash(bytes)}
          : {size: part.size, sha256: part.sha256}) });
    }
  }
  if (chunk) fail('MATERIAL_CHANGED', 409);
  return { items };
}
