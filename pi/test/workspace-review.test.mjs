import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../dist/host/store.js';
import {workspaceReview} from '../dist/host/workspace-review.js';
import {readReview, sealReview, startReview} from '../dist/host/turn-review.js';
import {applyPatch} from 'diff';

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

test('turn reviews freeze edits, reversions, deletions and test results across restart', async () => {
  const directory=mkdtempSync(join(tmpdir(),'pi-turn-review-'));
  let store=new Store(directory);
  try {
    const workspace=join(directory,'workspaces','t');
    mkdirSync(workspace,{recursive:true});
    const runGit=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8',windowsHide:true}).trim();
    const write=(name,content)=>writeFileSync(join(workspace,name),content);
    runGit('init','-q');
    write('shared','base\n'); write('reverted','before\n');
    runGit('add','.');runGit('-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','-qm','base');
    const task={taskId:'t',workspace,currentCommandId:'first',segmentId:'s1',baseCommit:runGit('rev-parse','HEAD'),executionMode:'WORKSPACE_TASK',turns:{legacy:{},first:{},second:{}}};
    const tests=(id,command,isError)=>{
      store.event(task,'TOOL_START',{toolName:'bash',toolCallId:id,detail:command});
      store.event(task,'TOOL_END',{toolName:'bash',toolCallId:id,isError,detail:'result'});
    };
    store.save(task);
    await startReview(store,task);
    write('shared','one'); write('reverted','temporary\n'); write('added','new\n');
    tests('a','node --test one.mjs',true);
    await sealReview(store,task);
    const first=readReview(store,task,'first');
    assert.equal(first.coverage,'CAPTURED');
    assert.equal(applyPatch('base\n',first.files.find(f=>f.path==='shared').patch),'one');
    write('between','external\n');
    task.currentCommandId='second';task.segmentId='s2';store.save(task);
    await startReview(store,task);
    write('shared','two\n'); write('reverted','before\n'); rmSync(join(workspace,'added'));
    tests('b','node --test two.mjs',false);
    await sealReview(store,task);
    const second=readReview(store,task,'second');
    assert.deepEqual(second.files.map(f=>f.path),['added','reverted','shared']);
    assert.equal(applyPatch('one',second.files[2].patch),'two\n');
    assert.equal(applyPatch('temporary\n',second.files[1].patch),'before\n');
    assert.match(second.files[0].patch,/deleted file mode/);
    assert.deepEqual(first.tests.map(t=>t.id),['a']);
    assert.deepEqual(second.tests.map(t=>t.id),['b']);
    write('shared','later'); await sealReview(store,task);
    store.close();store=new Store(directory);
    assert.deepEqual(readReview(store,task,'first'),first);
    assert.deepEqual(readReview(store,task,'second'),second);
    assert.equal(readReview(store,task,'legacy').coverage,'UNAVAILABLE');
    assert.throws(()=>readReview(store,task,'other'),/TURN_NOT_FOUND/);
  } finally {store.close();rmSync(directory,{recursive:true,force:true});}
});
