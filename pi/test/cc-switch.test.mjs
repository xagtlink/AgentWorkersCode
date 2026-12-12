import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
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
    received.push([id,body.model,req.headers.authorization==='Bearer fixture-'+id||req.headers['x-api-key']==='fixture-'+id]);
    if(id==='anthropic'||id==='responses')return response(res,id==='anthropic'?'claude':'codex',id,body.model);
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
    providers.anthropic={...providers.first,api:'anthropic-messages',apiKey:'fixture-anthropic',baseUrl:base+'/anthropic'};
    providers.responses={...providers.first,api:'openai-responses',apiKey:'fixture-responses',baseUrl:base+'/responses'};
    providers.bad={...providers.first,apiKey:'!never-run'};
    providers.headersOnly={headers:{'X-Test':'placeholder'}};
    writeFileSync(join(root,'models.json'),JSON.stringify({providers}));
    assert.equal(ccSwitchModels('native').entries.length,4);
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
      // Drop the HTTP reply after admission, before decoding the task ID.
      // Recovery may only use the original key, never a second submission.
      await new Promise((resolve,reject)=>{
        const req=request(origin+'/tasks',{method:'POST',headers:{authorization:'Bearer '+token,
          'content-type':'application/json','idempotency-key':requestKey}},res=>{
          res.destroy();
          if(res.statusCode>=200 && res.statusCode<300)resolve();
          else reject(new Error('unexpected admission status '+res.statusCode));
        });
        req.on('error',reject);
        req.end(JSON.stringify({...old,requestKey,model:item.modelRef}));
      });
      const {taskId}=await call('/task-requests/'+requestKey);
      assert.ok(taskId);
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
      const other=pre.models.slice(1).find(m=>m.providerRef!==item.providerRef);
      await assert.rejects(call('/tasks',{...old,requestKey,model:other.modelRef}),/IDEMPOTENCY_CONFLICT/);
      providers[item.providerName].apiKey='fixture-'+item.providerName;change();
    }
    // A task with no CC selection keeps the original environment model.
    const ordinary=await call('/tasks',{...scope,optionsRevision:pre.optionsRevision,requestKey:randomUUID(),instruction:'Say hello'});
    const deadline=Date.now()+30000;
    while(true){
      const state=await call('/tasks/'+ordinary.taskId);
      if(state.state==='SUCCEEDED')break;
      assert.ok(state.state!=='FAILED'&&Date.now()<deadline,state.reasonCode||state.state);
      await new Promise(r=>setTimeout(r,80));
    }
    assert.deepEqual(received,[['first','shared-model',true],['second','shared-model',true],['anthropic','shared-model',true],['responses','shared-model',true],['central','central',true]]);
  }finally{
    await host?.close();site.closeAllConnections();site.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env,saved);rmSync(root,{recursive:true,force:true});
  }
});

function response(res,engine,target,model){
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  function emit(type,fields){res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');}
  const text='CC-reply-'+target,id='msg_'+randomUUID();
  if(engine==='claude'){
    emit('message_start',{message:{id,type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
    emit('content_block_start',{index:0,content_block:{type:'text',text:''}});
    emit('content_block_delta',{index:0,delta:{type:'text_delta',text}});
    emit('content_block_stop',{index:0});emit('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});emit('message_stop',{});
  }else{
    const reply={id:'resp_'+randomUUID(),model,object:'response',created_at:Math.floor(Date.now()/1000)};
    const item={id,type:'message',role:'assistant',content:[{type:'output_text',text,annotations:[]}],status:'completed'};
    emit('response.created',{response:{...reply,status:'in_progress',output:[]}});
    emit('response.output_item.added',{output_index:0,item:{...item,content:[],status:'in_progress'}});
    emit('response.output_text.delta',{item_id:id,output_index:0,content_index:0,delta:text});
    emit('response.output_item.done',{output_index:0,item});
    emit('response.completed',{response:{...reply,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}});
  }
  res.end();
}

test('Pi CC states distinguish absent, overrides, commands, bad headers and unreadable catalogs',()=>{
  const dir=mkdtempSync(join(tmpdir(),'cc-pi-state-')),saved={...process.env};
  try{
    Object.assign(process.env,{SAGE_PI_CC_SWITCH:'1',PI_CODING_AGENT_DIR:dir,SAGE_PI_MODEL_SOURCE:'environment',SAGE_PI_CLOUD_DEV:'0'});
    const status=()=>ccSwitchModels('native').status;
    const write=data=>writeFileSync(join(dir,'models.json'),data);
    assert.equal(status().state,'empty');
    write('{}');assert.equal(status().reason,'empty');
    write('{"providers":{"only":{"modelOverrides":{}}}}');assert.equal(status().reason,'no-models');
    write('{"providers":{"one":{"apiKey":"!bad","models":[{"id":"a"}]}}}');assert.equal(status().reason,'command');
    write('{"providers":{"one":{"apiKey":"fixture","headers":{"extra":"x"},"models":[{"id":"a"}]}}}');
    assert.equal(status().reason,'unsupported');
    write('{');assert.equal(status().state,'unavailable');
    write(' '.repeat(1048577));assert.equal(status().state,'unavailable');
    process.env.SAGE_PI_CLOUD_DEV='1';assert.equal(status().state,'disabled');
  }finally{
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env,saved);rmSync(dir,{recursive:true,force:true});
  }
});
