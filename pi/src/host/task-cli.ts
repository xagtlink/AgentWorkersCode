import {readDesktopEndpoint} from './desktop-endpoint.js';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';

const [action, ...args] = process.argv.slice(2);
const { values } = parseArgs({ args, options: {
  working:{type:'boolean'}, include:{type:'string',multiple:true}, also:{type:'string',multiple:true},
  from:{type:'string'},before:{type:'boolean'},apply:{type:'string'},file:{type:'string',multiple:true},
  approve:{type:'boolean'},url: { type: 'string' }, project: { type: 'string' }, task: { type: 'string' },
  prompt: { type: 'string' }, request: { type: 'string' }, turn: { type: 'string' }, json: { type: 'boolean' },
} });
const options = values;
async function main() {
  if (!action || !['start','status','review','receipt','undo'].includes(action)) {
    throw new Error('Usage: sage-pi start --project ID --prompt TEXT [--request ID] [--approve] [--also PROJECT] [--working [--include PATH] | --from TASK --turn ID [--before]] | status/review --task ID | receipt --task ID --request ID | undo --task ID --turn ID [--file PATH] [--apply REVISION]');
  }
  const explicit=options.url || process.env.SAGE_PI_URL;
  const card=explicit?undefined:readDesktopEndpoint(process.env.WORKER_LOCAL_TOKEN||'');
  const endpoint = new URL(explicit||card!.url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw new Error('Expected local SAGE_PI_URL');
  const token = card?.token??process.env.WORKER_LOCAL_TOKEN;
  if (!token) throw new Error('WORKER_LOCAL_TOKEN is required');
  async function call(path: string, body?: Record<string, unknown>) {
    const response = await fetch(endpoint.origin + '/local/v1/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: {authorization: 'Bearer ' + token, ...(card?{'x-worker-local-store':card.storeId}:{}), 'content-type': 'application/json', ...(body?.requestKey ? {'idempotency-key': String(body.requestKey)} : {})},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json() as Record<string, any>;
    if (!response.ok) throw new Error(String(data.code || response.status));
    return data;
  }
  const requireId = (id?: string) => {
    if (!id || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id)) throw new Error('Invalid or missing ID');
    return id;
  };
  let result: Record<string, any>;
  if (action === 'start') {
    const projectId = requireId(options.project);
    if (!options.prompt?.trim()) throw new Error('--prompt is required');
    const requestKey = requireId(options.request || randomUUID());
    const identity = await call('identity');
    const preflight = await call('task-preflights', {projectId, engineId:'sage-pi'});
    const additionalWorkspaces=[];
    for(const name of options.also??[]){
      const projectId=requireId(name);
      const p=await call('task-preflights',{projectId,engineId:'sage-pi'});
      additionalWorkspaces.push({backendStoreId:identity.storeId,projectId,engineId:'sage-pi',path:p.workspaceRoot});
    }
    if(options.include&&!options.working)throw Error('--include requires --working');
    if(options.before&&!options.from)throw Error('--before requires --from');
    const operation = await call('tasks', {projectId, engineId:'sage-pi', optionsRevision:preflight.optionsRevision, requestKey, instruction:options.prompt,
      ...(additionalWorkspaces.length?{additionalWorkspaces}:{}),
      ...(options.working?{workingCopy:{include:options.include??[]}}:{}),
      ...(options.from?{branchFrom:{taskId:requireId(options.from),turn:requireId(options.turn),side:options.before?'before':'after'}}:{}),
      ...(options.approve?{accessMode:'phone'}:{})});
    result = {taskId:operation.taskId, storeId:identity.storeId, turn:requestKey, state:operation.state};
  } else {
    const base = 'tasks/' + requireId(options.task);
    if(action==='undo')result=await call(base+'/undo',{requestKey:requireId(options.request??randomUUID()),turn:requireId(options.turn),paths:options.file??[],revision:options.apply});
    else if (action === 'review') result = await call(base + '/workspace-review' + (options.turn ? '?turn='+requireId(options.turn) : ''));
    else if (action === 'receipt') {
      const op = await call(base + '/interaction-requests/' + requireId(options.request));
      result = {taskId:op.taskId, requestKey:op.requestKey, kind:op.kind, state:op.state};
    } else {
      const t = await call(base);
      result = {taskId:t.taskId, storeId:t.storeId, turn:t.currentCommandId, segmentId:t.segmentId, nativeSessionId:t.nativeSessionId, state:t.state, model:t.actualModel, reason:t.reasonCode};
    }
  }
  console.log(options.json ? JSON.stringify(result) : Object.entries(result).map(([k,v]) => k + ': ' + (typeof v === 'object' ? JSON.stringify(v) : String(v))).join('\n'));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
