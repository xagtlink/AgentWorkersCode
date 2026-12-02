import { createTwoFilesPatch, parsePatch } from 'diff';
import { hash, type Store, type Row } from './store.js';
import { testsForTurn, workspaceReview } from './workspace-review.js';

type FileState = { text: string | null; mode: string } | null;
type Capture = { original: FileState; current: FileState } | { status: string };
type Snapshot = { files: [string, Capture][]; bounded: boolean; unavailable?: boolean };

function captureFile(file: {patch:string; status:string}): Capture {
  const raw = file.patch;
  if (file.status !== 'AVAILABLE') return {status:file.status};
  if (!raw || /^Binary files |^GIT binary patch/m.test(raw) || raw.includes('\uFFFD')) return {status:'UNAVAILABLE'};
  const add = /^new file mode (\d+)$/m.exec(raw);
  const del = /^deleted file mode (\d+)$/m.exec(raw);
  const common = /^index [^\n]+ (\d+)$/m.exec(raw)?.[1] || '100644';
  const oldMode = del?.[1] || /^old mode (\d+)$/m.exec(raw)?.[1] || common;
  const newMode = add?.[1] || /^new mode (\d+)$/m.exec(raw)?.[1] || common;
  if (![oldMode,newMode].every(mode => /^100(644|755)$/.test(mode))) return {status:'WITHHELD'};
  const hunks = parsePatch(raw)[0]?.hunks || [];
  if (hunks.length > 1 || hunks.some(h => h.oldStart > 1 || h.newStart > 1)) return {status:'UNAVAILABLE'};
  // Full-context hunks contain both images. A mode-only diff has identical
  // text on each side; defer that text to the other boundary if needed.
  const body = (side:'+'|'-'):string|null => {
    if (!hunks.length) return add || del ? '' : null;
    const lines = hunks[0].lines;
    let text = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line[0] === ' ' || line[0] === side) text += line.slice(1) + (lines[i+1]?.startsWith('\\ No newline') ? '' : '\n');
    }
    return text;
  };
  return {original:add ? null : {mode:oldMode,text:body('-')}, current:del ? null : {mode:newMode,text:body('+')}};
}

async function snapshot(store:Store, task:Row):Promise<Snapshot> {
  try {
    const {files,bounded} = await workspaceReview(store,task,true);
    return {files:files.map(f => {
      try {return [f.path,captureFile(f)];} catch {return [f.path,{status:'UNAVAILABLE'}];}
    }),bounded};
  } catch {return {files:[],bounded:true,unavailable:true};}
}

export async function startReview(store:Store, task:Row) {
  if (task.executionMode !== 'WORKSPACE_TASK') return;
  const data = await snapshot(store,task);
  store.db.prepare('INSERT OR IGNORE INTO turn_reviews(task,turn,segment,started,snapshot) VALUES(?,?,?,?,?)')
    .run(task.taskId,task.currentCommandId,task.segmentId,new Date().toISOString(),JSON.stringify(data));
}

// Both boundary captures are sparse against the same immutable task base.
// For a path clean at one boundary, its original image at the other boundary
// supplies the missing side. A bounded capture cannot prove a path was clean.
function compare(before:Snapshot, after:Snapshot) {
  const left = new Map(before.files), right = new Map(after.files);
  const files: {path:string;patch:string;status:string}[] = [];
  let bounded = before.bounded || after.bounded;
  let budget = 192 * 1024;
  for (const path of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const a = left.get(path), b = right.get(path);
    if ((a && 'status' in a) || (b && 'status' in b) || (!a && before.bounded) || (!b && after.bounded)) {
      files.push({path,patch:'',status:(a && 'status' in a ? a.status : b && 'status' in b ? b.status : 'LIMIT')});
      continue;
    }
    const old = a ? a.current : b!.original, next = b ? b.current : a!.original;
    const baseText = a?.original?.text ?? b?.original?.text ?? '';
    const oldText = old ? old.text ?? baseText : '', newText = next ? next.text ?? baseText : '';
    if (old?.mode === next?.mode && oldText === newText) continue;
    const mode = !old ? 'new file mode '+next!.mode+'\n' : !next ? 'deleted file mode '+old.mode+'\n' :
      old.mode !== next.mode ? 'old mode '+old.mode+'\nnew mode '+next.mode+'\n' : '';
    const content = createTwoFilesPatch(old ? 'a/'+path : '/dev/null',next ? 'b/'+path : '/dev/null',oldText,newText,'','',{context:3,timeout:60});
    const patch = content === undefined ? '' : mode+content;
    if (!patch || Buffer.byteLength(patch)>budget) {bounded=true; files.push({path,patch:'',status:'LIMIT'}); continue;}
    files.push({path,patch,status:'AVAILABLE'}); budget-=Buffer.byteLength(patch);
  }
  return {files,bounded};
}

export async function sealReview(store:Store, task:Row) {
  const row = store.db.prepare('SELECT snapshot FROM turn_reviews WHERE task=? AND turn=? AND review IS NULL').get(task.taskId,task.currentCommandId);
  if (!row?.snapshot) return;
  const before = JSON.parse(String(row.snapshot)) as Snapshot;
  const after = await snapshot(store,task);
  const unavailable = before.unavailable || after.unavailable;
  const changes = unavailable ? {files:[],bounded:true} : compare(before,after);
  const tests = testsForTurn(store,task);
  const result = {taskId:task.taskId,storeId:store.identity.storeId,turn:task.currentCommandId,segmentId:task.segmentId,
    scope:'TURN', coverage:unavailable?'UNAVAILABLE':(changes.bounded || changes.files.some(f=>f.status!=='AVAILABLE'))?'PARTIAL':'CAPTURED', baseline:hash(String(row.snapshot)),
    observedAt:new Date().toISOString(), ...changes,tests,digest:hash(JSON.stringify([changes.files,tests]))};
  store.db.prepare('UPDATE turn_reviews SET review=?,snapshot=NULL WHERE task=? AND turn=? AND review IS NULL')
    .run(JSON.stringify(result),task.taskId,task.currentCommandId);
}

export function readReview(store:Store,task:Row,turn:string) {
  const row = store.db.prepare('SELECT review FROM turn_reviews WHERE task=? AND turn=?').get(task.taskId,turn);
  if (row?.review) return JSON.parse(String(row.review));
  if (!Object.hasOwn(task.turns || {},turn) && turn !== task.currentCommandId && !row) throw new Error('TURN_NOT_FOUND');
  return {taskId:task.taskId,turn,scope:'TURN',coverage:row && turn===task.currentCommandId && !task.nativeIdle ? 'PENDING' : 'UNAVAILABLE',
    baseline:'',digest:'',bounded:false,files:[],tests:testsForTurn(store,{...task,currentCommandId:turn})};
}
