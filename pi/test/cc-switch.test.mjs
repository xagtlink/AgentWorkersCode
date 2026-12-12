import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ccSwitchModels } from '../dist/host/cc-switch.js';
import { PiHost } from '../dist/host/server.js';

test('native Pi uses only the selected CC provider for equal model IDs, never overrides central or member',async()=>{
  const root=mkdtempSync(join(tmpdir(),'cc-pi-')),project=join(root,'project'),saved={...process.env};
  const received=[];
  const site=createServer(async(req,res)=>{
    const chunks=[];for await(const ch of req) chunks.push(ch);
    const body=JSON.parse(Buffer.concat(chunks));
    const id=req.url.split('/')[1];
    received.push([id,body.model,req.headers.authorization==='Bearer fixture-'+id]);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const chunk={id:'test',object:'chat.completion.chunk',created:1,model:body.model};
    for(const [delta,finish_reason] of [[{role:'assistant',content:'local reply'},null],[{},'stop']]){
      res.write('data: '+JSON.stringify({...chunk,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  let host;
  try{
    await new Promise(r=>site.listen(0,'127.0.0.1',r));
    const base='http://127.0.0.1:'+site.address().port;
    Object.assign(process.env,{SAGE_PI_CC_SWITCH:'1',SAGE_PI_MODEL_SOURCE:'custom',SAGE_PI_CLOUD_DEV:'0',
      MODEL_DEFAULT_MODEL:'central',MODEL_BASE_URL:base+'/central',MODEL_API_KEY:'fixture-central',
      PI_CODING_AGENT_DIR:root,PI_MODELS:'[]'});
    const providers={};
    for (const id of ['first','second']) providers[id]={api:'openai-completions',baseUrl:base+'/'+id,
      apiKey:'fixture-'+id,models:[{id:'shared-model'}]};
    providers.bad={...providers.first,apiKey:'!never-run'};
    providers.headersOnly={headers:{'X-Test':'placeholder'}};
    writeFileSync(join(root,'models.json'),JSON.stringify({providers}));
    assert.equal(ccSwitchModels('native').entries.length,2);
    assert.equal(ccSwitchModels('macos-runner-v1').entries.length,0);
    process.env.SAGE_PI_MODEL_SOURCE='member';
    assert.equal(ccSwitchModels('native').entries.length,0);
    process.env.SAGE_PI_MODEL_SOURCE='custom';
    mkdirSync(project);
    const git=(...args)=>execFileSync('git',['-C',project,...args],{stdio:'ignore'});
    git('init');git('-c','user.name=wuzf','-c','user.email=wuzhangf@gmail.com','commit','--allow-empty','-m','fixture');
    const token=randomUUID();
    host=new PiHost({state:join(root,'host'),token,executionProfile:'native'});
    host.register('demo',project);
    const origin='http://127.0.0.1:'+await host.listen()+'/local/v1';
    async function call(path,body) {
      const response=await fetch(origin+path,{method:body?'POST':'GET',
        headers:{authorization:'Bearer '+token,'content-type':'application/json',...(body?.requestKey?{'idempotency-key':body.requestKey}:{})},
        body:body?JSON.stringify(body):undefined});
      const result=await response.json();
      assert.ok(response.ok,result.code);
      return result;
    }
    const scope={projectId:'demo',engineId:'sage-pi'};
    const pre=await call('/task-preflights',scope);
    assert.equal(pre.models[0].modelRef,'central');
    assert.doesNotMatch(JSON.stringify(pre),/fixture-first|fixture-second/);
    assert.equal(pre.ccSwitch.state,'ready');
    assert.notEqual(pre.models[1].providerRef,pre.models[2].providerRef);
    const change=()=>writeFileSync(join(root,'models.json'),JSON.stringify({providers}));
    const old={...scope,requestKey:randomUUID(),optionsRevision:pre.optionsRevision,model:pre.models[1].modelRef,instruction:'Say hello'};
    providers.first.apiKey='fixture-rotated';change();
    await assert.rejects(call('/tasks',old),/PREFLIGHT_CHANGED/);
    providers.first.apiKey='fixture-first';change();
    await assert.rejects(call('/tasks',{...old,effort:'unsupported'}),/MODEL_EFFORT_UNSUPPORTED/);
    for (const item of pre.models.slice(1)) {
      const requestKey=randomUUID();
      const {taskId}=await call('/tasks',{...scope,requestKey,optionsRevision:pre.optionsRevision,model:item.modelRef,instruction:'Say hello'});
      const start=Date.now();
      while(true){
        const state=await call('/tasks/'+taskId);
        if(state.state==='SUCCEEDED') break;
        assert.ok(state.state!=='FAILED' && Date.now()-start<20000, state.reasonCode || state.state);
        await new Promise(r=>setTimeout(r,60));
      }
      const view=await call('/tasks/'+taskId+'/workbench-view');
      assert.equal(view.binding.actualModel,'shared-model');
      assert.equal(view.binding.providerName,item.providerName);
      assert.doesNotMatch(JSON.stringify(host.store.task(taskId)),/fixture-first|fixture-second|127\.0\.0\.1:/);
      providers[item.providerName].apiKey='fixture-changed';change();
      assert.equal((await call('/tasks/'+taskId+'/workbench-view')).binding.state,'unavailable');
      assert.equal((await call('/tasks',{...old,requestKey,model:item.modelRef})).taskId,taskId);
      await assert.rejects(call('/tasks',{...old,requestKey,model:'other'}),/IDEMPOTENCY_CONFLICT/);
      providers[item.providerName].apiKey='fixture-'+item.providerName;change();
    }
    assert.deepEqual(received,[['first','shared-model',true],['second','shared-model',true]]);
  }finally{
    await host?.close();site.closeAllConnections();site.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env,saved);rmSync(root,{recursive:true,force:true});
  }
});
