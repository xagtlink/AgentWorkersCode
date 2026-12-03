import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../dist/host/store.js';
import {workspaceReview} from '../dist/host/workspace-review.js';
import {readReview, reviewSummaries, sealReview, startReview} from '../dist/host/turn-review.js';
import {applyPatch} from 'diff';
import {reviewComment} from '../dist/host/review-comment.js';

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
    const anchor={taskId:'t',turn:'first',digest:first.digest,path:'shared',side:'new',line:1};
    const quote=async (overrides={})=>JSON.parse((await reviewComment(store,task,{...anchor,...overrides})).split('Diff review: ')[1]);
    assert.equal((await quote()).text,'one');
    assert.deepEqual(await quote({side:'old'}),{taskId:'t',turn:'first',path:'shared',side:'old',line:1,tree:first.baseline,text:'base'});
    for (const bad of [{taskId:'other'},{line:3},{side:'both'},{path:'../other'},{digest:'mismatch'}]) {
      await assert.rejects(quote(bad),/REVIEW_ANCHOR_INVALID/);
    }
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
    await assert.rejects(quote(),/REVIEW_ANCHOR_STALE/);
    const deleted={turn:'second',digest:second.digest,path:'added',side:'old',line:1};
    assert.equal((await quote(deleted)).text,'new');
    write('added','recreated\n');
    await assert.rejects(quote(deleted),/REVIEW_ANCHOR_STALE/);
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

test('review trees capture a small edit in a large staged file and preserve the real index and branch',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'pi-review-trees-'));
  const store=new Store(directory);
  try {
    const workspace=join(directory,'workspaces','trees');
    mkdirSync(workspace,{recursive:true});
    const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8',windowsHide:true}).trim();
    const write=text=>writeFileSync(join(workspace,'large.txt'),text);
    const text='padding for the large fixture\n'.repeat(12000);
    git('init','-q');write(text+'baseline\n');git('add','large.txt');
    git('-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','-qm','large fixture');
    const base=git('rev-parse','HEAD');
    write(text+'staged\n');git('add','large.txt');const index=git('write-tree');
    write(text+'user working copy\n');
    const task={taskId:'trees',workspace,baseCommit:base,executionMode:'WORKSPACE_TASK',currentCommandId:'first',segmentId:'s1'};
    store.save(task);await startReview(store,task);
    write(text+'agent edit\n');await sealReview(store,task);
    const review=readReview(store,task,'first');
    assert.equal(review.coverage,'CAPTURED');
    assert.match(review.files[0].patch,/-user working copy\n\+agent edit/);
    assert.equal(git('cat-file','-t',review.baseline),'tree');
    assert.equal(git('cat-file','-t',review.endTree),'tree');
    assert.equal(git('write-tree'),index);
    assert.equal(git('rev-parse','HEAD'),base);
    assert.equal(git('for-each-ref','--format=%(refname)','refs/sage/reviews').split('\n').length,2);
    const summaries=reviewSummaries(store,task.taskId);
    assert.equal(summaries[0].added,1);assert.equal(summaries[0].removed,1);
    store.db.prepare('DELETE FROM turn_review_summaries WHERE task=?').run(task.taskId);
    assert.deepEqual(reviewSummaries(store,task.taskId),summaries);
    assert.deepEqual(readReview(store,task,'first'),review);
  } finally {store.close();rmSync(directory,{recursive:true,force:true});}
});
