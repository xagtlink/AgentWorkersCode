import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { hash, type Row, type Store } from './store.js';
import { redact, workspaceReview } from './workspace-review.js';

const run = promisify(execFile);
const patchBudget = 192 * 1024;
type Entry = {path:string; status:string};
export interface ReviewCheckpoint {
  tree: string | null;
  entries: Entry[];
  bounded: boolean;
  freshCheckout?: true;
}

function git(root:string,args:string[],signal:AbortSignal,index?:string) {
  return run('git',['--no-pager','--literal-pathspecs','-C',root,...args],{
    signal, encoding:'utf8', windowsHide:true, maxBuffer:patchBudget,
    env:{...process.env, LC_ALL:'C', ...(index ? {GIT_INDEX_FILE:index} : {})}
  }).then(r=>r.stdout);
}

// Build a Git tree from the task base and its publishable changes. Keeping the
// real index out of this operation also preserves a user's partially staged file.
export async function captureCheckpoint(store:Store,task:Row,side:'start'|'end',freshCheckout=false):Promise<ReviewCheckpoint> {
  let directory:string|undefined;
  try {
    const signal = AbortSignal.timeout(20000);
    const root=await realpath(task.workspace);
    const owned=await realpath(join(store.directory,'workspaces'));
    if (relative(owned,root)!==task.taskId || !/^[0-9a-f]{40,64}$/.test(task.baseCommit)) throw Error('OWNED_WORKSPACE_REQUIRED');
    const common=(await git(root,['rev-parse','--path-format=absolute','--git-common-dir'],signal)).trim();
    if (await realpath(common)!==join(root,'.git')) throw Error('OWNED_GIT_DIRECTORY_REQUIRED');
    if (freshCheckout) {
      const tree=(await git(root,['rev-parse',task.baseCommit+'^{tree}'],signal)).trim();
      if(!/^[a-f0-9]{40,64}$/.test(tree))throw Error('INVALID_REVIEW_TREE');
      return {tree,entries:[],bounded:false,freshCheckout:true};
    }
    directory = await mkdtemp(join(resolve(store.directory),'review-index-'));
    const index = join(directory,'index');
    await git(root,['read-tree',task.baseCommit],signal,index);
    const {files,bounded} = await workspaceReview(store,task,index);
    const patches = files.filter(f=>f.status==='AVAILABLE' && f.patch);
    let tree: string;
    if (patches.length) {
      const input=join(directory,'changes.patch');
      await writeFile(input,patches.map(f=>f.patch).join(''),{mode:0o600});
      await git(task.workspace,['apply','--cached','--whitespace=nowarn',input],signal,index);
      tree = (await git(task.workspace,['write-tree'],signal,index)).trim();
    } else {
      tree = (await git(task.workspace,['rev-parse',task.baseCommit+'^{tree}'],signal)).trim();
    }
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw Error('INVALID_REVIEW_TREE');
    // The task checkout owns these private refs; GC must retain the trees
    // even if the agent commits or moves its own branch during a turn.
    const ref='refs/sage/reviews/'+hash(task.taskId+'\0'+task.currentCommandId)+'/'+side;
    await git(task.workspace,['update-ref',ref,tree],signal);
    return {tree,entries:files.map(({path,status})=>({path,status})),bounded};
  } catch {
    return {tree:null,entries:[],bounded:true};
  } finally {
    if (directory) await rm(directory,{recursive:true,force:true}).catch(()=>{});
  }
}

export async function checkpointChanges(root:string,start:ReviewCheckpoint,end:ReviewCheckpoint) {
  const files:{path:string;status:string;patch:string}[]=[];
  let bounded=start.bounded || end.bounded;
  if (!start.tree || !end.tree) return {files,bounded:true};
  const before=new Map(start.entries.map(e=>[e.path,e.status])), after=new Map(end.entries.map(e=>[e.path,e.status]));
  const signal=AbortSignal.timeout(20000);
  let budget=patchBudget;
  for (const path of [...new Set([...before.keys(),...after.keys()])].sort()) {
    const a=before.get(path), b=after.get(path);
    const status = [a,b].find(s=>s && s!=='AVAILABLE');
    if (status || (!a && start.bounded) || (!b && end.bounded) || budget===0) {
      files.push({path,status:status || 'LIMIT',patch:''}); bounded=true; continue;
    }
    if (start.tree===end.tree) continue;
    try {
      const patch=await git(root,['diff','--no-color','--no-textconv','--no-ext-diff','--no-renames',
        '--src-prefix=a/','--dst-prefix=b/',start.tree,end.tree,'--',path],signal);
      if (!patch) continue;
      if (patch!==redact(patch) || /-----BEGIN [^\n]*PRIVATE KEY-----/.test(patch)) {
        files.push({path,status:'WITHHELD',patch:''}); bounded=true; continue;
      }
      const size=Buffer.byteLength(patch);
      if (size>budget) {files.push({path,status:'LIMIT',patch:''}); bounded=true; continue;}
      files.push({path,status:'AVAILABLE',patch}); budget-=size;
    } catch {files.push({path,status:'UNAVAILABLE',patch:''});bounded=true;}
  }
  return {files,bounded};
}
