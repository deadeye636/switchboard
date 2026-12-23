// The agent-facing `diff` tool group (T7), driven by a plain Node http client — NOT by agy.
//
// WHY THIS EXISTS:
//   An http registration may open the `diff` group: `openDiff`, with its own schema (`filePath`, `newContent`,
//   `tabName?`) and text answers ACCEPTED / REJECTED / ACCEPTED_WITH_EDITS, or PENDING with an id when the user takes
//   longer than a model waits; `diffResult` has the decision then, and the session is told (#912).
//   It reuses the pending-diff lifecycle of Claude's `ide` openDiff but is stricter about paths (the path
//   is the model's) and never writes a file. Claude's own group is pinned elsewhere
//   (mcp-bridge-transport-neutral.test.js, mcp-bridge-window.test.js).
'use strict';
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-diff-'));
process.env.SWITCHBOARD_STORE_CLAUDE = path.join(tmpHome, 'projects');

const bridge = require('../src/servers/mcp-bridge');
const mcpHttp = require('../src/servers/mcp-http');

const log = { info() {}, debug() {}, warn() {}, error() {} };

const project = fs.mkdtempSync(path.join(tmpHome, 'project-'));
const outside = fs.mkdtempSync(path.join(tmpHome, 'outside-'));
fs.writeFileSync(path.join(project, 'a.txt'), 'old a\n');
fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');

function fakeWindow() {
  const sent = [];
  return {
    sent,
    isDestroyed() { return false; },
    webContents: { send: (channel, ...args) => sent.push({ channel, args }), isLoading: () => false, once() {} },
  };
}

function waitFor(predicate, what) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(check, 5);
    };
    check();
  });
}

function post(port, token, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent: false,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function setup(extra = {}) {
  const win = fakeWindow();
  const sessionId = `diff-${Math.random().toString(36).slice(2)}`;
  const reg = await mcpHttp.registerSession({
    sessionId, projectPath: project, getWindow: () => win, groups: ['diff'], log, ...extra,
  });
  assert.ok(reg.url, 'registered');
  const port = Number(new URL(reg.url).port);
  const call = (args, id = 1) => post(port, reg.token, {
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'openDiff', arguments: args },
  });
  const result = (args, id = 50) => post(port, reg.token, {
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'diffResult', arguments: args },
  });
  return { win, sessionId, reg, port, call, result };
}

/** Wait for the n-th diff to reach the window; return its id and payload. */
async function nthDiff(win, n) {
  await waitFor(() => win.sent.filter((s) => s.channel === 'mcp-open-diff').length >= n, `diff ${n}`);
  const s = win.sent.filter((x) => x.channel === 'mcp-open-diff')[n - 1];
  return { diffId: s.args[1], payload: s.args[2] };
}

const textOf = (r) => r.json.result.content[0].text;

after(() => {
  bridge.shutdownAll(log);
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
});

test('tools/list exposes the agent-facing openDiff and diffResult', async () => {
  const { reg, port } = await setup();
  const r = await post(port, reg.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = r.json.result.tools;
  assert.deepEqual(tools.map((t) => t.name), ['openDiff', 'diffResult']);
  assert.deepEqual(tools[1].inputSchema.required, ['id']);
  assert.deepEqual(tools[1].annotations, { readOnlyHint: true }, 'asking for the state changes nothing, so a CLI need not ask the user');
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['filePath', 'newContent', 'tabName']);
  assert.deepEqual(tools[0].inputSchema.required, ['filePath', 'newContent']);
  assert.match(tools[0].description, /does NOT write the file/);
  reg.release();
});

test('(a)(f) a relative path resolves against the project; tab name defaults to the file name', async () => {
  const { win, sessionId, reg, call } = await setup();
  const done = call({ filePath: 'a.txt', newContent: 'new a\n' });
  const { diffId, payload } = await nthDiff(win, 1);
  assert.equal(payload.oldFilePath, path.join(project, 'a.txt'));
  assert.equal(payload.oldContent, 'old a\n');
  assert.equal(payload.newContent, 'new a\n');
  assert.equal(payload.tabName, 'a.txt');
  bridge.resolvePendingDiff(sessionId, diffId, 'accept', null);
  assert.equal(textOf(await done), 'ACCEPTED');
  reg.release();
});

test('an explicit tabName is kept', async () => {
  const { win, sessionId, reg, call } = await setup();
  const done = call({ filePath: 'a.txt', newContent: 'x', tabName: 'My review' });
  const { diffId, payload } = await nthDiff(win, 1);
  assert.equal(payload.tabName, 'My review');
  bridge.resolvePendingDiff(sessionId, diffId, 'reject', null);
  await done;
  reg.release();
});

test('(b) a path outside the project is refused with an error and no diff', async () => {
  const { win, reg, call } = await setup();
  for (const filePath of [path.join(outside, 'secret.txt'), path.join('..', path.basename(outside), 'secret.txt')]) {
    const r = await call({ filePath, newContent: 'x' });
    assert.ok(r.json.error, `refused: ${filePath}`);
    assert.equal(r.json.error.code, -32602);
  }
  assert.equal(win.sent.length, 0);
  reg.release();
});

test('(b) a link out of the project is outside it (real-path containment)', async (t) => {
  const link = path.join(project, 'escape');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    return t.skip('cannot create a link here');
  }
  const { win, reg, call } = await setup();
  const r = await call({ filePath: 'escape/secret.txt', newContent: 'x' });
  assert.ok(r.json.error);
  assert.equal(win.sent.length, 0);
  reg.release();
  fs.rmSync(link, { recursive: true, force: true });
});

test('(c) a foreign network path is refused with an error', async () => {
  const { win, reg, call } = await setup();
  const r = await call({ filePath: '\\\\evil-host\\share\\f.txt', newContent: 'x' });
  assert.ok(r.json.error);
  assert.equal(r.json.error.code, -32602);
  assert.equal(win.sent.length, 0);
  reg.release();
});

test('bad arguments are an error', async () => {
  const { reg, call } = await setup();
  assert.ok((await call({ newContent: 'x' })).json.error);
  assert.ok((await call({ filePath: 'a.txt' })).json.error);
  reg.release();
});

test('a tool name the handler table only inherits is an unknown tool (CodeQL js/unvalidated-dynamic-method-call)', async () => {
  const { reg, port } = await setup();
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const r = await post(port, reg.token, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: {} } });
    assert.ok(r.json.error, name);
    assert.match(r.json.error.message, /Unknown tool/, name);
  }
  reg.release();
});

test('(d) accept, reject and accept-with-edits give the specified text', async () => {
  const { win, sessionId, reg, call } = await setup();
  const cases = [['accept', null, 'ACCEPTED'], ['reject', null, 'REJECTED'], ['accept-edited', 'edited body', 'ACCEPTED_WITH_EDITS\nedited body']];
  let n = 0;
  for (const [action, content, expected] of cases) {
    n++;
    const done = call({ filePath: 'a.txt', newContent: 'x' }, n);
    const { diffId } = await nthDiff(win, n);
    bridge.resolvePendingDiff(sessionId, diffId, action, content);
    assert.equal(textOf(await done), expected);
  }
  reg.release();
});

test('(e) two diffs in flight for one session both resolve', async () => {
  const { win, sessionId, reg, call } = await setup();
  const first = call({ filePath: 'a.txt', newContent: '1' }, 1);
  const second = call({ filePath: 'a.txt', newContent: '2' }, 2);
  const d1 = await nthDiff(win, 1);
  const d2 = await nthDiff(win, 2);
  assert.notEqual(d1.diffId, d2.diffId);
  bridge.resolvePendingDiff(sessionId, d2.diffId, 'reject', null);
  bridge.resolvePendingDiff(sessionId, d1.diffId, 'accept', null);
  assert.equal(textOf(await first), 'ACCEPTED');
  assert.equal(textOf(await second), 'REJECTED');
  reg.release();
});

test('(g) the server writes nothing to disk', async () => {
  const before = fs.readdirSync(project).sort();
  const { win, sessionId, reg, call } = await setup();
  const done = call({ filePath: 'a.txt', newContent: 'changed' });
  const { diffId } = await nthDiff(win, 1);
  bridge.resolvePendingDiff(sessionId, diffId, 'accept-edited', 'edited');
  await done;
  const newFile = call({ filePath: 'brand-new.txt', newContent: 'fresh' }, 2);
  const d2 = await nthDiff(win, 2);
  assert.equal(d2.payload.oldContent, '');
  bridge.resolvePendingDiff(sessionId, d2.diffId, 'accept', null);
  await newFile;
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), 'old a\n');
  assert.deepEqual(fs.readdirSync(project).sort(), before);
  reg.release();
});

test('(h) running out of time is NOT_DECIDED, not a rejection', async () => {
  const { win, sessionId, reg, call } = await setup({ diffTimeoutMs: 40 });
  const started = Date.now();
  const r = await call({ filePath: 'a.txt', newContent: 'x' });
  assert.match(textOf(r), /^NOT_DECIDED\n/);
  const opened = win.sent.find((s) => s.channel === 'mcp-open-diff');
  assert.deepEqual(win.sent.filter((s) => s.channel === 'mcp-diff-expired').map((s) => s.args), [[sessionId, opened.args[1]]], 'the window that shows it is told');
  assert.ok(Date.now() - started < 2000);
  reg.release();
});

// ---- two phases (#912) ----------------------------------------------------------------------------------------------

/** A session that can be told: what was sent, and whether each message is still wanted. */
function notice() {
  const sent = [];
  return { sent, rechecks: 0, send(text, wanted) { sent.push({ text, wanted }); }, recheck() { this.rechecks++; } };
}
const idOfPending = (r) => { const m = /^PENDING ([0-9a-f-]{36})\n/.exec(textOf(r)); assert.ok(m, textOf(r)); return m[1]; };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('a user who takes longer gives PENDING with an id; the late decision is announced once and diffResult has it', async () => {
  const told = notice();
  const { win, sessionId, reg, call, result } = await setup({ diffWaitMs: 30, diffNoticeGraceMs: 20, notifySession: told });
  const first = await call({ filePath: 'a.txt', newContent: 'x' });
  const id = idOfPending(first);
  assert.match(textOf(first), /Do not write the file/);
  assert.match(textOf(first), /Switchboard sends you a message/);
  assert.equal(textOf(await result({ id })), textOf(first), 'still pending, answered at once');
  assert.equal(told.sent.length, 0, 'nothing to say yet');

  const { diffId } = await nthDiff(win, 1);
  bridge.resolvePendingDiff(sessionId, diffId, 'accept-edited', 'SECRET edited body');
  await waitFor(() => told.sent.length, 'the message');
  assert.equal(told.sent[0].text, `Switchboard: the user has decided on the diff review ${id}. Call diffResult with this id for the decision.`);
  assert.equal(told.sent[0].wanted(), true);
  assert.equal(textOf(await result({ id })), 'ACCEPTED_WITH_EDITS\nSECRET edited body');
  assert.equal(told.sent[0].wanted(), false, 'fetched: a message still waiting is moot');
  assert.equal(told.rechecks, 1);
  assert.equal(textOf(await result({ id })), 'ACCEPTED_WITH_EDITS\nSECRET edited body', 'asked twice, answered twice');
  await pause(50);
  assert.equal(told.sent.length, 1);
  reg.release();
});

test('a decision a waiting call takes along is not announced, nor one fetched within the grace', async () => {
  const told = notice();
  const { win, sessionId, reg, call, result } = await setup({ diffWaitMs: 30, diffNoticeGraceMs: 60, notifySession: told });
  const a = idOfPending(await call({ filePath: 'a.txt', newContent: '1' }, 1));
  const waiting = result({ id: a, waitSeconds: 30 });
  await pause(20);
  bridge.resolvePendingDiff(sessionId, (await nthDiff(win, 1)).diffId, 'accept', null);
  assert.equal(textOf(await waiting), 'ACCEPTED', 'the wait ends with the decision');
  const b = idOfPending(await call({ filePath: 'a.txt', newContent: '2' }, 2));
  bridge.resolvePendingDiff(sessionId, (await nthDiff(win, 2)).diffId, 'reject', null);
  assert.equal(textOf(await result({ id: b })), 'REJECTED');
  await pause(120);
  assert.deepEqual(told.sent, []);
  reg.release();
});

test('a decision whose waiting call had hung up is announced', async () => {
  const told = notice();
  const { win, sessionId, reg, port } = await setup({ diffWaitMs: 5000, diffNoticeGraceMs: 10, notifySession: told });
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent: false, headers: { authorization: `Bearer ${reg.token}`, 'content-type': 'application/json' } });
  req.on('error', () => {});
  req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'openDiff', arguments: { filePath: 'a.txt', newContent: 'x' } } }));
  const { diffId } = await nthDiff(win, 1);
  req.destroy();
  await pause(50);
  bridge.resolvePendingDiff(sessionId, diffId, 'accept', null);
  await waitFor(() => told.sent.length, 'the message');
  reg.release();
});

test('a decision after the client cancelled the request is announced', async () => {
  const told = notice();
  const { win, sessionId, reg, port } = await setup({ diffWaitMs: 5000, diffNoticeGraceMs: 10, notifySession: told });
  // Raw requests: neither a cancelled call nor a notification is answered with JSON.
  const raw = (body) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent: false, headers: { authorization: `Bearer ${reg.token}`, 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.end(JSON.stringify(body));
  });
  const given = raw({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'openDiff', arguments: { filePath: 'a.txt', newContent: 'x' } } });
  const { diffId } = await nthDiff(win, 1);
  await raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
  assert.equal(await given, 202, 'the parked call is let go');
  bridge.resolvePendingDiff(sessionId, diffId, 'accept', null);
  await waitFor(() => told.sent.length, 'the message');
  reg.release();
});

test('a decision nobody fetched yet outlasts many later ones', () => {
  const { createDiffReviews } = require('../src/servers/diff-tools');
  const reviews = createDiffReviews();
  const first = reviews.open();
  for (let i = 0; i < 40; i++) {
    const r = reviews.open();
    reviews.settle(r, { action: 'accept' });
    reviews.answered(r, reviews.answer(r), true);
  }
  reviews.settle(first, { action: 'accept-edited', content: 'mine' });
  assert.equal(reviews.answer(reviews.get(first.id)), 'ACCEPTED_WITH_EDITS\nmine');
});

test('running out of time, a closed window and the end of the session are not worth a turn', async () => {
  const told = notice();
  const timed = await setup({ diffWaitMs: 10, diffTimeoutMs: 40, diffNoticeGraceMs: 0, notifySession: told });
  const id = idOfPending(await timed.call({ filePath: 'a.txt', newContent: 'x' }));
  await pause(80);
  assert.match(textOf(await timed.result({ id })), /^NOT_DECIDED/);
  timed.reg.release();

  const closed = await setup({ diffWaitMs: 10, diffNoticeGraceMs: 0, notifySession: told });
  const id2 = idOfPending(await closed.call({ filePath: 'a.txt', newContent: 'x' }));
  bridge.rejectPendingDiffsForWindow(closed.win, log);
  assert.equal(textOf(await closed.result({ id: id2 })), 'REJECTED');
  closed.reg.release();

  const ended = await setup({ diffWaitMs: 10, diffNoticeGraceMs: 20, notifySession: told });
  idOfPending(await ended.call({ filePath: 'a.txt', newContent: 'x' }));
  bridge.resolvePendingDiff(ended.sessionId, (await nthDiff(ended.win, 1)).diffId, 'accept', null);
  ended.reg.release();
  await pause(60);
  assert.deepEqual(told.sent, [], 'a message that waited out its grace in an ended session is dropped');
});

test('without a way to tell the session the answer promises no message; another session\'s id is unknown', async () => {
  const mine = await setup({ diffWaitMs: 10 });
  const pending = await mine.call({ filePath: 'a.txt', newContent: 'x' });
  assert.doesNotMatch(textOf(pending), /sends you a message/);
  assert.match(textOf(pending), /waitSeconds 45/);
  const other = await setup({ diffWaitMs: 10 });
  for (const id of [idOfPending(pending), 'nope', undefined, 7]) {
    const r = await other.result({ id });
    assert.equal(r.json.result.isError, true);
    assert.equal(textOf(r), 'No such diff review in this session.');
  }
  mine.reg.release();
  other.reg.release();
});
