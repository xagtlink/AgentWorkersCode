import { crc32 } from 'node:zlib';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const handoffType = 'application/vnd.xagt.session+zip';
export const maxBytes = 20 << 20;
const maxEntries = 512;
const invalid = () => { throw Object.assign(new Error('INVALID_MATERIAL'), { code: 'INVALID_MATERIAL', status: 400 }); };
export const tooLarge = () => {
  throw Object.assign(new Error('MATERIAL_TOO_LARGE'), { code: 'MATERIAL_TOO_LARGE', status: 413 });
};

// A single deterministic ZIP32 profile: UTF-8, stored, no extras, links or
// descriptors. Ordinary unzip readers work, including for already compressed media.
export function archive(entries) {
  if (entries.length > maxEntries) tooLarge();
  const local = [], directory = [];
  let offset = 0, size = 0;
  for (const [path, data] of entries) {
    const name = Buffer.from(path);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    local.push(header, name, data);
    directory.push(record, name);
    offset += header.length + name.length + data.length;
    size += record.length + name.length;
    if (offset + size + 22 > maxBytes) tooLarge();
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}

export function handoffEntries(bytes) {
  if (bytes.length > maxBytes) tooLarge();
  const entries = [];
  let pos = 0;
  while (pos + 30 <= bytes.length && bytes.readUInt32LE(pos) === 0x04034b50) {
    const start = pos + 30 + bytes.readUInt16LE(pos + 26);
    const end = start + bytes.readUInt32LE(pos + 18);
    if (end > bytes.length || entries.length >= maxEntries) invalid();
    const path = bytes.toString('utf8', pos + 30, start);
    if (entries.length === 0 ? path !== 'conversation.md' || start === end :
        !/^(images|attachments|outputs)\/[1-9]\d{0,2}-[\p{L}\p{N}_.-]{1,64}$/u.test(path) ||
        !path.includes('/' + entries.length + '-') || path.endsWith('.') || path.includes('..')) invalid();
    entries.push([path, bytes.subarray(start, end)]);
    pos = end;
  }
  // Verify every header, CRC, directory entry and EOF before any filesystem I/O.
  if (!entries.length || !archive(entries).equals(bytes)) invalid();
  return entries;
}

export function unpack(bytes, root) {
  const entries = handoffEntries(bytes);
  const folder = mkdtempSync(join(root, 'handoff-'));
  try {
    for (const [path, data] of entries) {
      const file = join(folder, path);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    }
    return folder;
  } catch (e) {
    rmSync(folder, { recursive: true, force: true });
    throw e;
  }
}
