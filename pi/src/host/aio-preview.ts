import {createHash} from 'node:crypto';
import {lstat,readdir,realpath,open} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';

const extensions=/\.(?:html?|css|m?js|wasm|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|json)$/i;
const safeName=/^[^\\/:*?"<>|\x00-\x1f]+$/;
export async function previewSnapshot(workspace:string,directory:unknown,denyPaths:string[]=[]){
  const permitted=(path:string)=>!denyPaths.some(denied=>{
    const rel=relative(denied,path);
    return !rel || (!isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep));
  });
  if(typeof directory!=='string'||directory.length>256||!directory.split('/').every(p=>p && !p.startsWith('.') && safeName.test(p)))throw Error('AIO_PREVIEW_DIRECTORY_REQUIRED');
  const root=await realpath(workspace);
  const base=resolve(root,directory);
  if(!permitted(base)||!relative(root,base)||!base.startsWith(root+sep))throw Error('AIO_PREVIEW_OUTSIDE_TASK');
  if(await realpath(base).catch(()=>null)!==base || !(await lstat(base)).isDirectory())throw Error('AIO_PREVIEW_DIRECTORY_REQUIRED');
  const files:{name:string;data:string}[]=[];
  const hash=createHash('sha256');
  let total=0,visited=0;
  async function visit(dir:string){
    const entries=await readdir(dir,{withFileTypes:true});
    for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name,'en'))){
      if(++visited>2048)throw Error('AIO_PREVIEW_TOO_LARGE');
      if(entry.name.startsWith('.')||entry.name==='node_modules'||!safeName.test(entry.name))continue;
      const path=join(dir,entry.name);
      if(!permitted(path))throw Error('AIO_PREVIEW_OUTSIDE_TASK');
      if(entry.isSymbolicLink() || await realpath(path)!==path)throw Error('AIO_PREVIEW_LINK');
      if(entry.isDirectory()){await visit(path);continue;}
      if(!entry.isFile()||!extensions.test(entry.name))continue;
      const info=await lstat(path);
      if(info.size>8*1024*1024||total+info.size>16*1024*1024||files.length>=256)throw Error('AIO_PREVIEW_TOO_LARGE');
      const handle=await open(path,'r');
      try{
        const current=await handle.stat();
        if(current.ino!==info.ino||current.dev!==info.dev||current.size!==info.size||current.nlink!==1||await realpath(path)!==path)throw Error('AIO_PREVIEW_CHANGED');
        const bytes=Buffer.alloc(info.size);
        let pos=0;
        while(pos<bytes.length){
          const {bytesRead}=await handle.read(bytes,pos,bytes.length-pos,pos);
          if(!bytesRead)throw Error('AIO_PREVIEW_CHANGED');
          pos+=bytesRead;
        }
        const after=await handle.stat();
        if(after.mtimeMs!==info.mtimeMs||after.size!==info.size)throw Error('AIO_PREVIEW_CHANGED');
        const name=relative(base,path).split(sep).join('/');
        hash.update(JSON.stringify([name,createHash('sha256').update(bytes).digest('hex')])+'\n');
        files.push({name,data:bytes.toString('base64')});total+=bytes.length;
      }finally{await handle.close();}
    }
  }
  await visit(base);
  if(!files.some(f=>f.name==='index.html'))throw Error('AIO_PREVIEW_INDEX_REQUIRED');
  return {files,digest:hash.digest('hex')};
}
