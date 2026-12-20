// Codex lists newest turns first. Summary rows can omit additional user
// messages that steered an existing turn. Only an exact message id can bind
// that turn to this request. A lookup never enqueues anything.
const matches = (turn, id) => turn.items?.some(
  item => item.clientId === id || item.clientUserMessageId === id);

export function receiptReader(call, threadId, clientId, now = Date.now) {
  let matchedId, lastPage, retryAt = 0;
  const read = params => call('thread/turns/list', { threadId, sortDirection: 'desc', ...params });
  return async () => {
    const { data = [] } = await read({});
    const exact = data.find(t => matches(t, clientId));
    if (exact) {
      matchedId = exact.id;
      return exact;
    }
    // After finding a hidden steering message, keep polling the compact view.
    const known = matchedId && data.find(t => t.id === matchedId);
    if (known && !['failed', 'cancelled', 'interrupted'].includes(known.status)) return known;
    if (!data.length) return;
    const recent = data.slice(0, 4);
    const page = JSON.stringify(recent.map(t => [t.id, t.status, t.items?.length]));
    if (page === lastPage && now() < retryAt) return;

    lastPage = page;
    retryAt = now() + 5000;
    const full = await read({ limit: 4, itemsView: 'full' });
    const match = full.data?.find(t => matches(t, clientId));
    if (!match?.id) {
      if (!recent.some(t => t.status === 'inProgress')) retryAt = now() + 30000;
      return known;
    }
    matchedId = match.id;
    // Preserve the existing display projection, never stream unrelated tool
    // details or intermediate commentary from the full history into Control.
    // If the turn appeared between the two reads, wait for its summary.
    return data.find(t => t.id === matchedId);
  };
}

// Notifications can precede admission and the first persisted receipt. Keep
// only final-answer text, scoped to this thread, until the exact user message
// identifies its turn. Snapshots and notifications have independent cursors.
export function answerStream(threadId, emit) {
  const early = new Map();
  let turnId, items, last = '';
  function publish(row, text) {
    if (!text.startsWith(row.sent) || text.length === row.sent.length) return;
    const delta = text.slice(row.sent.length);
    row.sent = last = text;
    emit(delta);
  }
  function observe({method, params: p}) {
    if (p?.threadId !== threadId || !p.turnId || (turnId && p.turnId !== turnId)) return;
    const item = p.item;
    if (method === 'item/started' && item?.type === 'agentMessage' &&
        item.phase === 'final_answer' && item.id) {
      if (!early.has(p.turnId)) {
        if (early.size >= 4) early.delete(early.keys().next().value);
        early.set(p.turnId, new Map());
      }
      const rows = early.get(p.turnId);
      if (!rows.has(item.id)) rows.set(item.id, {sent: '', live: item.text ?? ''});
    }
    const row = early.get(p.turnId)?.get(p.itemId ?? item?.id);
    if (!row || row.live == null) return;
    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      if (row.live.length < 48000) row.live += p.delta;
    } else if (method === 'item/completed' && item?.type === 'agentMessage' &&
               typeof item.text === 'string') row.live = item.text;
    else return;
    if (turnId) publish(row, row.live);
  }
  function receipt(turn) {
    if (turn.id !== turnId) {
      turnId = turn.id;
      items = early.get(turnId) ?? new Map();
      early.clear();
      early.set(turnId, items);
      last = '';
      for (const row of items.values()) publish(row, row.live);
    }
    for (const item of turn.items ?? []) {
      if (item.type !== 'agentMessage' || typeof item.text !== 'string' ||
          (item.phase && item.phase !== 'final_answer')) continue;
      if (!items.has(item.id)) items.set(item.id, {sent: ''});
      publish(items.get(item.id), item.text);
      if (turn.status === 'completed' && item.text) last = item.text;
    }
    return last;
  }
  return {observe, receipt};
}

// A private reader can see an open desktop turn as interrupted until
// completedAt is written. This is evidence of activity, never of success.
export function desktopTurnOpen(turn) {
  return turn.status === 'inProgress' ||
    (turn.status === 'interrupted' && turn.completedAt == null && !turn.error);
}

export async function keepWaitingForReceipt(turn, queued, readTurns) {
  if (turn) return desktopTurnOpen(turn);
  if (!await queued()) return false;
  try { return (await readTurns()).data?.some(desktopTurnOpen) ?? false; }
  catch { return false; }
}
