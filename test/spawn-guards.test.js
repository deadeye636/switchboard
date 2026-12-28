'use strict';
// The gates in front of the spawn: everything open-terminal decides BEFORE a PTY exists.
//
// This is the block that could never be tested — 645 lines inside main.js, which needs Electron. #213
// moved it to app/terminal/spawn.js, which takes its ~22 collaborators through ctx. So the refusal paths
// run for real here: none of them reaches pty.spawn, which is exactly what makes them testable.
//
// They matter because each one replaced a dead tab with a sentence. A refusal that silently becomes a
// Claude resume of a foreign transcript (`claude --resume <codex-uuid>`) gives the user a black window
// and no reason (#196).
//
// The spawn ITSELF is not tested here — that needs a real PTY and a real binary, and it is what the
// plan's click-list covers (all five backends + a template + a launcher, driven in the running app).
const test = require('node:test');
const assert = require('node:assert/strict');

const spawn = require('../src/app/terminal/spawn');

function fakeBackend(over = {}) {
  return {
    id: 'codex', label: 'Codex', axis: 'B', status: 'ready',
    buildLaunch: () => ({ command: 'codex', args: [], env: {} }),
    ...over,
  };
}

// The registry, keyed by id. It must NOT answer the same object for every id: several of the rules below
// are about WHICH backend was picked, and a fake that hands out one backend for both 'codex' and 'claude'
// cannot tell a correct pick from a wrong one. (It did, and two mutations walked straight through.)
function setup({ backend = fakeBackend(), registry = null, launchable = true, sessions = [], cached = null, window = {} } = {}) {
  const sent = [];
  const asked = [];
  const activeSessions = new Map(sessions);
  const known = registry || { [backend.id]: backend };
  const ctx = {
    sent,
    asked,          // every id isLaunchable() was asked about — i.e. which backend the spawn picked
    activeSessions,
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (...a) => sent.push(a) }, ...window }),
    getAppQuitting: () => false,
    liveStoreRef: new Map(),
    liveBusy: new Map(),
    cleanPtyEnv: {},
    projectsDir: 'D:/nope',
    backends: {
      get: (id) => known[id] || null,
      isLaunchable: (id) => { asked.push(id); return launchable; },
      backendCoreEnv: () => ({}),
    },
    sessionBackends: { get: () => null, record: () => {} },
    getSetting: () => ({}),
    effectiveSettings: () => ({ shellProfile: 'auto' }),
    attentionHooksEnabled: () => false,
    classifyShellType: () => 'bash',
    resolveArgvExecutable: () => null,
    resolveTerminalShellProfileId: () => 'auto',
    resolveLauncherCwd: (_l, p) => p,
    composeLauncherCommand: () => '',
    resolveSpawnEnv: (e) => e,
    getCachedSession: () => cached,
    cleanupSecretRefsForSession: () => {},
    ensureProjectAdded: () => {},
    startMcpServer: async () => null,
    shutdownMcpServer: () => {},
    log: { info() {}, warn() {}, error() {}, silly() {} },
  };
  spawn.init(ctx);
  return ctx;
}

// The cwd every refusal test uses must EXIST, or the "project directory no longer exists" check fires
// first and the test passes for the wrong reason.
const CWD = process.cwd();

test('no window, no spawn', async () => {
  const ctx = setup();
  ctx.getMainWindow = () => null;
  spawn.init(ctx);
  assert.deepEqual(await spawn.openTerminal('s', CWD, true, {}), { ok: false, error: 'no window' });
});

test('a project directory that is gone is said, not spawned into', async () => {
  setup();
  const r = await spawn.openTerminal('s', 'D:/definitely/not/here', true, {});
  assert.equal(r.ok, false);
  assert.match(r.error, /project directory no longer exists/);
});

// #130: `exited` is set the moment stop-session issues the kill, before onExit lands. Reattaching there
// wires the renderer to a corpse.
test('reattaching to a live session replays its buffer and does not spawn', async () => {
  const session = { exited: false, outputBuffer: ['hello', 'world'], isPlainTerminal: false, altScreen: true, mcpServer: {} };
  const ctx = setup({ sessions: [['s', session]] });

  const r = await spawn.openTerminal('s', CWD, false, {});
  // A CLI session names no shell to quote a dropped path for (#700): its receiver is the CLI.
  assert.deepEqual(r, { ok: true, reattached: true, mcpActive: true, pathShell: null });
  assert.equal(session.rendererAttached, true);
  assert.equal(session.firstResize, true, 'so the TUI gets its repaint nudge');
  // The buffer goes as one write (#887), terminal queries taken out.
  assert.deepEqual(ctx.sent.map((a) => a[2]), ['\x1b[?1049h', 'helloworld', '\x1b[?25l'],
    'alt-screen escape, then the buffer, then the cursor hide');
});

test('a plain terminal names its shell family for a pasted or dropped path (#700)', async () => {
  const session = { exited: false, outputBuffer: [], isPlainTerminal: true, shellType: 'cmd' };
  setup({ sessions: [['t', session]] });
  const r = await spawn.openTerminal('t', CWD, false, {});
  assert.equal(r.pathShell, 'cmd');
});

test('a session whose PTY is already dead is NOT reattached — it falls through to a fresh spawn (#130)', async () => {
  const dead = { exited: true, outputBuffer: [] };
  setup({ sessions: [['s', dead]] });

  const r = await spawn.openTerminal('s', 'D:/definitely/not/here', false, {});
  assert.match(r.error, /project directory no longer exists/,
    'it got past the reattach branch — reattaching would have wired the renderer to a corpse');
});

// §5.8: only a ready AND enabled backend may spawn. The picker never offers otherwise, so reaching this
// is a stale renderer or a crafted IPC call.
test('a disabled backend is refused with a sentence, before any PTY exists', async () => {
  setup({ launchable: false });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.equal(r.ok, false);
  assert.match(r.error, /disabled\. Enable it in Settings → Backends/);
});

test('a planned backend says it is not built yet', async () => {
  setup({ backend: fakeBackend({ status: 'planned' }), launchable: false });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.match(r.error, /is not built yet/);
});

test('a template whose base is disabled names the BASE, not itself', async () => {
  setup({
    backend: fakeBackend({ id: 'tmpl', label: 'My Template', isProfile: true, baseId: 'codex', baseLabel: 'Codex' }),
    launchable: false,
  });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'tmpl' });
  assert.match(r.error, /runs on Codex, which is disabled/);
});

// #162 + the pre-multi-LLM inference: a session with no recorded provenance is Claude's by definition.
test('an old session with no provenance is Claude\'s — and says so when Claude is off', async () => {
  setup({ backend: fakeBackend({ id: 'claude', label: 'Claude Code' }), launchable: false });
  const r = await spawn.openTerminal('s', CWD, false, {});
  assert.match(r.error, /started before Switchboard supported other backends/);
  assert.match(r.error, /stays visible and searchable either way/, 'and that it is not lost');
});

// #196: the one that must NOT default to Claude. A template that was deleted leaves sessions recorded
// under an id nothing resolves; spawning `claude --resume <codex-uuid>` gives a dead tab with no reason.
//
// Claude MUST be resolvable here, or the test proves nothing: the bug is falling back TO Claude, and a
// registry with no Claude in it refuses for the wrong reason.
test('a session whose backend no longer exists is refused, not silently resumed as Claude (#196)', async () => {
  const claude = fakeBackend({ id: 'claude', label: 'Claude Code' });
  const ctx = setup({ registry: { claude } });
  ctx.sessionBackends.get = () => ({ backendId: 'deleted-template' });
  ctx.getCachedSession = () => null;      // the cache cannot heal it either
  spawn.init(ctx);

  const r = await spawn.openTerminal('s', CWD, false, {});
  assert.equal(r.ok, false);
  assert.match(r.error, /no longer installed, so it cannot be resumed/);
  assert.deepEqual(ctx.asked, [], 'and it never got as far as asking whether CLAUDE could launch');
});

// The two "unknown backend" messages are not interchangeable, and which one you get depends on whether
// anything ever CLAIMED this session for that backend. Asking for an id explicitly is a claim.
test('an explicitly requested backend that is not in this build is refused', async () => {
  const ctx = setup();
  ctx.backends.get = () => null;
  spawn.init(ctx);
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'nope' });
  assert.equal(r.ok, false);
  assert.match(r.error, /\('nope'\) is no longer installed, so it cannot be resumed/);
});

test('only a session with NO provenance at all may fall back to Claude', async () => {
  const ctx = setup();
  ctx.backends.get = () => null;          // even claude does not resolve
  spawn.init(ctx);
  const r = await spawn.openTerminal('s', CWD, false, {});
  assert.match(r.error, /Backend 'claude' is not installed in this build/,
    'no provenance -> really Claude\'s, so this is the honest message');
});

// §5.7: the overlay is only the bridge until the first scan; session_cache.backendId is authoritative.
// Without the heal, resuming a scanner-discovered Codex session spawns `claude --resume <codex-uuid>`.
test('a session the overlay forgot is healed from the cache, not defaulted to Claude (§5.7)', async () => {
  const codex = fakeBackend({ id: 'codex', label: 'Codex' });
  const claude = fakeBackend({ id: 'claude', label: 'Claude Code' });
  const ctx = setup({ registry: { codex, claude }, cached: { backendId: 'codex' }, launchable: false });
  ctx.sessionBackends.get = () => null;                       // the overlay knows nothing about it
  spawn.init(ctx);

  const r = await spawn.openTerminal('s', CWD, false, {});
  assert.deepEqual(ctx.asked, ['codex'],
    'the cache said codex — picking claude here is how a resume spawns the wrong binary');
  assert.match(r.error, /Backend 'Codex' is disabled/, 'and the refusal names Codex, not Claude');
});

// The other half: the overlay POINTS somewhere real. The cache must not be consulted at all.
test('an overlay that still resolves is trusted as-is', async () => {
  const codex = fakeBackend({ id: 'codex', label: 'Codex' });
  const claude = fakeBackend({ id: 'claude', label: 'Claude Code' });
  let cacheReads = 0;
  const ctx = setup({ registry: { codex, claude }, launchable: false });
  ctx.sessionBackends.get = () => ({ backendId: 'codex', profileId: null });
  ctx.getCachedSession = () => { cacheReads++; return null; };
  spawn.init(ctx);

  await spawn.openTerminal('s', CWD, false, {});
  assert.deepEqual(ctx.asked, ['codex']);
  assert.equal(cacheReads, 0, 'the overlay answered — no need to touch the cache');
});

test('a backend that reports its binary missing says what is wrong instead of spawning', async () => {
  setup({ backend: fakeBackend({ probe: () => ({ ok: false, reason: 'hermes is not on PATH — pip install hermes-agent' }) }) });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.deepEqual(r, { ok: false, error: 'hermes is not on PATH — pip install hermes-agent' });
});

test('a probe that throws is a refusal, not a crash', async () => {
  setup({ backend: fakeBackend({ probe: () => { throw new Error('probe blew up'); } }) });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.equal(r.ok, false);
  // The thrown text is not the answer (#457): a probe blows up with the path it looked in, and this
  // reason goes straight to the renderer. What the user gets is which backend could not be checked.
  assert.equal(r.error, 'Codex could not be checked for.');
  assert.ok(!r.error.includes('probe blew up'));
});

test('a probe that REFUSES still says why, in the descriptor own words', async () => {
  // The distinction the sanitising must not flatten: a backend declining is an authored sentence, and
  // it is the one thing here a user can act on.
  setup({ backend: fakeBackend({ probe: () => ({ ok: false, reason: 'Install the Codex CLI first.' }) }) });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.deepEqual(r, { ok: false, error: 'Install the Codex CLI first.' });
});

// Forking an id the backend never issued produces a dead tab ("No session found").
test('forking a session the backend has not named yet is refused with the reason', async () => {
  setup({ backend: fakeBackend({ liveRefFor: () => null }) });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex', forkFrom: 'never-recorded' });
  assert.equal(r.ok, false);
  assert.match(r.error, /records one only after the agent has answered. Send a message first, then fork/);
});

// #290. Resume is the same defect one door along, and the opposite remedy: `<cli> -r <our-uuid>` against a
// backend that never issued that id starts an empty session pointing at a record that will never exist.
// It must NOT refuse the way fork does — `liveRefFor` answers about the store as it reads TODAY, and a
// store a CLI update moved or rewrote says "unknown" for sessions that were real.
//
// buildLaunch throws on purpose so the assertion happens before any PTY could be spawned; the refusal that
// comes back is that throw, not a guard.
function resumeFlagFor(over) {
  const seen = [];
  setup({ backend: fakeBackend({ ...over,
    buildLaunch: (args) => { seen.push(args); throw new Error('stop short of the PTY'); } }) });
  return { seen, run: () => spawn.openTerminal('s', CWD, false, { backendId: 'codex' }) };
}

test('resuming an id the backend does not know drops the -r instead of refusing (#290)', async () => {
  const { seen, run } = resumeFlagFor({ liveRefFor: () => null });
  const r = await run();
  assert.equal(seen.length, 1, 'it got as far as building the launch — nothing refused it');
  assert.equal(seen[0].resume, false, 'no -r for an id the backend has never issued');
  assert.equal(r.ok, false, 'our own throw, not a guard');
});

test('resuming an id the backend DOES know still resumes (#290)', async () => {
  const { seen, run } = resumeFlagFor({ liveRefFor: () => 'a-real-store-ref' });
  await run();
  assert.equal(seen[0].resume, true);
});

test('a backend that names no sessions of its own resumes unconditionally (#290)', async () => {
  // Claude: our id IS its id, so there is no liveRefFor hook and nothing to ask.
  const { seen, run } = resumeFlagFor({});
  await run();
  assert.equal(seen[0].resume, true);
});

// --- A session a live process already holds (#172) ------------------------------------------------
//
// The CLI refuses to open one twice and says so by dying, so what the user got for clicking Resume was a
// tab that flashed up and exited 1. Every test below is about the guard NOT overreaching: it may only
// refuse what it actually knows, from an answer that is actually fresh.
const BG = { sessionId: 's', kind: 'background', pid: null, name: 'a job', state: 'blocked' };
const TTY = { sessionId: 's', kind: 'interactive', pid: 4242, name: 'a terminal', state: 'busy' };
// A background agent that DOES carry a pid (#606) — the CLI reports this shape for one it is hosting
// under a daemon, and the pid names the process actually holding the session.
const BG_PID = { sessionId: 's', kind: 'background', pid: 4243, name: 'a job', state: 'blocked' };
// The stop offer is gated on the process still EXISTING, so an owner that must be offered one needs a
// pid the OS really has. Our own is the only one a test can be sure of.
const BG_LIVE = { ...BG_PID, pid: process.pid };

function heldBy(owners, over = {}) {
  return fakeBackend({ id: 'claude', label: 'Claude Code', liveOwnersCached: () => owners, ...over });
}

test('#172: resuming a session a background agent holds is held back before any PTY exists', async () => {
  setup({ backend: heldBy([BG]) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.equal(r.ok, false);
  assert.match(r.error, /already running as a background agent/);
  assert.match(r.error, /Fork a copy/, 'the way out the CLI itself names');
  assert.equal(r.liveOwner.kind, 'background', 'the renderer needs the entry to offer the fork');
});

// A measurement, not a style note: the first version of this message said the CLI "will not open it
// twice", and then a background agent listed as `blocked` was resumed successfully while it sat in that
// list. The list proves a process is ASSOCIATED with the session, not that the CLI will refuse.
test('#172: the message does not claim the resume is impossible', async () => {
  setup({ backend: heldBy([BG]) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.doesNotMatch(r.error, /will not open it twice|cannot be resumed|impossible/i);
  assert.match(r.error, /can be refused outright/, 'it says what MAY happen, and lets the user decide');
});

test('#172: an interactive owner is a terminal the user can go and find, and says its pid', async () => {
  setup({ backend: heldBy([TTY]) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.match(r.error, /in another terminal \(pid 4242\)/);
});

// The pid used to be gated on the kind, so this owner was reported without one — while the renderer's own
// dialog showed it in a detail row. Two routes, one owner, two answers.
test('#606: a background owner says its pid too, when the entry carries one', async () => {
  setup({ backend: heldBy([BG_PID]) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.match(r.error, /as a background agent \(pid 4243\)/);
});

// A pid-less entry must not grow an empty pair of brackets out of the change above.
test('#606: a background owner without a pid still reads as a plain sentence', async () => {
  setup({ backend: heldBy([BG]) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.match(r.error, /as a background agent\./);
  assert.doesNotMatch(r.error, /\(pid/);
});

// The refusal and the poller's published entries open the SAME dialog, so they have to agree about
// whether it may offer to stop the process (#607) — both ask `liveOwners.stopTargetFor`.
test('#607: the refusal says whether the owner can be stopped', async () => {
  setup({ backend: heldBy([BG_LIVE], { liveOwnerStopTarget: (o) => o.pid }) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.equal(r.liveOwner.canStop, true);
});

test('#607: a backend that declares no stop hook offers no button', async () => {
  setup({ backend: heldBy([BG_LIVE]) });
  const r = await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.equal(r.liveOwner.canStop, false,
    'today that is every backend but Claude — a button that cannot act is worse than none');
});

test('#172: "Resume anyway" is honoured — a wrong list must never lock the user out', async () => {
  const seen = [];
  setup({ backend: heldBy([BG], {
    buildLaunch: (args) => { seen.push(args); throw new Error('stop short of the PTY'); },
  }) });
  await spawn.openTerminal('s', CWD, false, { backendId: 'claude', ignoreLiveOwner: true });
  assert.equal(seen.length, 1, 'it went past the guard and built the launch');
  assert.equal(seen[0].resume, true);
});

test('#172: a cold cache refuses nothing — not knowing is not evidence', async () => {
  const seen = [];
  setup({ backend: heldBy(null, {
    buildLaunch: (args) => { seen.push(args); throw new Error('stop short of the PTY'); },
  }) });
  await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.equal(seen.length, 1, 'null means "do not know", and the spawn proceeds as it does today');
});

test('#172: a fork is never refused — forking is the offered way OUT of the conflict', async () => {
  const seen = [];
  setup({ backend: heldBy([BG], {
    liveRefFor: () => 'a-real-store-ref',
    buildLaunch: (args) => { seen.push(args); throw new Error('stop short of the PTY'); },
  }) });
  await spawn.openTerminal('n', CWD, false, { backendId: 'claude', forkFrom: 's' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].forkFrom, 's');
});

test('#172: a session THIS app is running is not reported as held somewhere else', async () => {
  const seen = [];
  // `exited` so the reattach branch above lets it through to the spawn path — the entry is still in
  // activeSessions, which is what the guard checks. Our own live session is not "elsewhere".
  setup({
    backend: heldBy([TTY], { buildLaunch: (args) => { seen.push(args); throw new Error('stop short of the PTY'); } }),
    sessions: [['s', { exited: true, outputBuffer: [] }]],
  });
  await spawn.openTerminal('s', CWD, false, { backendId: 'claude' });
  assert.equal(seen.length, 1, 'refusing here would be the app lying about its own window');
});

test('#172: a backend that cannot answer the question is unaffected', async () => {
  const seen = [];
  setup({ backend: fakeBackend({ buildLaunch: (args) => { seen.push(args); throw new Error('stop short of the PTY'); } }) });
  await spawn.openTerminal('s', CWD, false, { backendId: 'codex' });
  assert.equal(seen.length, 1, 'no hook, no guard, no change in behaviour');
});

// The net under the guard lives in the PTY's exit handler, which needs a real PTY and a real binary to
// reach — the same reason the spawn itself is not tested in this file. So what is pinned here is that it
// is still WIRED: the conditions that keep it narrow (a resume, a non-zero exit, a fast death) and the
// channel it answers on. Without the last one the renderer never hears, and the tab just dies as before.
test('#172: the exit handler still asks about a resume that died immediately', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/app/terminal/spawn.js'), 'utf8');
  assert.match(src, /diedFast/, 'a session that ran for an hour and then failed is not this defect');
  assert.match(src, /exitCode !== 0/, 'a clean exit is not a conflict');
  assert.match(src, /refreshLiveOwners\(\)/, 'the cold-cache case is the whole reason this path exists');
  assert.match(src, /'resume-conflict'/, 'and the renderer has to be told, or nothing offers the fork');
});

// BOTH routes into the dialog answer "may this owner be stopped", and this one shipped without it (#607):
// the pre-spawn guard fires off a warm cache, while this net exists for the cold one — which is how a
// foreign owner nobody has polled yet is first met. Undefined reads as false in the renderer, so the
// button was silently absent exactly where the feature is worth most.
//
// Read STRIPPED, because the comment above each of those payloads names both identifiers: a raw read
// matches the prose and reports success about code it never saw (reflex 14).
test('#607: both resume-conflict payloads say whether the owner can be stopped', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { stripComments } = require('./helpers/strip-comments');
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src/app/terminal/spawn.js'), 'utf8'));

  const canStop = src.match(/canStop:/g) || [];
  const asked = src.match(/liveOwners\.stopTargetFor\(/g) || [];
  assert.equal(canStop.length, 2, 'the pre-spawn refusal and the exit handler — a third route adds a line here');
  assert.equal(asked.length, 2, 'and each one asks the shared function rather than deciding for itself');
});

// A pre-launch command is a raw shell prefix. A newline in it is a second command line.
test('a newline in the pre-launch command is refused', async () => {
  setup();
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex', preLaunchCmd: 'nvm use 20\nrm -rf /' });
  assert.deepEqual(r, { ok: false, error: 'The pre-launch command must not contain newlines.' });
});

// #243 — what a spawned session must NOT inherit. `cleanPtyEnv` lives in main.js (Electron-bound), so
// this reads the source: the filter is a chain of `k !== '…'` and the four keys below must be in it.
//
// Why these four: a RUNNING Claude Code session exports them into everything it spawns, so a Switchboard
// started FROM such a session (`npm start` in an agent's terminal) passed them on to every session IT
// spawned. With CLAUDE_CODE_CHILD_SESSION inherited the CLI writes NO TRANSCRIPT AT ALL — no row, no
// lineage, no /clear re-key, no error. Measured one variable at a time: deleting only that one made the
// transcript appear within 5 s in an otherwise identical run. The other three carry the PARENT's identity
// and IDE-bridge port into a session that is not it.
//
// The rest of the family is legitimate user configuration (CLAUDE_CODE_MAX_OUTPUT_TOKENS,
// CLAUDE_CODE_USE_BEDROCK, CLAUDE_CONFIG_DIR, …) and must keep passing through — so this test also
// refuses a blanket prefix filter.
test("cleanPtyEnv strips a parent Claude session's markers, and only those (#243)", () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const filter = src.slice(src.indexOf('const cleanPtyEnv'), src.indexOf('const cleanPtyEnv') + 3000);

  // CLAUDE_CODE_ENTRYPOINT since #660: the parent's value is written into every transcript line, and a
  // pipe-driven session's value marks its row as driven — inherited, it would mark terminal sessions too.
  for (const key of ['CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) {
    assert.ok(
      filter.includes(`k !== '${key}'`),
      `cleanPtyEnv must strip ${key} — inherited from the session that launched Switchboard, it breaks ` +
      `the session we spawn (transcript, identity or IDE bridge)`,
    );
  }
  assert.ok(
    !/startsWith\('CLAUDE/.test(filter),
    'do not strip the whole CLAUDE_* family — CLAUDE_CODE_MAX_OUTPUT_TOKENS, CLAUDE_CONFIG_DIR and ' +
    'friends are the user\'s own configuration and must reach the CLI',
  );
});

// #478 — a GUI app started from a session's shell attaches to that session's console and writes its own
// log into the PTY, on top of the CLI's TUI. Electron only does that when the variable below is unset.
// A backend spawn therefore carries it: a TUI session shows no console output of its own, so nothing is
// lost. A PLAIN terminal deliberately does not — it is the user's own shell, and an Electron app running
// in the foreground there is meant to print. Both halves are measured: 23089 bytes of foreign output in a
// terminal without the variable against 255 with it, and a probe app that printed both its lines without
// it and neither with it.
test('a backend spawn carries ELECTRON_NO_ATTACH_CONSOLE, a plain terminal does not (#478)', () => {
  const { backendCoreEnv } = require('../src/backends');
  assert.equal(
    backendCoreEnv({}).ELECTRON_NO_ATTACH_CONSOLE, '1',
    'every backend spawn must suppress the console attach — without it a GUI app started from the ' +
    "session's shell writes its log over the CLI's TUI",
  );

  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const block = src.slice(src.indexOf('const cleanPtyEnv'), src.indexOf('const cleanPtyEnv') + 4000);
  assert.ok(
    /!k\.startsWith\('ELECTRON_'\)\s*\|\|\s*k === 'ELECTRON_NO_ATTACH_CONSOLE'/.test(block),
    'the ELECTRON_ strip must except ELECTRON_NO_ATTACH_CONSOLE — it is the one variable of that ' +
    "family that is a user's own decision about their terminals, and stripping it takes the decision away",
  );
  assert.ok(
    !/cleanPtyEnv\.ELECTRON_NO_ATTACH_CONSOLE\s*=/.test(block),
    'do not set it for EVERY PTY — a plain terminal is the user\'s shell, and an Electron app running ' +
    'in the foreground there loses its console output when this is set (measured)',
  );
});

// #655: a backend that declares `trustBeforeStart` is asked for its saved trust in the directory the child
// starts in, and anything but a yes refuses before a launch is even built — with a payload the renderer turns
// into the trust question.
function trustBackend(answer, calls, built = []) {
  return fakeBackend({
    trustBeforeStart: true,
    projectTrust: { get: (p) => { calls.push(p); if (answer instanceof Error) throw answer; return answer; } },
    buildLaunch: () => { built.push(true); throw new Error('stop here'); },
  });
}

test('an untrusted project is refused before the launch is built, naming the backend and the folder', async () => {
  const calls = [];
  setup({ backend: trustBackend(false, calls) });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.equal(r.ok, false);
  assert.match(r.error, /starts only in a project Codex trusts/);
  assert.deepEqual(r.untrusted, { backendId: 'codex', backendLabel: 'Codex', trustLabel: 'Codex', projectPath: CWD, sharedGate: null });
  assert.deepEqual(calls, [CWD], 'asked about the directory the child would start in');
});

// #660: a backend that keeps the answer for a whole repository says so, and the refusal carries where — so the
// launch confirm names it the way the Projects manager's confirm does. Only a SHARED scope does: an answer that
// is the folder's own, or one a trusted folder above decides, is not what granting it here would write.
test('an untrusted project names the repository-wide gate its answer would be kept for', async () => {
  for (const [described, gate] of [
    [{ trusted: false, scope: 'shared', gate: '/repo' }, '/repo'],
    [{ trusted: false, scope: 'own', gate: CWD }, null],
    [null, null],
  ]) {
    const calls = [];
    const backend = trustBackend(false, calls);
    backend.projectTrust.describeMany = (paths) => new Map(described ? paths.map(p => [p, described]) : []);
    setup({ backend });
    const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
    assert.equal(r.untrusted.sharedGate, gate, JSON.stringify(described));
  }
  const backend = trustBackend(false, []);
  backend.projectTrust.describeMany = () => { throw new Error('unreadable'); };
  setup({ backend });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.equal(r.untrusted.sharedGate, null, 'a description that cannot be read leaves the plain question');
});

test('a project with no saved answer, or a trust read that throws, is refused the same way', async () => {
  for (const answer of [null, undefined, new Error('unreadable')]) {
    const calls = [];
    setup({ backend: trustBackend(answer, calls) });
    const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
    assert.equal(r.ok, false);
    assert.ok(r.untrusted, `no yes is a refusal (${String(answer)})`);
  }
});

test('a trusted project passes the gate, and a backend that declares no gate is not asked', async () => {
  const calls = [];
  const built = [];
  setup({ backend: trustBackend(true, calls, built) });
  const trusted = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.ok(!trusted.untrusted, 'past the gate');
  assert.equal(built.length, 1, 'it went on to build the launch');

  const asked = [];
  setup({ backend: fakeBackend({ projectTrust: { get: (p) => { asked.push(p); return false; } }, buildLaunch: () => { throw new Error('stop here'); } }) });
  const plain = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.ok(!plain.untrusted);
  assert.deepEqual(asked, [], 'a terminal backend whose CLI asks its own question is not gated here');
});

test('a driver\'s refusal names the CLI whose trust it is — granting it trusts the project there too', async () => {
  const calls = [];
  const driver = { ...trustBackend(false, calls), id: 'pi-native', label: 'Pi (GUI)', transcriptsOf: 'pi' };
  setup({ backend: driver, registry: { 'pi-native': driver, pi: fakeBackend({ id: 'pi', label: 'Pi' }) } });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'pi-native' });
  assert.equal(r.untrusted.trustLabel, 'Pi');
  assert.equal(r.untrusted.backendId, 'pi-native', 'the write still goes through the backend that asked');
  assert.match(r.error, /Pi \(GUI\) starts only in a project Pi trusts/);
});

test('a backend that declares the gate but has no trust answer to ask is refused, not started', async () => {
  const built = [];
  setup({ backend: fakeBackend({ trustBeforeStart: true, buildLaunch: () => { built.push(true); throw new Error('stop here'); } }) });
  const r = await spawn.openTerminal('s', CWD, true, { backendId: 'codex' });
  assert.ok(r.untrusted, 'no trust, no start');
  assert.deepEqual(built, []);
});

// #862: the folder a session ran in is gone. The CLI would ask (Pi 1.5.2); the app asks first.
{
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  function goneSession(over = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-gone-'));
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, '{}\n');
    const seen = [];
    const moves = [];
    const backend = fakeBackend({
      supportsFork: true,
      transcriptPathFor: (row) => row.filePath,
      resumeCwd: {
        read: () => path.join(dir, 'gone'),
        continueIn: (a) => { moves.push(a); return { ok: true }; },
      },
      buildLaunch: (a) => { seen.push(a); throw new Error('stop here'); },
      ...over,
    });
    setup({ backend, cached: { sessionId: 's', backendId: 'codex', filePath: file } });
    return { dir, file, seen, moves };
  }

  test('#862: a resume whose recorded folder is gone is held back and asks, before any launch', async () => {
    const { dir, seen, moves } = goneSession();
    try {
      const r = await spawn.openTerminal('s', CWD, false, {});
      assert.equal(r.ok, false);
      assert.equal(r.cwdGone.backendId, 'codex');
      assert.equal(r.cwdGone.canFork, true);
      assert.equal(r.cwdGone.canContinue, true);
      assert.match(r.error, /no longer exists/);
      assert.deepEqual(seen, [], 'nothing was launched');
      assert.deepEqual(moves, [], 'nothing was moved');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('#862: Continue moves the record and launches by file', async () => {
    const { dir, file, seen, moves } = goneSession();
    try {
      await spawn.openTerminal('s', CWD, false, { missingCwd: 'continue' });
      assert.equal(moves.length, 1);
      assert.equal(moves[0].cwd, CWD);
      assert.equal(moves[0].file, file);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].resumeRef, file);
      assert.equal(seen[0].resume, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('#862: a Continue that cannot move the record refuses instead of launching', async () => {
    const { dir, seen } = goneSession({ resumeCwd: { read: () => path.join(os.tmpdir(), 'sb-nope-gone'), continueIn: () => ({ ok: false, reason: 'unreadable' }) } });
    try {
      const r = await spawn.openTerminal('s', CWD, false, { missingCwd: 'continue' });
      assert.equal(r.ok, false);
      assert.match(r.error, /could not be moved/);
      assert.deepEqual(seen, []);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('#862: a folder that is there resumes by file without a question; a fork is never asked', async () => {
    const { dir, file, seen } = goneSession({ resumeCwd: { read: () => CWD, continueIn: () => ({ ok: true }) } });
    try {
      await spawn.openTerminal('s', CWD, false, {});
      assert.equal(seen[0].resumeRef, file);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const gone = goneSession();
    try {
      const r = await spawn.openTerminal('f', CWD, false, { forkFrom: 's' });
      assert.equal(r.cwdGone, undefined);
      assert.equal(gone.seen.length, 1, 'the fork launched');
    } finally { fs.rmSync(gone.dir, { recursive: true, force: true }); }
  });

  test('#862: a vanished project folder points to the remap', async () => {
    setup();
    const r = await spawn.openTerminal('s', require('path').join(require('os').tmpdir(), 'sb-no-such-project-dir'), false, {});
    assert.match(r.error, /Change project path/);
  });
}

// #927: a session of another account. The CLI stops at a dialog the app cannot see; the app asks first.
{
  const path = require('path');

  function accountSession(verdict) {
    const seen = [];
    const checked = [];
    const backend = fakeBackend({
      supportsFork: true,
      transcriptPathFor: (row) => (row && row.filePath) || null,
      resumeAccount: { check: async (a) => { checked.push(a); return verdict; }, launchEnv: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' } },
      buildLaunch: (a) => { seen.push(a); throw new Error('stop here'); },
    });
    setup({ backend, cached: { sessionId: 's', backendId: 'codex', filePath: path.join(CWD, 's.jsonl') } });
    return { seen, checked };
  }

  test('#927: a resume of another account\'s session is held back with the question, before any launch', async () => {
    const { seen, checked } = accountSession({ foreign: true });
    const r = await spawn.openTerminal('s', CWD, false, {});
    assert.equal(r.ok, false);
    assert.deepEqual(r.accountMismatch, { backendId: 'codex', label: 'Codex', canFork: true, fork: false });
    assert.match(r.error, /another account/);
    assert.equal(checked.length, 1);
    assert.equal(checked[0].file, path.join(CWD, 's.jsonl'), 'asked about the session\'s own transcript');
    assert.deepEqual(seen, [], 'nothing was launched');
  });

  test('#927: "Continue on this account" and a fork go through; this account\'s session and an unanswered check are not asked', async () => {
    for (const [verdict, opts, isNew] of [
      [{ foreign: true }, { accountChoice: 'continue' }, false],
      [{ foreign: true }, { forkFrom: 's', accountChoice: 'fork' }, true],
      [{ foreign: false }, {}, false],
      [null, {}, false],
    ]) {
      const { seen } = accountSession(verdict);
      const r = await spawn.openTerminal('s', CWD, isNew, opts);
      assert.ok(!r.accountMismatch, `${JSON.stringify(verdict)} ${JSON.stringify(opts)} is not held back`);
      assert.equal(seen.length, 1, 'it went on to build the launch');
    }
  });

  test('#927: a fork of another account\'s session asks too (E4: the switch only on a choice), and a resume\'s answer does not fork', async () => {
    for (const opts of [{ forkFrom: 's' }, { forkFrom: 's', accountChoice: 'continue' }]) {
      const { seen } = accountSession({ foreign: true });
      const r = await spawn.openTerminal('n', CWD, true, opts);
      assert.equal(r.accountMismatch && r.accountMismatch.fork, true, JSON.stringify(opts));
      assert.deepEqual(seen, []);
    }
    const { seen } = accountSession({ foreign: true });
    const r = await spawn.openTerminal('s', CWD, false, { accountChoice: 'fork' });
    assert.equal(r.accountMismatch && r.accountMismatch.fork, false, 'a fork answer does not continue the original');
    assert.deepEqual(seen, []);
  });

  test('#927: a new session is never asked, and a backend without the hook is not either', async () => {
    const { checked } = accountSession({ foreign: true });
    await spawn.openTerminal('s', CWD, true, {});
    assert.deepEqual(checked, []);
    const built = [];
    setup({ backend: fakeBackend({ buildLaunch: () => { built.push(true); throw new Error('stop here'); } }), cached: { sessionId: 's', backendId: 'codex' } });
    const r = await spawn.openTerminal('s', CWD, false, {});
    assert.ok(!r.accountMismatch);
  });
}
