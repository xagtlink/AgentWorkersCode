import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep, isAbsolute } from 'node:path';
import { Type } from 'typebox';

const skip = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.venv',
  '.gradle',
  '.dart_tool',
  '.next',
  '.cache',
  'vendor',
  'dist',
  'build',
  'target',
  'coverage',
  '__pycache__',
]);
const privateFile =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;
function owned(root: string, name: string) {
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (
    isAbsolute(rel) ||
    rel.split(sep).some((s) => s === '..' || s.toLowerCase() === '.git' || privateFile.test(s)) ||
    realpathSync(path) !== path
  )
    throw Error('WORKSPACE_PATH_DENIED');
  return path;
}

// Directory-scoped, declarative text only. Never expand imports or execute project files.
export function projectRules(root: string) {
  const agentsFiles: { path: string; content: string }[] = [];
  let budget = 48000,
    scanned = 0;
  const dirs = ['.'];
  for (let i = 0; i < dirs.length && i < 512 && budget > 0; i++) {
    const dir = dirs[i];
    try {
      const entries = readdirSync(owned(root, dir), { withFileTypes: true });
      for (const file of ['AGENTS.md', 'CLAUDE.md']) {
        if (!budget || !entries.some((e) => e.name === file && e.isFile())) continue;
        const name = join(dir, file);
        const path = owned(root, name);
        if (lstatSync(path).size > 256 * 1024) continue;
        const text = readFileSync(path, 'utf8').trim();
        if (!text) continue;
        const body = text.slice(0, Math.min(16000, budget));
        agentsFiles.push({
          path: name,
          content:
            'Applies only under ' +
            dir +
            '/\n' +
            body +
            (text.length > body.length ? '\n[Truncated. Read the rest before editing.]' : ''),
        });
        budget -= body.length;
      }
      for (const e of entries) {
        if (++scanned > 20000 || dirs.length >= 512) break;
        if (e.isDirectory() && !skip.has(e.name) && (!e.name.startsWith('.') || e.name === '.sage-repos'))
          dirs.push(join(dir, e.name));
      }
    } catch {
      /* unreadable directory or changed path */
    }
  }
  return agentsFiles;
}

export function search(
  root: string,
  q: { query: string; directory?: string; offset?: number; caseSensitive?: boolean },
  names: boolean,
  signal?: AbortSignal,
) {
  const start = owned(root, q.directory ?? '.');
  const needle = q.caseSensitive ? q.query : q.query.toLowerCase();
  if (!needle || needle.length > 256 || !lstatSync(start).isDirectory()) throw Error('INVALID_SEARCH');
  const matches: { path: string; line?: number; text?: string }[] = [];
  const dirs = [start];
  let seen = 0,
    files = 0,
    bytes = 0,
    skipped = 0,
    limited = false;
  const offset = q.offset ?? 0;
  outer: for (const dir of dirs) {
    signal?.throwIfAborted();
    for (const e of readdirSync(owned(root, dir), { withFileTypes: true })) {
      if (++files > 30000) {
        limited = true;
        break outer;
      }
      if (skip.has(e.name) || privateFile.test(e.name)) continue;
      const path = join(dir, e.name),
        file = relative(root, path).split(sep).join('/');
      if (e.isDirectory()) {
        dirs.push(path);
        continue;
      }
      if (!e.isFile()) continue;
      if (names) {
        if ((q.caseSensitive ? file : file.toLowerCase()).includes(needle) && seen++ >= offset)
          matches.push({ path: file });
      } else {
        let text: string;
        try {
          const size = lstatSync(owned(root, path)).size;
          if (size > 1024 * 1024) {
            skipped++;
            continue;
          }
          if ((bytes += size) > 32 * 1024 * 1024) {
            limited = true;
            break outer;
          }
          text = readFileSync(path, 'utf8');
        } catch {
          skipped++;
          continue;
        }
        if (text.includes('\0')) {
          skipped++;
          continue;
        }
        let line = 0;
        for (const s of text.split('\n')) {
          line++;
          const idx = (q.caseSensitive ? s : s.toLowerCase()).indexOf(needle);
          if (idx < 0 || seen++ < offset) continue;
          matches.push({ path: file, line, text: s.slice(Math.max(0, idx - 90), idx + 200) });
          if (matches.length === 40) break outer;
        }
      }
      if (matches.length === 40) break outer;
    }
  }
  return { matches, skipped, limited, ...(matches.length === 40 ? { nextOffset: seen } : {}) };
}

export const textResult = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  details: {},
});
export function projectTools(root: string) {
  return [
    ...['find_files', 'search_code'].map((name) => ({
      name,
      label: name,
      description:
        (name === 'find_files'
          ? 'Find files by literal path substring.'
          : 'Search source lines by literal substring.') +
        ' Bounded to this workspace. Pass nextOffset as offset for more. Narrow directory if limited.',
      parameters: Type.Object({
        query: Type.String({ minLength: 1, maxLength: 256 }),
        directory: Type.Optional(Type.String()),
        caseSensitive: Type.Optional(Type.Boolean()),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000000 })),
      }),
      async execute(_id: string, q: any, signal?: AbortSignal) {
        return textResult(search(root, q, name === 'find_files', signal));
      },
    })),
    {
      name: 'read_pdf',
      label: 'Read PDF',
      description:
        'Extract text from a workspace PDF, one page at a time. Pages start at 1. Does not OCR scanned pages.',
      parameters: Type.Object({ path: Type.String(), page: Type.Optional(Type.Integer({ minimum: 1 })) }),
      async execute(_id: string, input: any, signal?: AbortSignal) {
        const path = owned(root, input.path),
          stat = lstatSync(path);
        if (!stat.isFile() || stat.size > 12 * 1024 * 1024) throw Error('PDF_SIZE_OR_TYPE');
        const { pdfText } = await import('./pdf-text.js');
        return textResult(await pdfText(readFileSync(path), input.page ?? 1, signal));
      },
    },
  ];
}
