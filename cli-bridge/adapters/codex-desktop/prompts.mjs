import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { turnStatus } from '../turn-status.mjs';

// An ordinary desktop launch may have no shared socket. Avoid reparsing a
// large history on every poll. Only explicit, open turn events qualify;
// never infer a blocking request from assistant text or an unfinished tool.
export async function rolloutWait(path, id) {
  if (!path || !id || path.endsWith('.zst')) return;
  const file = await open(path, 'r');
  try {
    const { size, mtimeMs } = await file.stat();
    if (Date.now() - mtimeMs > 300000) return;
    const tail = Buffer.alloc(Math.min(size, 65536));
    await file.read(tail, 0, tail.length, size - tail.length);
    if (!tail.includes('turn_waiting_for_')) return;
    const status = turnStatus(path, id);
    if (!status || Date.now() - Date.parse(status.eventAt) > 300000) return;
    if (status.state === 'WAITING_APPROVAL') return { kind: 'approval' };
    if (status.state === 'WAITING_INPUT') return { kind: 'question' };
  } finally { await file.close(); }
}

// Only the owner of a private server can return an RPC result. Observers
// inspect thread flags, never replay the question or compete for the reply.
export function desktopWait(thread, id) {
  if (!id || thread?.id !== id || thread.status?.type !== 'active') return;
  const flags = thread.status.activeFlags;
  if (!Array.isArray(flags)) return;
  if (flags.includes('waitingOnApproval')) return { kind: 'approval' };
  if (flags.includes('waitingOnUserInput')) return { kind: 'question' };
}

const clean = s => typeof s === 'string' && s.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
const fits = text => text && text.length <= 512;
const options = ['允许', '拒绝'];
function question(q) {
  if (!clean(q?.id) || q.isSecret || !clean(q.question) || !fits(q.question)) return;
  if (q.options == null || (Array.isArray(q.options) && !q.options.length)) {
    return { title: q.question, method: 'input' };
  }
  if (!Array.isArray(q.options) || q.options.length > 8 ||
      q.options.some(o => !clean(o?.label) || o.label.length > 128 ||
        (o.description && !clean(o.description)))) return;
  const labels = q.options.map(o => o.label);
  if (new Set(labels).size !== labels.length) return;
  const title = [q.question, ...q.options.filter(o => o.description).map(o => o.label + ' · ' + o.description)].join('\n');
  if (fits(title)) return { title, method: 'select', options: labels };
}

function fileTitle(p, change) {
  // No approval for a grant, a rename, or a patch we cannot show in full.
  if (p.grantRoot != null || !Array.isArray(change) || change.length !== 1) return;
  const { path, kind, diff } = change[0] ?? {};
  if (!clean(path) || !path.startsWith('/') || !['add','update','delete'].includes(kind?.type) ||
      Object.keys(kind).some(k => k !== 'type' && kind[k] != null) ||
      typeof diff !== 'string' || !diff.trim() || !clean(diff.replaceAll('\n', ' ')) ||
      (p.reason != null && !clean(p.reason))) return;
  return ['Codex · ' + ({add:'新建', update:'修改', delete:'删除'})[kind.type] + '文件', path, p.reason, diff].filter(Boolean).join('\n');
}

function permissionTitle(p) {
  const { permissions: profile } = p;
  if (!profile || !clean(p.cwd) || (p.reason != null && !clean(p.reason)) ||
      Object.keys(profile).some(k => !['network','fileSystem'].includes(k))) return;
  const lines = [];
  if (profile.network != null) {
    if (profile.network.enabled !== true || Object.keys(profile.network).length !== 1) return;
    lines.push('本轮允许访问网络');
  }
  if (profile.fileSystem != null) {
    for (const [key, paths] of Object.entries(profile.fileSystem)) {
      if (paths == null) continue;
      if (!['read','write'].includes(key) || !Array.isArray(paths)) return;
      for (const path of paths) {
        if (!clean(path) || !path.startsWith('/')) return;
        lines.push((key === 'read' ? '本轮可读 ' : '本轮可写 ') + path);
      }
    }
  }
  if (lines.length) return ['Codex · 申请权限', ...lines, p.cwd, p.reason].filter(Boolean).join('\n');
}

function form(p) {
  // Restrict MCP to a single explicit choice. Never collect credentials,
  // open external URLs or turn an authentication challenge into approval.
  const schema = p.requestedSchema;
  if (p.mode !== 'form' || !clean(p.serverName) || !clean(p.message) ||
      schema?.type !== 'object' || !schema.properties || Object.keys(schema.properties).length !== 1) return;
  const [[name, field]] = Object.entries(schema.properties);
  if (!clean(name) || field?.type !== 'string' || !Array.isArray(field.enum) || !field.enum.length ||
      Object.keys(field).some(k => !['type','enum','title','description'].includes(k)) ||
      (field.title && !clean(field.title)) || (field.description && !clean(field.description))) return;
  const card = question({ id: name, question: [p.serverName, p.message, name, field.title, field.description].filter(Boolean).join(' · '),
    options: field.enum.map(label => ({ label })) });
  if (card) return { cards: [card], result: ([value]) => ({ action: 'accept', content: { [name]: value } }) };
}

const empty = {
  'item/tool/requestUserInput': { answers: {} },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'mcpServer/elicitation/request': { action: 'decline' },
};

function request(method, p, changes) {
  if (p.environmentId != null && p.environmentId !== 'local') return;
  if (method === 'mcpServer/elicitation/request') return form(p);
  if (!clean(p.itemId)) return;
  if (method === 'item/tool/requestUserInput') {
    if (!Array.isArray(p.questions) || !p.questions.length || p.questions.length > 12) return;
    const cards = p.questions.map(question);
    if (cards.some(c => !c) || new Set(p.questions.map(q => q.id)).size !== cards.length) return;
    return { cards, result: values => ({ answers: Object.fromEntries(
      p.questions.map((q, i) => [q.id, { answers: [values[i]] }])) }) };
  }
  const file = method === 'item/fileChange/requestApproval';
  const patch = changes.get(p.itemId);
  const title = file ? fileTitle(p, patch?.turn === p.turnId ? patch.patches : undefined) : permissionTitle(p);
  if (!fits(title)) return;
  return { cards: [{ title, method: 'item/requestApproval', options }], result: ([value]) =>
    value !== '允许' ? empty[method] : file ? { decision: 'accept' } : { permissions: p.permissions, scope: 'turn' } };
}

export function privatePrompts({ current, write, emit, timeout = 280000 }) {
  const pending = new Map(), changes = new Map();
  const matches = p => {
    const turn = current();
    return !!turn?.turnId && !!turn.threadId && turn.threadId === p?.threadId && turn.turnId === p.turnId;
  };
  function close(id, result) {
    const row = pending.get(id);
    if (!row) return;
    pending.delete(id);
    clearTimeout(row.timer);
    if (result) write(id, result);
    emit({ type: 'interaction_closed', id: row.key });
  }
  function present(row) {
    row.key = randomUUID();
    emit({ type: 'native_prompt', id: row.key, ...row.cards[row.values.length] });
  }
  return {
    receive({ id, method, params: p }) {
      if (method === 'serverRequest/resolved' && p?.threadId && p.threadId === current()?.threadId) close(p.requestId);
      if (matches(p) && p.item?.type === 'fileChange') {
        if (method === 'item/started' && p.item.id) {
          changes.set(p.item.id, { turn: p.turnId, patches: p.item.changes });
        }
        if (method === 'item/completed') {
          changes.delete(p.item.id);
          for (const [key, row] of pending) {
            if (row.p.itemId === p.item.id && row.p.turnId === p.turnId) close(key);
          }
        }
      }
      if (method === 'item/fileChange/patchUpdated' && matches(p)) {
        changes.delete(p.itemId);
        for (const [key, row] of pending) {
          if (row.method === 'item/fileChange/requestApproval' &&
              row.p.itemId === p.itemId && row.p.turnId === p.turnId) close(key, empty[row.method]);
        }
      }
      if (id == null || !Object.hasOwn(empty, method)) return false;
      if (pending.has(id)) return true;
      const approval = method.endsWith('/requestApproval');
      const spec = matches(p) && (!approval || current().approvals !== false) && request(method, p, changes);
      if (!spec) { write(id, empty[method]); return true; }
      const delay = Number.isSafeInteger(p.autoResolutionMs) && p.autoResolutionMs > 0
        ? Math.min(timeout, p.autoResolutionMs) : timeout;
      const row = { ...spec, method, p, values: [], timer: setTimeout(() => close(id, empty[method]), delay) };
      pending.set(id, row);
      present(row);
      return true;
    },
    decide(key, value) {
      for (const [id, row] of pending) {
        if (row.key !== key) continue;
        const card = row.cards[row.values.length];
        if (!matches(row.p) || typeof value !== 'string' || !value.trim() ||
            (card.options && !card.options.includes(value))) return false;
        row.values.push(value);
        if (row.values.length === row.cards.length) close(id, row.result(row.values));
        else {
          emit({ type: 'interaction_closed', id: key });
          present(row);
        }
        return true;
      }
      return false;
    },
  };
}
