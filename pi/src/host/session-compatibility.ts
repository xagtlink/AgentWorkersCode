import { realpathSync } from 'node:fs';
import { ENGINE_ID } from '../engine-id.js';
import { digest, type Row } from './store.js';

// This is a reader contract, not an executable fingerprint. A change to the
// SDK's on-disk version needs an explicit reader/migration decision at build time.
const FILE_VERSION: typeof import('@earendil-works/pi-coding-agent').CURRENT_SESSION_VERSION = 3;
const CONTRACT = 'sage-pi-session/1';
const LEGACY_WRITER = '1.4.0';

export function sessionCompatibility(task: Row, storeId: string) {
  return {
    schemaVersion: CONTRACT, fileVersion: FILE_VERSION,
    writerDigest: task.engineBindingDigest,
    binding: digest([storeId, task.taskId, task.generation, task.segmentId, task.ownerEpoch ?? '1',
      task.engineId, task.engineVersion, task.engineBindingDigest, task.executionProfile ?? 'native',
      task.executionMode ?? 'WORKSPACE_TASK', task.nativeSessionId]),
  };
}

export function compatibleSession(task: Row, seal: Row | undefined, storeId: string, readerVersion: string) {
  if (!seal || task.engineId !== ENGINE_ID || !task.nativeSessionId ||
      seal.segmentId !== task.segmentId || seal.nativeSessionId !== task.nativeSessionId ||
      seal.engineVersion !== task.engineVersion || !/^[a-f0-9]{64}$/.test(task.engineBindingDigest)) return false;
  // Old installations sealed the bytes and SDK version but did not record a
  // format contract. Only the known writer may use that legacy path.
  const stamp = seal.sessionCompatibility;
  if (stamp === undefined) return task.engineVersion === LEGACY_WRITER && readerVersion.startsWith('1.');
  if (!/^1\.\d+\.\d+$/.test(task.engineVersion) || !readerVersion.startsWith('1.')) return false;
  const expected = sessionCompatibility(task, storeId);
  return stamp?.schemaVersion === expected.schemaVersion && stamp.fileVersion === expected.fileVersion &&
    stamp.writerDigest === expected.writerDigest && stamp.binding === expected.binding;
}

// Verify the real journal before accepting a cross-build continuation. Never
// open it with a mutating SDK reader merely to discover whether it is usable.
export function verifySessionHeader(task: Row, bytes: Buffer) {
  const end = bytes.indexOf(10);
  try {
    const header = JSON.parse(bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8'));
    if (header.type === 'session' && header.version === FILE_VERSION &&
        header.id === task.nativeSessionId && typeof header.cwd === 'string' &&
        realpathSync(header.cwd) === realpathSync(task.workspace)) return;
  } catch { /* Do not expose file names or journal contents. */ }
  throw new Error('SESSION_FORMAT_INCOMPATIBLE');
}
