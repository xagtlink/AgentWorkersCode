import type {TaskBrowser} from './task-browser.js';
import type {TaskWindow} from './task-window.js';

let browser:TaskBrowser|undefined, native:TaskWindow|undefined;
const send=(data:unknown)=>{if(process.connected)process.send!(data as object);};
async function close(){try{await browser?.close();await native?.close();}finally{process.exit();}}
process.once('disconnect',()=>{void close();});
process.on('message',async(msg:any)=>{
  try {
    let value;
    if(msg.op==='open' && msg.kind==='browser'){
      browser=new (await import('./task-browser.js')).TaskBrowser();
      value=await browser.open(msg.url,msg.hostPort,jpeg=>send({jpeg}),msg.container);
    }else if(msg.op==='windows' || msg.op==='open' && msg.kind==='window'){
      if(process.platform!=='win32')throw Error('WINDOWS_DESKTOP_REQUIRED');
      native??=new (await import('./task-window.js')).TaskWindow();
      value=msg.op==='windows'?await native.windows():await native.open(msg.target);
    }else if(msg.op==='stream') await browser?.stream(msg.on);
    else if(msg.op==='act')value=await (browser||native)!.act(msg.input);
    else throw Error('UNSUPPORTED_SURFACE_ACTION');
    send({id:msg.id,value});
  }catch(e){
    const message=e instanceof Error?e.message:'';
    const code=/^[A-Z][A-Z0-9_]+$/.test(message)?message:
      /Executable doesn't exist/.test(message)?'CHROMIUM_INSTALL_REQUIRED':'SURFACE_OPERATION_UNCONFIRMED';
    send({id:msg.id,error:code});
  }
});
