import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const validName = /^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,159}$/;
const supported = new Set(['openai-completions', 'openai-responses', 'anthropic-messages']);

// Only explicit custom models enabled in Pi by CC Switch. No auth.json,
// executable key helpers, custom transports or inherited global SDK resources.
export function ccSwitchModels(profile: string) {
  const entries: Array<{name:string, displayName:string, baseUrl:string, api:string,
    apiKeyEnv:string, headerEnvKeys:string[], upstreamId:string, contextWindow:number, maxTokens:number}> = [];
  const keys = new Map<string,string>();
  if (profile !== 'native' || process.env.SAGE_PI_CC_SWITCH !== '1' ||
      process.env.SAGE_PI_MODEL_SOURCE === 'member' || process.env.SAGE_PI_CLOUD_DEV === '1') return {entries,keys};
  const path = join(process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent'),'models.json');
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) return {entries,keys};
    const providers = JSON.parse(readFileSync(path,'utf8')).providers;
    for (const [id,p] of Object.entries<any>(providers ?? {})) {
      if (!validName.test(id) || !Array.isArray(p?.models) || !p.models.length || typeof p.baseUrl !== 'string'
          || typeof p.apiKey !== 'string' || !p.apiKey.trim() || p.apiKey.trim().startsWith('!')
          || /[\0\r\n]/.test(p.apiKey) || Object.keys(p.headers ?? {}).length) continue;
      let url: URL;
      try { url = new URL(p.baseUrl); } catch { continue; }
      if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)))) continue;
      // A reference may only resolve to a dedicated provider credential.
      const key = /^[A-Z_][A-Z_0-9]*$/.test(p.apiKey)
        ? (/^CC_SWITCH_[A-Z0-9_]+_API_KEY$/.test(p.apiKey) ? process.env[p.apiKey] : undefined) : p.apiKey;
      if (!key) continue;
      for (const m of p.models) {
        const api = m?.api ?? p.api;
        if (typeof m?.id !== 'string' || !validName.test(m.id) || !supported.has(api) ||
            Object.keys(m.headers ?? {}).length || Object.keys(m.compat ?? {}).length) continue;
        const ref = createHash('sha256').update(JSON.stringify([id,url.href,api,m.id])).digest('hex').slice(0,24);
        const apiKeyEnv = 'CC_SWITCH_' + ref.toUpperCase() + '_API_KEY';
        if (keys.has(apiKeyEnv)) continue;
        keys.set(apiKeyEnv,key);
        entries.push({name:'cc-'+ref,displayName:'CC Switch · '+id+' / '+m.id, upstreamId:m.id,
          baseUrl:p.baseUrl, api, apiKeyEnv, headerEnvKeys:[],
          contextWindow:Number.isSafeInteger(m.contextWindow) && m.contextWindow>0 ? m.contextWindow : 131072,
          maxTokens:Number.isSafeInteger(m.maxTokens) && m.maxTokens>0 ? m.maxTokens : 8192});
      }
    }
  } catch { /* The local catalog is optional. Existing pinned tasks still fail closed. */ }
  return {entries,keys};
}
