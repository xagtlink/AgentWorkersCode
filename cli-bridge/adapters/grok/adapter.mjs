// Grok Build: the desktop daemon owns both the native history and the writer.
import { existsSync, statSync, readFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { handoffEntries, maxBytes } from '../handoff-zip.mjs';
import { mediaType } from '../workbench-images.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, isAbsolute } from 'node:path';
import { compactGrok } from './compact.mjs';
import { available, root, validId, handshake, respond, webDecision, listSessions, snapshot, blobReader, decodeTurns } from './daemon.mjs';

const WRAPPER = fileURLToPath(new URL('./daemon-turn.mjs', import.meta.url));
const APP = '/Applications/Grok Build.app';
const models = { at: 0, rows: [] };
let listCache = new Map();
function catalog(cwd) {
  if (!available()) return [];
  if (cwd === models.cwd && Date.now() - models.at < 15000) return models.rows;
  try {
    const result = JSON.parse(execFileSync(process.execPath, [WRAPPER, '--models'], { cwd, encoding: 'utf8', timeout: 20000 }));
    models.rows = result.models;
    models.sessionAccess = result.sessionAccess === true;
  } catch { models.rows = []; models.sessionAccess = false; }
  models.cwd = cwd;
  models.at = Date.now();
  return models.rows;
}
const mark = 'You are answering a side question';
function workspacePresent(cwd) {
  try { return isAbsolute(cwd) && statSync(cwd).isDirectory(); } catch { return false; }
}
async function nativeRows() {
  await handshake();
  const rows = await listSessions();
  listCache = new Map(rows.map(row => [row.sessionId, row]));
  return rows;
}
async function transcript(id, _mine, _dated, display = false) {
  if (!validId(id)) return null;
  const state = await snapshot(id);
  const rows = await decodeTurns(state, blobReader(id), undefined, display);
  return rows.flatMap(row => {
    if (!row.shell) return [row];
    const { command, output, failed } = row.shell;
    if (!command) return [];
    const call = { role: 'assistant', kind: 'tool_use', callId: row.shell.id, tool: 'Bash', text: 'Bash ' + command };
    return output === undefined ? [call] : [call, { role: 'tool', kind: 'tool_result', text: output, error: failed }];
  });
}
// Waiting for input can advance daemon updatedAt on every heartbeat. Use the
// last message before pagination, with one deadline for the whole list.
async function refreshWaitingActivity(pending) {
  if (!pending.length) return;
  const signal = AbortSignal.timeout(1000);
  const readActivity = async () => {
    while (pending.length && !signal.aborted) {
      const row = pending.pop();
      try {
        const { turns } = await snapshot(row.id, signal);
        if (!turns?.length) continue;
        const messages = await decodeTurns({ turns: turns.slice(-1) }, blobReader(row.id, signal));
        const at = messages.findLast(message => Number.isFinite(Date.parse(message.at)))?.at;
        if (at) { row.at = at; row.rawAt = Date.parse(at); }
      } catch { /* Keep the native timestamp if no transcript is available. */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(pending.length, 4) }, readActivity));
}
async function sessions({ id, limit, before, acceptCwd } = {}) {
  if (id !== undefined && !validId(id)) return [];
  const waiting = new Set();
  const rows = (await nativeRows()).filter(row => !row.isArchived && validId(row.sessionId) && (!id || id === row.sessionId))
    .map(row => {
      if (row.status === 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT') waiting.add(row.sessionId);
      const at = row.updatedAt || row.createdAt || '';
      return { id: row.sessionId, title: row.title || '', cwd: row.workspace?.workspacePaths?.[0] || '', at,
        rawAt: Date.parse(at) || 0, ...(id ? { queueRevision: row.queueRevision,
          desktopWaiting: waiting.has(id), desktopTurn: row.runningTurnId } : {}),
        ...(row.status === 'AGENT_HOST_SESSION_STATUS_RUNNING' ? { runState: 'RUNNING' } : {}),
        ...(row.requestedModel?.modelId && row.requestedModel.modelId !== 'default' ? { actualModel: row.requestedModel.modelId } : {}) };
    }).filter(row => workspacePresent(row.cwd) && (!acceptCwd || acceptCwd(row.cwd)) && !row.title.startsWith(mark));
  // The single-session lookup is also used for dispatch. Only read activity for lists.
  if (!id && waiting.size) await refreshWaitingActivity(rows.filter(row => waiting.has(row.id)));
  const ordered = rows.filter(row => !before || row.rawAt < before.at || (row.rawAt === before.at && row.id > before.id))
    .sort((a, b) => b.rawAt - a.rawAt || a.id.localeCompare(b.id));
  const page = limit === undefined ? ordered : ordered.slice(0, limit);
  for (const row of page) {
    if (row.title) continue;
    try { row.title = (await transcript(row.id)).find(message => message.role === 'user')?.text.split('\n', 1)[0].slice(0, 160) || ''; }
    catch { /* A session may be removed between listing and attaching. */ }
  }
  return page.filter(row => !row.title.startsWith(mark));
}

// An external desktop turn has no task-owned response channel. The session
// status establishes the wait, and a matching live snapshot may describe it.
export function pendingDesktopTool(state, turn) {
  if (!turn || state?.lastRun?.runId !== turn || !Array.isArray(state.pendingToolCalls)) return;
  const calls = [];
  for (const value of state.pendingToolCalls) {
    let message;
    try { message = JSON.parse(value); } catch { return; }
    if (!Array.isArray(message?.content)) return;
    calls.push(...message.content.filter(c => c?.type === 'tool-call'));
  }
  if (calls.length !== 1) return;
  const { toolName, args } = calls[0];
  const line = s => typeof s === 'string' && s.trim() && s.length <= 400 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) ? s : undefined;
  if (toolName === 'AskQuestion') return { kind: 'question', detail: line(args?.questions?.[0]?.prompt) };
  if (toolName === 'WebSearch' || toolName === 'WebFetch') {
    const search = toolName === 'WebSearch';
    const target = line(search ? args?.searchTerm : args?.url);
    return { kind: 'approval', detail: [search ? '搜索网页' : '读取网页', target].filter(Boolean).join(' · ') };
  }
  if (toolName === 'Shell') return { kind: 'approval', detail: line(args?.command) };
  if (['Delete', 'Read', 'Write'].includes(toolName) && line(args?.path)) {
    return { kind: 'approval', detail: toolName + ' · ' + args.path };
  }
}

// One phone card at a time. Keep provider IDs private and submit the entire
// question group in a single native reply after its last answer.
function askQuestions(task, ctx, row) {
  const sessionId = task.nativeSessionId;
  const answers = [];
  function present(index) {
    const question = row.questions[index];
    const options = question.options ?? [];
    const labels = options.map((o, i) => o.label?.trim() || o.id || String(i + 1));
    const names = new Set(labels).size === labels.length ? labels : labels.map((v, i) => (i + 1) + '. ' + v);
    const multi = question.allowMultiple && names.length > 1;
    const prompt = question.prompt || question.promptMarkdown || row.title || 'Grok Build';
    const title = multi ? [prompt, ...labels.map((v, i) => (i + 1) + '. ' + v), '请输入选项编号，多个编号用逗号分隔'].join('\n') : prompt;
    const card = names.length && !multi ? { method: 'select', title, options: names } : { method: 'input', title };
    ctx.nativeInput(task, row.id, card, value => {
      const answer = { questionId: question.id };
      if (multi) {
        const indices = [...new Set(value.trim().split(/[,，、\s]+/u).map(n => Number(n) - 1))];
        if (indices.some(i => !Number.isInteger(i) || !options[i])) return null;
        answer.selectedOptionIds = indices.map(i => options[i].id);
      } else if (names.length) {
        answer.selectedOptionIds = [options[names.indexOf(value)].id];
      } else answer.freeformText = value;
      answers[index] = answer;
      if (index + 1 < row.questions.length) {
        present(index + 1);
        return true;
      }
      return respond(sessionId, row.id, { interactionResponse: { id: row.queryId,
        askQuestionInteractionResponse: { result: { success: { answers } } } } });
    });
  }
  present(0);
}

// Read the sealed bytes again, never a mutable extracted file. The desktop
// may ignore selected file metadata, so send history as quoted data in the
// turn itself. No outside-workspace tool call is needed for the transcript.
export function grokHandoff(materials) {
  const files = [], images = [], documents = [];
  let size = 0;
  for (const item of materials) {
    if (!item.handoffDir) continue;
    const stat = lstatSync(item.path);
    if (!stat.isFile() || stat.size !== item.sizeBytes || (size += stat.size) > maxBytes) throw Error('INVALID_MATERIAL');
    const bytes = readFileSync(item.path);
    if (createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw Error('INVALID_MATERIAL');
    let markdown = false;
    for (const [name, data] of handoffEntries(bytes)) {
      const mimeType = mediaType(data);
      const pdf = data.subarray(0, 5).toString('ascii') === '%PDF-';
      if (name === 'conversation.md' && (data.includes(0) || !Buffer.from(data.toString('utf8')).equals(data))) {
        throw Error('INVALID_MATERIAL');
      }
      // Markdown handoffs are documents, not inline instructions. The old
      // format keeps its original delivery path for existing clients.
      if (name === 'conversation.md') markdown = data.subarray(0, 32).toString().startsWith('<!-- xagt-handoff:2 -->');
      if (markdown) {
        if (mimeType) images.push({mimeType, data: data.toString('base64')});
        else documents.push({filename: name, mimeType: name === 'conversation.md' ? 'text/markdown' :
          pdf ? 'application/pdf' : 'application/octet-stream', data: data.toString('base64')});
      } else if (mimeType) {
        files.push({name, image: images.length + 1});
        images.push({mimeType, data: data.toString('base64')});
      } else if (!pdf && !data.includes(0) && Buffer.from(data.toString('utf8')).equals(data)) {
        files.push({name, text: data.toString('utf8')});
      } else {
        files.push({name, document: documents.length + 1});
        documents.push({ filename: name, mimeType: pdf ? 'application/pdf' : 'application/octet-stream',
          data: data.toString('base64') });
      }
    }
  }
  return { files, images, documents };
}

export default {
  manifest: {
    id: 'grok', kind: 'both', displayName: 'Grok Build Desktop',
    detect: {
      present: () => process.platform !== 'win32' && (existsSync(APP) || existsSync(root())),
      process: { exe: 'Cursor', posix: 'Grok Build\\.app/Contents/MacOS/' },
      configDirs: [root()], installDirs: [APP],
    },
  },
  supported: () => true,
  spawn: {
    bin: process.execPath, nativeTransport: true, cancelOverIpc: true, available,
    version: () => execFileSync(process.execPath, [WRAPPER, '--version'], { encoding: 'utf8', timeout: 20000 }).trim(),
    modelCatalog: catalog, compact: compactGrok,
    supportsAccessMode: cwd => catalog(cwd).length > 0 && models.sessionAccess,
    handoff: grokHandoff,
    // Attachments and quoted history can exceed the argument size limit.
    input: (_text, _session, _task, ctx) => JSON.stringify({
      ...ctx.handoff, images: [...(ctx.handoff?.images ?? []), ...(ctx.images ?? [])],
    }),
    argv: (instruction, sessionId, task, ctx) => [WRAPPER, JSON.stringify({
      accessMode: task?.grokAccess,
      hasContext: true,
      workspaceSession: !!sessionId && task?.grokWorkspaceSession === sessionId,
      prompt: instruction, sessionId, model: task?.model ?? (sessionId ? undefined : ctx?.model), sideQuestion: task?.sideQuestion === true,
    })],
    onEvent(row, task, addMessage, ctx) {
      if (row.type === 'init' && validId(row.session_id)) {
        task.nativeSessionId = row.session_id;
        if (row.workspaceSession) task.grokWorkspaceSession = row.session_id;
        if (row.model) task.model = row.model;
      }
      if (row.type === 'interaction_closed') ctx.closeNativeInput(task, row.id);
      if (row.type === 'question') askQuestions(task, ctx, row);
      if (row.type === 'desktop_approval') {
        ctx.nativeInput(task, row.id, { method: 'grok/desktop', interactionKind: row.kind, title: row.title }, () => null);
      }
      if (row.type === 'web_approval') {
        const sessionId = task.nativeSessionId;
        ctx.nativeInput(task, row.id, { method: 'item/requestApproval', title: row.title,
          options: ['允许', '拒绝'] }, decision =>
            respond(sessionId, row.id, webDecision(row.operation, row.queryId, decision === '允许')));
      }
      if (row.type === 'approval') {
        const sessionId = task.nativeSessionId;
        ctx.nativeInput(task, row.id, { method: 'item/requestApproval', title: row.title,
          options: row.complete ? ['允许', '拒绝'] : ['拒绝'] }, decision =>
          respond(sessionId, row.id, { execApproval: { approved: decision === '允许', answeredByThePerson: true,
            ...(row.once ? { thisCallOnly: true } : {}) } }));
      }
      if (row.type === 'workspace_confirmed') {
        task.grokWorkspaceConfirmed = true;
        if (row.mode !== 'workspace') task.grokConfirmedMode = row.mode;
      }
      if (row.type === 'command_blocked') task.commandBlocked = true;
      if (row.type === 'web_tool') ctx.grokWebEvent(task, row);
      if (row.type === 'shell') ctx.shellEvent(task, row);
      if (row.type === 'progress' && typeof row.text === 'string' && row.text) ctx.updateLiveText(task, row.text, row.index, row.complete);
      if (row.type !== 'result') return null;
      if (row.subtype === 'success') {
        task.output = row.result || '';
        ctx.sealLiveText(task);
        return 'SUCCEEDED';
      }
      ctx.sealLiveText(task);
      addMessage('assistant', row.result || 'Grok Build 执行失败', 'FAILED');
      return 'FAILED';
    },
  },
  store: {
    sessions, transcript,
    async desktopApproval(id, row) {
      if (row?.id !== id || !validId(id) || !row.desktopWaiting) return;
      let hint;
      if (row.desktopTurn) {
        const state = await snapshot(id, AbortSignal.timeout(1200)).catch(() => null);
        hint = pendingDesktopTool(state, row.desktopTurn);
      }
      const fresh = (await nativeRows()).find(r => r.sessionId === id && !r.isArchived);
      if (fresh?.status !== 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT' || fresh.runningTurnId !== row.desktopTurn) return;
      return hint ?? { kind: 'confirmation' };
    },
    row: async id => available() ? (await sessions({ id, limit: 1 }))[0] : undefined,
    generationModel: id => {
      const model = listCache.get(id)?.requestedModel?.modelId;
      return model && model !== 'default' ? model : undefined;
    },
  },
};
