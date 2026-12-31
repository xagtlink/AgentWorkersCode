// Only accepts bytes from a resolved, authorized transcript. Never resolve a
// path or URL supplied by the transcript or the caller.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rename, rm, stat, readdir, utimes, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cacheLimit = 512 * 1024 * 1024;
const edge = 440;
const pending = new Map();
let serial = Promise.resolve();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function dimensions(bytes) {
  const size = (width, height) => width && height && width * height <= 40_000_000 ? { width, height } : null;
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return size(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes[0] !== 255 || bytes[1] !== 216) return null;
  for (let pos = 2; pos + 4 <= bytes.length;) {
    if (bytes[pos++] !== 255) return null;
    while (bytes[pos] === 255) pos++;
    const marker = bytes[pos++];
    if (pos + 2 > bytes.length || marker === 218 || marker === 217) return null;
    const length = bytes.readUInt16BE(pos);
    if (length < 2 || pos + length > bytes.length) return null;
    if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 8) {
      return size(bytes.readUInt16BE(pos + 5), bytes.readUInt16BE(pos + 3));
    }
    pos += length;
  }
  return null;
}

export function imageInfo(image) {
  return { sha256: image.digest, bytes: image.bytes.length, ...dimensions(image.bytes) };
}

async function shrink(input, output, format, limit, quality) {
  const opts = { timeout: 8000, maxBuffer: 16384, windowsHide: true };
  if (process.platform === 'darwin') {
    await execute('/usr/bin/sips', ['-Z', String(limit), '-s', 'format', 'jpeg',
      '-s', 'formatOptions', String(quality), input, '--out', output], opts);
  } else if (process.platform === 'win32') {
    // File names are passed as data, never interpolated into the program.
    const script = [
      "$ErrorActionPreference='Stop'", 'Add-Type -AssemblyName System.Drawing',
      '$im=[System.Drawing.Image]::FromFile($env:PREVIEW_IN)',
      'if ($im.PropertyIdList -contains 274) { $o=$im.GetPropertyItem(274).Value[0]; if ($o -ge 2 -and $o -le 8) { $im.RotateFlip(@(0,0,4,2,6,5,1,7,3)[$o]) } }',
      '$r=[Math]::Min(1.0,([double]$env:PREVIEW_EDGE/[Math]::Max($im.Width,$im.Height)))',
      '$w=[Math]::Max(1,[int]($im.Width*$r))', '$h=[Math]::Max(1,[int]($im.Height*$r))',
      '$out=[System.Drawing.Bitmap]::new($im,$w,$h)',
      '$out.Save($env:PREVIEW_OUT,[System.Drawing.Imaging.ImageFormat]::Jpeg)',
      '$out.Dispose()', '$im.Dispose()',
    ].join('; ');
    await execute(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { ...opts, env: { ...process.env, PREVIEW_IN: input, PREVIEW_OUT: output, PREVIEW_EDGE: String(limit) } });
  } else {
    await execute('/usr/bin/convert', ['-limit','memory','192MiB','-limit','disk','0',
      format + ':' + input + '[0]', '-auto-orient', '-thumbnail', `${limit}x${limit}>`, '-strip',
      '-quality', String(quality), 'jpeg:' + output], opts);
  }
}

// Account for each write. Don't rescan thousands of entries for each image.
let budgetRoot, space = 0;
async function trim(root, reserve) {
  if (root === budgetRoot && space >= reserve) {
    space -= reserve;
    return;
  }
  let total = reserve;
  const entries = [];
  for (const name of await readdir(root)) {
    if (!/^[0-9a-f]{64}\.thumb$/.test(name)) continue;
    const path = join(root, name);
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile()) continue;
    total += info.size;
    entries.push({ path, size: info.size, time: info.mtimeMs });
  }
  for (const item of entries.sort((a,b) => a.time - b.time)) {
    if (total <= cacheLimit - 8 * 1024 * 1024) break;
    await rm(item.path, { force: true });
    total -= item.size;
  }
  space = cacheLimit - total;
  budgetRoot = root;
}

function validated(bytes, digest) {
  const size = dimensions(bytes);
  if (!size || Math.max(size.width, size.height) > edge || hash(bytes) !== digest || bytes[0] !== 255) return null;
  return { bytes, digest, mediaType: 'image/jpeg' };
}

async function generate(root, image) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) return null;
  const path = join(root, image.digest + '.thumb');
  const info = await lstat(path).catch(() => null);
  if (info?.isFile() && info.size > 64 && info.size <= 96 * 1024 + 64) {
    const saved = await readFile(path).catch(() => null);
    const cached = saved && validated(saved.subarray(64), saved.toString('ascii', 0, 64));
    if (cached) {
      await utimes(path, new Date(), new Date()).catch(() => {});
      return cached;
    }
  }
  const dir = await mkdtemp(join(root, 'job-'));
  try {
    const format = image.mediaType === 'image/png' ? 'png' : 'jpeg';
    const input = join(dir, 'source.' + format), output = join(dir, 'preview.jpg');
    await writeFile(input, image.bytes, { mode: 0o600 });
    const size = dimensions(image.bytes);
    const longest = Math.max(size.width, size.height);
    // Dense or noisy images can exceed a single response even at 440px.
    // Bound the retry, resize from the original and never enlarge it.
    await shrink(input, output, format, Math.min(edge, longest), 80);
    if ((await stat(output)).size > 96 * 1024) {
      await shrink(input, output, format, Math.min(288, longest), 65);
      if ((await stat(output)).size > 96 * 1024) return null;
    }
    const bytes = await readFile(output);
    const preview = validated(bytes, hash(bytes));
    if (!preview) return null;
    if (bytes.length >= image.bytes.length) return image;
    try {
      const temp = join(dir, 'entry');
      await writeFile(temp, Buffer.concat([Buffer.from(preview.digest), bytes]), { mode: 0o600 });
      await trim(root, bytes.length + 64);
      await rename(temp, path);
    } catch { /* A cache write is optional. */ }
    return preview;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function thumbnail(state, image) {
  const size = dimensions(image.bytes);
  if (!size) return null;
  if (Math.max(size.width, size.height) <= edge && image.bytes.length <= 96 * 1024) return image;
  const root = join(state, 'image-previews-v1');
  const key = join(root, image.digest);
  if (pending.has(key)) return pending.get(key);
  if (pending.size >= 12) return null;
  const job = serial.then(() => generate(root, image)).catch(() => null)
    .finally(() => pending.delete(key));
  serial = job.then(() => {});
  pending.set(key, job);
  return job;
}
