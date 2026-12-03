import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AioSandboxes,aioImage} from '../dist/host/aio-sandbox.js';
import {Store} from '../dist/host/store.js';

test('a reopened Pi ledger reaps its abandoned AIO allocation and leaves another store alone',
  {skip:process.env.SAGE_TEST_AIO!=='1',timeout:90000},async()=>{
    const root=await mkdtemp(join(tmpdir(),'sage-aio-recovery-'));
    const state=join(root,'state'),session=randomUUID(),foreign=randomUUID();
    const engine=process.platform==='win32'?'npipe:////./pipe/docker_engine':'unix:///var/run/docker.sock';
    const docker=(...args)=>execFileSync('docker',['--host',engine,...args],{encoding:'utf8',windowsHide:true,timeout:10000}).trim();
    const matching=owner=>docker('ps','-aq','--no-trunc','--filter','label=sage.pi.store='+owner,'--filter','label=sage.pi.surface='+session);
    let store=new Store(state),pool=new AioSandboxes(store);
    const owner=store.identity.storeId;
    try{
      await mkdir(join(root,'site'));await writeFile(join(root,'site','index.html'),'recovery');
      const other=docker('create','--network','none','--label','sage.pi.store='+foreign,'--label','sage.pi.surface='+session,aioImage);
      const allocated=await pool.provision(session,'test-recovery',root,'site');
      assert.equal(matching(owner),allocated.container);
      await pool.shutdown();store.close();
      store=new Store(state);pool=new AioSandboxes(store);
      for(let n=0;n<150&&store.db.prepare('SELECT session FROM aio_leases').get();n++)await delay(100);
      assert.equal(store.db.prepare('SELECT session FROM aio_leases').get(),undefined);
      assert.equal(matching(owner),'');
      assert.equal(matching(foreign),other);
    }finally{
      await pool.shutdown();store.close();
      for(const label of [owner,foreign]){
        const id=matching(label);
        if(/^[a-f0-9]{64}$/.test(id))docker('rm','-f',id);
      }
      await rm(root,{recursive:true,force:true});
    }
  });
