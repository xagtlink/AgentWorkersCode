import {fork} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type {ServerResponse} from 'node:http';
import {digest,id,type Row,type Store} from './store.js';

type Kind='browser'|'window';
function kindOf(value:unknown):Kind {if(value==='browser'||value==='window')return value;throw Error('INVALID_SURFACE_KIND');}

class Helper {
  readonly events=new EventEmitter();
  private readonly child;
  private finished:Promise<void>;
  private closing=false;
  private pending=new Map<string,{resolve:(v:any)=>void;reject:(e:Error)=>void}>();
  constructor(){
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|COMSPEC|ProgramFiles(?:\(x86\))?|ProgramData|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOME|LANG|PLAYWRIGHT_BROWSERS_PATH)$/i.test(key)));
    this.child=fork(fileURLToPath(new URL('surface-child.js',import.meta.url)),[],{env,execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
    this.child.on('message',(msg:any)=>{
      if(msg.jpeg){this.events.emit('frame',msg.jpeg);return;}
      const request=this.pending.get(msg.id);
      if(!request)return;
      this.pending.delete(msg.id);
      if(msg.error) request.reject(Error(msg.error));else request.resolve(msg.value);
    });
    const ended=()=>{
      for(const p of this.pending.values())p.reject(Error('SURFACE_CLOSED'));
      this.pending.clear();this.events.emit('closed');
    };
    this.finished=new Promise(resolve=>{
      const finish=()=>{this.child.off('exit',finish);this.child.off('error',finish);ended();resolve();};
      // On Windows an explicitly disconnected fork with ignored stdio can emit
      // exit without close. Wait for process exit to confirm input has stopped.
      this.child.once('exit',finish);this.child.once('error',finish);
    });
  }
  async call(op:string,args:Row={}):Promise<any>{
    if(!this.child.connected)throw Error('SURFACE_CLOSED');
    const requestId=randomUUID();
    const timer=setTimeout(()=>this.close(),15000);
    try{return await new Promise((resolve,reject)=>{
      this.pending.set(requestId,{resolve,reject});
      this.child.send({...args,op,id:requestId},err=>{if(err){this.pending.delete(requestId);reject(Error('SURFACE_CLOSED'));}});
    });}finally{clearTimeout(timer);}
  }
  close(){if(this.closing)return this.finished;this.closing=true;
    if(this.child.connected)this.child.disconnect();
    const timer=setTimeout(()=>{if(this.child.exitCode===null)this.child.kill();},2000);
    timer.unref();void this.finished.then(()=>clearTimeout(timer));return this.finished;}
}
type Surface={task:string;kind:Kind;session:string;epoch:string;owner:'human'|'pi';client:string;title:string;allowInput:boolean;
  helper:Helper;busy?:Promise<unknown>;changing?:boolean;ready:boolean;key?:string;expires?:NodeJS.Timeout;viewers:Set<ServerResponse>;frame?:string};

export class TaskSurfaces {
  private sessions=new Map<string,Surface>();
  constructor(private readonly store:Store){}
  private key(task:string,kind:Kind){return task+'/'+kind;}
  private info(s:Surface,client?:string){return {kind:s.kind,session:s.session,epoch:s.epoch,owner:s.owner,mine:s.owner==='human'&&s.client===client,title:s.title,allowInput:s.allowInput};}
  list(task:string,client:string){return [...this.sessions.values()].filter(s=>s.task===task && s.ready).map(s=>this.info(s,client));}
  async windows(){
    if(process.platform!=='win32')throw Error('WINDOWS_DESKTOP_REQUIRED');
    const helper=new Helper();try{return await helper.call('windows');}finally{helper.close();}
  }
  private drop(s:Surface){
    if(this.sessions.get(this.key(s.task,s.kind))!==s)return;
    s.ready=false;clearTimeout(s.expires);
    for(const res of s.viewers)res.end();
    return s.helper.close().then(()=>{
      const key=this.key(s.task,s.kind);
      if(this.sessions.get(key)!==s)return;
      this.sessions.delete(key);
      this.store.event(this.store.task(s.task),'SURFACE_CLOSED',{surface:s.kind,session:s.session});
    });
  }
  close(task?:string){return Promise.all([...this.sessions.values()].filter(s=>!task||task===s.task).map(s=>this.drop(s)));}
  async dispatch(task:Row,input:Row,client:string,hostPort:number){
    const kind=kindOf(input.kind),key=this.key(task.taskId,kind);
    let s=this.sessions.get(key);
    const human=client!=='pi';
    if(input.action==='open' && human){
      if(s)throw Error('SURFACE_ALREADY_OPEN');
      const targetKey=kind==='window'?String(input.target?.pid)+'/'+String(input.target?.windowId):undefined;
      if(targetKey && [...this.sessions.values()].some(other=>other.key===targetKey))throw Error('WINDOW_ALREADY_SHARED');
      const entry:Surface={task:task.taskId,kind,session:randomUUID(),epoch:randomUUID(),owner:'human',client,ready:false,allowInput:kind==='browser'||input.allowInput===true,
        title:'',helper:new Helper(),key:targetKey,viewers:new Set()};
      this.sessions.set(key,entry);
      entry.helper.events.once('closed',()=>{void this.drop(entry);});
      entry.helper.events.on('frame',(jpeg:string)=>{
        entry.frame=jpeg;
        for(const res of entry.viewers)if(!res.destroyed && !res.writableNeedDrain)res.write(jpeg+'\n');
      });
      try{
        const result=await entry.helper.call('open',{kind,url:input.url,hostPort,target:input.target});
        if(this.sessions.get(key)!==entry)throw Error('SURFACE_CLOSED');
        entry.ready=true;entry.title=result.title||result.url;
        if(kind==='window')entry.expires=setTimeout(()=>this.drop(entry),10*60_000);
        return this.info(entry,client);
      }catch(e){this.drop(entry);throw e;}
    }
    if(!s?.ready)throw Error('SURFACE_NOT_SHARED');
    if(input.action==='observe' && !human && s.owner!=='pi')throw Error('HUMAN_IN_CONTROL');
    if(input.action!=='observe' && (s.session!==input.session||s.epoch!==input.epoch))throw Error('SURFACE_TARGET_CHANGED');
    if(human && input.action==='close'){await this.drop(s);return {closed:true};}
    if(s.changing)throw Error('CONTROL_CHANGED');
    if(human && ['take','give'].includes(input.action)){
      if(input.action==='give' && (s.owner!=='human'||s.client!==client))throw Error('CONTROL_CHANGED');
      s.changing=true;s.epoch=randomUUID();
      await s.busy?.catch(()=>{});
      if(!s.ready || this.sessions.get(key)!==s)throw Error('SURFACE_CLOSED');
      s.owner=input.action==='take'?'human':'pi';s.client=client;s.changing=false;
      return this.info(s,client);
    }
    if(!['observe','click','fill','point'].includes(input.action))throw Error('UNSUPPORTED_SURFACE_ACTION');
    if(input.action!=='observe' && (!s.allowInput || (human?s.owner!=='human'||s.client!==client:s.owner!=='pi')))throw Error('INPUT_NOT_GRANTED');
    if(human && input.action==='observe' && (s.owner!=='human'||s.client!==client))throw Error('CONTROL_CHANGED');
    if(s.busy)throw Error('SURFACE_BUSY');
    const fence=s.epoch;
    const action=s.helper.call('act',{input});
    s.busy=action;
    try{
      const result=await action;
      if(!s.ready || this.sessions.get(key)!==s || fence!==s.epoch)throw Error('CONTROL_CHANGED');
      return {...this.info(s,client),...result};
    }finally{s.busy=undefined;}
  }
  // Persist only operation identity and disposition. Never journal page contents,
  // text input or desktop frames. An unresolved dispatch must not run again.
  async operation(task:Row,body:Row,client:string,hostPort:number){
    const fingerprint=digest({...body,client,task:task.taskId});
    const request={surfaceDigest:fingerprint};
    const previous=this.store.operation(id(body.requestKey));
    if(previous){
      if(previous.bodyDigest!==digest(request))throw Error('IDEMPOTENCY_CONFLICT');
      if(previous.state==='FAILED')throw Error(previous.reasonCode);
      if(previous.state!=='APPLIED')throw Error('SURFACE_OPERATION_UNCONFIRMED');
      return {replayed:true,requestKey:body.requestKey};
    }
    if(body.turn!==task.currentCommandId)throw Error('NATIVE_TARGET_CHANGED');
    const op=this.store.accept(body.requestKey,task.taskId,request,{kind:'SURFACE_ACTION',state:'DISPATCHING',turn:body.turn,segmentId:task.segmentId});
    try{
      const value=await this.dispatch(task,body,client,hostPort);
      op.state='APPLIED';return value;
    }catch(e){
      op.reasonCode=e instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(e.message)?e.message:'SURFACE_OPERATION_UNCONFIRMED';
      op.state=['CONTROL_CHANGED','SURFACE_CLOSED','SURFACE_OPERATION_UNCONFIRMED'].includes(op.reasonCode)?'UNKNOWN':'FAILED';
      throw Error(op.reasonCode);
    }finally{
      this.store.saveOperation(op);
      this.store.event(task,'SURFACE_ACTION',{requestKey:op.requestKey,action:body.action,surface:body.kind,turn:body.turn,status:op.state});
    }
  }
  async frames(task:string,session:string,res:ServerResponse){
    const s=this.sessions.get(this.key(task,'browser'));
    if(!s?.ready||s.session!==session)throw Error('SURFACE_TARGET_CHANGED');
    res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.flushHeaders();
    s.viewers.add(res);
    res.once('close',()=>{
      s.viewers.delete(res);
      if(!s.viewers.size){s.frame=undefined;void s.helper.call('stream',{on:false}).catch(()=>{});}
    });
    if(s.frame)res.write(s.frame+'\n');
    if(s.viewers.size===1)await s.helper.call('stream',{on:true}).catch(()=>res.end());
  }
}
