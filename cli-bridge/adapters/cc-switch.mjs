// CC Switch owns the global selection. Only the local CLI bridge may resolve a
// provider reference. Never serialize a resolved profile into a task or response.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = value => typeof value === 'string' && value.trim() && !value.includes('\0') ? value.trim() : '';
const validModel = value => /^[A-Za-z0-9][A-Za-z0-9_./:@+\[\]-]{0,191}$/.test(text(value));
const aliases = ['OPUS','SONNET','HAIKU','FABLE'];
export const cliSettingsPath = engine => engine === 'claude'
  ? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
  : join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
const cc = name => join(isAbsolute(process.env.CC_SWITCH_DIR || '') ? process.env.CC_SWITCH_DIR : join(homedir(), '.cc-switch'), name);
let revisionKey=randomBytes(32);
export function scopeCatalog(key) {
  revisionKey=createHmac('sha256',key).update('cc-switch/catalog/1').digest();
}
const revision = data => createHmac('sha256',revisionKey).update(JSON.stringify(data)).digest('hex');
function readConfig(file) {
  if(statSync(file).size>1024*1024)throw Error('CC_CATALOG_UNAVAILABLE');
  return readFileSync(file,'utf8').replace(/^\uFEFF/,'');
}
function safeKey(value) {
  const v=text(value);
  return v.length<=8192 && !/^(?:!|\$|PROXY_MANAGED)|[\r\n]/i.test(v) ? v : '';
}
function stamp(path) {
  try { const s = statSync(path); return [s.ino, s.size, s.mtimeMs, s.ctimeMs]; } catch { return null; }
}
export function modelSourceVersion(engine) {
  if (!['claude','codex'].includes(engine)) return '';
  const fingerprint = (file, toml=false) => {
    if (!stamp(file)) return null;
    try {
      const raw=readConfig(file);
      // Codex records the workspace's trust level when starting a thread.
      // That side effect is independent of the model and must not rotate it.
      return revision(toml ? raw.split(/(?=^\[)/m).filter(section=>!/^\[projects\./.test(section)).join('').trim() : raw);
    } catch {return 'unavailable';}
  };
  // snapshot() already includes the selected provider's settings revision.
  // Usage accounting and WAL checkpoints must not invalidate a launch or
  // trigger a synchronous CLI model probe on the next task read.
  return hash([fingerprint(cliSettingsPath(engine),engine==='codex'),fingerprint(cc('settings.json')),
    fingerprint(cc('live-state.json')),
    engine === 'codex' && fingerprint(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'))]);
}

function endpoint(raw) {
  if (!text(raw)) return '';
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) return '';
  return url.href.replace(/\/$/, '');
}

function claudeProfile(config) {
  const e = config.env ?? {};
  const url = endpoint(e.ANTHROPIC_BASE_URL);
  const key = safeKey(e.ANTHROPIC_API_KEY), token = safeKey(e.ANTHROPIC_AUTH_TOKEN);
  if(config.apiKeyHelper || e.ANTHROPIC_CUSTOM_HEADERS || (key && token && key!==token))return null;
  if (!url || (!key && !token) || [key,token].includes('PROXY_MANAGED')) return null;
  // Ignore hooks, commands, executable paths and arbitrary env from imported presets.
  const env = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_CUSTOM_HEADERS: '',
    CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CODE_EFFORT_LEVEL: '', ANTHROPIC_MODEL: '',
    CLAUDE_CODE_USE_BEDROCK: '', CLAUDE_CODE_USE_VERTEX: '', CLAUDE_CODE_USE_FOUNDRY: '' };
  const models = [];
  for (const alias of aliases) {
    const name = 'ANTHROPIC_DEFAULT_' + alias + '_MODEL';
    const model = validModel(e[name]) ? text(e[name]) : '';
    env[name] = model;
    if (model) models.push({ modelRef: alias.toLowerCase(), displayName: alias[0] + alias.slice(1).toLowerCase() + ' → ' + model });
  }
  const configured = text(e.ANTHROPIC_MODEL) || text(config.model);
  if (validModel(configured) && !models.some(m => m.modelRef === configured)) {
    models.unshift({ modelRef: configured, displayName: configured });
  }
  if (!models.length) return null;
  for (const m of models) m.efforts = ['low','medium','high','xhigh','max'];
  return { env, models, args: [] };
}

// Read only the top-level scalars and selected provider table emitted by CC
// Switch. Never pass arbitrary imported TOML (including MCP or hooks) to Codex.
function codexSettings(toml) {
  const root = Object.create(null), sections = new Map();
  let section = root;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      section = Object.create(null);
      const name = line.match(/^\[model_providers\.["']?([\w-]+)["']?\]\s*(?:#.*)?$/)?.[1];
      if(name && sections.has(name))return null;
      if (name) sections.set(name, section);
    } else {
      const pair = line.match(/^([\w_]+)\s*=\s*(["'])([^"'\\]*)\2\s*(?:#.*)?$/);
      if(pair && Object.hasOwn(section,pair[1]))return null;
      if (pair) section[pair[1]] = pair[3];
      if (/^(?:auth|http_headers|env_http_headers|query_params|command|experimental_bearer_token)\s*=/.test(line))return null;
    }
  }
  return {root,sections};
}

// Compare both the user and the workspace. Two people can share the same
// ChatGPT workspace ID. Only the service authenticates the bearer token.
function accountSnapshot(auth) {
  if (!auth?.tokens || (auth.auth_mode && auth.auth_mode !== 'chatgpt')) return;
  const {access_token:accessToken, account_id:chatgptAccountId} = auth.tokens;
  if (!text(chatgptAccountId) || !text(accessToken) || accessToken.length > 65536) return;
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 3 || !parts[2]) return;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
    const account = claims['https://api.openai.com/auth'];
    if (claims.iss !== 'https://auth.openai.com' || !Number.isSafeInteger(claims.exp) ||
        account?.chatgpt_account_id !== chatgptAccountId || !text(claims.sub)) return;
    return {identity:hash([chatgptAccountId,claims.sub,account.chatgpt_user_id]),
      expires:claims.exp, accessToken, chatgptAccountId};
  } catch { return; }
}

function localAccount() {
  try {
    const file = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
    return accountSnapshot(JSON.parse(readFileSync(file, 'utf8')));
  } catch { return; }
}

// External login is scoped to one app-server process. Do not import a saved
// endpoint, run login helpers, write auth.json or consume a refresh token.
export const chatgptConfig = Object.freeze({
  model_provider:'openai', cli_auth_credentials_store:'ephemeral',
  openai_base_url:'https://chatgpt.com/backend-api/codex', chatgpt_base_url:'https://chatgpt.com/backend-api'
});
function codexAccount(config, root) {
  const saved = accountSnapshot(config.auth);
  if (!saved) return {reason:config.auth?.tokens ? 'invalidLogin' : 'loginRequired'};
  const current = localAccount();
  const selected = current?.identity === saved.identity && current.expires >= saved.expires ? current : saved;
  const identity = saved.identity;
  if (selected.expires <= Date.now()/1000 + 30) return {identity,reason:'loginExpired'};
  const hasModel = validModel(root.model);
  return {identity,reason:hasModel ? undefined : 'modelRequired',route:{
    env:{}, modelProvider:'openai', chatgpt:selected,
    args:Object.entries(chatgptConfig).flatMap(([key,value])=>['-c',key+'='+JSON.stringify(value)]),
    models:hasModel ? [{modelRef:root.model, displayName:root.model, efforts:['low','medium','high','xhigh']}] : []
  }};
}

function codexProfile(config, root, sections) {
  const key = safeKey(config.auth?.OPENAI_API_KEY);
  if (!key || key === 'PROXY_MANAGED') return null;
  const provider = sections.get(root.model_provider);
  if (!provider || provider.wire_api !== 'responses' || !validModel(root.model)) return null;
  const url = endpoint(provider.base_url);
  if (!url) return null;
  return codexRoute(url,key,root.model);
}
function codexRoute(url,key,model) {
  const name = 'xagt_cc_' + hash(url).slice(0,16);
  const entry = '{name="CC Switch",base_url=' + JSON.stringify(url) + ',wire_api="responses",env_key="XAGT_CC_API_KEY"}';
  return { env: { XAGT_CC_API_KEY: key }, modelProvider:name,
    // The provider needs this variable in Codex itself, never in a tool.
    // Override only our own key, preserving user shell exclusions and settings.
    args: ['-c','model_provider=' + JSON.stringify(name), '-c','model_providers.' + name + '=' + entry,
      '-c','shell_environment_policy.set.XAGT_CC_API_KEY=""'],
    models: model ? [{modelRef:model, displayName:model,
      efforts:['minimal','low','medium','high','xhigh']}] : undefined };
}

// Never store login material or write discovery results into the task ledger.
// The catalog is scoped to this bridge and a single credential generation.
const accounts = new Map(), inspecting = new Map();
function providers(engine) {
  let db;
  try {
    if(!stamp(cc('cc-switch.db')))return [];
    db = new DatabaseSync(cc('cc-switch.db'), {readOnly:true});
    db.exec('PRAGMA busy_timeout=150; PRAGMA query_only=ON');
    const columns=db.prepare('PRAGMA table_info(providers)').all().map(c=>c.name);
    if(!['id','name','is_current','settings_config','app_type'].every(k=>columns.includes(k)))throw Error();
    const rows = db.prepare('SELECT id,substr(name,1,101) name,is_current,CASE WHEN length(CAST(settings_config AS blob))<=262144 THEN settings_config END settings_config FROM providers WHERE app_type=? ORDER BY name,id LIMIT 257').all(engine);
    if(rows.length>256)return Object.assign([],{error:'CC_CATALOG_TOO_LARGE'});
    let selected;
    try {
      const settings = JSON.parse(readConfig(cc('settings.json')));
      selected = settings[engine === 'claude' ? 'currentProviderClaude' : 'currentProviderCodex'];
    } catch { /* Older versions use is_current only. */ }
    let size=0;
    const result=rows.map(row => {
      let route, login, proxied = false;
      try {
        const config = JSON.parse(row.settings_config);
        proxied = engine === 'claude' ? !!config.env?.ANTHROPIC_BASE_URL
          : !!(config.auth?.OPENAI_API_KEY || /base_url/i.test(config.config ?? ''));
        if (engine === 'claude') route = claudeProfile(config);
        else {
          const {root,sections} = codexSettings(typeof config.config === 'string' ? config.config : '');
          if (!config.auth?.OPENAI_API_KEY && (!root.model_provider || root.model_provider === 'openai')
              && !root.openai_base_url && !root.chatgpt_base_url && !sections.has('openai') && !proxied) {
            login = codexAccount(config,root);
            route = login.route;
          } else route = codexProfile(config,root,sections);
        }
      } catch { /* An invalid preset cannot become a runnable choice. */ }
      const ref = hash([engine,row.id]);
      let models = route?.models ?? [];
      // Credential rotation must not detach the same person from their sessions.
      const generation = login ? hash([ref,'chatgpt',login.identity,models]) : revision([ref,row.settings_config]);
      const snapshot = route?.chatgpt && revision([generation,route.chatgpt.accessToken]);
      const details = snapshot && accounts.get(snapshot);
      let unavailableReason = login?.reason;
      let account;
      if (details) {
        const {models:available,...summary} = details;
        account = {...summary, modelList:available !== undefined};
        if (details.status === 'expired') {
          models = [];
          unavailableReason = 'loginExpired';
        } else if (available !== undefined) {
          models = available;
          unavailableReason = models.length ? undefined : 'noModels';
        }
        route.models = models;
      }
      size+=Buffer.byteLength(JSON.stringify(models));
      return { route, snapshot, proxied, current: selected ? selected === row.id : !!row.is_current,
        item:{ ref, name: /^[\p{L}\p{N} ._()（）·@+/-]{1,100}$/u.test(text(row.name)) ? text(row.name) : '未命名供应商',
          ...(login ? {kind:'chatgpt',canInspect:!!snapshot,account,unavailableReason} : {}),revision:generation,models } };
    });
    return size>96000 ? Object.assign([],{error:'CC_CATALOG_TOO_LARGE'}) : result;
  } catch { return Object.assign([],{error:'CC_CATALOG_UNAVAILABLE'}); } finally { db?.close(); }
}

export async function ccAccount(pin, force, inspect, fail) {
  if (typeof pin?.ref !== 'string' || typeof pin?.revision !== 'string' ||
      Object.keys(pin).some(k=>!['ref','revision'].includes(k))) fail('INVALID_PROVIDER',400);
  const resolve = () => {
    const entry = providers('codex').find(p=>p.item.ref===pin.ref);
    if (!entry?.snapshot || entry.item.revision !== pin.revision) fail('CC_PROVIDER_CHANGED',409);
    return entry;
  };
  const {snapshot,route,item} = resolve();
  const age = Date.now() - (item.account?.checkedAt ?? 0);
  if (!force && age >= 0 && age < (item.account?.status === 'available' ? 120000 : 20000)) return item;
  if (!inspecting.has(snapshot)) {
    if (inspecting.size >= 3) fail('CC_ACCOUNT_BUSY',429);
    const work = inspect(route).then(info=>{
      if (resolve().snapshot !== snapshot) fail('CC_PROVIDER_CHANGED',409);
      if (accounts.size >= 64) accounts.delete(accounts.keys().next().value);
      accounts.set(snapshot,{...info,checkedAt:Date.now()});
      return resolve().item;
    }).finally(()=>inspecting.delete(snapshot));
    inspecting.set(snapshot,work);
  }
  return inspecting.get(snapshot);
}

function snapshot(engine) {
  if (!['claude','codex'].includes(engine)) return undefined;
  const entries = providers(engine);
  const selected = entries.find(e=>e.current);
  const active = selected?.item;
  // On Windows confirm that the device pointer and the effective CLI file agree
  // before displaying a provider name or accepting a follow request.
  let error=entries.error, verified;
  if(process.env.XAGT_CC_MODE==='direct' && selected?.route) {
    try{
      const file=cliSettingsPath(engine);
      if(selected.route.chatgpt){
        const identity=localAccount()?.identity;
        const {root,sections}=codexSettings(readConfig(file));
        if(!identity || identity!==selected.route.chatgpt.identity || (root.model_provider && root.model_provider!=='openai') ||
          root.openai_base_url || root.chatgpt_base_url || sections.has('openai'))error='CC_PROVIDER_CHANGED';
      }else{
        let live;
        if(engine==='claude')live=claudeProfile(JSON.parse(readConfig(file)));
        else{
          const {root,sections}=codexSettings(readConfig(file));
          const auth=JSON.parse(readConfig(join(process.env.CODEX_HOME || join(homedir(),'.codex'),'auth.json')));
          live=codexProfile({auth},root,sections);
        }
        if(!live || revision(live)!==revision(selected.route))error='CC_PROVIDER_CHANGED';
        else verified=live;
      }
    }catch{error='CC_PROVIDER_CHANGED';}
  }
  return {verified, catalog:{ error, current:error?undefined:active?.name, proxied:selected?.proxied, revision:hash([active?.revision,modelSourceVersion(engine)]),
    providers:entries.map(e=>e.item) }};
}

export function ccCatalog(engine) {
  return snapshot(engine)?.catalog;
}

// Claude Desktop has its own CC Switch app bucket. In proxy mode the
// live-state route is authoritative even when every provider has is_current=0.
// Mobile turns are executed by the Claude CLI, which accepts the upstream
// model IDs directly. The desktop alias slots are only used by Claude.app.
export function ccDesktopCatalog() {
  let db;
  try {
    let app;
    try {
      app = JSON.parse(readConfig(cc('live-state.json'))).apps?.['claude-desktop'];
    } catch { /* Older direct-mode installs may only have is_current. */ }
    if (app?.mode === 'aggregate') return undefined;
    if (app?.mode === 'proxy' && (!app.attached || !text(app.proxy_route))) return undefined;
    if (!stamp(cc('cc-switch.db'))) return undefined;
    db = new DatabaseSync(cc('cc-switch.db'), {readOnly:true});
    db.exec('PRAGMA busy_timeout=150; PRAGMA query_only=ON');
    let selected = app?.mode === 'proxy' ? app.proxy_route : undefined;
    if (!selected) {
      try { selected = JSON.parse(readConfig(cc('settings.json'))).currentProviderClaudeDesktop; }
      catch { /* Use the database selection. */ }
    }
    const row = selected
      ? db.prepare("SELECT name,meta FROM providers WHERE app_type='claude-desktop' AND id=? AND length(meta)<=262144").get(selected)
      : db.prepare("SELECT name,meta FROM providers WHERE app_type='claude-desktop' AND is_current=1 AND length(meta)<=262144").get();
    const routes = JSON.parse(row?.meta ?? '{}').claudeDesktopModelRoutes;
    if (!routes || typeof routes !== 'object' || Array.isArray(routes)) return undefined;
    const order = ['sonnet', 'opus', 'fable', 'haiku'];
    const priority = alias => {
      const index = order.findIndex(role => alias.startsWith('claude-' + role + '-'));
      return index < 0 ? order.length : index;
    };
    const models = [];
    for (const [, route] of Object.entries(routes).sort(([a], [b]) => priority(a) - priority(b))) {
      const model = text(route?.model);
      if (!validModel(model) || models.some(entry => entry.modelRef === model)) continue;
      models.push({ modelRef: model, displayName: model, imageInput: false,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    }
    if (!models.length) return undefined;
    return { provider: text(row.name), models };
  } catch { return undefined; }
  finally { db?.close(); }
}

export function ccSelection(engine, pin, fail) {
  if (!pin || !['claude','codex'].includes(engine) || typeof pin.ref !== 'string' ||
      typeof pin.revision !== 'string' || Object.keys(pin).some(k=>!['ref','revision'].includes(k))) {
    fail('INVALID_PROVIDER',400);
  }
  if (pin.ref === 'follow') {
    const {catalog,verified}=snapshot(engine);
    if (pin.revision !== catalog.revision) fail('CC_PROVIDER_CHANGED',409);
    if (catalog.error && process.env.XAGT_CC_MODE!=='official') fail(catalog.error,409);
    // Codex custom providers do not necessarily use the key in auth.json.
    // Supply a per-turn provider only after verifying the active file and CC entry.
    if(verified && engine==='codex')return {...verified,models:undefined};
    if(process.env.XAGT_CC_MODE==='proxy'){
      if(engine==='codex')return codexRoute(process.env.OPENAI_BASE_URL,process.env.OPENAI_API_KEY);
      return {env:{CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST:'1',ANTHROPIC_BASE_URL:process.env.ANTHROPIC_BASE_URL,
        ANTHROPIC_AUTH_TOKEN:process.env.ANTHROPIC_AUTH_TOKEN},args:[]};
    }
    return null;
  }
  if(process.env.XAGT_CC_MODE==='official'||process.env.XAGT_CC_FORCED==='1')fail('CC_POLICY_CONFLICT',409);
  const entry = providers(engine).find(e=>e.item.ref === pin.ref);
  if (!entry?.route || entry.item.revision !== pin.revision || entry.item.account?.status === 'expired')
    fail('CC_PROVIDER_CHANGED',409);
  return entry.route;
}
