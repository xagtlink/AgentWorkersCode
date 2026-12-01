import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

