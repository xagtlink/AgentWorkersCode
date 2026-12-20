import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {turnStatus} from './adapters/turn-status.mjs';

test('only explicit, fresh, session-bound turn evidence is reported', t=>{
 const dir=mkdtempSync(join(tmpdir(),'turn-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'rollout');
 const now=Date.now();
 const meta={type:'session_meta',payload:{id:'s'}};
 const event=(type,turn_id='a')=>({type:'event_msg',timestamp:new Date(now).toISOString(),payload:{turn_id,type}});
 const write=(...rows)=>writeFileSync(path,[meta,event('task_started'),...rows].map(r=>JSON.stringify(r)).join('\n')+'\n');
 write(event('task_complete','old'));
 assert.equal(turnStatus(path,'s',now).state,'RUNNING');
 assert.equal(turnStatus(path,'s',now+301000),undefined);
 assert.equal(turnStatus(path,'other',now),undefined);
 for (const [type,state] of Object.entries({turn_aborted:'INTERRUPTED',turn_failed:'FAILED',task_complete:'TURN_COMPLETED',turn_waiting_for_input:'WAITING_INPUT',turn_waiting_for_approval:'WAITING_APPROVAL'})){
   write(event(type));
   assert.equal(turnStatus(path,'s',now).state,state);
 }
 write(event('task_complete'),event('task_started','b'));
 assert.equal(turnStatus(path,'s',now).state,'RUNNING');
 writeFileSync(path,'{',{flag:'a'});
 assert.equal(turnStatus(path,'s',now),undefined);
});
