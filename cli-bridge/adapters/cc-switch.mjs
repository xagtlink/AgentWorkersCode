// CC Switch owns the global selection. Only the local CLI bridge may resolve a
// provider reference. Never serialize a resolved profile into a task or response.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = value => typeof value === 'string' && value.trim() && !value.includes('\0') ? value.trim() : '';
const validModel = value => /^[A-Za-z0-9][A-Za-z0-9_./:@+\[\]-]{0,191}$/.test(text(value));
const aliases = ['OPUS','SONNET','HAIKU','FABLE'];
export const cliSettingsPath = engine => engine === 'claude'
  ? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
  : join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
const cc = name => join(homedir(), '.cc-switch', name);
function stamp(path) {
  try { const s = statSync(path); return [s.ino, s.size, s.mtimeMs, s.ctimeMs]; } catch { return null; }
}
export function modelSourceVersion(engine) {
  if (!['claude','codex'].includes(engine)) return '';
  return hash([stamp(cliSettingsPath(engine)), stamp(cc('settings.json')),
    engine === 'codex' && stamp(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json'))]);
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
  const key = text(e.ANTHROPIC_API_KEY), token = text(e.ANTHROPIC_AUTH_TOKEN);
  if (!url || (!key && !token) || [key,token].includes('PROXY_MANAGED')) return null;
  // Ignore hooks, commands, executable paths and arbitrary env from imported presets.
  const env = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_CUSTOM_HEADERS: text(e.ANTHROPIC_CUSTOM_HEADERS),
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
function codexProfile(config) {
  const key = text(config.auth?.OPENAI_API_KEY);
  if (!key || key === 'PROXY_MANAGED' || typeof config.config !== 'string') return null;
  const root = Object.create(null), sections = new Map();
  let section = root;
  for (const raw of config.config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      section = Object.create(null);
      const name = line.match(/^\[model_providers\.["']?([\w-]+)["']?\]\s*(?:#.*)?$/)?.[1];
      if (name) sections.set(name, section);
    } else {
      const pair = line.match(/^([\w_]+)\s*=\s*(["'])([^"'\\]*)\2\s*(?:#.*)?$/);
      if (pair) section[pair[1]] = pair[3];
    }
  }
  const provider = sections.get(root.model_provider);
  if (!provider || (provider.wire_api && provider.wire_api !== 'responses') || !validModel(root.model)) return null;
  const url = endpoint(provider.base_url);
  if (!url) return null;
  const name = 'xagt_cc_' + hash(url).slice(0,16);
  const entry = '{name="CC Switch",base_url=' + JSON.stringify(url) + ',wire_api="responses",env_key="XAGT_CC_API_KEY"}';
  return { env: { XAGT_CC_API_KEY: key }, modelProvider:name,
    args: ['-c','model_provider=' + JSON.stringify(name), '-c','model_providers.' + name + '=' + entry],
    models: [{modelRef:root.model, displayName:root.model,
      efforts:['minimal','low','medium','high','xhigh']}] };
}

function providers(engine) {
  let db;
  try {
    db = new DatabaseSync(cc('cc-switch.db'), {readOnly:true});
    const rows = db.prepare('SELECT id,name,is_current,settings_config FROM providers WHERE app_type=? ORDER BY name,id').all(engine);
    let selected;
    try {
      const settings = JSON.parse(readFileSync(cc('settings.json'), 'utf8'));
      selected = settings[engine === 'claude' ? 'currentProviderClaude' : 'currentProviderCodex'];
    } catch { /* Older versions use is_current only. */ }
    return rows.map(row => {
      let route, proxied = false;
      try {
        const config = JSON.parse(row.settings_config);
        proxied = engine === 'claude' ? !!config.env?.ANTHROPIC_BASE_URL
          : !!(config.auth?.OPENAI_API_KEY || /base_url/i.test(config.config ?? ''));
        route = engine === 'claude' ? claudeProfile(config) : codexProfile(config);
      } catch { /* An invalid preset cannot become a runnable choice. */ }
      const ref = hash([engine,row.id]);
      return { route, proxied, current: selected ? selected === row.id : !!row.is_current,
        item:{ ref, name: text(row.name).slice(0,100) || '未命名供应商',
          revision:hash([ref,row.settings_config]), models:route?.models ?? [] } };
    });
  } catch { return []; } finally { db?.close(); }
}

export function ccCatalog(engine) {
  if (!['claude','codex'].includes(engine)) return undefined;
  const entries = providers(engine);
  const selected = entries.find(e=>e.current);
  const active = selected?.item;
  return { current:active?.name, proxied:selected?.proxied, revision:hash([active?.revision,modelSourceVersion(engine)]),
    providers:entries.map(e=>e.item) };
}

export function ccSelection(engine, pin, fail) {
  if (!pin || !['claude','codex'].includes(engine) || typeof pin.ref !== 'string' ||
      typeof pin.revision !== 'string' || Object.keys(pin).some(k=>!['ref','revision'].includes(k))) {
    fail('INVALID_PROVIDER',400);
  }
  if (pin.ref === 'follow') {
    if (pin.revision !== ccCatalog(engine).revision) fail('CC_PROVIDER_CHANGED',409);
    return null;
  }
  const entry = providers(engine).find(e=>e.item.ref === pin.ref);
  if (!entry?.route || entry.item.revision !== pin.revision) fail('CC_PROVIDER_CHANGED',409);
  return entry.route;
}
