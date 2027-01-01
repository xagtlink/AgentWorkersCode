import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('a valid image past the session cache budget is still readable on demand', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-images-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.jsonl');
  const images = [1, 2, 3].map(n => Buffer.concat([header, Buffer.alloc(3 * 1024 * 1024, n)]));
  writeFileSync(file, encode([call('a'), view('1'), view('2'), view('3'), output('a', images.map(uri))]));
  const timeline = await readDesktopTranscript(file, dir);
  const ref = timeline.rows[2].imageRef;
  assert.match(ref, /^[0-9a-f]{64}$/);
  const read = await readDesktopTranscript(file, dir, ref);
  const first = desktopImage(read, ref, 0);
  assert.equal(first.sha256, createHash('sha256').update(images[2]).digest('hex'));
  assert.equal(desktopImage(await readDesktopTranscript(file, dir, ref), ref, 1).index, 1);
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

test('native audio wrappers leave the user message intact in desktop history', () => {
  const text = text => ({type:'input_text', text});
  const content = [text('<audio name=[Audio #1] path="/project/audio.wav">'), {type:'input_audio'},
    text('</audio>'), text('listen')];
  const timeline = projectDesktopTranscript(encode([
    {type:'response_item', payload:{type:'message', role:'user', content}},
  ]), '/project');
  assert.deepEqual(timeline.rows, [{role:'user', text:'listen'}]);
});

test('stream large desktop archives without losing event ordinals or splitting UTF-8', async t => {
  const { appendFileSync } = await import('node:fs');
  const { zstdCompressSync } = await import('node:zlib');
  const dir = mkdtempSync(join(tmpdir(), 'desktop-stream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.jsonl');
  const message = text => ({type:'response_item', payload:{type:'message', role:'assistant', content:[{text}]}});
  const first = JSON.stringify(message('界'));
  writeFileSync(file, ' '.repeat(256 * 1024 - first.indexOf('界') - 1) + first + '\n');
  const noise = JSON.stringify({type:'ignored', payload:{text:'a'.repeat(1024 * 1024)}}) + '\n';
  for (let i = 0; i < 97; i++) appendFileSync(file, noise);
  const end = encode([message('last'), {type:'turn_context', payload:{turn_id:'t'}},
    {type:'event_msg', payload:{type:'task_complete', turn_id:'t'}}]);
  appendFileSync(file, end);
  const [a,b] = await Promise.all([readDesktopTranscript(file,dir), readDesktopTranscript(file,dir)]);
  assert.equal(a,b);
  assert.deepEqual(a.rows.map(row => row.text), ['界','last']);
  assert.equal(a.turnFinished,true);
  appendFileSync(file, '\n' + JSON.stringify(message('new')));
  assert.equal((await readDesktopTranscript(file,dir)).rows.length,3);
  writeFileSync(file + '.zst',zstdCompressSync(Buffer.from(first + '\n' + noise + end)));
  assert.deepEqual(await readDesktopTranscript(file + '.zst',dir),a);
});
