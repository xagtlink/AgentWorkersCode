
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../dist/host/store.js';
import {requirements} from '../dist/host/toolchains.js';
import {recordCommand} from '../dist/host/command-review.js';
import {startReview,sealReview,readReview} from '../dist/host/turn-review.js';
import {workspaceBash} from '../dist/engine/workspace-bash.js';

test('recognizes explicit pins, Maven targets, npm ranges and Jenkins version gates',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pi-toolchains-'));
  try{
    mkdirSync(join(root,'ci'));
    writeFileSync(join(root,'ci/Jenkinsfile.frontend'),'node --version | findstr /R "v14\\\\."');
    writeFileSync(join(root,'ci/Jenkinsfile.backend'),"tools { jdk 'JDK-11' }");
    writeFileSync(join(root,'pom.xml'),'<properties><java.version>21</java.version></properties>');
    writeFileSync(join(root,'package.json'),'{"engines":{"node":">=20"}}');
    assert.deepEqual(await requirements(root),[
      {engine:'java',version:'11',source:'ci/Jenkinsfile.backend'},
      {engine:'node',version:'14',source:'ci/Jenkinsfile.frontend'},
    ]);
    writeFileSync(join(root,'.nvmrc'),'v20.19.0\n');
    assert.deepEqual((await requirements(root))[1],{engine:'node',version:'20.19.0',source:'.nvmrc'});
    rmSync(join(root,'ci'),{recursive:true});
    rmSync(join(root,'.nvmrc'));
    assert.deepEqual(await requirements(root),[
      {engine:'java',version:'21',source:'pom.xml'},{engine:'node',version:'>=20',source:'package.json'},
    ]);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('keeps real completed tests, command logs and a Diff after command timeout and restart',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pi-build-review-'));
  let store=new Store(root);
  try{
    const workspace=join(root,'workspaces','sample');mkdirSync(workspace,{recursive:true});
    const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8',windowsHide:true}).trim();
    git('init','-q');
    writeFileSync(join(workspace,'sample.txt'),'baseline\n');
    writeFileSync(join(workspace,'check.cjs'),"require('node:test')('case',()=>require('node:assert/strict').equal(1,1));\n");
    git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','Baseline');
    const task={taskId:'sample',workspace,currentCommandId:'one',segmentId:'initial',baseCommit:git('rev-parse','HEAD'),
      state:'RUNNING',executionMode:'WORKSPACE_TASK',turns:{one:{}},
      effects:{call:{toolName:'bash',command:'node --test check.cjs followed by a hanging step'}}};
    store.save(task);
    await startReview(store,task);
    const managed=workspaceBash(workspace,event=>recordCommand(store,task,event));
    const command='unset NODE_TEST_CONTEXT; printf "working\\n" > sample.txt && node --test check.cjs && node -e "console.log('+ "'WAITING_AFTER_TEST'"+');setTimeout(()=>{},60000)"';
    await assert.rejects(managed.execute('call',{command,timeout:8}),/timed out/);
    task.state='CANCELLED';task.reasonCode='TASK_DEADLINE_EXCEEDED';store.save(task);
    await sealReview(store,task);
    store.close();store=new Store(root);
    const review=readReview(store,task,'one');
    assert.equal(review.coverage,'CAPTURED');
    assert.match(review.files.find(f=>f.path==='sample.txt').patch,/\+working/);
    assert.deepEqual(review.tests.map(item=>item.status),['PASSED'],JSON.stringify(review.commands));
    assert.equal(review.commands[0].state,'TIMED_OUT');
    assert.match(review.commands[0].output,/WAITING_AFTER_TEST/);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
