import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import { readTurnReview } from '../adapters/turn-review.mjs';

for (const compressed of [false, true]) {
  test('scopes successful native changes by turn and workspace' + (compressed ? ' (zstd)' : ''), async t => {
    const dir = await mkdtemp(join(tmpdir(),'worker-turn-review-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    const file = join(dir,compressed ? 'session.jsonl.zst' : 'session.jsonl');
    const change = (turn,id,status,changes) => ({type:'event_msg',payload:{turn_id:turn,type:'item_completed',
      item:{type:'FileChange',id,status,changes}}});
    const row = change('turn-a','edit','completed',{[join(dir,'marker.txt')]:{type:'add',content:'point 1\n'}});
    const lines = [row,row,change('turn-a','fail','failed',{'failed.txt':{type:'add',content:'never'}}),
      change('turn-b','outside','completed',{'../unrelated.txt':{type:'add',content:'outside'}}),
      change('turn-b','move','completed',{'in.txt':{type:'update',move_path:'../outside.txt',unified_diff:'unrelated'}}),
      change('turn-b','next','completed',{'marker.txt':{type:'update',unified_diff:'@@ -1 +1 @@\n-point 1\n+point 2\n'}}),
      {type:'turn_context',payload:{turn_id:'turn-c'}}].map(JSON.stringify).join('\n');
    await writeFile(file,compressed ? zstdCompressSync(Buffer.from(lines)) : lines);
    const oldest = await readTurnReview(file,dir,'turn-a');
    assert.deepEqual(oldest.files.map(f=>[f.path,f.patch]),[['marker.txt','@@ -0,0 +1,1 @@\n+point 1']]);
    const second = await readTurnReview(file,dir,'turn-b');
    assert.equal(second.partial,true);
    assert.equal(second.files.length,1);
    assert.match(second.files[0].patch,/\+point 2$/);
    const latest = await readTurnReview(file,dir,null);
    assert.equal(latest.turnId,'turn-c');
    assert.deepEqual(latest.files,[]);
    assert.equal((await readTurnReview(file,dir,'gone')).turnId,null);
  });
}
