import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** Hosted checkouts arrive as ordinary files. The verifier runs project code in another container. */
export function cloudFileAllowed(workspace: string, operation: string, tool: string, path: unknown): boolean {
  if (!['read', 'edit', 'write'].includes(tool) || typeof path !== 'string') return false;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(operation)) return false;
  const parts = path.split('/');
  if (parts.length < 3 || parts[0] !== 'jobs' || parts[1] !== operation) return false;
  let current = workspace;
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || part.toLowerCase() === '.git' ||
        /[\\:\x00-\x1f\x7f]/u.test(part) || part.trim() !== part || /[^\S ]/u.test(part)) return false;
    current = join(current, part);
    try {
      const entry = lstatSync(current);
      if (index < parts.length - 1 ? !entry.isDirectory() : (!entry.isFile() || entry.nlink !== 1)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || tool !== 'write' || index < 2) return false;
    }
  }
  return true;
}
