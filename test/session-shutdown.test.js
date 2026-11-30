'use strict';
// Quitting must not leave a CLI running (#424). The defect was never that `pty.kill()` fails — a single
// kill was measured to work — but that nothing waited for it and nothing checked afterwards.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shutdown = require('../src/app/session-shutdown');

function fakeSession(pid, { exited = false, throws = false } = {}) {
  const calls = { killed: 0 };
  return {
    exited,
    calls,
    pty: {
      pid,
      kill() {
        calls.killed++;
        if (throws) throw new Error('handle already closed');
      },
    },
  };
}

function reset() {
  shutdown._pendingPids.clear();
}

// A virtual clock, so a 3 s timeout costs nothing to exercise.
//
// It has to honour the DELAY, not just the order things were queued: the hard deadline is registered
// first and fires last, and a queue that ignored `ms` would fire it immediately and hide the very
// ordering these tests are about.
function manualTimer() {
  let now = 0;
  let seq = 0;
  const queue = [];
  return {
    setTimer: (fn, ms = 0) => { queue.push({ fn, at: now + ms, seq: seq++ }); return seq; },
    /** Fire the next timer that is due, advancing the clock to it. */
    tick(times = 1) {
      for (let i = 0; i < times; i++) {
        if (!queue.length) return;
        queue.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
        const next = queue.shift();
        now = next.at;
        next.fn();
      }
    },
    get pending() { return queue.length; },
  };
}

test('#424: a session that exits in time is neither escalated nor left behind', async () => {
  reset();
  const session = fakeSession(4242);
  assert.equal(shutdown.killSession(session), true);
  assert.equal(session.calls.killed, 1);

  const result = await shutdown.awaitAllStopped({
    isAlive: () => false,
    killTree: () => assert.fail('a process that already exited must not be tree-killed'),
  });

  assert.deepEqual(result.waited, [4242]);
  assert.deepEqual(result.escalated, []);
  assert.deepEqual(result.leftover, []);
  assert.equal(shutdown._pendingPids.size, 0, 'the pid list is cleared, or the next quit waits on a ghost');
});

test('#424: a process still alive at the deadline gets its whole tree killed', async () => {
  reset();
  shutdown.killSession(fakeSession(77));
  const timer = manualTimer();
  const trees = [];
  let alive = true;

  const pending = shutdown.awaitAllStopped({
    timeoutMs: 300,
    isAlive: () => alive,
    killTree: (pid, done) => { trees.push(pid); alive = false; done(); },
    setTimer: timer.setTimer,
  });

  // Three polls at 100 ms reach the deadline; nothing has been escalated before it.
  timer.tick(3);
  const result = await pending;

  assert.deepEqual(trees, [77], 'the stubborn pid is escalated, not merely reported');
  assert.deepEqual(result.escalated, [77]);
  assert.deepEqual(result.leftover, [], 'the tree kill worked, so nothing survives');
});

test('#424: a process that survives even the tree kill is REPORTED, not swallowed', async () => {
  reset();
  shutdown.killSession(fakeSession(99));
  const timer = manualTimer();
  const warnings = [];

  const pending = shutdown.awaitAllStopped({
    timeoutMs: 100,
    isAlive: () => true,                       // nothing ever dies
    killTree: (pid, done) => done(),
    setTimer: timer.setTimer,
    log: { warn: (msg) => warnings.push(msg), info() {} },
  });
  timer.tick(1);
  const result = await pending;

  assert.deepEqual(result.leftover, [99]);
  assert.equal(warnings.length, 1, 'a CLI still running after a quit must leave a trace somewhere');
  assert.match(warnings[0], /99/);
});

// #397: a step that says nothing when it works cannot say where it stopped when it does not. The one
// observed hang ended on the window teardown's line — the same line a SUCCESSFUL quit ended on.
test('#397: the good path is logged too, not only the failures', async () => {
  reset();
  shutdown.killSession(fakeSession(4242));
  const lines = [];

  const result = await shutdown.awaitAllStopped({
    isAlive: () => false,
    log: { info: (msg) => lines.push(msg), warn: () => assert.fail('nothing went wrong here') },
  });

  assert.equal(result.how, 'gone');
  assert.equal(lines.length, 1, 'a silent success is indistinguishable from a hang in a log file');
  assert.match(lines[0], /1 process\(es\) stopped/);
});

test('#397: giving up at the deadline says so, instead of reading like a normal stop', async () => {
  reset();
  shutdown.killSession(fakeSession(51));
  const timer = manualTimer();
  const warnings = [];

  const pending = shutdown.awaitAllStopped({
    timeoutMs: 100,
    isAlive: () => true,
    killTree: () => {},          // never calls back — only the hard deadline can end this
    setTimer: timer.setTimer,
    log: { warn: (msg) => warnings.push(msg), info() {} },
  });
  timer.tick(1);
  timer.tick(timer.pending);
  const result = await pending;

  assert.equal(result.how, 'deadline', 'the bounded give-up is a distinct outcome, not an escalation');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /hard deadline/, 'a deliberate timeout is logged as one (#397 acceptance 4)');
});

test('#397: the teardown logs its last step, after the database is closed', () => {
  const lifecycle = read('src/app/lifecycle.js');
  assert.match(lifecycle, /const step = \(msg\)/,
    'the teardown needs one place that writes its breadcrumbs, or half the steps stay silent');
  assert.match(lifecycle, /ctx\.closeDb\(\);\s*(?:\/\/[^\n]*\n\s*)*step\(/,
    'the LAST line of a clean quit must come after closeDb — a hang past it is then legible');
});

test('#424: a session already marked exited is not killed and not waited on', async () => {
  reset();
  const session = fakeSession(5, { exited: true });
  assert.equal(shutdown.killSession(session), false);
  assert.equal(session.calls.killed, 0);
  assert.equal(shutdown._pendingPids.size, 0);

  const result = await shutdown.awaitAllStopped({ isAlive: () => true });
  assert.deepEqual(result.waited, [], 'nothing was killed, so the quit waits for nothing');
});

test('#424: a kill that throws is not waited on either', async () => {
  reset();
  const session = fakeSession(6, { throws: true });
  assert.equal(shutdown.killSession(session), false);
  assert.equal(shutdown._pendingPids.size, 0,
    'a handle that outlived its process must not hold the quit for the full timeout');
});

test('#424: killAll walks the session map and counts what it asked to stop', () => {
  reset();
  const sessions = new Map([
    ['a', fakeSession(11)],
    ['b', fakeSession(12, { exited: true })],
    ['c', fakeSession(13)],
  ]);
  assert.equal(shutdown.killAll(sessions), 2);
  assert.deepEqual([...shutdown._pendingPids].sort((x, y) => x - y), [11, 13]);
});

test('#899: killAll releases each live session\'s MCP injection before the kill, so a task it started is ended', () => {
  reset();
  const order = [];
  const withRelease = (pid, over = {}) => {
    const s = fakeSession(pid, over);
    const kill = s.pty.kill;
    s.pty.kill = () => { order.push(`kill ${pid}`); kill(); };
    s._mcpInjectionRelease = (log) => { order.push(`release ${pid}${log ? ' with log' : ''}`); };
    return s;
  };
  const caller = withRelease(31);
  const child = withRelease(32);
  const gone = withRelease(33, { exited: true });
  const sessions = new Map([['caller', caller], ['child', child], ['gone', gone]]);
  // Ending the caller's task stops the child, which can take it out of the map while the walk is under way.
  caller._mcpInjectionRelease = () => { order.push('release 31'); sessions.delete('child'); child.exited = true; };
  assert.equal(shutdown.killAll(sessions, { info() {} }), 2, 'the caller killed here, the child stopped by its release');
  assert.deepEqual(order, ['release 31', 'release 32 with log', 'release 33 with log', 'kill 31'],
    'every session released first, an exited one too (its exit handler will not run on a quit); a stopped child is not killed twice');
  assert.deepEqual([...shutdown._pendingPids].sort((x, y) => x - y), [31, 32],
    '#424: the child its release stopped is still waited for and tree-killed if it lingers');
});

test('#899: a release that throws does not keep the session from being killed', () => {
  reset();
  const s = fakeSession(41);
  s._mcpInjectionRelease = () => { throw new Error('registration already gone'); };
  assert.equal(shutdown.killAll(new Map([['a', s]])), 1);
  assert.equal(s.calls.killed, 1);
});

test('#424: the pid list survives the map being emptied — that is the whole point', () => {
  reset();
  const sessions = new Map([['a', fakeSession(21)]]);
  shutdown.killAll(sessions);
  sessions.clear();   // what the window's `closed` handler does immediately afterwards
  assert.deepEqual([...shutdown._pendingPids], [21],
    'the quit path has no session list left; without the remembered pid it can check nothing');
});

// --- The wiring, because the logic above is worth nothing if the quit does not use it ---

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('#424: the quit HOLDS for the processes instead of exiting hopefully', () => {
  const lifecycle = read('src/app/lifecycle.js');
  assert.match(lifecycle, /event\.preventDefault\(\)/,
    'before-quit must cancel its first pass, or nothing can be awaited before the process goes');
  assert.match(lifecycle, /awaitAllStopped/,
    'the quit must wait for the kills it fired');
  assert.match(lifecycle, /sessionsConfirmedStopped/,
    'the second pass needs a way through, or the app can never quit at all');
});

test('#424: both kill sites go through the module that remembers', () => {
  for (const rel of ['src/app/lifecycle.js', 'src/app/windows.js']) {
    const src = read(rel);
    assert.match(src, /sessionShutdown\.killAll\(/, `${rel} must kill through session-shutdown`);
    assert.doesNotMatch(src, /session\.pty\.kill\(\)/,
      `${rel} still kills a pty directly — that pid is then forgotten and nothing checks it`);
  }
});

// --- The ways this could hang the app, which is worse than the leak it fixes ---

test('#424: a tree kill whose callback never comes cannot hang the quit', async () => {
  reset();
  shutdown.killSession(fakeSession(31));
  const timer = manualTimer();

  const pending = shutdown.awaitAllStopped({
    timeoutMs: 100,
    isAlive: () => true,
    // A taskkill that never returns: a zombie, an antivirus holding the handle, a permission prompt
    // nobody sees. Without a hard deadline the promise never settles and the app never closes.
    killTree: () => {},
    setTimer: timer.setTimer,
  });

  // First the poll reaches the deadline and escalates; the escalation then goes silent. The hard
  // deadline is the queued timer left after it.
  timer.tick(1);
  timer.tick(timer.pending);
  const result = await pending;

  assert.deepEqual(result.leftover, [31], 'the answer arrives anyway, and says what survived');
});

test('#424: the answer is given once, even when the late callback finally arrives', async () => {
  reset();
  shutdown.killSession(fakeSession(41));
  const timer = manualTimer();
  let late = null;

  const pending = shutdown.awaitAllStopped({
    timeoutMs: 100,
    isAlive: () => true,
    killTree: (pid, done) => { late = done; },
    setTimer: timer.setTimer,
  });
  timer.tick(1);
  timer.tick(timer.pending);
  const result = await pending;
  // The kill finally reports back long after the quit moved on. Resolving twice is not possible, but a
  // second `finish` would also delete pids a NEXT quit is waiting on.
  assert.doesNotThrow(() => late && late());
  assert.deepEqual(result.leftover, [41]);
});

// --- The wiring, because the logic above is worth nothing if the quit does not use it ---

test('#424: a repeated quit does not re-run the teardown underneath the first one', () => {
  const lifecycle = read('src/app/lifecycle.js');
  assert.match(lifecycle, /teardownStarted/,
    'a second before-quit must be recognised, or the body runs again over an emptied session list');
  assert.match(lifecycle, /if \(teardownStarted\) \{/,
    'the guard has to sit ABOVE the teardown body, not beside it');
  assert.match(lifecycle, /systemShuttingDown/,
    'a logoff must not be held: the OS is not waiting, and being force-killed mid-wait re-creates the orphan');
});

// --- Stopping a process this app did NOT spawn (#607) ---------------------------------------------
//
// Same primitive as everything above, deliberately different bookkeeping. What these pin is the part
// that is easy to lose in a later tidy-up: a foreign pid must never reach the set the quit waits on,
// and an already-dead pid is the outcome the caller wanted rather than a failure to report.

function fakeAlive(...alivePids) {
  const live = new Set(alivePids);
  const fn = (pid) => live.has(pid);
  fn.kill = (pid) => live.delete(pid);
  return fn;
}

test('#607: a foreign pid is tree-killed and confirmed gone', async () => {
  const isAlive = fakeAlive(4242);
  const killed = [];
  const killTree = (pid, done) => { killed.push(pid); isAlive.kill(pid); done(); };

  const result = await shutdown.stopForeignPid(4242, { isAlive, killTree });
  assert.deepEqual(killed, [4242]);
  assert.deepEqual(result, { stopped: true, alreadyGone: false, survived: false });
});

test('#607: a pid that had already exited is not killed, and is not a failure', async () => {
  const killed = [];
  const result = await shutdown.stopForeignPid(4242, {
    isAlive: fakeAlive(),
    killTree: (pid, done) => { killed.push(pid); done(); },
  });
  assert.deepEqual(killed, [], 'nothing to kill');
  assert.deepEqual(result, { stopped: false, alreadyGone: true, survived: false });
});

test('#607: a process that survives the tree kill is reported, not assumed gone', async () => {
  const result = await shutdown.stopForeignPid(4242, {
    isAlive: fakeAlive(4242),
    killTree: (_pid, done) => done(),
  });
  assert.equal(result.survived, true);
  assert.equal(result.stopped, false, 'the caller is about to resume — a stop that did not happen must say so');
});

// The one that a refactor would take away without noticing: `killSession` remembers what it killed so
// the quit can wait for it, and a process belonging to somebody else must not hold the app's teardown.
test('#607: stopping a foreign pid never puts it in the set the quit waits on', async () => {
  const before = shutdown.pendingCount();
  const isAlive = fakeAlive(4242);
  await shutdown.stopForeignPid(4242, {
    isAlive,
    killTree: (pid, done) => { isAlive.kill(pid); done(); },
  });
  assert.equal(shutdown.pendingCount(), before);
  assert.equal(shutdown._pendingPids.has(4242), false);
});

test('#607: a pid that is not a pid does nothing at all', async () => {
  const killTree = () => { throw new Error('must not be reached'); };
  for (const bad of [0, -1, null, undefined, 'nope', 1.5]) {
    const result = await shutdown.stopForeignPid(bad, { isAlive: fakeAlive(), killTree });
    assert.deepEqual(result, { stopped: false, alreadyGone: false, survived: false });
  }
});

// #864: a CLI that started a helper shared with every client of its home must not lose it to the escalation.
test('#864: a stubborn session that declares sharedDescendants is ended alone, one that does not loses its tree', async () => {
  reset();
  const solo = Object.assign(fakeSession(7001), { sharedDescendants: true });
  const plain = fakeSession(7002);
  shutdown.killSession(solo);
  shutdown.killSession(plain);
  assert.equal(shutdown._soloPids.has(7001), true);
  assert.equal(shutdown._soloPids.has(7002), false);
  const timer = manualTimer();
  const asked = [];
  let alive = true;
  const p = shutdown.awaitAllStopped({
    timeoutMs: 300,
    isAlive: () => alive,
    setTimer: timer.setTimer,
    killTree: (pid, done, opts) => { asked.push([pid, opts && opts.tree]); done(); alive = false; },
  });
  timer.tick(10);
  await p;
  assert.deepEqual(asked.sort((a, b) => a[0] - b[0]), [[7001, false], [7002, true]]);
  assert.equal(shutdown._soloPids.size, 0, 'the bookkeeping does not outlive the wait');
});

// A source check, because node-pty is required at module load and there is no seam to a real spawn
// (guards-and-scripts.md): what it pins is that the declaration still reaches the session record.
test('#864: the spawn path copies the descriptor\'s sharedDescendants onto the session, and Hermes declares it', () => {
  const spawnSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'terminal', 'spawn.js'), 'utf8');
  assert.match(spawnSrc, /sharedDescendants:\s*spawnedInArgvMode && !!\(launchBackend && launchBackend\.sharedDescendants\)/);
  assert.match(spawnSrc, /spawnedInArgvMode = useArgvSpawn;/, 'only a spawn whose pty pid is the CLI\'s own launcher keeps its tree');
  assert.equal(require('../src/backends/hermes').sharedDescendants, true);
});

test('#864: the user\'s Stop is a pty close alone and asks for no tree kill', () => {
  const { stopSession } = require('../src/app/terminal/stop-session');
  const session = Object.assign(fakeSession(7003), { sharedDescendants: true });
  const timeline = { recordLifecycle() {} };
  assert.deepEqual(stopSession(session, 'sid', { timeline, reason: 'x' }), { ok: true });
  assert.equal(session.calls.killed, 1);
});
