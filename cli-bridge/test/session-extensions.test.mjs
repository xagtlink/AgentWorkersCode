import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sessionExtensions } from '../adapters/workbench-extensions.mjs';

test('inventory scopes by engine, filters disabled plugins and never exposes private fields', t => {
  const home = mkdtempSync(join(tmpdir(), 'session-inventory-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'project');
  function put(path, data = 'private') {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }
  put('.codex/skills/.system/review/SKILL.md');
  put('project/.agents/skills/build/SKILL.md');
  put('project/.codex/skills/build/SKILL.md');
  put('.codex/plugins/cache/market/docs/1.2/skills/old/SKILL.md');
  put('.codex/plugins/cache/market/docs/1.10/skills/extract/SKILL.md');
  put('.codex/plugins/cache/market/off/1/skills/blocked/SKILL.md');
  put('.codex/config.toml', '[plugins."docs@market"]\nenabled = true\n[plugins."off@market"]\nenabled = false\n' +
    '[mcp_servers."Repo"]\nurl = "private"\n[mcp_servers.docs]\nenabled = false\n[mcp_servers.docs.env]\nKEY="private"');
  put('project/.claude/skills/summarize/SKILL.md');
  put('project/.mcp.json', '{"mcpServers":{"docs":{"env":{"KEY":"private"}},"invalid name":{}}}');
  for (const suffix of ['', '-desktop']) {
    assert.deepEqual(sessionExtensions('codex' + suffix, root, home, {}), {
      skills: ['build', 'extract', 'review'],
      servers: [{ name: 'Repo', status: 'configured' }, { name: 'docs', status: 'disabled' }],
    });
    assert.deepEqual(sessionExtensions('claude' + suffix, root, home, {}), {
      skills: ['summarize'], servers: [{ name: 'docs', status: 'configured' }],
    });
  }
  assert.throws(() => sessionExtensions('other', root, home, {}), /UNSUPPORTED_ENGINE/);
});
