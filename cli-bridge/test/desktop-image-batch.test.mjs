import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { desktopImage, projectDesktopTranscript, readDesktopTranscript } from '../adapters/desktop-transcript.mjs';

const call = id => ({ type: 'response_item', payload: { type: 'function_call', call_id: id } });
const view = id => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn', item: { type: 'ImageView', id } } });
const output = (id, urls) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id: id,
  output: urls.map(image_url => ({ type: 'input_image', image_url })) } });
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n');
const uri = bytes => 'data:image/png;base64,' + bytes.toString('base64');
const header = Buffer.from('89504e470d0a1a0a', 'hex');

test('batch previews are bound to inline outputs, with unavailable slots left inert', () => {
  const first = Buffer.concat([header, Buffer.from('first')]);
  const last = Buffer.concat([header, Buffer.from('last')]);
  const timeline = projectDesktopTranscript(encode([
    call('a'), view('1'), view('2'), view('3'), output('a', [uri(first), 'file:///unavailable.png', uri(last)]),
    call('b'), view('4'), view('5'), output('b', [uri(first)]),
    call('c'), call('d'), view('6'), output('d', [uri(last)]), output('c', []),
  ]), '/project');
  const refs = timeline.rows.map(row => row.imageRef);
  assert.equal(refs.length, 6);
  assert.deepEqual(refs.map(Boolean), [true, false, true, false, false, false]);
  assert.equal(desktopImage(timeline, refs[0], 0).data, first.toString('base64'));
  assert.equal(desktopImage(timeline, refs[2], 0).data, last.toString('base64'));
  assert.ok(timeline.rows.every(row => row.turnId === 'turn'));
});

test('a valid image past the session cache budget is still readable on demand', t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-images-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.jsonl');
  const images = [1, 2, 3].map(n => Buffer.concat([header, Buffer.alloc(3 * 1024 * 1024, n)]));
  writeFileSync(file, encode([call('a'), view('1'), view('2'), view('3'), output('a', images.map(uri))]));
  const timeline = readDesktopTranscript(file, dir);
  const ref = timeline.rows[2].imageRef;
  assert.match(ref, /^[0-9a-f]{64}$/);
  const read = readDesktopTranscript(file, dir, ref);
  const first = desktopImage(read, ref, 0);
  assert.equal(first.sha256, createHash('sha256').update(images[2]).digest('hex'));
  assert.equal(desktopImage(readDesktopTranscript(file, dir, ref), ref, 1).index, 1);
});

test('Codex input image wrappers stay out of user text without changing image references', () => {
  const message = content => ({type:'response_item', payload:{type:'message', role:'user', content}});
  const text = text => ({type:'input_text', text});
  const wrap = i => [text('<image name=[Image #' + i + '] path="/Agent Link/materials/photo.png">'),
    {type:'input_image', image_url:uri(header)}, text('</image>')];
  const pictures = [1,2,3,4].flatMap(wrap);
  const timeline = projectDesktopTranscript(encode([
    message([text('正文'), ...pictures]), message(wrap(1)), message([text('示例'), wrap(1)[0], text('</image>')]),
  ]), '/project');
  assert.equal(timeline.rows[0].text, '正文');
  assert.equal(timeline.rows[0].userImages.length, 4);
  assert.equal(new Set(timeline.rows[0].userImages).size, 4);
  assert.equal(timeline.rows[1].text, '');
  assert.equal(timeline.rows[1].userImages.length, 1);
  assert.match(timeline.rows[2].text, /<image name=/);
});

test('large JSONL preserves early and late image references across chunk boundaries and appends', t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-stream-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'session.jsonl');
  const message = text => JSON.stringify({type:'response_item', payload:{type:'message', role:'user',
    content:[{type:'input_text', text}, {type:'input_image', image_url:uri(header)}]}});
  const first = message('initial');
  writeFileSync(file, first + '\n');
  const ref = readDesktopTranscript(file, dir).rows[0].userImages[0];
  const unit = 1024 * 1024;
  const padding = Buffer.from('{"ignored":"' + 'x'.repeat(unit - 15) + '"}\n');
  for (let i = 0; i < 100; i++) appendFileSync(file, padding);
  const end = message('照片');
  const prefix = unit - 1 - Buffer.byteLength(first + '\n') - end.indexOf('照');
  appendFileSync(file, ' '.repeat(prefix) + end);
  const value = readDesktopTranscript(file, dir);
  assert.deepEqual(value.rows.map(r => r.text), ['initial', '照片']);
  assert.equal(value.rows[0].userImages[0], ref);
  assert.notEqual(value.rows[1].userImages[0], ref);
  for (const row of value.rows) assert.equal(desktopImage(value, row.userImages[0], 0).data, header.toString('base64'));
});
