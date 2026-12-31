import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';

const validName = /^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,159}$/;
const supported = new Set(['openai-completions', 'openai-responses', 'anthropic-messages']);

// Only explicit custom models enabled in Pi by CC Switch. No auth.json,
// executable key helpers, custom transports or inherited global SDK resources.
const ephemeral = randomBytes(32).toString('hex');
export function ccSwitchModels(profile: string, secret = ephemeral) {
  const status = {version:1,state:'disabled',reason:'source', skipped:0};
  const entries: Array<{name:string, displayName:string, baseUrl:string, api:string,
    imageInput?:boolean,providerName:string,providerRef:string,revision:string,efforts?:string[],apiKeyEnv:string, headerEnvKeys:string[], upstreamId:string, contextWindow:number, maxTokens:number}> = [];
  const keys = new Map<string,string>();
  if (profile !== 'native' || process.env.SAGE_PI_CC_SWITCH !== '1' ||
      process.env.SAGE_PI_MODEL_SOURCE === 'member' || process.env.SAGE_PI_CLOUD_DEV === '1') return {entries,keys,status};
  const path = join(process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent'),'models.json');
  status.state='empty';
  status.reason='missing';
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error();
    status.reason='empty';
    const providers = JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')).providers ?? {};
    if (typeof providers !== 'object' || Array.isArray(providers)) throw Error();
    for (const [id,p] of Object.entries<any>(providers ?? {})) {
      if (!Array.isArray(p?.models) || !p.models.length) {status.reason='no-models';continue;}
      const before=entries.length;
      status.skipped++;
      if(typeof p.apiKey==='string' && p.apiKey.trim().startsWith('!')){status.reason='command';continue;}
      if (!validName.test(id) || p.authHeader != null || p.compat != null || p.disabled === true || typeof p.baseUrl !== 'string'
          || typeof p.apiKey !== 'string' || !p.apiKey.trim() || p.apiKey.trim().startsWith('!')
          || /[\0\r\n]/.test(p.apiKey) || Object.keys(p.headers ?? {}).length) continue;
      let url: URL;
      try { url = new URL(p.baseUrl); } catch { continue; }
      if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)))) continue;
      // A reference may only resolve to a dedicated provider credential.
      const key = /^[A-Z_][A-Z_0-9]*$/.test(p.apiKey)
        ? (/^CC_SWITCH_[A-Z0-9_]+_API_KEY$/.test(p.apiKey) ? process.env[p.apiKey] : undefined) : p.apiKey;
      if (!key || key.length>8192 || /[\0\r\n]/.test(key) || key.trim().startsWith('!')) continue;
      for (const m of p.models) {
        const api = m?.api ?? p.api;
        if (typeof m?.id !== 'string' || !validName.test(m.id) || !supported.has(api) ||
            Object.keys(m.headers ?? {}).length || Object.keys(m.compat ?? {}).length) continue;
        const ref = createHash('sha256').update(JSON.stringify([id,url.href,api,m.id])).digest('hex').slice(0,24);
        const apiKeyEnv = 'CC_SWITCH_' + ref.toUpperCase() + '_API_KEY';
        if (keys.has(apiKeyEnv)) continue;
        keys.set(apiKeyEnv,key);
        const efforts = Array.isArray(m.efforts) ? m.efforts.filter((v:unknown) =>
          typeof v==='string' && ['off','minimal','low','medium','high','xhigh'].includes(v)) : [];
        if (entries.length >= 512) throw Error();
        const revision = createHmac('sha256',secret).update(JSON.stringify([ref,key,m.contextWindow,m.maxTokens,efforts])).digest('hex');
        entries.push({...(Array.isArray(m.input) && m.input.includes('image') ? {imageInput:true}:{}),providerName:id,providerRef:createHash('sha256').update(id).digest('hex'),revision,
          ...(efforts.length ? {efforts} : {}),name:'cc-'+ref,displayName:'CC Switch · '+id+' / '+m.id, upstreamId:m.id,
          baseUrl:p.baseUrl, api, apiKeyEnv, headerEnvKeys:[],
          contextWindow:Number.isSafeInteger(m.contextWindow) && m.contextWindow>0 ? m.contextWindow : 131072,
          maxTokens:Number.isSafeInteger(m.maxTokens) && m.maxTokens>0 ? m.maxTokens : 8192});
      }
      if (entries.length>before) status.skipped--;
    }
    if(entries.length){status.state='ready';status.reason='';}
    else if(status.skipped && status.reason!=='command') status.reason='unsupported';
  } catch (error) {
    entries.length=0;keys.clear();
    if ((error as NodeJS.ErrnoException).code!=='ENOENT') {status.state='unavailable';status.reason='read';}
    else {try{statSync(join(homedir(),'.cc-switch','cc-switch.db'));status.reason='cli-only';}catch{}}
  }
  return {entries,keys,status};
}
