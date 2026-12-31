import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { git, gitBytes } from './artifacts.js';
import { readReview } from './turn-review.js';
import { digest, exact, hash, id, type Store, type Row } from './store.js';

const maxPatch = 16 * 1024 * 1024;
const sha = /^[a-f0-9]{40,64}$/;
function owned(store: Store, t: Row) {
  const root = join(realpathSync(store.directory), 'workspaces', id(t.taskId));
  if (
    realpathSync(t.workspace) !== root ||
    realpathSync(join(root, '.git')) !== join(root, '.git') ||
    git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !== join(root, '.git')
  )
    throw Error('OWNED_WORKSPACE_REQUIRED');
  return root;
}
function diff(dir: string, from: string, to?: string, files: string[] = []) {
  if (!sha.test(from) || (to !== undefined && !sha.test(to))) throw Error('INVALID_REVIEW_TREE');
  return gitBytes(
    dir,
    [
      '--literal-pathspecs',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      '--no-renames',
      from,
      ...(to ? [to] : []),
      '--',
      ...files,
    ],
    maxPatch,
  );
}
function apply(dir: string, bytes: Buffer, check = false) {
  if (!bytes.length) return;
  try {
    execFileSync('git', ['-C', dir, 'apply', '--whitespace=nowarn', ...(check ? ['--check'] : []), '-'], {
      input: bytes,
      stdio: ['pipe', 'ignore', 'pipe'],
      timeout: 20000,
      windowsHide: true,
    });
  } catch {
    throw Error('WORKSPACE_PATCH_CONFLICT');
  }
}
function selected(root: string, path: string) {
  if (
    !path ||
    isAbsolute(path) ||
    path.split(/[\\/]/).some((s) => !s || s === '.' || s === '..' || /^\.git$/i.test(s))
  )
    throw Error('INVALID_WORKSPACE_PATH');
  const target = resolve(root, path);
  if (
    relative(root, target).startsWith('..' + sep) ||
    realpathSync(target) !== target ||
    !lstatSync(target).isFile()
  )
    throw Error('INVALID_WORKSPACE_PATH');
  return target;
}

// Owner-only opt in. Copy tracked working bytes (including staged changes)
// without touching the original index. Untracked files require explicit names.
export function workingDelta(root: string, head: string, include: string[]) {
  if (git(root, ['rev-parse', 'HEAD']) !== head) throw Error('WORKSPACE_CHANGED');
  const patch = diff(root, head);
  let size = patch.length;
  const files = include.map((path) => {
    if (typeof path !== 'string' || /[\r\n\0]/.test(path)) throw Error('INVALID_WORKSPACE_PATH');
    const file = selected(root, path);
    if (!git(root, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '--', path]))
      throw Error('UNTRACKED_FILE_REQUIRED');
    if ((size += lstatSync(file).size) > maxPatch) throw Error('WORKSPACE_TOO_LARGE');
    return { path, bytes: readFileSync(file) };
  });
  return { patch, files, revision: digest([hash(patch), files.map((f) => [f.path, hash(f.bytes)])]) };
}
export function seedWorking(root: string, head: string, workspace: string, copy: Row) {
  const delta = workingDelta(root, head, copy.include);
  if (copy.revision !== delta.revision) throw Error('WORKSPACE_CHANGED');
  apply(workspace, delta.patch);
  for (const { path, bytes } of delta.files) {
    const parts = path.split(/[\\/]/);
    let d = workspace;
    for (const part of parts.slice(0, -1)) {
      d = join(d, part);
      if (!existsSync(d)) mkdirSync(d);
      if (realpathSync(d) !== d) throw Error('INVALID_WORKSPACE_PATH');
    }
    writeFileSync(join(d, parts.at(-1)!), bytes, { flag: 'wx', mode: 0o600 });
  }
}
export function extraProjects(project: (id: string) => Row, storeId: string, primary: Row, body: Row) {
  const list = body.additionalWorkspaces;
  if (!Array.isArray(list) || !list.length || list.length > 11) throw Error('INVALID_WORKSPACES');
  const seen = new Set([primary.path]);
  return list.map((spec) => {
    exact(spec, ['backendStoreId', 'projectId', 'engineId', 'path']);
    const p = project(id(spec.projectId));
    if (
      spec.engineId !== 'sage-pi' ||
      spec.backendStoreId !== storeId ||
      p.path !== spec.path ||
      seen.has(p.path) ||
      !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(p.projectId)
    )
      throw Error('WORKSPACE_CHANGED');
    seen.add(p.path);
    return { ...spec, headRevision: p.headRevision };
  });
}
export function branchPlan(store: Store, projectId: string, spec: Row) {
  exact(spec, ['taskId', 'turn', 'side']);
  const source = store.task(id(spec.taskId));
  if (
    source.projectId !== projectId ||
    source.executionMode !== 'WORKSPACE_TASK' ||
    source.additionalWorkspaces?.length ||
    !['before', 'after'].includes(spec.side)
  )
    throw Error('INVALID_BRANCH_SOURCE');
  const review = readReview(store, source, id(spec.turn));
  if (review.coverage !== 'CAPTURED') throw Error('REVIEW_INCOMPLETE');
  const tree = spec.side === 'before' ? review.baseline : review.endTree;
  if (!sha.test(tree)) throw Error('INVALID_REVIEW_TREE');
  const messages: Row[] = source.publicMessages;
  const cut =
    spec.side === 'before'
      ? messages.findIndex((m) => m.commandId === spec.turn)
      : messages.findLastIndex((m) => m.commandId === spec.turn) + 1;
  const history = messages
    .slice(0, Math.max(0, cut))
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => m.role + ': ' + m.text)
    .join('\n')
    .slice(-32000);
  return { base: source.baseCommit, tree, history };
}
export function seedBranch(store: Store, t: Row) {
  const source = store.task(t.branchFrom.taskId);
  const plan = branchPlan(store, t.projectId, t.branchFrom);
  if (t.baseCommit !== plan.base || t.branchTree !== plan.tree) throw Error('REVIEW_CHANGED');
  apply(t.workspace, diff(owned(store, source), plan.base, plan.tree));
}

// Preview and apply the inverse of one sealed turn. Git checks all paths
// together. Never reset HEAD, the user's checkout, or the staging area.
export function undo(store: Store, t: Row, turn: string, paths: string[], approval?: string) {
  const root = owned(store, t),
    review = readReview(store, t, id(turn));
  if (review.coverage !== 'CAPTURED' || t.additionalWorkspaces?.length) throw Error('REVIEW_INCOMPLETE');
  const files: string[] = review.files.map((f: Row) => f.path);
  if (paths.length && paths.some((p) => !files.includes(p))) throw Error('UNKNOWN_REVIEW_PATH');
  const chosen = paths.length ? paths : files;
  if (!chosen.length) throw Error('EMPTY_REVIEW');
  if (git(root, ['--literal-pathspecs', 'diff', '--cached', '--name-only', '--', ...chosen]))
    throw Error('STAGED_CHANGE_CONFLICT');
  const patch = diff(root, review.endTree, review.baseline, chosen);
  if (!patch.length) throw Error('EMPTY_REVIEW');
  const head = git(root, ['rev-parse', 'HEAD']);
  const revision = digest([
    t.taskId,
    t.currentCommandId,
    t.generation,
    turn,
    head,
    hash(patch),
    hash(diff(root, head, undefined, chosen)),
    chosen,
  ]);
  apply(root, patch, true);
  if (approval !== undefined) {
    if (revision !== approval) throw Error('REVIEW_CHANGED');
    apply(root, patch);
  }
  return { taskId: t.taskId, turn, files: chosen, revision, applied: approval !== undefined };
}
