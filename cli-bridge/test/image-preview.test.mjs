import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { dimensions, thumbnail } from '../adapters/image-preview.mjs';

function png(width, height) {
  function chunk(type, data) {
    const block = Buffer.alloc(12 + data.length);
    block.writeUInt32BE(data.length);
    block.write(type, 4);
    data.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4,-4)), block.length - 4);
    return block;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  head[9] = 2;
  const pixels = randomBytes((width * 3 + 1) * height);
  for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0;
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex'), mediaType:'image/png' };
}

test('reject malformed and oversized images before invoking a decoder', () => {
  const bad = Buffer.from(png(4, 3).bytes);
  bad.writeUInt32BE(40000000, 16);
  assert.equal(dimensions(bad), null);
  assert.equal(dimensions(Buffer.from([255,216,255,192,0,2])), null);
});

test('a source produces one bounded preview, reusable across calls', {
  skip: process.platform === 'linux' && !existsSync('/usr/bin/convert')
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'image-preview-'));
  try {
    const original = png(900,600);
    const [a, b] = await Promise.all([thumbnail(root, original), thumbnail(root, original)]);
    assert.ok(a);
    assert.equal(a, b);
    assert.ok(a.bytes.length < original.bytes.length && a.bytes.length <= 96 * 1024);
    assert.equal(dimensions(a.bytes).width, 440);
    assert.deepEqual(await thumbnail(root, original), a);
    assert.equal((await readdir(join(root, 'image-previews-v1'))).length, 1);
    // At native resolution a square of random pixels exceeds 96 KiB
    // with the default encoder on macOS. A smaller second pass must fit.
    const dense = await thumbnail(root, png(440,440));
    assert.ok(dense && dense.bytes.length <= 96 * 1024);
    assert.ok(dimensions(dense.bytes).width <= 440);
    const narrow = await thumbnail(root, png(225,220));
    assert.ok(narrow && dimensions(narrow.bytes).width <= 225);
  } finally {
    await rm(root, {recursive:true,force:true});
  }
});
