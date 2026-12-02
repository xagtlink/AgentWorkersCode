import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../dist/host/store.js';
import {workspaceReview} from '../dist/host/workspace-review.js';

test('review reads the owned checkout, includes untracked and deleted files and scopes test evidence to the turn', async()=>{
  const directory=mkdtempSync(join(tmpdir(),'pi-review-'));
  const store=new Store(directory);
  try {
    const workspace=join(directory,'workspaces','task-1');
    mkdirSync(workspace,{recursive:true});
    const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8',windowsHide:true}).trim();
    git('init','-q');
    writeFileSync(join(workspace,'old.txt'),'old\n');
    git('add','old.txt');
    git('-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','-qm','baseline');
    const task={taskId:'task-1',workspace,currentCommandId:'one',segmentId:'s1',baseCommit:git('rev-parse','HEAD'),executionMode:'WORKSPACE_TASK'};
    store.save(task);
    store.event(task,'TOOL_START',{toolName:'bash',toolCallId:'previous',detail:'npm test'});
    task.currentCommandId='two';store.save(task);
    store.event(task,'TOOL_START',{toolName:'bash',toolCallId:'t',detail:'node --test regression.test.mjs'});
    store.event(task,'TOOL_END',{toolName:'bash',toolCallId:'t',isError:true,detail:'assertion failed'});
    store.event(task,'TOOL_START',{toolName:'bash',toolCallId:'unverified',detail:'npm test || true'});
    rmSync(join(workspace,'old.txt'));
    writeFileSync(join(workspace,'new file.txt'),'new\n');
    writeFileSync(join(workspace,'.env'),'sensitive fixture\n');
    const review=await workspaceReview(store,task);
    assert.match(review.files.find(f=>f.path==='new file.txt').patch,/\+new/);
    assert.match(review.files.find(f=>f.path==='old.txt').patch,/-old/);
    assert.equal(review.files.find(f=>f.path==='.env').status,'WITHHELD');
    assert.deepEqual(review.tests,[{id:'t',command:'node --test regression.test.mjs',status:'FAILED',output:'assertion failed'}]);
    await assert.rejects(workspaceReview(store,{...task,workspace:directory}),/OWNED_WORKSPACE_REQUIRED/);
  } finally {store.close();rmSync(directory,{recursive:true,force:true});}
});
