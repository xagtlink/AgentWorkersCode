import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Claude returns an empty result even for some no-ops. Only a manual
// boundary from this resume is a receipt. Use its UUID as the operation ID.
export async function compactClaude(binary, { sessionId, cwd, env, model }) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary.cmd, [...binary.pre, '-p', '/compact', '--resume', sessionId,
      '--output-format', 'stream-json', '--verbose', '--tools', '',
      ...(model ? ['--model', model] : [])], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let boundary, failed = false, succeeded = false, timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 120_000);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (row?.session_id !== sessionId) return;
      if (row.type === 'system' && row.subtype === 'compact_boundary' &&
          row.compact_metadata?.trigger === 'manual' && typeof row.uuid === 'string' && row.uuid) {
        boundary = row.uuid;
      }
      if (row.type === 'result') {
        if (row.is_error || row.subtype !== 'success') failed = true;
        else if (boundary) succeeded = true;
      }
    });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('COMPACTION_UNAVAILABLE'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (!timedOut && code === 0 && succeeded && !failed) resolve(boundary);
      else if (!timedOut && !boundary && (failed || code > 0)) reject(new Error('CLAUDE_COMPACTION_FAILED'));
      else reject(new Error('COMPACTION_UNCONFIRMED'));
    });
  });
}
