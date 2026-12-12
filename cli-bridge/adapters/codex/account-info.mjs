// Read-only Codex app-server metadata. Project only fields the native picker
// consumes. In particular the account reply includes an email address.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const levels = new Set(['none','minimal','low','medium','high','xhigh','max']);
async function availableModels(call) {
  const models = new Map();
  let cursor;
  for (let page = 0; page < 8; page++) {
    const result = await call('model/list', {limit:100,includeHidden:false,cursor});
    if (!Array.isArray(result?.data)) throw new Error('Missing model list');
    for (const m of result.data) {
      const modelRef = m?.model || m?.id;
      if (m?.hidden || typeof modelRef !== 'string' ||
          !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(modelRef) || models.has(modelRef)) continue;
      const efforts = [...new Set((m.supportedReasoningEfforts ?? []).map(x=>x?.reasoningEffort)
        .filter(x=>levels.has(x)))];
      const displayName = typeof m.displayName === 'string' && m.displayName.trim()
        ? m.displayName.trim().slice(0,100) : modelRef;
      models.set(modelRef,{modelRef,displayName,efforts,imageInput:m.inputModalities?.includes('image') === true});
      if (models.size === 100) return [...models.values()];
    }
    if (!result.nextCursor) return [...models.values()];
    if (cursor === result.nextCursor) break;
    cursor = result.nextCursor;
  }
  throw new Error('Incomplete model list');
}

function quotaWindows(reply) {
  const bucket = reply?.rateLimitsByLimitId?.codex ?? reply?.rateLimits;
  if (!bucket || (bucket.limitId && bucket.limitId !== 'codex')) return [];
  return [bucket.primary,bucket.secondary].flatMap(w=>{
    if (!Number.isFinite(w?.usedPercent) || w.usedPercent < 0) return [];
    const {windowDurationMins:minutes,resetsAt} = w;
    return [{remainingPct:Math.max(0,100-w.usedPercent),
      ...(Number.isSafeInteger(minutes) && minutes>0 ? {minutes} : {}),
      ...(Number.isSafeInteger(resetsAt) && resetsAt>0 ? {resetsAt} : {})}];
  });
}

export async function readAccount(call, planType) {
  // One slow service must not discard the other service's result.
  const bounded = async operation => {
    let timer;
    try {
      return await Promise.race([operation,new Promise((_,reject)=>{
        timer = setTimeout(()=>reject(new Error('Account metadata timeout')),6000);
      })]);
    } finally { clearTimeout(timer); }
  };
  const [limits,catalog] = await Promise.allSettled([
    bounded(call('account/rateLimits/read',{})), bounded(availableModels(call))
  ]);
  if ([limits,catalog].some(r=>r.status==='rejected' && /\b401\b|unauthorized|invalid bearer token/i.test(r.reason?.message)))
    return {status:'expired',windows:[]};
  const plan = typeof planType === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(planType) && planType !== 'unknown'
    ? planType : undefined;
  const windows = quotaWindows(limits.value);
  return {status:windows.length ? 'available' : 'unavailable', windows,plan, models:catalog.value};
}

// Run the same authenticated adapter as a turn with a private, empty Codex
// home. Sharing the CLI model cache across accounts can show the wrong models.
export async function inspectAccount(cli, env, route, pin) {
  const cwd = mkdtempSync(join(tmpdir(),'xagt-catalog-'));
  const unavailable = {status:'unavailable',windows:[]};
  try {
    return await new Promise(resolve=>{
      const child = spawn(process.execPath,[fileURLToPath(new URL('./bot-turn.mjs',import.meta.url))],{
        cwd,env,detached:process.platform!=='win32',stdio:['pipe','pipe','ignore']
      });
      let output = '';
      const stop = () => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid,'SIGKILL');
          else child.kill();
        } catch { /* already exited */ }
      };
      const timer = setTimeout(stop,10000);
      child.on('error',()=>{clearTimeout(timer);resolve(unavailable);});
      child.stdin.on('error',()=>{});
      child.stdout.setEncoding('utf8').on('data',chunk=>{
        output += chunk;
        if (output.length > 65536) stop();
      });
      child.once('close',()=>{
        clearTimeout(timer);
        try {
          const reply = JSON.parse(output);
          if (reply.type === 'account.info') return resolve(reply.info);
          if (reply.error?.code === 'CC_LOGIN_EXPIRED') return resolve({status:'expired',windows:[]});
        } catch { /* unsupported CLI, timeout or invalid response */ }
        resolve(unavailable);
      });
      child.stdin.end(JSON.stringify({command:cli.cmd,argv:[...cli.pre,'app-server','--stdio',...route.args],
        cwd,inspect:true,workbenchCLI:true,modelProvider:route.modelProvider,chatgptPin:pin}));
    });
  } finally { rmSync(cwd,{recursive:true,force:true}); }
}
