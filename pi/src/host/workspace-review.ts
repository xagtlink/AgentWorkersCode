import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { Store, hash, publicText, type Row } from './store.js';

import { commandsForTurn, observedTests } from './command-review.js';

const exec = promisify(execFile);
const maxBytes = 192 * 1024;
async function git(root: string, args: string[], comparingNewFile = false, signal?: AbortSignal, index?:string): Promise<string> {
  try {
    return (await exec('git', ['--no-pager','-C',root, ...args], {signal, env:index ? {...process.env,GIT_INDEX_FILE:index} : process.env, timeout:10000, maxBuffer:maxBytes, windowsHide:true, encoding:'utf8'})).stdout;
  } catch (e: any) {
    if (comparingNewFile && e.code === 1 && typeof e.stdout === 'string') return e.stdout;
    throw e;
  }
}

export function redact(text: string) {
  let value = publicText(text);
  for (const [key, secret] of Object.entries(process.env)) {
    if (/(?:KEY|TOKEN|PASSWORD|SECRET)$/i.test(key) && secret && secret.length >= 8) value = value.split(secret).join('[redacted]');
  }
  return value;
}

export function testsForTurn(store: Store, task: Row) {
  const rows = store.db.prepare("SELECT value FROM events WHERE task=? AND json_extract(value,'$.targetCommandId')=? AND json_extract(value,'$.kind') IN ('TOOL_START','TOOL_END') ORDER BY seq").all(task.taskId, task.currentCommandId);
  const tests = new Map<string, {id:string; command:string; status:string; output:string}>();
  for (const {value} of rows) {
    const event = JSON.parse(String(value));
    if (event.kind === 'TOOL_START') {
      const cmd = String(event.detail || '').trim();
      const standaloneTest = /^(?:node\s+(?:--\S+\s+)*--test\b|npm\s+(?:test\b|run\s+test\b)|pnpm\s+test\b|pytest\b|go\s+test\b|cargo\s+test\b)/.test(cmd)
        && !/[;&|<>$\x60\r\n]/.test(cmd);
      if (event.toolName === 'run_tests' || (event.toolName === 'bash' && standaloneTest)) {
        tests.set(event.toolCallId, {id:event.toolCallId, command:cmd, status:'RUNNING', output:''});
      }
    } else {
      const test = tests.get(event.toolCallId);
      if (test) { test.status = event.isError ? 'FAILED' : 'PASSED'; test.output = redact(String(event.result || event.detail || '')); }
    }
  }
  const managed=commandsForTurn(store,task);
  for (const cmd of managed) {
    const test=tests.get(cmd.id);
    if(test) test.status=['RUNNING','TIMED_OUT','CANCELLED','INTERRUPTED'].includes(cmd.state) ? cmd.state : 'UNVERIFIED';
  }
  for (const [id,test] of observedTests(store,task)) tests.set(id,test);
  return [...tests.values()].map(test=>test.status==='RUNNING' && ['CANCELLED','FAILED','UNKNOWN','BUDGET_EXCEEDED'].includes(task.state) ? {...test,status:'INTERRUPTED'} : test);
}

export async function workspaceReview(store: Store, task: Row, comparisonIndex?:string) {
  const forCheckpoint=!!comparisonIndex;
  const result = {taskId:task.taskId, storeId:store.identity.storeId, turn:task.currentCommandId, segmentId:task.segmentId,
    baseline:task.baseCommit, scope:'TASK_WORKSPACE', tests:forCheckpoint ? [] : testsForTurn(store, task),
    commands:forCheckpoint ? [] : commandsForTurn(store,task),
    files:[] as {path:string; patch:string; status:string}[], bounded:false, observedAt:new Date().toISOString()};
  if (task.executionMode !== 'WORKSPACE_TASK' || !/^[a-f0-9]{40,64}$/.test(task.baseCommit)) throw new Error('WORKSPACE_REVIEW_UNAVAILABLE');
  const deadline = forCheckpoint ? AbortSignal.timeout(20000) : undefined;
  const root = await realpath(task.workspace);
  const owner = await realpath(join(store.directory, 'workspaces'));
  if (relative(owner, root) !== task.taskId || await realpath((await git(root,['rev-parse','--show-toplevel'],false,deadline)).trimEnd()) !== root) throw new Error('OWNED_WORKSPACE_REQUIRED');
  const flags = ['--no-ext-diff','--no-textconv','--no-color','--no-renames','--src-prefix=a/','--dst-prefix=b/'];
  const tracked = (await git(root, ['diff', ...flags, '--name-only','-z',task.baseCommit,'--'],false,deadline,comparisonIndex)).split('\0').filter(Boolean);
  const untracked = (await git(root, ['ls-files','--others','--exclude-standard','-z'],false,deadline,comparisonIndex)).split('\0').filter(Boolean);
  if (comparisonIndex) {
    // Explicitly staged additions may match .gitignore. Compare their working bytes too.
    const indexed=(await git(root,['diff','--cached','--no-renames','--diff-filter=A','--name-only','-z',task.baseCommit,'--'],false,deadline)).split('\0').filter(Boolean);
    for (const path of indexed) if (!untracked.includes(path) && await lstat(join(root,path)).catch(()=>null)) untracked.push(path);
  }
  const paths = [...new Set([...tracked,...untracked])].sort();
  const added = new Set(untracked);
  let budget = maxBytes;
  result.bounded = paths.length > 100;
  for (const name of paths.slice(0,100)) {
    deadline?.throwIfAborted();
    const file = {path:name, patch:'', status:'AVAILABLE'};
    result.files.push(file);
    if (isAbsolute(name) || name.split(/[\\/]/).includes('..') || /[\x00-\x1f]|(?:^|\/)(?:\.env(?:\.|$)|env\.properties$|id_rsa$)|\.(?:pem|pfx|key)$/i.test(name)) { file.status = 'WITHHELD'; continue; }
    if (!budget) {file.status = 'LIMIT'; result.bounded = true; continue;}
    try {
      const candidate = join(root, name);
      const stat = await lstat(candidate).catch((e:NodeJS.ErrnoException) => {if(e.code !== 'ENOENT') throw e; return null;});
      const fileLimit = added.has(name) ? maxBytes : 8 * 1024 * 1024;
      if (stat && (!stat.isFile() || stat.size > fileLimit || !(await realpath(candidate)).startsWith(root + sep))) {file.status='WITHHELD'; continue;}
      const args = added.has(name) ? ['diff','--no-index',...flags,'--','/dev/null',name] : ['--literal-pathspecs','diff',...flags,task.baseCommit,'--',name];
      const raw = await git(root,args,added.has(name),deadline,comparisonIndex);
      if (/-----BEGIN [^\n]*PRIVATE KEY-----/.test(raw)) {file.status='WITHHELD'; continue;}
      const patch = redact(raw);
      if (forCheckpoint && (raw !== patch || raw.includes('\uFFFD') || /^Binary files |^(new file mode|deleted file mode|old mode|new mode) (120000|160000)|^index .* (120000|160000)$/m.test(raw))) {file.status='WITHHELD'; continue;}
      if (Buffer.byteLength(patch) > budget) {file.status='LIMIT'; result.bounded=true; continue;}
      file.patch=patch; budget -= Buffer.byteLength(patch);
    } catch {file.status='UNAVAILABLE';}
  }
  const current = store.task(task.taskId);
  if (current.currentCommandId !== task.currentCommandId || current.segmentId !== task.segmentId) throw new Error('REVIEW_TURN_CHANGED');
  return {...result, digest:hash(JSON.stringify(result.files))};
}
