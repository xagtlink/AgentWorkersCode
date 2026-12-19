// Native interrupt ends generation but can leave unified-exec terminals alive.
// Never use thread-wide clean: other turns can own long-running commands.
export async function interruptTurn(call, threadId, turnId, owned = new Set()) {
  const key = { threadId };
  // Do not let a slow history read consume the host's signal grace period.
  // Live events cover in-flight commands missing from the stored transcript.
  const history = call('thread/turns/list', { ...key, limit: 4, sortDirection: 'desc', itemsView: 'full' })
    .then(({ data }) => data.find(t => t.id === turnId), () => null);
  await call('turn/interrupt', { threadId, turnId });
  const turn = await history;
  if (turn?.status === 'inProgress') {
    for (const item of turn.items) {
      if (item.type === 'commandExecution' && item.id) owned.add(item.id);
    }
  }
  if (!owned.size) {
    if (turn === null) throw Error('Missing command history');
    return;
  }

  // Collect first: terminating while paging can shift the next page.
  const processes = new Set();
  let cursor;
  do {
    const page = await call('thread/backgroundTerminals/list', { ...key, cursor });
    for (const terminal of page.data) {
      if (owned.has(terminal.itemId) && terminal.processId) processes.add(terminal.processId);
    }
    cursor = page.nextCursor;
  } while (cursor);
  const results = await Promise.all([...processes].map(processId =>
    call('thread/backgroundTerminals/terminate', { ...key, processId })));
  if (results.some(result => !result?.terminated)) throw Error('Terminal exit unconfirmed');
}
