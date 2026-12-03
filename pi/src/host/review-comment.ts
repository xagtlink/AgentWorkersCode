import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { parsePatch } from 'diff';
import { readReview } from './turn-review.js';
import type { Row, Store } from './store.js';

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function lineFromPatch(patch:string, side:'old'|'new', line:number) {
  for (const part of parsePatch(patch)) for (const hunk of part.hunks) {
    let old = hunk.oldStart, next = hunk.newStart;
    for (const row of hunk.lines) {
      const prefix = row[0];
      if (![' ', '+', '-'].includes(prefix)) continue;
      if (side === 'old' && prefix !== '+' && old === line ||
          side === 'new' && prefix !== '-' && next === line) return row.slice(1);
      if (prefix !== '+') old++;
      if (prefix !== '-') next++;
    }
  }
  throw Error('REVIEW_ANCHOR_INVALID');
}

async function matchesCheckout(store:Store, task:Row, tree:string, path:string) {
  const root = await realpath(task.workspace);
  if (relative(await realpath(join(store.directory,'workspaces')),root) !== task.taskId) throw Error();
  const signal = AbortSignal.timeout(5000);
  const git = async (args:string[]) => (await exec('git',['--literal-pathspecs','-C',root,...args],
    {signal, windowsHide:true, maxBuffer:16384})).stdout;
  const entry = await git(['ls-tree','-z',tree,'--',path]);
  const candidate = join(root,path);
  const stat = await lstat(candidate).catch((e:NodeJS.ErrnoException)=>{
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!stat || !entry) return !stat && !entry;
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || await realpath(candidate) !== candidate) return false;
  const blob = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry);
  if (!blob || !oid.test(blob[2])) throw Error();
  const actual = (await git(['hash-object','--path='+path,'--',path])).trim();
  return actual === blob[2];
}

export async function reviewComment(store:Store, task:Row, anchor:Row) {
  if (!anchor || anchor.taskId !== task.taskId || typeof anchor.turn !== 'string' ||
      typeof anchor.digest !== 'string' || typeof anchor.path !== 'string' ||
      !['old','new'].includes(anchor.side) || !Number.isSafeInteger(anchor.line) || anchor.line < 1) throw Error('REVIEW_ANCHOR_INVALID');
  const review = readReview(store,task,anchor.turn);
  if (!oid.test(review.baseline) || !oid.test(review.endTree)) throw Error('REVIEW_ANCHOR_UNAVAILABLE');
  if (anchor.digest !== review.digest) throw Error('REVIEW_ANCHOR_INVALID');
  const file = review.files.find((f:Row)=>f.path === anchor.path && f.status === 'AVAILABLE');
  if (!file?.patch || file.path.split(/[\\/]/).some((part:string)=>!part || part==='..' || part==='.')) throw Error('REVIEW_ANCHOR_INVALID');
  const text = lineFromPatch(file.patch,anchor.side,anchor.line);
  // Compare against the end of the reviewed turn on both sides. A deletion
  // can still be discussed while its original line exists only in the start tree.
  let current:boolean;
  try { current = await matchesCheckout(store,task,review.endTree,file.path); }
  catch { throw Error('REVIEW_ANCHOR_UNAVAILABLE'); }
  if (!current) throw Error('REVIEW_ANCHOR_STALE');
  return '\n\nDiff review: '+JSON.stringify({taskId:task.taskId,turn:review.turn,path:file.path,
    side:anchor.side,line:anchor.line,tree:anchor.side==='old'?review.baseline:review.endTree,text:text.slice(0,1024)});
}
