import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,link} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {previewSnapshot} from '../dist/host/aio-preview.js';

test('snapshot contains only bounded static assets from the selected task directory',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pi-aio-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const site=join(root,'site');
  await mkdir(site);
  await writeFile(join(site,'index.html'),'hello');
  await writeFile(join(site,'.internal.json'),'excluded');
  await writeFile(join(site,'server.key'),'excluded');
  const snap=await previewSnapshot(root,'site');
  assert.deepEqual(snap.files,[{name:'index.html',data:Buffer.from('hello').toString('base64')}]);
  assert.equal((await previewSnapshot(root,'site')).digest,snap.digest);
  await writeFile(join(site,'index.html'),'updated');
  assert.notEqual((await previewSnapshot(root,'site')).digest,snap.digest);
  for(const name of ['../site','.','/etc','site/../site'])await assert.rejects(previewSnapshot(root,name),/AIO_PREVIEW_DIRECTORY_REQUIRED/);
  await assert.rejects(previewSnapshot(root,'site',[join(site,'index.html')]),/OUTSIDE_TASK/);
  await writeFile(join(root,'private.json'),'excluded');
  await link(join(root,'private.json'),join(site,'asset.json'));
  await assert.rejects(previewSnapshot(root,'site'),/AIO_PREVIEW_CHANGED/);
});
