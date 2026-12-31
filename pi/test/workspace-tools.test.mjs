import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readFileSync,
  realpathSync,
  existsSync,
  symlinkSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { projectRules, search, projectTools } from '../dist/engine/project-tools.js';
import { webTarget, publicV4, webTools } from '../dist/engine/web-tools.js';
import { PiHost } from '../dist/host/server.js';

const root = (t) => {
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'sage-project-')));
  t.after(() => rmSync(r, { recursive: true, force: true }));
  return r;
};
const git = (path, ...args) =>
  execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repo(dir) {
  mkdirSync(dir);
  writeFileSync(join(dir, 'file.txt'), 'original\n');
  writeFileSync(join(dir, 'AGENTS.md'), 'PROJECT_INSTANCE_RULE_1');
  git(dir, 'init');
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'baseline');
}
test('bounded instructions and source search respect directory scope, paging and links', (t) => {
  const path = root(t),
    app = join(path, 'app');
  repo(app);
  mkdirSync(join(app, 'src'));
  writeFileSync(join(app, 'src', 'CLAUDE.md'), 'nested');
  writeFileSync(join(app, 'src', 'a.ts'), 'const TOKEN_A = 1;\n'.repeat(42));
  writeFileSync(join(app, '.env'), 'TOKEN_A');
  if (process.platform !== 'win32') {
    symlinkSync(path, join(app, 'loop'));
    assert.throws(() => search(app, { directory: 'loop', query: 'test' }, false));
  }
  assert.deepEqual(
    projectRules(app).map((r) => r.path.replaceAll('\\', '/')),
    ['AGENTS.md', 'src/CLAUDE.md'],
  );
  assert.throws(() => search(app, { directory: '..', query: 'test' }, false), /DENIED/);
  const results = search(app, { query: 'token_a' }, false);
  assert.equal(results.nextOffset, 40);
  assert.equal(search(app, { query: 'token_a', offset: 40 }, false).matches.length, 2);
  assert.equal(search(app, { query: 'a.ts' }, true).matches[0].path, 'src/a.ts');
});
test('web tools reject private targets and return text with the source only', async () => {
  for (const url of [
    'file:///etc/passwd',
    'http://example.com',
    'https://127.0.0.1',
    'https://[::1]',
    'https://user@example.com',
    'https://example.com:9000',
    'https://server.local',
  ])
    assert.throws(() => webTarget(url));
  for (const ip of [
    '0.0.0.0',
    '169.254.169.254',
    '127.0.0.1',
    '100.64.0.1',
    '192.168.1.2',
    '10.0.0.1',
    '172.16.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '168.63.129.16',
  ])
    assert.equal(publicV4(ip), false);
  assert.equal(publicV4('1.1.1.1'), true);
  const [page, lookup] = webTools('https://example.org/search', async (u) => {
    if (u.pathname === '/search') {
      assert.equal(u.searchParams.get('q'), 'R & D');
      return JSON.stringify({
        results: [{ url: 'file:///secret' }, { url: 'https://example.org/test', title: 'sample' }],
      });
    }
    return '<head><title>skip</title></head><p>Title &amp; body</p><script>ignored</script>';
  });
  const out = JSON.parse((await lookup.execute('id', { query: 'R & D' })).content[0].text);
  assert.equal(out.untrustedResults.length, 1);
  const body = JSON.parse((await page.execute('id', { url: out.untrustedResults[0].url })).content[0].text);
  assert.equal(body.untrustedText, 'Title & body');
  assert.equal(body.source, 'https://example.org/test');
});
test('only an explicit Tavily search can carry credentials, custom sources take precedence', async () => {
  const key = randomUUID();
  const seen = [];
  const load = async (url, signal, post) => {
    seen.push([url.href, post]);
    return JSON.stringify({results: [{url: 'https://example.org/doc', title: 'Public', content: 'text'}]});
  };
  const [page, search] = webTools(undefined, load, key);
  const answer = await search.execute('id', {query: 'sample topic'});
  assert.match(answer.content[0].text, /example.org/);
  assert.ok(!JSON.stringify(answer).includes(key));
  await page.execute('id', {url: 'https://api.tavily.com/search'});
  await webTools('https://example.org/custom', load, key)[1].execute('id', {query: 'sample'});
  assert.deepEqual(seen, [
    ['https://api.tavily.com/search', {key, query: 'sample topic'}],
    ['https://api.tavily.com/search', undefined],
    ['https://example.org/custom?q=sample&format=json', undefined],
  ]);
  assert.equal(webTools().length, 1);
});
test('PDF extraction reads text from the requested local page only', async (t) => {
  const path = root(t);
  const stream = 'BT /F1 12 Tf 20 20 Td (Sage PDF test) Tj ET';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n',
    xref = 'xref\n0 6\n0000000000 65535 f \n';
  objs.forEach((o, i) => {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += i + 1 + ' 0 obj\n' + o + '\nendobj\n';
  });
  pdf += xref + 'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n' + pdf.length + '\n%%EOF\n';
  writeFileSync(join(path, 'test.pdf'), pdf);
  const tool = projectTools(path).find((t) => t.name === 'read_pdf');
  assert.match((await tool.execute('id', { path: 'test.pdf' })).content[0].text, /Sage PDF test/);
  await assert.rejects(tool.execute('id', { path: 'test.pdf', page: 2 }), /PDF_TEXT_UNAVAILABLE/);
  const f = await fixture(t);
  const ref = await linkUpload(
    f,
    Buffer.from(pdf),
    { projectId: 'app', engineId: 'sage-pi' },
    'application/pdf',
  );
  const r = await f.launch({ materials: [ref] });
  await f.done(r.taskId);
  assert.match(JSON.stringify(f.bodies[0].messages), /Sage PDF test/);
  const messages = () => f.call('tasks/' + r.taskId + '/messages');
  const publicUser = (await messages()).items.find(m => m.role === 'user');
  assert.equal(publicUser.text, 'Handle this request.');
  const task = f.host.store.task(r.taskId);
  assert.equal(task.publicMessages[0].text, publicUser.text);
  // A previous version saved expanded user messages. Keep the original journal intact.
  const expanded = publicUser.text + '\n\n<reference-pdf pages="1" truncated="false">\nSage PDF test\n</reference-pdf>';
  task.publicMessages[0].text = expanded;
  f.host.store.save(task);
  assert.equal((await messages()).items[0].text, publicUser.text);
  assert.equal(f.host.store.task(r.taskId).publicMessages[0].text, expanded);
  assert.equal(f.host.transcriptText(expanded, 'literal-no-attachment'), expanded);
  assert.equal(f.host.transcriptText(expanded), publicUser.text);
});
async function wait(fn) {
  for (let i = 0; i < 600; i++) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw Error('TIMEOUT');
}
async function fixture(t, answer) {
  const bodies = [],
    r = root(t),
    project = join(r, 'app'),
    extra = join(r, 'lib');
  repo(project);
  repo(extra);
  const http = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const data = JSON.parse(raw);
    bodies.push(data);
    const delta = answer?.(bodies.length) ?? { content: 'Project request finished.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [i, d] of [{ role: 'assistant', ...delta }, {}].entries()) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'fixture',
            choices: [
              { index: 0, delta: d, finish_reason: !i ? null : delta.tool_calls ? 'tool_calls' : 'stop' },
            ],
          }) +
          '\n\n',
      );
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((done) => http.listen(0, '127.0.0.1', done));
  const token = randomUUID();
  Object.assign(process.env, {
    MODEL_API_KEY: randomUUID(),
    MODEL_NAME: 'synthetic',
    MODEL_BASE_URL: 'http://127.0.0.1:' + http.address().port + '/v1',
    SAGE_PI_IMAGE_INPUT: '1',
  });
  const host = new PiHost({ state: join(r, 'state'), token });
  t.after(async () => {
    await host.close();
    http.closeAllConnections();
    http.close();
  });
  host.register('app', project);
  host.register('lib', extra);
  const port = await host.listen();
  const call = async (path, body) => {
    const res = await fetch('http://127.0.0.1:' + port + '/local/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        ...(body ? { 'idempotency-key': body.requestKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.code);
    return data;
  };
  const pre = () => host.preflight({ projectId: 'app', engineId: 'sage-pi' });
  const launch = (more = {}) =>
    call('tasks', {
      projectId: 'app',
      engineId: 'sage-pi',
      requestKey: randomUUID(),
      optionsRevision: pre().optionsRevision,
      instruction: 'Handle this request.',
      ...more,
    });
  const done = (taskId) =>
    wait(() => {
      const task = host.store.task(taskId);
      if (['FAILED', 'CANCELLED'].includes(task.state)) throw Error(task.reasonCode ?? task.state);
      return task.nativeIdle && task.state === 'SUCCEEDED' && task;
    });
  return { host, bodies, project, extra, pre, call, launch, done };
}
const checksum = (data) => createHash('sha256').update(data).digest('hex');
async function linkUpload(f, bytes, target, mediaType = 'image/png') {
  const uploadKey = 'mat-' + checksum(randomUUID()),
    sha256 = checksum(bytes),
    path = 'material-uploads/' + uploadKey;
  const initial = {
    requestKey: uploadKey + '-begin',
    uploadKey,
    target,
    name: 'attachment',
    sizeBytes: bytes.length,
    sha256,
    mediaType,
  };
  assert.equal((await f.call('material-uploads', initial)).state, 'OPEN');
  for (let offset = 0; offset < bytes.length; offset += 262144) {
    const part = bytes.subarray(offset, offset + 262144);
    const b = {
      requestKey: uploadKey + '-chunk-' + offset,
      chunkDigest: checksum(part),
      dataBase64: part.toString('base64'),
    };
    await f.call(path + '/chunks/' + offset, b);
    assert.equal((await f.call(path + '/chunks/' + offset, b)).nextOffset, offset + part.length);
  }
  const sealed = await f.call(path + '/seal', { requestKey: uploadKey + '-seal', sha256 });
  assert.equal(sealed.materialRef, 'material://' + uploadKey);
  return { materialRef: sealed.materialRef, role: 'ATTACHMENT', sha256 };
}
test('Link JSON upload, initial and follow-up image bytes reach the actual SDK request', async (t) => {
  const f = await fixture(t);
  assert.equal(f.pre().models[0].imageInput, true);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const target = { projectId: 'app', engineId: 'sage-pi' };
  const material = await linkUpload(f, png, target);
  const wrong = await linkUpload(f, png, { ...target, projectId: 'lib' });
  await assert.rejects(f.launch({ materials: [wrong] }), /MATERIAL_TARGET_MISMATCH/);
  const r = await f.launch({ materials: [material] });
  const task = await f.done(r.taskId);
  assert.match(JSON.stringify(f.bodies[0].messages), /PROJECT_INSTANCE_RULE_1/);
  assert.ok(JSON.stringify(f.bodies[0].messages).includes(png.toString('base64')));
  assert.ok(!JSON.stringify(f.host.store.operation(r.requestKey)).includes(png.toString('base64')));
  const ref = await linkUpload(f, png, { taskId: r.taskId });
  await f.call('tasks/' + r.taskId + '/messages', {
    requestKey: randomUUID(),
    kind: 'NATIVE_FOLLOW_UP',
    content: 'Please check',
    materials: [ref],
    generation: task.generation,
    nativeSessionId: task.nativeSessionId,
    targetCommandId: task.currentCommandId,
  });
  await f.done(r.taskId);
  assert.ok(JSON.stringify(f.bodies.at(-1).messages.at(-1)).includes(png.toString('base64')));
  const ready = f.host.store.task(r.taskId);
  await wait(
    () =>
      f.host.store.db
        .prepare('SELECT review FROM turn_reviews WHERE task=? AND turn=?')
        .get(ready.taskId, ready.currentCommandId)?.review,
  );
  await f.host.sweepIdleSessions(Date.parse(ready.completedAt) + 600000);
  const parked = f.host.store.task(r.taskId);
  assert.equal(parked.quiescent, true);
  const newRef = await linkUpload(f, png, { taskId: r.taskId });
  const wake = await f.call('tasks/' + r.taskId + '/messages', {
    requestKey: randomUUID(),
    kind: 'NATIVE_FOLLOW_UP',
    content: 'Please check again',
    materials: [newRef],
    generation: parked.generation,
    nativeSessionId: parked.nativeSessionId,
    targetCommandId: parked.currentCommandId,
  });
  assert.equal(wake.reopenedCompletedSession, true);
  assert.equal((await f.done(r.taskId)).nativeSessionId, ready.nativeSessionId);
  assert.ok(JSON.stringify(f.bodies.at(-1).messages.at(-1)).includes(png.toString('base64')));
  await linkUpload(f, Buffer.alloc(262155, 'a'), target, 'text/plain');
});

test('only opted-in, unchanged working revisions can launch from Link', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.project, 'file.txt'), 'preflight revision');
  assert.equal(f.pre().workingRevision, undefined);
  process.env.SAGE_PI_ALLOW_WORKING_COPY = '1';
  process.env.SAGE_PI_REQUIRE_APPROVAL = '1';
  t.after(() => {
    delete process.env.SAGE_PI_ALLOW_WORKING_COPY;
    delete process.env.SAGE_PI_REQUIRE_APPROVAL;
  });
  const pre = f.pre();
  assert.match(pre.workingRevision, /^[a-f0-9]{64}$/);
  assert.equal(pre.requiresToolApproval, true);
  writeFileSync(join(f.project, 'file.txt'), 'later revision');
  await assert.rejects(f.launch({ workingRevision: pre.workingRevision }), /WORKSPACE_CHANGED/);
  const r = await f.launch({ workingRevision: f.pre().workingRevision, accessMode: 'open' });
  const task = await f.done(r.taskId);
  assert.equal(task.accessMode, 'phone');
  assert.equal(readFileSync(join(task.workspace, 'file.txt'), 'utf8'), 'later revision');
});
test('working copy and registered sibling are isolated, untracked files require an explicit path', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.project, 'file.txt'), 'staged\n');
  git(f.project, 'add', 'file.txt');
  writeFileSync(join(f.project, 'file.txt'), 'unstaged\n');
  writeFileSync(join(f.project, 'notes'), 'opt in');
  writeFileSync(join(f.project, 'private'), 'stay local');
  const pre = f.pre(),
    storeId = f.host.identity().storeId;
  const extra = { engineId: 'sage-pi', projectId: 'lib', backendStoreId: storeId, path: f.extra };
  assert.equal(pre.multiWorkspace, true);
  assert.equal(pre.workspaceRoot, f.project);
  await assert.rejects(
    f.launch({ additionalWorkspaces: [{ ...extra, path: f.project }] }),
    /WORKSPACE_CHANGED/,
  );
  await assert.rejects(
    f.launch({ additionalWorkspaces: [{ ...extra, backendStoreId: 'other' }] }),
    /WORKSPACE_CHANGED/,
  );
  await assert.rejects(f.launch({ workingCopy: { include: ['../app/private'] } }), /INVALID_WORKSPACE_PATH/);
  const r = await f.launch({ additionalWorkspaces: [extra], workingCopy: { include: ['notes'] } });
  const task = await f.done(r.taskId);
  assert.equal(readFileSync(join(task.workspace, 'file.txt'), 'utf8'), 'unstaged\n');
  assert.equal(readFileSync(join(task.workspace, 'notes'), 'utf8'), 'opt in');
  assert.equal(existsSync(join(task.workspace, 'private')), false);
  assert.equal(git(f.project, 'show', ':file.txt'), 'staged\n');
  const sibling = join(task.workspace, '.sage-repos', 'lib');
  assert.equal(git(sibling, 'rev-parse', 'HEAD'), git(f.extra, 'rev-parse', 'HEAD'));
  writeFileSync(join(sibling, 'file.txt'), 'owned\n');
  assert.equal(readFileSync(join(f.extra, 'file.txt'), 'utf8'), 'original\n');
  assert.match(JSON.stringify(f.bodies[0].messages), /\.sage-repos/);
});

test('branch uses a reviewed tree and transcript; undo requires a fresh preview and keeps user edits', async (t) => {
  const f = await fixture(t, (n) =>
    n === 1
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'write_2',
              type: 'function',
              function: {
                name: 'write',
                arguments: JSON.stringify({ path: 'file.txt', content: 'changed by agent\n' }),
              },
            },
          ],
        }
      : { content: 'BRANCH-MARKER' },
  );
  const r = await f.launch(),
    task = await f.done(r.taskId);
  await wait(
    () =>
      f.host.store.db
        .prepare('SELECT review FROM turn_reviews WHERE task=? AND turn=?')
        .get(task.taskId, r.requestKey)?.review,
  );
  const path = join(task.workspace, 'file.txt'),
    turn = r.requestKey;
  const branch = await f.launch({ branchFrom: { taskId: task.taskId, turn, side: 'after' } });
  const copy = await f.done(branch.taskId);
  assert.equal(readFileSync(join(copy.workspace, 'file.txt'), 'utf8'), 'changed by agent\n');
  assert.match(JSON.stringify(f.bodies.at(-1).messages), /BRANCH-MARKER/);
  const undo = (revision, requestKey = randomUUID()) =>
    f.call('tasks/' + task.taskId + '/undo', { requestKey, turn, paths: [], revision });
  const preview = await undo();
  assert.equal(preview.applied, false);
  writeFileSync(path, 'later user edit\n');
  await assert.rejects(undo(preview.revision), /CONFLICT|CHANGED/);
  assert.equal(readFileSync(path, 'utf8'), 'later user edit\n');
  writeFileSync(path, 'changed by agent\n');
  writeFileSync(join(task.workspace, 'untouched'), 'retain');
  const key = randomUUID();
  assert.equal((await undo(preview.revision, key)).applied, true);
  assert.equal((await undo(preview.revision, key)).applied, true);
  assert.equal(readFileSync(path, 'utf8'), 'original\n');
  assert.equal(readFileSync(join(task.workspace, 'untouched'), 'utf8'), 'retain');
  assert.equal(readFileSync(join(copy.workspace, 'file.txt'), 'utf8'), 'changed by agent\n');
});
for (const allow of [false, true]) {
  test('phone tool approval controls the actual write, answer=' + allow, async (t) => {
    const f = await fixture(t, (n) =>
      n === 1
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'write_1',
                type: 'function',
                function: {
                  name: 'write',
                  arguments: JSON.stringify({ path: 'out.txt', content: 'approved' }),
                },
              },
            ],
          }
        : undefined,
    );
    const r = await f.launch({ accessMode: 'phone' });
    const q = await wait(() => {
      const current = f.host.store.task(r.taskId);
      if (current.nativeIdle) throw Error('missing approval gate');
      return Object.values(current.inputRequests).find((item) => item.state === 'PENDING');
    });
    const task = f.host.store.task(r.taskId);
    assert.equal(q.method, 'confirm');
    assert.match(q.message, /out\.txt/);
    const path = join(task.workspace, 'out.txt');
    assert.equal(existsSync(path), false);
    const answer = {
      requestKey: randomUUID(),
      generation: task.generation,
      nativeSessionId: task.nativeSessionId,
      targetCommandId: task.currentCommandId,
      response: { confirmed: allow },
    };
    const endpoint = 'tasks/' + task.taskId + '/input-requests/' + q.inputRequestId + '/responses';
    await f.call(endpoint, answer);
    await f.done(task.taskId);
    assert.equal(existsSync(path), allow);
    assert.equal(existsSync(join(f.project, 'out.txt')), false);
    assert.ok(f.bodies[0].tools.some((t) => t.function.name === 'search_code'));
  });
}

test('built-in phone file tool stages a real card without requiring user-supplied MCP', async (t) => {
  const f = await fixture(t, (n) =>
    n === 1
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'stage_1',
              type: 'function',
              function: { name: 'mcp__files__files_stage', arguments: JSON.stringify({ path: 'file.txt' }) },
            },
          ],
        }
      : undefined,
  );
  const r = await f.launch();
  const task = await f.done(r.taskId);
  assert.ok(f.bodies[0].tools.some((t) => t.function.name === 'mcp__files__files_stage'));
  assert.ok(task.publicMessages.some((m) => m.text?.includes('<<FILE ') && m.text.includes('file.txt')));
  assert.equal(
    f.host.store.events(task.taskId, '0', 100).items.filter((e) => e.kind === 'FILE_CARD').length,
    1,
  );
});

test('read-only launch exposes navigation without mutations, delivery or network', async (t) => {
  const f = await fixture(t);
  const params = { projectId: 'app', engineId: 'sage-pi', policyPresetId: 'read-only' };
  const r = await f.launch({ ...params, optionsRevision: f.host.preflight(params).optionsRevision });
  await f.done(r.taskId);
  const tools = f.bodies[0].tools.map((t) => t.function.name);
  assert.ok(tools.includes('search_code'));
  assert.deepEqual(
    tools.filter((n) => ['write', 'edit', 'bash', 'web_fetch', 'mcp__files__files_stage'].includes(n)),
    [],
  );
});
test('web request always requires consent even under the default policy', async (t) => {
  const f = await fixture(t, (n) =>
    n === 1
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'web_1',
              type: 'function',
              function: {
                name: 'web_fetch',
                arguments: JSON.stringify({ url: 'https://example.invalid/doc' }),
              },
            },
          ],
        }
      : undefined,
  );
  const r = await f.launch();
  const q = await wait(() =>
    Object.values(f.host.store.task(r.taskId).inputRequests).find((item) => item.state === 'PENDING'),
  );
  assert.match(q.message, /example.invalid/);
  const task = f.host.store.task(r.taskId);
  await f.call('tasks/' + task.taskId + '/input-requests/' + q.inputRequestId + '/responses', {
    requestKey: randomUUID(),
    generation: task.generation,
    nativeSessionId: task.nativeSessionId,
    targetCommandId: task.currentCommandId,
    response: { confirmed: false },
  });
  await f.done(r.taskId);
  assert.match(JSON.stringify(f.bodies.at(-1).messages), /TOOL_APPROVAL_DENIED/);
});
