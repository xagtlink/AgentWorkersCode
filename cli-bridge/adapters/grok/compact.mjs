import { attach, listSessions, rpc, snapshot, validId } from './daemon.mjs';

const unknown = 'COMPACTION_UNCONFIRMED';
const unavailable = 'COMPACTION_UNAVAILABLE';
const busy = 'SHARED_SESSION_BUSY';

function changedSummary(before, after) {
  if (typeof after.summary !== 'string' || !after.summary ||
      !Number.isSafeInteger(after.messageCountAtLastCompaction) || after.messageCountAtLastCompaction <= 0) return false;
  const archives = after.summaryArchives;
  return Array.isArray(archives) && archives.length > 0 &&
    (archives.length > (before.summaryArchives?.length ?? 0) || after.summary !== before.summary ||
      archives.at(-1) !== before.summaryArchives?.at(-1));
}

// The host has checked the adapter's session row and the caller's workspace.
// Recheck the daemon immediately before submission: another desktop can write
// while the baseline snapshot is being read.
export async function compactGrok(sessionId, stored) {
  let before, row;
  try {
    before = await snapshot(sessionId);
    row = (await listSessions()).find(r => r.sessionId === sessionId);
  } catch { throw new Error(unavailable); }
  if (!row || row.isArchived || row.workspace?.workspacePaths?.[0] !== stored.cwd) throw new Error(unavailable);
  if (row.status !== 'AGENT_HOST_SESSION_STATUS_IDLE' || row.runningTurnId || row.queuedTurnIds?.length ||
      row.queueRevision !== stored.queueRevision) throw new Error(busy);

  // Submission may have succeeded even if its response was lost. Never
  // resubmit on stream failure, and never send /compact as a chat message.
  let turnId;
  try {
    const sent = await rpc('SendAction', { sessionId, action: { summarizeAction: {} },
      ...(row.requestedModel ? { requestedModel: row.requestedModel } : {}) });
    turnId = sent.turnId;
  } catch { throw new Error(unknown); }
  if (!validId(turnId)) throw new Error(unknown);

  const signal = AbortSignal.timeout(90_000);
  let outcome;
  for (let attempt = 0; attempt < 2 && !signal.aborted && !outcome; attempt++) {
    try {
      for await (const event of attach(sessionId, { turnId, signal, timeout: 45000 })) {
        if (event.turnSettled?.turnId !== turnId) continue;
        outcome = event.turnSettled.outcome;
        break;
      }
    } catch { /* reconnect only to the acknowledged turn */ }
  }
  if (outcome === 'AGENT_HOST_TURN_OUTCOME_FAILED' || outcome === 'AGENT_HOST_TURN_OUTCOME_CANCELLED') {
    throw new Error('GROK_COMPACTION_FAILED');
  }
  if (outcome !== 'AGENT_HOST_TURN_OUTCOME_COMPLETED') throw new Error(unknown);
  let after;
  try { after = await snapshot(sessionId); } catch { throw new Error(unknown); }
  if (!changedSummary(before, after)) throw new Error(unknown);
  return turnId;
}
