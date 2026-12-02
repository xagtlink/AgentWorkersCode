import { parsePatch } from 'diff';
import { hash, type Store, type Row } from './store.js';
import { testsForTurn } from './workspace-review.js';
import { captureCheckpoint, checkpointChanges, type ReviewCheckpoint } from './review-checkpoint.js';

export async function startReview(store:Store, task:Row) {
  if (task.executionMode !== 'WORKSPACE_TASK') return;
  if (store.db.prepare('SELECT 1 FROM turn_reviews WHERE task=? AND turn=?').get(task.taskId,task.currentCommandId)) return;
  const data = await captureCheckpoint(store,task,'start');
  store.db.prepare('INSERT OR IGNORE INTO turn_reviews(task,turn,segment,started,snapshot) VALUES(?,?,?,?,?)')
    .run(task.taskId,task.currentCommandId,task.segmentId,new Date().toISOString(),JSON.stringify(data));
}

function saveSummary(store:Store, review:Row) {
  let added=0, removed=0;
  for (const file of review.files) {
    if (!file.patch) continue;
    for (const patch of parsePatch(file.patch)) for (const hunk of patch.hunks) for (const line of hunk.lines) {
      if (line[0]==='+') added++;
      else if (line[0]==='-') removed++;
    }
  }
  const summary={turn:review.turn,digest:review.digest,coverage:review.coverage,files:review.files.length,
    added,removed,paths:review.files.slice(0,3).map((file:Row)=>file.path),tests:review.tests.length,
    latestTest:review.tests.at(-1)?.status};
  store.db.prepare('INSERT OR REPLACE INTO turn_review_summaries(task,turn,summary) VALUES(?,?,?)')
    .run(review.taskId,review.turn,JSON.stringify(summary));
}

export function reviewSummaries(store:Store, taskId:string) {
  // Backfill only this task's older sealed records. Subsequent live snapshots
  // read the compact projection without decoding patch bodies or test logs.
  const old=store.db.prepare('SELECT r.review FROM turn_reviews r LEFT JOIN turn_review_summaries s ON s.task=r.task AND s.turn=r.turn WHERE r.task=? AND r.review IS NOT NULL AND s.turn IS NULL').all(taskId);
  if (old.length) store.transaction(()=>{for(const row of old) saveSummary(store,JSON.parse(String(row.review)));});
  return store.db.prepare('SELECT summary FROM turn_review_summaries WHERE task=?').all(taskId).map(row=>JSON.parse(String(row.summary)));
}

export async function sealReview(store:Store, task:Row) {
  const row = store.db.prepare('SELECT snapshot FROM turn_reviews WHERE task=? AND turn=? AND review IS NULL').get(task.taskId,task.currentCommandId);
  if (!row?.snapshot) return;
  const start=JSON.parse(String(row.snapshot)) as ReviewCheckpoint;
  const end=await captureCheckpoint(store,task,'end');
  const unavailable=!start.tree || !end.tree;
  const changes=unavailable ? {files:[],bounded:true} : await checkpointChanges(task.workspace,start,end);
  const tests=testsForTurn(store,task);
  const result={taskId:task.taskId,storeId:store.identity.storeId,turn:task.currentCommandId,segmentId:task.segmentId,
    scope:'TURN',coverage:unavailable?'UNAVAILABLE':changes.bounded?'PARTIAL':'CAPTURED',baseline:start.tree || '',endTree:end.tree,
    observedAt:new Date().toISOString(),...changes,tests,digest:hash(JSON.stringify([changes.files,tests]))};
  store.transaction(()=>{
    const update=store.db.prepare('UPDATE turn_reviews SET review=?,snapshot=NULL WHERE task=? AND turn=? AND review IS NULL')
      .run(JSON.stringify(result),task.taskId,task.currentCommandId);
    if (update.changes) saveSummary(store,result);
  });
}

export function readReview(store:Store,task:Row,turn:string) {
  const row = store.db.prepare('SELECT review FROM turn_reviews WHERE task=? AND turn=?').get(task.taskId,turn);
  if (row?.review) return JSON.parse(String(row.review));
  if (!Object.hasOwn(task.turns || {},turn) && turn !== task.currentCommandId && !row) throw new Error('TURN_NOT_FOUND');
  return {taskId:task.taskId,turn,scope:'TURN',coverage:row && turn===task.currentCommandId && !task.nativeIdle ? 'PENDING' : 'UNAVAILABLE',
    baseline:'',digest:'',bounded:false,files:[],tests:testsForTurn(store,{...task,currentCommandId:turn})};
}
