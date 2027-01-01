import { readFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';

export function mediaType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

// Only sealed Worker material records reach this function. Documents and large images
// remain available through the file tools without expanding the native message.
export function nativeImages(engine, materials) {
  const images = [];
  let remaining = 16 * 1024 * 1024;
  for (const material of materials) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(material.mediaType) || material.sizeBytes > Math.min(remaining, 5 * 1024 * 1024)) continue;
    const stat = lstatSync(material.path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== material.sizeBytes) continue;
    const bytes = readFileSync(material.path);
    if (mediaType(bytes) !== material.mediaType || createHash('sha256').update(bytes).digest('hex') !== material.sha256) continue;
    remaining -= bytes.length;
    if (engine === 'grok') {
      images.push({ mimeType: material.mediaType, data: bytes.toString('base64') });
      continue;
    }
    images.push(['claude', 'claude-desktop'].includes(engine) ? {type:'image', source:{type:'base64',media_type:material.mediaType,data:bytes.toString('base64')}} : material.path);
  }
  return images;
}

// Only pass intact, bounded audio files to a vendor's native input.
// Other attachments remain accessible through the ordinary file prompt.
export function nativeAudio(materials) {
  const paths = [];
  let remaining = 16 * 1024 * 1024;
  for (const m of materials) {
    if (!['audio/wav', 'audio/mp4'].includes(m.mediaType) ||
        m.sizeBytes < 44 || m.sizeBytes > Math.min(remaining, 5 * 1024 * 1024)) continue;
    const stat = lstatSync(m.path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== m.sizeBytes) continue;
    const bytes = readFileSync(m.path);
    if (m.mediaType === 'audio/wav'
      ? bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE'
      : bytes.toString('latin1', 4, 8) !== 'ftyp') continue;
    if (createHash('sha256').update(bytes).digest('hex') !== m.sha256) continue;
    remaining -= bytes.length;
    paths.push(m.path);
  }
  return paths;
}
