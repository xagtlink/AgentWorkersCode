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
