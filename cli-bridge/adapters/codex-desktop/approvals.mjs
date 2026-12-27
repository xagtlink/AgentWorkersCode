import { randomUUID } from 'node:crypto';

// Only the private app-server owner may answer. Never accept a policy
// amendment, extra permissions, or a clipped/ambiguous command.
function rejection(p) {
  return Array.isArray(p?.availableDecisions) && !p.availableDecisions.includes('decline') &&
    p.availableDecisions.includes('cancel') ? 'cancel' : 'decline';
}

export function commandTitle(p) {
  if (!p || (p.kind != null && p.kind !== 'command') || (p.environmentId != null && p.environmentId !== 'local') ||
      typeof p.command !== 'string' || !p.command.trim() || typeof p.cwd !== 'string' || !p.cwd ||
      p.additionalPermissions || p.networkApprovalContext || p.permissions || p.grantRoot ||
      (p.availableDecisions != null && (!Array.isArray(p.availableDecisions) ||
       !['accept', rejection(p)].every(x => p.availableDecisions.includes(x))))) return null;
  const lines = ['Codex · 运行命令', p.command, p.cwd];
  if (p.reason) lines.push(p.reason);
  if (lines.some(x => typeof x !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(x))) return null;
  const title = lines.join('\n');
  return title.length <= 512 ? title : null;
}

export function privateApprovals({ current, write, emit, timeout = 280000 }) {
  const pending = new Map();
  function close(id, answer) {
    const row = pending.get(id);
    if (!row) return;
    pending.delete(id);
    clearTimeout(row.timer);
    if (answer) write(id, answer);
    emit({ type: 'interaction_closed', id: row.key });
  }
  return {
    receive(msg) {
      const { id, method, params: p } = msg;
      if (method === 'serverRequest/resolved' && p?.threadId === current()?.threadId) close(p.requestId);
      if (method !== 'item/commandExecution/requestApproval' || id == null) return false;
      if (pending.has(id)) return true;
      const turn = current();
      const title = p && commandTitle(p);
      if (!title || !turn?.turnId || p.threadId !== turn.threadId || p.turnId !== turn.turnId || !p.itemId) {
        write(id, rejection(p));
        return true;
      }
      const key = randomUUID();
      const reject = rejection(p);
      const timer = setTimeout(() => close(id, reject), timeout);
      pending.set(id, { key, turn, timer, reject });
      emit({ type: 'execution_approval', id: key, title });
      return true;
    },
    decide(key, decision) {
      for (const [id, row] of pending) {
        if (row.key !== key) continue;
        const turn = current();
        if (turn?.turnId !== row.turn.turnId || turn.threadId !== row.turn.threadId) return false;
        close(id, decision === '允许' ? 'accept' : row.reject);
        return true;
      }
      return false;
    },
  };
}
