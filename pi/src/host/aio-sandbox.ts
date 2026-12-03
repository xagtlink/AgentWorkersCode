import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import type {ConnectOverCDPTransport} from 'playwright-core';
import type {Store} from './store.js';
import {previewSnapshot} from './aio-preview.js';

// Pinned upstream agent-infra/sandbox 1.11.0 image.
export const aioImage='ghcr.io/agent-infra/sandbox@sha256:6328d7fd2f0ff0b4c147c3d05b3df1ce331f4a482eb6e550ecd64ed1fcf906e7';
export const previewUrl='http://127.0.0.1:4173/index.html';
const engine=process.platform==='win32'?'npipe:////./pipe/docker_engine':'unix:///var/run/docker.sock';
const seccomp=fileURLToPath(new URL('../../resources/aio/chromium-seccomp.json',import.meta.url));
function docker(args:string[]){
  const bins=process.platform==='win32' ? [
    join(process.env.ProgramFiles||'C:/Program Files','Docker/Docker/resources/bin/docker.exe'),
    join(process.env.LOCALAPPDATA||'','Programs/DockerDesktop/resources/bin/docker.exe')
  ]:[];
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|HOME|USERPROFILE|SystemRoot|TEMP|TMP|LOCALAPPDATA|APPDATA)$/i.test(k)));
  return spawn(bins.find(existsSync)||'docker',['--host',engine,...args],{env,windowsHide:true,stdio:'pipe'});
}
async function command(args:string[],code:string,input?:string){
  const child=docker(args);
  const timer=setTimeout(()=>child.kill(),45000);
  try{return await new Promise<string>((ok,fail)=>{
    let out='';
    child.stdout.setEncoding('utf8').on('data',chunk=>{out+=chunk;if(out.length>65536)child.kill();});
    child.stderr.resume();
    child.stdin.on('error',()=>{});
    child.once('error',()=>fail(Error('AIO_DOCKER_UNAVAILABLE')));
    child.once('close',status=>status===0?ok(out.trim()):fail(Error(code)));
    child.stdin.end(input);
  });}finally{clearTimeout(timer);}
}
const stageScript=`import sys,json,base64,pathlib
root=pathlib.Path('/srv/sage-preview')
for f in json.load(sys.stdin):
    path=root/f['name']
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_bytes(base64.b64decode(f['data']))
`;

// Ledger the allocation intent before Docker can create anything. A subsequent
// host holding this store's exclusive lock can reap an interrupted allocation.
export class AioSandboxes {
  private pending=new Set<string>();
  private recovery?:Promise<void>;
  private retry?:NodeJS.Timeout;
  private stopped=false;
  constructor(private store:Store){
    store.db.exec('CREATE TABLE IF NOT EXISTS aio_leases(session TEXT PRIMARY KEY)');
    for(const row of store.db.prepare('SELECT session FROM aio_leases').all())this.pending.add(String(row.session));
    this.reconcile();
  }
  private reconcile(){
    if(this.recovery||!this.pending.size||this.stopped)return;
    this.recovery=(async()=>{
      for(const session of [...this.pending]){
        try{await this.remove(session);}catch{/* Keep the lease for the next sweep. */}
      }
    })().finally(()=>{
      this.recovery=undefined;
      if(this.pending.size&&!this.stopped)this.retry=setTimeout(()=>this.reconcile(),30000).unref();
    });
  }
  private labels(session:string){return ['sage.pi.store='+this.store.identity.storeId,'sage.pi.surface='+session];}
  async provision(session:string,task:string,workspace:string,directory:unknown,denyPaths?:string[]){
    const snapshot=await previewSnapshot(workspace,directory,denyPaths);
    await command(['version','--format','{{.Server.Version}}'],'AIO_DOCKER_UNAVAILABLE');
    await command(['image','inspect','--format','{{.Id}}',aioImage],'AIO_IMAGE_REQUIRED');
    this.store.db.prepare('INSERT INTO aio_leases(session) VALUES (?)').run(session);
    const labels=[...this.labels(session),'sage.pi.task='+task].flatMap(label=>['--label',label]);
    const container=await command(['run','-d','--rm','--pull=never',...labels,'--network','none',
      '--security-opt','seccomp='+seccomp,'--memory','3g','--cpus','2','--pids-limit','512','--shm-size','512m',
      '--tmpfs','/srv/sage-preview:rw,noexec,nosuid,nodev,size=24m,mode=1777',
      '-e','DISABLE_JUPYTER=true','-e','DISABLE_CODE_SERVER=true',aioImage],'AIO_ALLOCATION_FAILED');
    if(!/^[a-f0-9]{64}$/.test(container))throw Error('AIO_ALLOCATION_FAILED');
    // Keep the lifetime bounded even if the owning Host dies and never reopens its ledger.
    await command(['exec','--user','0','-d',container,'sh','-c','sleep 1800 && kill -TERM 1'],'AIO_ALLOCATION_FAILED');
    await command(['exec','-i',container,'python3','-c',stageScript],'AIO_STAGE_FAILED',JSON.stringify(snapshot.files));
    await command(['exec','-d',container,'python3','-m','http.server','4173','--bind','127.0.0.1','--directory','/srv/sage-preview'],'AIO_STAGE_FAILED');
    return {container,snapshotDigest:snapshot.digest};
  }
  private async remove(session:string){
    const filters=this.labels(session).flatMap(label=>['--filter','label='+label]);
    const ids=(await command(['ps','-aq','--no-trunc',...filters],'AIO_CLEANUP_PENDING')).split(/\s+/).filter(Boolean);
    for(const id of ids){
      if(!/^[a-f0-9]{64}$/.test(id))throw Error('AIO_CLEANUP_PENDING');
      await command(['rm','-f',id],'AIO_CLEANUP_PENDING');
    }
    this.store.db.prepare('DELETE FROM aio_leases WHERE session=?').run(session);
    this.pending.delete(session);
  }
  async release(session:string){
    if(!this.store.db.prepare('SELECT session FROM aio_leases WHERE session=?').get(session))return;
    try{await this.remove(session);}catch(e){this.pending.add(session);this.reconcile();throw e;}
  }
  async shutdown(){this.stopped=true;clearTimeout(this.retry);await this.recovery;}
}

// Transport uses only the container's loopback CDP socket and Docker exec
// stdio. No browser or AIO management port is published on the host.
const relay=String.raw`
const readline=require('node:readline');
(async()=>{
  const deadline=Date.now()+60000;
  let endpoint;
  while(Date.now()<deadline){
    try{endpoint=(await (await fetch('http://127.0.0.1:9222/json/version')).json()).webSocketDebuggerUrl;if(endpoint)break;}catch{}
    await new Promise(r=>setTimeout(r,250));
  }
  if(!endpoint)process.exit(2);
  const ws=new WebSocket(endpoint);
  ws.onopen=()=>{
    console.log('READY');
    const input=readline.createInterface({input:process.stdin});
    input.on('line',line=>ws.send(line));input.once('close',()=>ws.close());
  };
  ws.onmessage=ev=>process.stdout.write(ev.data+'\n');
  ws.onclose=()=>process.exit();ws.onerror=()=>process.exit(2);
})().catch(()=>process.exit(2));
`;
export async function aioTransport(container:string):Promise<ConnectOverCDPTransport>{
  if(!/^[a-f0-9]{64}$/.test(container))throw Error('AIO_INVALID_CONTAINER');
  const child=docker(['exec','-i',container,'node','-e',relay]);
  const lines=createInterface({input:child.stdout});
  child.stderr.resume();child.stdin.on('error',()=>{});
  const transport:ConnectOverCDPTransport={
    send(message){if(child.stdin.writable)child.stdin.write(JSON.stringify(message)+'\n');},
    close(){child.stdin.end();child.kill();}
  };
  await new Promise<void>((ok,fail)=>{
    const timeout=setTimeout(()=>{transport.close();fail(Error('AIO_BROWSER_UNAVAILABLE'));},65000);
    const ended=()=>{clearTimeout(timeout);fail(Error('AIO_BROWSER_UNAVAILABLE'));transport.onclose?.();};
    child.once('error',ended);child.once('close',ended);
    lines.on('line',line=>{
      if(line==='READY'){clearTimeout(timeout);ok();return;}
      try{transport.onmessage?.(JSON.parse(line));}catch{transport.close();}
    });
  });
  return transport;
}
