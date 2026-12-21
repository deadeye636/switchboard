'use strict';
// Spec 39, T7: the `reviewTools` toggle on Claude and claude-native (and since #808 on Codex, agy, Pi and pi-native), through the
// REAL spawn block and the real composer, in the shape of test/spawn-claude-discovery.test.js. Only `node-pty`, the HTTP registration, the agent
// process and the review runner are stand-ins.
//
// What is pinned:
//   - toggle on: one registration with the `review` group, the runner built for this terminal and handed over;
//   - toggle off or absent: argv and env byte-identical to a launch with no injection at all (the differential);
//   - a stored `reviewTools` under a backend that does not declare it opens nothing;
//   - a session a review started (`spawnedBy`) gets no group of the app's own server, whatever is stored;
//   - releasing the registration releases the runner, once.
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stub = (file, exports) => {
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const ptySpawns = [];
const makeFakePty = () => ({
  pid: 4242, onData: () => {}, onExit: () => {}, write() {}, resize() {}, kill() {}, pause() {}, resume() {},
});
stub(require.resolve('node-pty'), {
  spawn: (cmd, args, opts) => { ptySpawns.push({ cmd, args, opts }); return makeFakePty(); },
});

const spawn = require('../src/app/terminal/spawn');
const claude = require('../src/backends/claude');
const claudeNative = require('../src/backends/claude-native');
const codex = require('../src/backends/codex');
const agy = require('../src/backends/agy');
const pi = require('../src/backends/pi');
const piNative = require('../src/backends/pi-native');

const bindingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-claude-review-'));
// agy writes its bundle under the session's folder, so the project is a temp dir of its own, never the checkout.
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-review-project-'));
after(() => {
  fs.rmSync(bindingDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

const PICK = ['id', 'label', 'axis', 'configFields', 'buildLaunch', 'providesMcpInjection', 'acceptsMcpTransports',
  'buildMcpInjection', 'releaseMcpInjection', 'externalMcpTakes', 'providesMcpPrune', 'buildMcpPrune'];
function narrowed(real, over = {}) {
  const d = { status: 'ready' };
  for (const k of PICK) d[k] = real[k];
  return { ...d, ...over };
}
const SHAPES = {
  claude: () => narrowed(claude),
  // The pipe itself is a stand-in (`startAgentProcess`); `rpc: {}` keeps the protocol out of this test.
  'claude-native': () => narrowed(claudeNative, { transport: 'stdio', rpc: {} }),
  // #808 (E13 b): the two terminal callers that already took `discovery`.
  codex: () => narrowed(codex),
  agy: () => narrowed(agy),
  // #808 (E13 c): Pi in both modes, through its own MCP client.
  pi: () => narrowed(pi),
  'pi-native': () => narrowed(piNative, { transport: 'rpc', rpc: {} }),
};

function setup(backend, { project = {}, global = {} } = {}) {
  const ctx = {
    activeSessions: new Map(),
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    getAppQuitting: () => false,
    liveStoreRef: new Map(), liveBusy: new Map(), cleanPtyEnv: {}, projectsDir: bindingDir, bindingDir,
    backends: { get: (id) => (id === backend.id ? backend : null), isLaunchable: () => true, backendCoreEnv: () => ({}) },
    sessionBackends: { get: () => null, record: () => {} },
    getSetting: (k) => (k === 'global' ? { backendEnv: {}, ...global } : project),
    effectiveSettings: () => ({ shellProfile: 'auto' }),
    attentionHooksEnabled: () => false,
    classifyShellType: () => 'bash',
    resolveArgvExecutable: () => (backend.transport ? 'claude-bin' : null),
    resolveTerminalShellProfileId: () => 'auto',
    resolveLauncherCwd: (_l, p) => p,
    composeLauncherCommand: () => '',
    resolveSpawnEnv: (e) => e,
    getCachedSession: () => null,
    cleanupSecretRefsForSession: () => {},
    ensureProjectAdded: () => {},
    registered: [],
    registerMcpHttpSession: async (o) => { ctx.registered.push(o); return { url: 'http://127.0.0.1:1/mcp', token: 'tok-e2e', release() { ctx.regReleases += 1; } }; },
    regReleases: 0,
    createDiscoveryReader: (scope) => ({ scope }),
    runners: [],
    createReviewRunner: (scope) => {
      const runner = { scope, releases: 0, targets: () => [], start() {}, result() {}, release() { runner.releases += 1; } };
      ctx.runners.push(runner);
      return runner;
    },
    taskRunners: [],
    createTaskRunner: (scope) => {
      const runner = { scope, releases: 0, targets: () => [], start() {}, result() {}, release() { runner.releases += 1; } };
      ctx.taskRunners.push(runner);
      return runner;
    },
    windowForSession: () => null,
    startMcpServer: async () => null,
    shutdownMcpServer: () => {},
    agentSpawns: [],
    startAgentProcess: (o) => { ctx.agentSpawns.push(o); return makeFakePty(); },
    log: { info() {}, warn() {}, error() {}, silly() {}, debug() {} },
  };
  spawn.init(ctx);
  return ctx;
}

const CWD = projectDir;
let n = 0;
/** One spawn; answers the argv and env the child was started with, the registrations made and the session. */
async function launch(backend, sessionOptions = {}, settings) {
  const ctx = setup(backend, settings);
  const id = `rv-${++n}`;
  const r = await spawn.openTerminal(id, CWD, true, { backendId: backend.id, ...sessionOptions });
  assert.equal(r.ok, true, r.error);
  const child = backend.transport ? ctx.agentSpawns.at(-1) : ptySpawns.at(-1);
  const argv = backend.transport ? child.args : [child.cmd, ...child.args];
  // Read the injection now and clear agy's bundles, so the next launch in this file starts from an empty project.
  const mcp = hasMcpConfig(argv);
  for (const d of agyBundles()) fs.rmSync(path.join(CWD, '.agents', 'plugins', d), { recursive: true, force: true });
  return { ctx, argv, mcp, env: child.env || (child.opts && child.opts.env) || {}, session: ctx.activeSessions.get(id) };
}
// Whether the launch carries the app's own server, in each caller's own channel: Claude's `--mcp-config` file,
// Codex' `-c mcp_servers.switchboard.*` overrides, agy's plugin bundle under the project, Pi's `-e pi-mcp-*` extension.
const agyBundles = () => {
  try { return fs.readdirSync(path.join(CWD, '.agents', 'plugins')).filter((d) => d.startsWith('switchboard-')); } catch { return []; }
};
const hasMcpConfig = (argv) => {
  const line = argv.join(' ');
  return line.includes(path.join(bindingDir, 'claude-mcp-')) || line.includes('mcp_servers.switchboard.') || line.includes(path.join(bindingDir, 'pi-mcp-')) || agyBundles().length > 0;
};

for (const [shape, make] of Object.entries(SHAPES)) {
  test(`[${shape}] toggle on: one review registration, the runner built for this terminal and handed over`, async () => {
    const { ctx, argv, mcp, session } = await launch(make(), { reviewTools: true });
    assert.equal(ctx.registered.length, 1);
    assert.deepEqual(ctx.registered[0].groups, ['review']);
    assert.equal(ctx.runners.length, 1);
    assert.equal(ctx.registered[0].review, ctx.runners[0], 'the runner is handed to the registration');
    assert.deepEqual(ctx.runners[0].scope, { projectPath: CWD, callerTag: session._terminalTag, notifyCaller: false });
    assert.ok(mcp, argv.join(' '));
    assert.equal(session._review, false);
    assert.equal(session._spawnedBy, null);
    const both = await launch(make(), { reviewTools: true, discoveryTools: true });
    assert.deepEqual(both.ctx.registered[0].groups, ['discovery', 'review']);
  });

  test(`[${shape}] toggle off or absent: argv and env byte-identical to a launch with no injection at all`, async () => {
    const absent = await launch(make(), {});
    const without = await launch({ ...make(), providesMcpInjection: false }, {});
    const off = await launch(make(), { reviewTools: false });
    for (const r of [absent, off]) {
      assert.equal(r.ctx.registered.length, 0, 'nothing registered');
      assert.equal(r.ctx.runners.length, 0, 'no runner built');
      assert.equal(r.mcp, false);
    }
    const strip = (r) => JSON.stringify({ argv: r.argv.map((a) => a.replace(/rv-\d+/g, 'ID')), env: r.env });
    assert.equal(strip(absent), strip(without));
    assert.equal(strip(off), strip(without));
  });

  test(`[${shape}] a stored reviewTools under a backend that does not declare it opens nothing`, async () => {
    const backend = make();
    backend.configFields = backend.configFields.filter((f) => f.id !== 'reviewTools');
    const stored = { global: { backendDefaults: { [backend.id]: { reviewTools: true } } } };
    const { ctx, mcp } = await launch(backend, {}, stored);
    assert.equal(ctx.registered.length, 0);
    assert.equal(ctx.runners.length, 0);
    assert.equal(mcp, false);
  });

  test(`[${shape}] a session a review started gets no group of the app's own server, whatever is stored`, async () => {
    const backend = make();
    const stored = { global: { backendDefaults: { [backend.id]: { reviewTools: true, discoveryTools: true } } } };
    const { ctx, mcp, session } = await launch(backend, { spawnedBy: 'caller-1', reviewTools: false }, stored);
    assert.equal(ctx.registered.length, 0, 'no registration');
    assert.equal(ctx.runners.length, 0, 'no runner');
    assert.equal(mcp, false, 'no channel for the own server');
    assert.equal(session._review, true);
    assert.equal(session._spawnedBy, 'caller-1');
    assert.equal(session._spawnKind, 'review', 'a launch without a kind is a review');
    // A TASK the runner starts (spec 41, #804) gets no group either, and is NOT silenced: its asks are the user's.
    const task = await launch(backend, { spawnedBy: 'caller-1', spawnKind: 'task', reviewTools: false }, stored);
    assert.equal(task.ctx.registered.length, 0, 'depth 1 holds for a task');
    assert.equal(task.session._review, false);
    assert.equal(task.session._spawnKind, 'task');
    // Without `spawnedBy` the same stored values open both groups: the stored defaults are what was refused.
    const caller = await launch(backend, {}, stored);
    assert.deepEqual(caller.ctx.registered[0].groups, ['discovery', 'review']);
  });

  // Spec 41 T7: the tasks group is its own toggle, beside review, and a started child gets neither.
  test(`[${shape}] taskTools on: the tasks group and its runner, built for this terminal; off: nothing of it`, async () => {
    const { ctx, mcp, session } = await launch(make(), { taskTools: true });
    assert.deepEqual(ctx.registered[0].groups, ['tasks']);
    assert.equal(ctx.taskRunners.length, 1);
    assert.equal(ctx.runners.length, 0, 'no review runner for the task toggle');
    assert.equal(ctx.registered[0].tasks, ctx.taskRunners[0]);
    assert.deepEqual(ctx.taskRunners[0].scope, { projectPath: CWD, callerTag: session._terminalTag, notifyCaller: false });
    assert.ok(mcp);
    session._mcpInjectionRelease();
    session._mcpInjectionRelease();
    assert.equal(ctx.taskRunners[0].releases, 1, 'released once with the launch');
    const both = await launch(make(), { reviewTools: true, taskTools: true });
    assert.deepEqual(both.ctx.registered[0].groups, ['review', 'tasks']);
    const off = await launch(make(), { reviewTools: true });
    assert.equal(off.ctx.taskRunners.length, 0);
    assert.deepEqual(off.ctx.registered[0].groups, ['review']);
    const child = await launch(make(), { spawnedBy: 'caller-1', spawnKind: 'task', taskTools: true, reviewTools: false });
    assert.equal(child.ctx.registered.length, 0, 'a task cannot start a task (depth 1)');
    assert.equal(child.ctx.taskRunners.length, 0);
  });

  test(`[${shape}] releasing the registration releases the runner, once`, async () => {
    const { ctx, session } = await launch(make(), { reviewTools: true });
    assert.equal(typeof session._mcpInjectionRelease, 'function');
    session._mcpInjectionRelease();
    session._mcpInjectionRelease();
    assert.equal(ctx.regReleases, 1);
    assert.equal(ctx.runners[0].releases, 1);
  });
}

// Owner decision after T8: a resume of a review row reads the stored link back, so it gets no group of the app's own
// server (depth 1). It is the user opening the row, so it is not silenced (`_review` stays the runner's launch's
// alone). A fork of it is a new session and reads nothing.
test('a resumed review row keeps its link and gets no own-server group; a fork of it and an unlinked resume do', async () => {
  const backend = SHAPES['claude-native']();
  const stored = { global: { backendDefaults: { [backend.id]: { reviewTools: true } } } };
  const links = { 'review-row': { spawnedBy: 'caller-1', spawnKind: 'review' }, 'task-row': { spawnedBy: 'caller-1', spawnKind: 'task' } };
  const open = async (id, opts) => {
    const ctx = setup(backend, stored);
    ctx.getSpawnedBy = (sid) => links[sid] || null;
    const r = await spawn.openTerminal(id, CWD, false, { backendId: backend.id, ...opts });
    assert.equal(r.ok, true, r.error);
    return { ctx, session: ctx.activeSessions.get(id) || [...ctx.activeSessions.values()].at(-1) };
  };
  const resumed = await open('review-row', {});
  assert.equal(resumed.ctx.registered.length, 0, 'no group of the app\'s own server');
  assert.equal(resumed.session._review, false, 'the user opened it: it is told about like any session');
  assert.equal(resumed.session._spawnedBy, 'caller-1');
  assert.equal(resumed.session._spawnKind, 'review');
  const resumedTask = await open('task-row', {});
  assert.equal(resumedTask.ctx.registered.length, 0, 'a resumed task row gets no group either');
  assert.equal(resumedTask.session._spawnKind, 'task', 'the stored kind is read back with the link');

  const fork = await open('fork-of-review', { forkFrom: 'review-row' });
  assert.deepEqual(fork.ctx.registered[0].groups, ['review'], 'a fork is an ordinary session');
  assert.equal(fork.session._review, false);

  const plain = await open('plain-row', {});
  assert.deepEqual(plain.ctx.registered[0].groups, ['review']);
  assert.equal(plain.session._review, false);
});

test('without a runner factory the review group is dropped, and nothing else changes', async () => {
  const backend = SHAPES.claude();
  const ctx = setup(backend);
  delete ctx.createReviewRunner;
  spawn.init(ctx);
  const r = await spawn.openTerminal(`rv-${++n}`, CWD, true, { backendId: backend.id, reviewTools: true, discoveryTools: true });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.registered[0].groups, ['discovery']);
});

test('a task runner factory that throws drops only the tasks group; the session starts with the rest', async () => {
  const backend = SHAPES.claude();
  const ctx = setup(backend);
  ctx.createTaskRunner = () => { throw new Error('boom'); };
  spawn.init(ctx);
  const r = await spawn.openTerminal(`rv-${++n}`, CWD, true, { backendId: backend.id, reviewTools: true, taskTools: true });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(ctx.registered[0].groups, ['review']);
});
