import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureDir } from './fixture-resources.mjs';
import { archive, unpack } from '../adapters/handoff-zip.mjs';
import { handoffPage, handoffQuery, logRows, materialRequest, queryMaterials } from '../adapters/session-handoff.mjs';

const envelope = { engine: 'codex', sessionId: 'demo-01' };
const request = { count: 10, files: true, index: 0 };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const payload = row => JSON.stringify({ type: 'response_item', payload: row });
const message = (role, text) => payload({ type: 'message', role, content: [{ type: 'input_text', text }] });

test('links only bound originals, embedded user images and delivered copies, preserving referenced earlier files', async () => {
  const root = fixtureDir('handoff-');
  const input = join(root, 'input'), output = join(root, 'output'), code = join(root, 'code');
  writeFileSync(input, 'table');
  writeFileSync(output, 'report');
  writeFileSync(code, 'secret');
  const rows = logRows([
    message('user', 'old request'),
    message('assistant', 'discard me'),
    ...Array.from({length: 7}, (_, i) => message('user', 'task ' + i)),
    payload({ type: 'message', role: 'user', content: [
      { type:'input_text', text:'<image name=[Image #1] path="local.png">' },
      { type:'input_image', image_url:'data:image/png;base64,aWNvbg==' },
      { type:'input_text', text:'</image>' },
    ] }),
    message('user', 'use 表.xlsx and read ' + code),
    payload({ type: 'function_call', name: 'Read', arguments: 'private raw input' }),
    payload({ type: 'function_call_output', output: 'private raw output' }),
    message('assistant', 'done'),
  ].join('\n'), true);
  const context = {
    rows, tasks: [{ publicMessages: [{role:'user',text:'old request',sourceRequestKey:'start'}],
      materialTurns: [{key:'start', refs:[{key:'first',name:'表.xlsx',size:5,sha256:digest('table')}]}] }],
    uploads: { first: { state:'SEALED', path:input, name:'表.xlsx', sizeBytes:5, sha256:digest('table') },
      other: { state:'SEALED', path:code, name:'private', sizeBytes:6, sha256:digest('secret') } },
    deliveries: [{name:'report.pdf', staged:output, size:6, sha256:digest('report')},
      {name:'lost.pdf', staged:code, size:6, sha256:digest('changed')}],
  };
  const page = await handoffPage(request, envelope, () => context, assert.fail);
  assert.equal(page.missing, 1);
  const dir = unpack(Buffer.from(page.dataBase64, 'base64'), root);
  const md = readFileSync(join(dir, 'conversation.md'), 'utf8');
  assert.doesNotMatch(md, /old request|discard me|private raw|local.png/);
  assert.match(md, /原件不可用 · lost.pdf/);
  assert.match(md, /操作 · Read/);
  assert.deepEqual([...md.matchAll(/\]\(([^)]+)\)/g)].map(m => readFileSync(join(dir,m[1]),'utf8')),
    ['table','icon','report']);
});

test('document snapshots, generated images, empty and oversized materials are explicit', async () => {
  const lines = [{ type:'user', message:{ content:'see attachment' } },
    { type:'attachment', attachment:{ type:'file', filename:'sample.txt',
      content:{file:{content:'a line',startLine:1,numLines:1,totalLines:5}} } },
    { payload:{type:'image_generation_call',result:'ZmlsZQ=='} },
    { type:'user', message:{content:[{type:'document',source:{type:'url',url:'https://example.invalid'}}]} }];
  const rows = logRows(lines.map(row => JSON.stringify(row)).join('\n'), true);
  const context = {rows, tasks:[], deliveries:[]};
  const page = await handoffPage(request, envelope, () => context, assert.fail);
  const dir = unpack(Buffer.from(page.dataBase64, 'base64'), fixtureDir('docs-'));
  const md = readFileSync(join(dir, 'conversation.md'), 'utf8');
  assert.match(md, /仅保留会话片段/);
  assert.equal(readFileSync(join(dir, 'outputs/2-generated.png'),'utf8'), 'file');
  assert.equal(page.missing, 1);
  assert.throws(() => archive([['conversation.md', Buffer.alloc(20 << 20)]]), /MATERIAL_TOO_LARGE/);
});

test('unpack rejects unexpected paths, altered content, extra records and truncated archives before writing', () => {
  const root = fixtureDir('safe-');
  const md = ['conversation.md', Buffer.from('message')];
  for (const path of ['../bad','C:\\bad','images/../bad','images/1-bad.exe:stream','other/1-abc','images/2-bad.png']) {
    assert.throws(() => unpack(archive([md, [path, Buffer.from('x')]]), root), /INVALID_MATERIAL/);
  }
  const bytes = archive([md]);
  assert.throws(() => unpack(bytes.subarray(0,-1), root), /INVALID_MATERIAL/);
  assert.throws(() => unpack(Buffer.concat([bytes,bytes]), root), /INVALID_MATERIAL/);
  bytes[bytes.indexOf('message')] ^= 1;
  assert.throws(() => unpack(bytes, root), /INVALID_MATERIAL/);
  assert.deepEqual(readdirSync(root), []);
});

test('query metadata reuses file evidence without leaking bytes or local paths', () => {
  const rows = [{ role:'user', text:'look', parts:[{name:'icon.png', mime:'image/png', copy:true, data:'aWNvbg=='}] },
    {role:'assistant',text:'done',parts:[{name:'out.pdf',generated:true,path:'/missing/private', size:3,sha256:digest('old')}]}];
  const data = {rows,tasks:[],deliveries:[],uploads:{}};
  const visible = [{role:'tool',text:'x'},...rows];
  const {items} = queryMaterials(data, visible, 0);
  assert.deepEqual(items[0], {messageRef:'v2',kind:'image',name:'icon.png',state:'copy',size:4,sha256:digest('icon')});
  assert.equal(items[1].state,'unavailable');
  assert.equal(items[1].kind,'output');
  assert.doesNotMatch(JSON.stringify(items), /aWNvbg|private/);
  assert.equal(queryMaterials(data, [...visible, rows[1]], 1).items[0].messageRef,undefined);
});

test('material chunks are confined to a listed session ordinal and digest', () => {
  const fail = code => { throw new Error(code); };
  const original = Buffer.alloc(131075, 123);
  const part = { name: 'a.bin', data: original.toString('base64'), copy: true };
  const data = { rows: [{ role:'user', text:'item', parts:[{snapshot:'other'}, part] }], tasks:[], deliveries:[], uploads:{} };
  const args = new URLSearchParams({ engine:'codex', linkQuery:'1', materialOffset:'1',
    materialSha256:digest(original), materialIndex:'1' });
  const {offset, chunk} = materialRequest(args, fail);
  const read = (i, c) => queryMaterials(data, [], i, c, fail);
  assert.equal(read(offset, chunk).dataBase64, original.subarray(131072).toString('base64'));
  for (const i of [0, 2]) assert.throws(() => read(i, chunk), /MATERIAL_CHANGED/);
  assert.throws(() => read(1, {...chunk,index:2}), /MATERIAL_CHANGED/);
  part.data = 'ZWxzZQ==';
  assert.throws(() => read(1, chunk), /MATERIAL_CHANGED/);
  for (const extra of ['&path=elsewhere','&projectId=x','&materialOffset=2']) {
    assert.throws(() => materialRequest(new URLSearchParams(args + extra), fail), /INVALID_REQUEST/);
  }
  args.delete('materialSha256');
  assert.throws(() => materialRequest(args, fail), /INVALID_REQUEST/);
});

test('all text is a frozen paged Markdown document even without attachments', async () => {
  const options = new URLSearchParams('engine=codex&handoffFormat=md&handoffCount=all&handoffFiles=0');
  const rows = Array.from({length: 86}, (_, n) => ({role: n % 2 ? 'assistant' : 'user',
    text: 'row-' + n + '-' + '长'.repeat(1100), parts:[{snapshot:'not included',name:'private.txt'}]}));
  const chunks = [];
  let part;
  do {
    const query = handoffQuery(options, assert.fail);
    part = await handoffPage(query, envelope, () => {
      assert.equal(chunks.length, 0);
      return {rows};
    }, assert.fail);
    assert.equal(part.format, 'md');
    chunks.push(Buffer.from(part.dataBase64, 'base64'));
    options.set('handoffRef', part.sha256);
    options.set('handoffIndex', String(chunks.length));
  } while (Buffer.concat(chunks).length < part.sizeBytes);
  assert.ok(chunks.length > 1);
  const dir = unpack(Buffer.concat(chunks), fixtureDir('all-'));
  assert.deepEqual(readdirSync(dir), ['conversation.md']);
  const md = readFileSync(join(dir,'conversation.md'),'utf8');
  assert.match(md,/row-0-/);
  assert.match(md,/row-85-/);
  assert.doesNotMatch(md,/private.txt/);
  options.delete('handoffFormat');
  assert.throws(() => handoffQuery(options, assert.fail));
});

test('same host references unchanged workspace files and stages embedded or changed data', async () => {
  const cwd = fixtureDir(join(process.cwd(),'workspace-')), original = join(cwd,'current.txt');
  writeFileSync(original, 'content');
  const opts = { ...request, format:'local' };
  const page = await handoffPage(opts, envelope, () => ({cwd, tasks:[], deliveries:[],
    rows:[{role:'user',text:'refs',parts:[{original,snapshot:'content',name:'current.txt'},
      {original,snapshot:'old version',name:'changed.txt'}, {snapshot:'private',name:'embedded.txt'}]}]}), assert.fail);
  const dir = unpack(Buffer.from(page.dataBase64,'base64'),fixtureDir('local-'));
  const md = readFileSync(join(dir, 'conversation.md'),'utf8');
  assert.match(md,/current.txt\]\(file:/);
  assert.deepEqual(readdirSync(join(dir,'attachments')).sort(),['1-changed.txt','2-embedded.txt']);
});
