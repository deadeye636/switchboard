// End to end for cross-project MCP access, against a STAND-IN client (#918, spec 51, T10 part 1).
//
// WHY THIS EXISTS:
//   Every piece is tested alone (the check, the store, the reader, the runners, the wiring). This file walks the whole
//   chain once with ONE registration of project A on the real HTTP listener: the REAL claude-native `--mcp-config`
//   emitter, the composer and `ownServerSource`, the real bridge, the real discovery reader, the real review and task
//   runners and the REAL `project-access.js` (its `wire`: secret file, store, check, ask, IPC doors). Only these are
//   stand-ins: Electron (a fake window whose renderer answers the in-app ask), the settings database (a Map of blobs), the session and handoff
//   data of two projects, and the session spawn (`openTerminal` / `agentRpc` / `checkouts` / `projectTrust`). A plain
//   Node `http` client plays the calling CLI by parsing the config file the injection wrote. Whether a real CLI sends
//   this traffic is the owner's click test (part 2), not this file's question.
//
//   "Asking is off" below means the fake db's global `mcpAccessAsk` is 'refuse' (no box is ever shown); the Allow always
//   case uses 'ask' and a fake renderer answering button 1.
'use strict';
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-project-access-e2e-'));
process.env.SWITCHBOARD_STORE_CLAUDE = path.join(tmpHome, 'projects');
fs.mkdirSync(path.join(tmpHome, 'project-a'));
fs.mkdirSync(path.join(tmpHome, 'project-b'));
fs.mkdirSync(path.join(tmpHome, 'data'));
const projectA = fs.realpathSync(path.join(tmpHome, 'project-a'));
const projectB = fs.realpathSync(path.join(tmpHome, 'project-b'));
const dataDir = path.join(tmpHome, 'data');
const WT = path.join(tmpHome, 'wt', 'the-task');

const mcpHttp = require('../src/servers/mcp-http');
const handoffs = require('../src/app/handoffs');
const projectAccess = require('../src/app/project-access');
const { composeMcpInjection, ownServerSource } = require('../src/app/mcp-inject');
const { createDiscoveryReader, NO_SUCH_SESSION } = require('../src/app/discovery-reader');
const { createReviewRunner, forgetRunning: forgetReviews } = require('../src/app/review-runner');
const { createTaskRunner, forgetRunning: forgetTasks } = require('../src/app/task-runner');
const { stopSession } = require('../src/app/terminal/stop-session');
const claudeNative = require('../src/backends/claude-native');

const { REFUSAL } = projectAccess;
const log = { info() {}, debug() {}, warn() {}, error() {} };
const bindingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-project-access-e2e-bind-'));

// ---- fixture: two projects' sessions and handoffs -----------------------------------------------------------
handoffs.init({
  backends: { list: () => [] },
  db: {
    getProjectStates: () => new Map([[projectA, { registered: true }], [projectB, { registered: true }]]),
    getProjectDisplayNames: () => new Map(),
    readLegacyHandoffs: () => [],
    deleteLegacyHandoff() {},
    dropLegacyHandoffTable: () => true,
  },
  log,
  effectiveSettings: () => ({}),
});
handoffs.saveHandoff({ projectPath: projectA, label: 'Packet A', content: 'SECRET-A packet' });
handoffs.saveHandoff({ projectPath: projectB, label: 'Packet B', content: 'SECRET-B packet' });

const rows = [
  { sessionId: 'a-1', projectPath: projectA, backendId: 'alpha', summary: 'SECRET-A session', firstPrompt: 'hello a1', lastEntryAt: '2026-10-03T10:00:00Z' },
  { sessionId: 'b-1', projectPath: projectB, backendId: 'alpha', summary: 'SECRET-B session', firstPrompt: 'hello b1', lastEntryAt: '2026-10-04T10:00:00Z' },
];
const backendsFake = {
  get: (id) => (id === 'alpha'
    ? { id, label: 'ALPHA', capabilities: { turnDigest: 'yes' }, readTurnDigest: async (row) => ({ messages: [{ role: 'user', text: `${row.sessionId === 'b-1' ? 'SECRET-B' : 'SECRET-A'} transcript` }], partial: false }) }
    : null),
};

// ---- the fake settings database and the fake Electron -------------------------------------------------------
const db = { blobs: new Map(), global: {} };
const asked = [];
const answers = [];
// The ask is a push to the window's renderer (T7b); this fake renderer answers it through the real answer door, as a click would.
const ipcHandlers = {};
const contents = {
  isDestroyed: () => false, isCrashed: () => false, on() {}, removeListener() {},
  send: (channel, ask) => {
    if (channel !== 'project-access-ask') return;
    asked.push(ask);
    const response = answers.length ? answers.shift() : 2;
    setImmediate(() => ipcHandlers['project-access-answer']({ sender: contents }, ask.id, response));
  },
};
const fakeWindow = { isDestroyed: () => false, isMinimized: () => false, isVisible: () => true, isFocused: () => true, flashFrame() {}, webContents: contents };

const access = projectAccess.wire({
  dataDir,
  getProjectBlob: (owner) => db.blobs.get(owner) || {},
  persistProjectBlob: (owner, value) => { db.blobs.set(owner, value); },
  getGlobalSettings: () => db.global,
  projectStates: () => new Map([[projectA, { registered: true }], [projectB, { registered: true }]]),
  displayNames: () => new Map(),
  isForeignNetworkFile: () => false,
  isQuitting: () => false,
  log,
});
projectAccess.registerIpc({ handle: (channel, fn) => { ipcHandlers[channel] = fn; } });
const ipc = (channel, arg) => ipcHandlers[channel]({}, arg);

function resetDb({ ask = 'refuse' } = {}) {
  db.blobs = new Map([[projectB, { unrelated: 'keep me' }], [projectA, { alsoUnrelated: 1 }]]);
  db.global = { mcpAccessAsk: ask };
  asked.length = 0;
  answers.length = 0;
}

// ---- the stand-in client ------------------------------------------------------------------------------------
function rpc(client, body) {
  const u = new URL(client.url);
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: u.hostname, port: u.port, method: 'POST', path: u.pathname, agent: false,
      headers: { authorization: `Bearer ${client.token}`, 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* a non-JSON body, e.g. a 401 */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
let nextRpc = 1;
const call = (client, name, args = {}) =>
  rpc(client, { jsonrpc: '2.0', id: nextRpc++, method: 'tools/call', params: { name, arguments: args } });
const textOf = (r) => r.json.result.content[0].text;
const dataOf = (r) => JSON.parse(textOf(r));
const resultOf = (r) => JSON.stringify(r.json.result);

function clientOf(injection) {
  assert.equal(injection.args[0], '--mcp-config');
  const conf = JSON.parse(fs.readFileSync(injection.args[1], 'utf8'));
  const entry = conf.mcpServers.switchboard;
  return { url: entry.url, token: entry.headers.Authorization.replace(/^Bearer /, '') };
}

function contentsOf(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

/** One registration of project A carrying the discovery, review and tasks groups, all over one access check. */
async function world(tag) {
  forgetReviews();
  forgetTasks();
  const callerId = `caller-${tag}`;
  const activeSessions = new Map([[callerId, { _terminalTag: `tag-${tag}`, exited: false }]]);
  const observers = new Map();
  const opened = [];
  const created = [];
  const trustSet = [];
  const trustRead = [];
  const ctx = {
    activeSessions,
    listTargets: () => [{ id: 'claude-native', label: 'Claude (GUI)', options: claudeNative.taskProfile().options }],
    getAppQuitting: () => false,
    stopSession,
    timeline: { recordLifecycle() {} },
    log,
    // The caller's own project is NOT trusted; B is. A start that used A's trust would fail or inherit nothing.
    projectTrust: () => ({ get: (p) => { trustRead.push(p); return p === projectB; }, set: (p, v) => { trustSet.push([p, v]); return { ok: true }; } }),
    trustRequired: () => true,
    checkouts: {
      create: async ({ projectPath, taskId }) => { created.push(projectPath); return { ok: true, worktreePath: WT, repoPath: projectPath, branch: `switchboard/task-${taskId}`, baseCommit: 'abc' }; },
      remove: async () => ({ ok: true, removed: true }),
    },
    openTerminal: async (id, cwd, isNew, opts) => {
      const s = { _terminalTag: `child-${id}`, exited: false, kills: 0, opts, cwd };
      s.pty = { kill: () => { s.kills += 1; s.exited = true; } };
      activeSessions.set(id, s);
      opened.push(s);
      return { ok: true };
    },
    agentRpc: {
      observe: (id, obs) => { observers.set(id, obs); return true; },
      sendTurn: async () => ({ ok: true }),
      abortTurn: async () => ({ ok: true }),
      answerAsk: () => ({ ok: true }),
    },
  };
  const projectCheck = access.forCaller({ sourceProjectPath: projectA, callerTag: callerId, getWindow: () => fakeWindow });
  const reader = createDiscoveryReader({
    projectPath: projectA, callerSessionId: callerId,
    getCachedSessions: () => rows,
    getSessionMeta: () => new Map(),
    activeSessions: new Map(),
    backends: backendsFake,
    handoffs,
    isForeignNetworkFile: () => false,
    access: projectCheck,
    log,
  });
  const review = createReviewRunner({ projectPath: projectA, callerTag: `tag-${tag}`, ctx, access: projectCheck });
  const tasks = createTaskRunner({ projectPath: projectA, callerTag: `tag-${tag}`, ctx, access: projectCheck });
  const source = ownServerSource({
    backend: claudeNative, groups: ['discovery', 'review', 'tasks'], discovery: reader, review, tasks, access: projectCheck,
    registerSession: mcpHttp.registerSession, sessionId: callerId, projectPath: projectA, getWindow: () => fakeWindow, log,
  });
  const injection = await composeMcpInjection({
    backend: claudeNative, ctx: { log }, dir: bindingDir, cwd: projectA, tag: callerId, options: {}, sources: [source],
  });
  assert.ok(injection, 'the groups register and the emitter writes its row');
  return { client: clientOf(injection), injection, opened, created, trustSet, trustRead, release: () => injection.release() };
}

/** B's handle as A's own model would learn it: from listProjects after a grant. */
async function handleOfB(client) {
  const list = dataOf(await call(client, 'listProjects'));
  const row = list.projects.find((p) => p.self === false);
  assert.ok(row && row.id, 'B is listed with a handle');
  return row.id;
}

const READ_TOOLS = (target) => [
  ['listSessions', { project: target }],
  ['searchSessions', { query: 'secret', project: target }],
  ['readSession', { sessionId: 'b-1', project: target }],
  ['listHandoffs', { project: target }],
  ['readHandoff', { id: '.handoffs/anything.md', project: target }],
];
const START_TOOLS = (target) => [
  ['startReview', { backend: 'claude-native', prompt: 'Review it.', project: target }],
  ['startTask', { backend: 'claude-native', prompt: 'Do it.', project: target }],
];

after(() => {
  access.shutdown();
  mcpHttp.shutdownListener();
  fs.rmSync(bindingDir, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('no grant, asking off: every tool answers the one refusal for an unknown name, a known name and a start', async () => {
  resetDb({ ask: 'refuse' });
  const w = await world('none');
  try {
    // The known name resolves (B is registered) and is still refused; the unknown one never resolves. Same bytes.
    const outs = [];
    for (const target of ['no-such-project', 'project-b', 'p-000000000000']) {
      for (const [name, args] of [...READ_TOOLS(target), ...START_TOOLS(target)]) {
        const r = await call(w.client, name, args);
        assert.equal(r.json.result.isError, true, `${name} ${target}`);
        assert.equal(textOf(r), REFUSAL, `${name} ${target}`);
        outs.push(resultOf(r));
      }
    }
    assert.equal(new Set(outs).size, 1, 'one identical answer for all of them');
    assert.equal(asked.length, 0, 'no box was shown');
    assert.deepEqual(w.opened, [], 'nothing was started');
    assert.deepEqual(w.created, [], 'no worktree was made');

    const list = dataOf(await call(w.client, 'listProjects'));
    assert.equal(list.projects.length, 1, 'only the caller itself');
    assert.equal(list.projects[0].self, true);
  } finally {
    w.release();
  }
});

test('a read grant on B for A: the read tools answer B only; listProjects lists A and B without a path', async () => {
  resetDb();
  const w = await world('read');
  try {
    assert.deepEqual(await ipc('mcp-access-set', { projectPath: projectB, sourcePath: projectA, read: true, start: false }), { ok: true });
    const id = await handleOfB(w.client);

    const sessions = dataOf(await call(w.client, 'listSessions', { project: id }));
    assert.deepEqual(sessions.sessions.map((s) => s.id), ['b-1']);
    assert.deepEqual(sessions.sessions.map((s) => s.self), [false]);
    const read = await call(w.client, 'readSession', { sessionId: 'b-1', project: id });
    assert.equal(read.json.result.isError, undefined);
    assert.match(textOf(read), /SECRET-B transcript/);
    // A's own session through B's door is no session of B's.
    const foreign = await call(w.client, 'readSession', { sessionId: 'a-1', project: id });
    assert.equal(foreign.json.result.isError, true);
    assert.equal(textOf(foreign), NO_SUCH_SESSION);
    const packets = dataOf(await call(w.client, 'listHandoffs', { project: id }));
    assert.deepEqual(packets.handoffs.map((h) => h.title), ['Packet B']);
    const packet = dataOf(await call(w.client, 'readHandoff', { id: packets.handoffs[0].id, project: id }));
    assert.match(JSON.stringify(packet), /SECRET-B packet/);

    // Nothing of A's leaks into any of B's answers.
    const all = JSON.stringify([sessions, textOf(read), textOf(foreign), packets, packet]);
    assert.ok(!all.includes('SECRET-A'));

    const list = await call(w.client, 'listProjects');
    const projects = dataOf(list).projects;
    assert.deepEqual(projects.map((p) => [p.name, p.self]), [['project-a', true], ['project-b', false]]);
    assert.deepEqual(projects[1].access, ['read']);
    assert.ok(!textOf(list).includes(tmpHome) && !textOf(list).includes(projectB), 'no path');

    // A read grant is no start grant.
    for (const [name, args] of START_TOOLS(id)) assert.equal(textOf(await call(w.client, name, args)), REFUSAL, name);
    assert.deepEqual(w.opened, []);
  } finally {
    w.release();
  }
});

test('revoking through the IPC door refuses the next call, on the same registration, without a restart', async () => {
  resetDb();
  const w = await world('revoke');
  try {
    await ipc('mcp-access-set', { projectPath: projectB, sourcePath: projectA, read: true, start: false });
    const id = await handleOfB(w.client);
    assert.deepEqual(dataOf(await call(w.client, 'listSessions', { project: id })).sessions.map((s) => s.id), ['b-1']);

    assert.deepEqual(await ipc('mcp-access-set', { projectPath: projectB, sourcePath: projectA, read: false, start: false }), { ok: true });
    for (const [name, args] of READ_TOOLS(id)) {
      const r = await call(w.client, name, args);
      assert.equal(r.json.result.isError, true, name);
      assert.equal(textOf(r), REFUSAL, name);
    }
    assert.equal(dataOf(await call(w.client, 'listProjects')).projects.length, 1, 'B is gone from the list too');
    assert.equal(db.blobs.get(projectB).mcpAccess, undefined, 'the grant key is gone with its last entry');
  } finally {
    w.release();
  }
});

test('a start grant: startReview opens the child with B as its folder, startTask makes a worktree of B on B\'s trust', async () => {
  resetDb();
  const w = await world('start');
  try {
    await ipc('mcp-access-set', { projectPath: projectB, sourcePath: projectA, read: true, start: true });
    const id = await handleOfB(w.client);
    const names = dataOf(await call(w.client, 'listProjects')).projects.find((p) => p.self === false);
    assert.deepEqual(names.access, ['read', 'start']);

    const review = await call(w.client, 'startReview', { backend: 'claude-native', prompt: 'Review B.', project: id });
    assert.equal(review.json.result.isError, undefined, JSON.stringify(review.json));
    assert.equal(dataOf(review).state, 'running');
    assert.equal(w.opened.length, 1);
    assert.equal(w.opened[0].cwd, projectB, 'the review runs in B');
    assert.equal(w.opened[0].opts.spawnedBy, 'caller-start', 'depth 1, linked to the caller');

    const task = await call(w.client, 'startTask', { backend: 'claude-native', prompt: 'Change B.', project: id });
    assert.equal(task.json.result.isError, undefined, JSON.stringify(task.json));
    assert.deepEqual(w.created, [projectB], 'the worktree is made of B, not of A');
    assert.equal(w.opened.length, 2);
    assert.equal(w.opened[1].cwd, WT, 'the task session starts in the worktree');
    assert.ok(w.trustRead.includes(projectB) && !w.trustRead.includes(projectA), 'trust was read from B only');
    assert.deepEqual(w.trustSet, [[WT, true]], 'the worktree inherits B\'s trust');
    assert.equal(asked.length, 0);
  } finally {
    w.release();
  }
});

test('the whole flow writes the target\'s mcpAccess and nothing else, and no file outside the fake db', async () => {
  resetDb();
  const filesBefore = contentsOf(tmpHome);
  const dbBefore = JSON.parse(JSON.stringify([...db.blobs, ['global', db.global]]));
  const w = await world('writes');
  try {
    await ipc('mcp-access-set', { projectPath: projectB, sourcePath: projectA, read: true, start: true });
    const id = await handleOfB(w.client);
    for (const [name, args] of READ_TOOLS(id)) await call(w.client, name, args);
    await call(w.client, 'startReview', { backend: 'claude-native', prompt: 'x', project: id });
    await call(w.client, 'startTask', { backend: 'claude-native', prompt: 'x', project: id });

    // Only the register of grants moved: B's blob gained mcpAccess, A's blob and the global blob are identical.
    const dbAfter = JSON.parse(JSON.stringify([...db.blobs, ['global', db.global]]));
    const expected = JSON.parse(JSON.stringify(dbBefore));
    expected.find(([k]) => k === projectB)[1].mcpAccess = { read: [projectA], start: [projectA] };
    assert.deepEqual(dbAfter, expected);
    assert.deepEqual(Object.keys(db.blobs.get(projectB)).sort(), ['mcpAccess', 'unrelated']);

    // The registration's config file went to the binding dir; the data dir and the projects hold what they held.
    assert.deepEqual(contentsOf(tmpHome), filesBefore, 'no file created, none rewritten under the temp home');
    assert.equal(fs.existsSync(path.join(tmpHome, 'projects')), false, 'no CLI store was touched');
  } finally {
    w.release();
  }
});

test('Allow always through the fake box writes the grant and a later call, even of a new registration, passes without asking', async () => {
  resetDb({ ask: 'ask' });
  const w = await world('always');
  let second = null;
  try {
    // B is unknown to A's list, so the model names it by its exact name; button 1 is "Allow always".
    answers.push(1);
    const first = await call(w.client, 'listSessions', { project: 'project-b' });
    assert.equal(first.json.result.isError, undefined, JSON.stringify(first.json));
    assert.deepEqual(dataOf(first).sessions.map((s) => s.id), ['b-1']);
    assert.equal(asked.length, 1, 'asked once');
    assert.deepEqual(asked[0].buttons, projectAccess.BUTTONS);
    assert.deepEqual(db.blobs.get(projectB).mcpAccess, { read: [projectA], start: [] }, 'the grant is stored in B\'s blob');
    assert.equal(db.blobs.get(projectB).unrelated, 'keep me');

    const again = await call(w.client, 'listHandoffs', { project: 'project-b' });
    assert.deepEqual(dataOf(again).handoffs.map((h) => h.title), ['Packet B']);
    assert.equal(asked.length, 1, 'no second question on the same registration');

    // A start is a different kind: it asks again (and is denied here, by the default answer).
    const start = await call(w.client, 'startReview', { backend: 'claude-native', prompt: 'x', project: 'project-b' });
    assert.equal(textOf(start), REFUSAL);
    assert.equal(asked.length, 2);
    assert.deepEqual(db.blobs.get(projectB).mcpAccess, { read: [projectA], start: [] }, 'a Deny stores nothing');

    second = await world('always-2');
    const fresh = await call(second.client, 'listSessions', { project: 'project-b' });
    assert.deepEqual(dataOf(fresh).sessions.map((s) => s.id), ['b-1']);
    assert.equal(asked.length, 2, 'the stored grant passes without a box');
  } finally {
    w.release();
    if (second) second.release();
  }
});
