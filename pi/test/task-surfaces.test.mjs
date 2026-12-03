import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskSurfaces} from '../dist/host/task-surfaces.js';
import {Store} from '../dist/host/store.js';

test('browser leases, old observations and duplicate requests use the same task page',
  {skip:process.env.SAGE_TEST_BROWSER!=='1'},async()=>{
    const dir=mkdtempSync(join(tmpdir(),'sage-browser-'));
    const store=new Store(dir),surfaces=new TaskSurfaces(store);
    const task={taskId:'fixture',currentCommandId:'turn',segmentId:'segment'};
    store.save(task);
    let count=0;
    const site=createServer((req,res)=>{
      if(req.url==='/count'){res.end(String(++count));return;}
      res.setHeader('content-type','text/html');res.end('<button onclick="fetch(\'/count\')">Count</button>');
    });
    await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
    const body=(action,extra={})=>({kind:'browser',turn:'turn',requestKey:randomUUID(),action,...extra});
    const run=(input,actor='desktop')=>surfaces.operation(task,input,actor,0);
    const ids=s=>({epoch:s.epoch,session:s.session});
    try{
      const s=await run(body('open',{url:'http://127.0.0.1:'+site.address().port}));
      await assert.rejects(run(body('observe'),'pi'),/HUMAN_IN_CONTROL/);
      const granted=await run(body('give',ids(s)));
      const before=await run(body('observe'),'pi');
      await assert.rejects(run(body('click',{...ids(s),element:'0',observation:before.observation}),'pi'),/SURFACE_TARGET_CHANGED/);
      const click=body('click',{...ids(granted),element:'0',observation:before.observation});
      await run(click,'pi');
      assert.equal((await run(click,'pi')).replayed,true);
      await assert.rejects(run({...click,element:'1'},'pi'),/IDEMPOTENCY_CONFLICT/);
      await assert.rejects(run({...click,requestKey:randomUUID()},'pi'),/OBSERVATION_EXPIRED/);
      const held=await run(body('take',ids(granted)),'second-client');
      assert.equal(surfaces.list(task.taskId,'desktop')[0].mine,false);
      assert.equal(held.mine,true);
      await assert.rejects(run(body('observe'),'pi'),/HUMAN_IN_CONTROL/);
      assert.equal(count,1);
      await run(body('close',ids(held)),'second-client');
      assert.deepEqual(surfaces.list(task.taskId,'desktop'),[]);
    }finally{await surfaces.close();site.closeAllConnections();await new Promise(done=>site.close(done));store.close();rmSync(dir,{recursive:true,force:true});}
  });
