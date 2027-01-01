import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nativeAudio, nativeImages} from '../adapters/workbench-images.mjs';
import {workbenchExtensions} from '../adapters/workbench-extensions.mjs';

test('sealed image material maps to native Codex paths or Claude message content', t => {
  const root=mkdtempSync(join(tmpdir(),'studio-image-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQMHAAAAEEAJGibWOuAAAAAElFTkSuQmCC','base64');
  const record={path:join(root,'image'),mediaType:'image/png',sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  writeFileSync(record.path,bytes);
  assert.deepEqual(nativeImages('codex',[record]),[record.path]);
  assert.deepEqual(nativeImages('codex-desktop',[record]),[record.path]);
  assert.deepEqual(nativeImages('claude-desktop',[record]),nativeImages('claude',[record]));
  assert.deepEqual(nativeImages('claude',[record])[0].source,{type:'base64',media_type:'image/png',data:bytes.toString('base64')});
  assert.deepEqual(nativeImages('codex',[{...record, mediaType:'image/jpeg'},{...record,sha256:'bad'}]),[]);
});

test('workspace extensions expose only configured names', t => {
  const root=mkdtempSync(join(tmpdir(),'studio-config-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const home=join(root,'home');
  mkdirSync(join(home,'.agents','skills','review'),{recursive:true});
  writeFileSync(join(home,'.agents','skills','review','SKILL.md'),'fixture');
  mkdirSync(join(root,'.claude','commands'),{recursive:true});
  writeFileSync(join(root,'.claude','commands','triage.md'),'fixture');
  writeFileSync(join(root,'.mcp.json'),JSON.stringify({mcpServers:{docs:{env:{KEY:'never expose this'}}}}));
  assert.deepEqual(workbenchExtensions('claude',root,home),{skills:['review'],servers:['docs'],commands:['triage']});
});


test('only intact WAV and MP4 audio can enter the native input', t => {
  const root = mkdtempSync(join(tmpdir(), 'audio-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const records = ['audio/wav', 'audio/mp4'].map((mediaType, i) => {
    const bytes = Buffer.alloc(128);
    bytes.write(i ? '....ftypM4A ' : 'RIFF....WAVE');
    const path = join(root, String(i));
    writeFileSync(path, bytes);
    return {path, mediaType, sizeBytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')};
  });
  assert.deepEqual(nativeAudio(records), records.map(r => r.path));
  const [wav] = records;
  assert.deepEqual(nativeAudio([{...wav, sha256:'bad'}, {...wav, sizeBytes:100},
    {...wav, mediaType:'audio/mp4'}, {...wav, mediaType:'text/plain'}]), []);
});
