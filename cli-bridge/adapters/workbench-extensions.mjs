import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

// Return identifiers only. Provider environment variables and MCP credentials stay local.
export function workbenchExtensions(engine, root, home) {
  const skills = new Set(), servers = new Set(), commands = new Set();
  const valid = name => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}$/u.test(name);
  const vendor = engine === 'claude' ? '.claude' : '.codex';
  for (const base of [home, root]) {
    for (const folder of [join(base, vendor, 'skills'), join(base, '.agents', 'skills')]) {
      try {
        for (const entry of readdirSync(folder, {withFileTypes:true})) {
          if (entry.isDirectory() && valid(entry.name) && statSync(join(folder,entry.name,'SKILL.md'), {throwIfNoEntry:false})?.isFile()) skills.add(entry.name);
        }
      } catch { /* optional discovery directory */ }
    }
    if (engine === 'claude') {
      try { for (const item of readdirSync(join(base,vendor,'commands'),{withFileTypes:true})) {
        if (item.isFile() && item.name.endsWith('.md') && valid(item.name.slice(0,-3))) commands.add(item.name.slice(0,-3));
      } } catch { /* optional project commands */ }
    }
    const config = engine === 'codex' ? join(base,vendor,'config.toml') : join(base,base === root ? '.mcp.json' : '.claude.json');
    try {
      if (statSync(config).size > 2*1024*1024) continue;
      const text = readFileSync(config,'utf8');
      const names = engine === 'codex' ? Array.from(text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\]\s*(?:#.*)?$/gm),m=>m[1] ?? m[2] ?? m[3])
        : Object.keys(JSON.parse(text).mcpServers ?? {});
      for (const name of names) if (valid(name)) servers.add(name);
    } catch { /* optional vendor config */ }
  }
  const names = set => [...set].sort().slice(0,128);
  return {skills:names(skills), servers:names(servers), commands:names(commands)};
}


// A session may use the CLI profile of its desktop adapter. Only inspect
// declarations. Never load plugin code, contact a server, or return a config.
export function sessionExtensions(engine, root, home, env = process.env) {
  const vendor = engine.replace(/-desktop$/, '');
  if (!['codex', 'claude'].includes(vendor)) throw new Error('UNSUPPORTED_ENGINE');
  const codex = vendor === 'codex';
  const custom = codex ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR;
  const profile = custom && isAbsolute(custom) ? custom : join(home, codex ? '.codex' : '.claude');
  const skills = new Set(), servers = new Map(), plugins = new Map();
  const valid = value => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}$/u.test(value);
  const directories = folder => {
    try {
      return readdirSync(folder, { withFileTypes: true })
        .filter(d => d.isDirectory() && valid(d.name)).map(d => d.name);
    } catch { return []; }
  };
  const discover = folder => {
    for (const name of directories(folder)) {
      try {
        if (statSync(join(folder, name, 'SKILL.md')).isFile()) skills.add(name);
      } catch { /* incomplete skill */ }
    }
  };
  const config = path => {
    try {
      const info = statSync(path);
      if (info.isFile() && info.size <= 2 * 1024 * 1024) return readFileSync(path, 'utf8');
    } catch { /* optional */ }
    return '';
  };
  discover(join(profile, 'skills'));
  discover(join(root, codex ? '.codex' : '.claude', 'skills'));
  if (codex) {
    for (const dir of [home, root]) discover(join(dir, '.agents', 'skills'));
    discover(join(profile, 'skills', '.system'));
    for (const dir of [profile, join(root, '.codex')]) {
      const sections = config(join(dir, 'config.toml')).split(/(?=^[ \t]*\[)/m);
      for (const section of sections) {
        const header = section.match(/^[ \t]*\[(mcp_servers|plugins)\.(?:"([^"]+)"|'([^']+)'|([\w-]+))\][ \t]*(?:#.*)?\r?$/m);
        if (!header) continue;
        const id = header[2] ?? header[3] ?? header[4];
        const enabled = section.match(/^[ \t]*enabled\s*=\s*(true|false)[ \t]*(?:#.*)?\r?$/m)?.[1];
        if (header[1] === 'plugins') plugins.set(id, enabled === 'true');
        else if (valid(id)) servers.set(id, enabled === 'false' ? 'disabled' : 'configured');
      }
    }
    for (const [id, enabled] of plugins) {
      const parts = id.split('@');
      if (!enabled || parts.length !== 2 || !parts.every(valid)) continue;
      const base = join(profile, 'plugins', 'cache', parts[1], parts[0]);
      const version = directories(base).sort((a,b) => b.localeCompare(a, 'en', { numeric: true }))[0];
      if (version) discover(join(base, version, 'skills'));
    }
  } else {
    const read = path => { try { return JSON.parse(config(path)); } catch { return null; } };
    const user = read(custom ? join(profile, '.claude.json') : join(home, '.claude.json'));
    const project = user?.projects?.[root];
    for (const entry of [user, read(join(root, '.mcp.json')), project]) {
      for (const [name, definition] of Object.entries(entry?.mcpServers ?? {})) {
        if (valid(name)) servers.set(name, definition?.disabled === true ? 'disabled' : 'configured');
      }
    }
    for (const source of [user, project]) {
      if (Array.isArray(source?.disabledMcpServers)) {
        for (const name of source.disabledMcpServers) if (servers.has(name)) servers.set(name, 'disabled');
      }
    }
  }
  return { skills: [...skills].sort().slice(0, 128),
    servers: [...servers.keys()].sort().slice(0, 128).map(name => ({ name, status: servers.get(name) })) };
}
