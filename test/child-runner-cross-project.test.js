'use strict';
// A start naming a `project` (#918 T6, spec 51): the grant is checked before anything starts or is counted, and the
// target's path replaces the caller's for the preparation, the spawn and the stored model. Fakes only.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { createReviewRunner, forgetRunning: forgetReviews, APP_CAP } = require('../src/app/review-runner');
const { createTaskRunner, forgetRunning: forgetTasks } = require('../src/app/task-runner');
const { REFUSAL } = require('../src/app/project-access');
const { stopSession } = require('../src/app/terminal/stop-session');
const reviewTools = require('../src/servers/review-tools');
const taskTools = require('../src/servers/task-tools');

beforeEach(() => { forgetReviews(); forgetTasks(); });

const OWN = '/projects/example/alpha';
const OTHER = '/projects/example/beta';
const WT = '/data/wt/beta-task';
const TARGETS = [{ id: 'claude-native', label: 'Claude (GUI)', options: {} }];

function world({ grant = true, trust = {}, open } = {}) {
  const activeSessions = new Map([['caller-id', { _terminalTag: 'caller-tag', exited: false }]]);
  const calls = { open: [], links: [], created: [], checks: [], models: [], trustGet: [], sent: [], stopped: [] };
  const state = { quitting: false, hold: null };
  const timers = [];
  const access = {
    check: async (kind, ref) => {
      calls.checks.push([kind, ref]);
      if (state.hold) await state.hold;
      return grant ? { ok: true, path: OTHER, name: 'beta', owner: OTHER } : { ok: false, isError: true, text: REFUSAL };
    },
  };
  const ctx = {
    activeSessions,
    listTargets: () => TARGETS,
    now: () => 1000,
    getAppQuitting: () => state.quitting,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    defer: (fn) => fn(),
    timeline: { recordLifecycle() {} },
    stopSession: (...args) => { calls.stopped.push(args[1]); return stopSession(...args); },
    linkSession: (...args) => calls.links.push(args),
    storedModel: (id, p) => { calls.models.push(p); return ''; },
    log: { info() {}, warn() {}, debug() {} },
    projectTrust: () => ({ get: (p) => { calls.trustGet.push(p); return trust[p] === undefined ? null : trust[p]; }, set: () => ({ ok: true }) }),
    trustRequired: () => true,
    checkouts: {
      create: async (args) => { calls.created.push(args); return { ok: true, worktreePath: WT, repoPath: args.projectPath, branch: 'b', baseCommit: 'c' }; },
      remove: async () => ({ ok: true }),
    },
    openTerminal: async (id, cwd, isNew, opts) => {
      calls.open.push({ id, cwd, opts });
      if (open) { const a = open(id); if (a) return a; }
      const s = { _terminalTag: `tag-${id}`, exited: false };
      s.pty = { kill() {} };
      activeSessions.set(id, s);
      return { ok: true };
    },
    agentRpc: {
      observe: () => true,
      sendTurn: async (id, p) => { calls.sent.push(p); return { ok: true }; },
      abortTurn: async () => ({ ok: true }),
    },
  };
  return { ctx, calls, access, activeSessions, timers, state };
}

test('review: no project is unchanged (no check, own cwd)', async () => {
  const w = world();
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const res = await runner.start({ backend: 'claude-native', prompt: 'look' });
  assert.equal(res.ok, true);
  assert.equal(w.calls.checks.length, 0);
  assert.equal(w.calls.open[0].cwd, OWN);
  assert.deepEqual(w.calls.models, [OWN]);
});

test('review: a granted start opens the child on the target, links it to the caller, gives it no tool group', async () => {
  const w = world();
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const res = await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
  assert.equal(res.ok, true);
  assert.deepEqual(w.calls.checks, [['start', 'beta']]);
  assert.equal(w.calls.open[0].cwd, OTHER);
  assert.equal(w.calls.open[0].opts.spawnedBy, 'caller-id');
  assert.equal(w.calls.open[0].opts.reviewTools, false);
  assert.deepEqual(w.calls.models, [OTHER]);
  assert.equal(w.calls.links.length, 1);
  assert.equal(w.calls.links[0][1], 'caller-id');
});

test('review: a refused check starts nothing, counts nothing and leaves no record', async () => {
  const w = world({ grant: false });
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  for (let i = 0; i < APP_CAP + 2; i++) {
    const res = await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
    assert.deepEqual(res, { ok: false, error: REFUSAL });
  }
  assert.equal(w.calls.open.length, 0);
  assert.equal(w.timers.length, 0);
  // Nothing was counted: an own-project start still passes the caps.
  assert.equal((await runner.start({ backend: 'claude-native', prompt: 'look' })).ok, true);
});

test('review: without an access a named project is refused with the one sentence', async () => {
  const w = world();
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx });
  assert.deepEqual(await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' }), { ok: false, error: REFUSAL });
  assert.equal(w.calls.open.length, 0);
});

test('review: a throwing check refuses and starts nothing', async () => {
  const w = world();
  const access = { check: async () => { throw new Error('/secret/path'); } };
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access });
  assert.deepEqual(await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' }), { ok: false, error: REFUSAL });
  assert.equal(w.calls.open.length, 0);
});

test('review: a caller that ends stops the cross-project child like any other', async () => {
  const w = world();
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const res = await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
  runner.release();
  assert.equal(runner.result(res.accepted.id).ok, false); // records dropped on release
  assert.equal(w.calls.stopped.length, 1);
  assert.equal(w.calls.stopped[0], w.calls.open[0].id);
});

test('task: the trust read and the worktree are the target\'s', async () => {
  const w = world({ trust: { [OTHER]: true, [WT]: true } });
  const runner = createTaskRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const res = await runner.start({ backend: 'claude-native', prompt: 'do', project: 'beta' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(w.calls.created[0].projectPath, OTHER);
  assert.ok(w.calls.trustGet.includes(OTHER));
  assert.ok(!w.calls.trustGet.includes(OWN));
  assert.equal(w.calls.open[0].cwd, WT);
  assert.deepEqual(w.calls.models, [OTHER]);
  assert.equal(w.calls.open[0].opts.spawnKind, 'task');
});

test('task: caller-trusted, target-untrusted answers untrusted and makes no worktree', async () => {
  const w = world({ trust: { [OWN]: true, [OTHER]: false } });
  const runner = createTaskRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const res = await runner.start({ backend: 'claude-native', prompt: 'do', project: 'beta' });
  assert.equal(res.ok, false);
  assert.match(res.error, /does not trust this project/);
  assert.equal(w.calls.created.length, 0);
  assert.equal(w.calls.open.length, 0);
});

test('task: a refused check makes no worktree and no record', async () => {
  const w = world({ grant: false, trust: { [OTHER]: true } });
  const runner = createTaskRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  assert.deepEqual(await runner.start({ backend: 'claude-native', prompt: 'do', project: 'beta' }), { ok: false, error: REFUSAL });
  assert.equal(w.calls.created.length, 0);
  assert.equal(w.calls.open.length, 0);
  assert.equal(w.timers.length, 0);
});

test('the tools pass `project` on, reject a non-string one, and list it in the schema', async () => {
  for (const [mod, name, defs] of [[reviewTools, 'startReview', reviewTools.reviewTools(TARGETS)], [taskTools, 'startTask', taskTools.taskTools(TARGETS)]]) {
    assert.equal(defs.find((d) => d.name === name).inputSchema.properties.project.type, 'string');
    assert.deepEqual(defs.find((d) => d.name === name).inputSchema.required, ['backend', 'prompt']);
    const seen = [];
    const runner = { start: async (a) => { seen.push(a); return { ok: true, accepted: { id: 'x' } }; }, result() { return { ok: true, result: {} }; } };
    await mod.run(name, { backend: 'b', prompt: 'p' }, { runner });
    await mod.run(name, { backend: 'b', prompt: 'p', project: 'beta' }, { runner });
    const bad = await mod.run(name, { backend: 'b', prompt: 'p', project: 3 }, { runner });
    assert.deepEqual(seen, [{ backend: 'b', prompt: 'p' }, { backend: 'b', prompt: 'p', project: 'beta' }]);
    assert.equal(bad.isError, true);
  }
});

test('caps: a start the caps would refuse never asks for a grant', async () => {
  const w = world();
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const first = await runner.start({ backend: 'claude-native', prompt: 'look' });
  assert.equal(first.ok, true);
  const again = await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
  assert.equal(again.ok, false);
  assert.match(again.error, /already running/);
  assert.equal(w.calls.checks.length, 0);
});

test('caps: a full app cap refuses without a grant dialog', async () => {
  const w = world();
  const others = [];
  for (let i = 0; i < APP_CAP; i++) {
    const wi = world();
    wi.activeSessions.set(`c${i}`, { _terminalTag: `ct${i}`, exited: false });
    const r = createReviewRunner({ projectPath: OWN, callerTag: `ct${i}`, ctx: wi.ctx });
    assert.equal((await r.start({ backend: 'claude-native', prompt: 'x' })).ok, true);
    others.push(r);
  }
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const res = await runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
  assert.equal(res.ok, false);
  assert.match(res.error, /already running in Switchboard/);
  assert.equal(w.calls.checks.length, 0);
});

test('an empty, blank or null project is omitted: no check, own cwd', async () => {
  for (const project of ['  ', '', null, undefined]) {
    forgetReviews();
    const w = world();
    const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
    assert.equal((await runner.start({ backend: 'claude-native', prompt: 'look', project })).ok, true);
    assert.equal(w.calls.checks.length, 0);
    assert.equal(w.calls.open[0].cwd, OWN);
  }
});

test('a release while the check is in flight answers callerEnded and opens nothing', async () => {
  const w = world();
  let go; w.state.hold = new Promise((r) => { go = r; });
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const pending = runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
  runner.release();
  go();
  const res = await pending;
  assert.deepEqual(res, { ok: false, error: 'The calling session ended.' });
  assert.equal(w.calls.open.length, 0);
});

test('a quit while the check is in flight answers quitting and opens nothing', async () => {
  const w = world();
  let go; w.state.hold = new Promise((r) => { go = r; });
  const runner = createReviewRunner({ projectPath: OWN, callerTag: 'caller-tag', ctx: w.ctx, access: w.access });
  const pending = runner.start({ backend: 'claude-native', prompt: 'look', project: 'beta' });
  w.state.quitting = true;
  go();
  const res = await pending;
  assert.deepEqual(res, { ok: false, error: 'The app is quitting.' });
  assert.equal(w.calls.open.length, 0);
});
