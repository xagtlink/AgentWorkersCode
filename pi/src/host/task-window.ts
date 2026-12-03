import {CuaDriver,ActionTarget,ClickPosition,InputDeliveryMode,ActionEffect} from '@trycua/cua-driver';
import {randomUUID} from 'node:crypto';
import koffi from 'koffi';

type Target={pid:number;windowId:string;appName:string;title:string};
const kernel=koffi.load('kernel32.dll');
const user=koffi.load('user32.dll');
const openProcess=kernel.func('void * __stdcall OpenProcess(uint32_t, int, uint32_t)');
const wait=kernel.func('uint32_t __stdcall WaitForSingleObject(void *, uint32_t)');
const release=kernel.func('int __stdcall CloseHandle(void *)');
const desktop=user.func('void * __stdcall OpenInputDesktop(uint32_t,int,uint32_t)');
const name=user.func('int __stdcall GetUserObjectInformationW(void *,int,void *,uint32_t,void *)');
const closeDesktop=user.func('int __stdcall CloseDesktop(void *)');

function requireInteractiveDesktop(){
  const handle=desktop(0,0,1);
  if(!handle)throw Error('DESKTOP_LOCKED');
  try{
    const buf=Buffer.alloc(512);
    if(!name(handle,2,buf,buf.length,Buffer.alloc(4)) || buf.toString('utf16le').split('\0')[0].toLowerCase()!=='default') throw Error('DESKTOP_LOCKED');
  }finally{closeDesktop(handle);}
}
export class TaskWindow {
  private readonly driver=CuaDriver.create();
  private processHandle:unknown;
  private target?:Target;
  private observation='';
  private tokens=new Map<string,string>();
  async windows(pid?:number){
    requireInteractiveDesktop();
    const result=await this.driver.listWindows({pid,onScreenOnly:true});
    return result.windows.filter(w=>w.pid && w.title && w.isOnScreen && !w.minimized)
      .map(w=>({pid:w.pid!,windowId:String(w.windowId),appName:w.appName,title:w.title}));
  }
  async open(target:Target){
    if(!Number.isSafeInteger(target.pid)||target.pid<=0||!/^\d+$/.test(target.windowId))throw Error('INVALID_WINDOW');
    this.processHandle=openProcess(0x100000,0,target.pid);
    if(!this.processHandle)throw Error('WINDOW_ACCESS_DENIED');
    this.target=target;
    await this.check();
    return {title:target.title};
  }
  private async check(){
    const t=this.target!;
    if(wait(this.processHandle,0)!==258 || !(await this.windows(t.pid)).some(w=>w.windowId===t.windowId && w.appName===t.appName && w.title===t.title))throw Error('WINDOW_CHANGED');
    return {pid:t.pid,windowId:BigInt(t.windowId)};
  }
  async observe(){
    this.tokens.clear();this.observation='';
    const target=await this.check();
    const state=await this.driver.getWindowState({...target,treeFormat:'elements',fullOutput:true,includeAccessibilityTree:true,includeScreenshot:false,maxElements:160,maxDepth:16});
    if(state.pid!==target.pid || state.windowId!==target.windowId || state.degraded)throw Error('WINDOW_OBSERVATION_UNAVAILABLE');
    const elements=(state.elements||[]).filter(e=>!e.isPassword).map((e,i)=>{
      const id=String(i);
      if(e.elementToken && e.enabled!==false && !state.truncated) this.tokens.set(id,e.elementToken);
      return {id,role:e.role,label:(e.label||'').slice(0,200),actionable:this.tokens.has(id)};
    });
    for(const [i,row] of (state.observations||[]).slice(0,160).entries()){
      if(!['text','label','static','statusbar','heading'].includes(row.role.toLowerCase()) || !row.label)continue;
      elements.push({id:'read-'+i,role:row.role,label:row.label.slice(0,200),actionable:false});
    }
    this.observation=randomUUID();
    return {title:this.target!.title,observation:this.observation,elements,truncated:!!state.truncated};
  }
  async act(input:Record<string,any>){
    if(input.action==='observe')return this.observe();
    if(input.action!=='click')throw Error('UNSUPPORTED_SURFACE_ACTION');
    if(!this.observation || this.observation!==input.observation)throw Error('OBSERVATION_EXPIRED');
    const token=this.tokens.get(input.element);
    if(!token)throw Error('ELEMENT_NOT_FOUND');
    this.observation='';
    const target=await this.check();
    const result=await this.driver.click({target:new ActionTarget.Window(target),position:new ClickPosition.Element({elementToken:token}),deliveryMode:InputDeliveryMode.Background});
    if(result.error || result.effect===ActionEffect.Refused)throw Error('NATIVE_INPUT_REFUSED');
    return {...await this.observe(),delivery:ActionEffect[result.effect]};
  }
  async close(){
    if(this.processHandle)release(this.processHandle);
    await this.driver.shutdown();
    if('uniffiDestroy' in this.driver && typeof this.driver.uniffiDestroy==='function')this.driver.uniffiDestroy();
  }
}
