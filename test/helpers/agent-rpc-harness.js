'use strict';
// The harness the `src/app/agent-rpc.js` test files share (#568, #643).
//
// Each test drives the real module against a REAL child on a REAL pipe — the stand-in for `pi --mode rpc`
// in `test/fixtures/fake-rpc-agent.js` — so what is exercised is the core moving a real backend's ops
// rather than a mock agreeing with itself. That costs a process per test, which is why the tests are
// split across several files by subject: node parallelises across FILES and not within one, and one file
// holding all of them measured 35 s alone and failed under the suite's own concurrency.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const agentRpc = require('../../src/app/agent-rpc');
const piNative = require('../../src/backends/pi-native');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'fake-rpc-agent.js');
// Every harness gets a tag of its own (#715, #763). `agentRpc` holds one module-level ctx and finds a session
// by its tag, so with one tag for all of them a session still dying is found in the NEXT harness's map and
// its late ops — with its own sequence numbers — land in that test's window. The app never sees this: there
// a tag names one terminal for the life of the process.
let harnesses = 0;
// The session's project, and therefore what an `@` completes against and what a relative path a user
// types is resolved from. It is the TEST directory rather than this one: tests assert against paths
// inside it (`fixtures/…`), and it must not move when a helper does.
const SESSION_CWD = path.join(__dirname, '..');

// `rpc` and `fixture` swap in another protocol half and the child that speaks it
// (`agent-rpc-stream.test.js`); the default is pi-native's own half against the Pi stand-in. `forkFrom` is
// what spawn.js hands a fork's start, `options`/`appliedOptions` the launch options it hands every start, `approvalMemory` and
// `backendId` where and under whose id #731 remembers approvals; `onSignal` runs at the moment a state report is
// delivered, which is when the turn-hold asks its question.
function harness({ dataDir, env, timeouts, rpc, fixture, forkFrom, options, appliedOptions, onSignal, approvalMemory, backendId, onMaintenanceEdge, maintenanceTurnsOf, recordAppTurn, clipboardFails, notifyProjectsChanged, init } = {}) {
  const activeSessions = new Map();
  const sent = [];
  const signals = [];
  const rekeys = [];
  const clipped = [];
  const logged = [];
  const warned = [];
  const tag = `tag-${++harnesses}`;
  const window = { isDestroyed: () => false, webContents: { send: (ch, id, op) => sent.push({ ch, id, op }) } };
  agentRpc.init({
    activeSessions,
    getMainWindow: () => window,
    windowForSession: () => window,
    getAppQuitting: () => false,
    // The re-key every live binding goes through, reduced to what it does to the map.
    adoptSessionId: (tag, id) => {
      for (const [key, s] of activeSessions) {
        if (s && s._terminalTag === tag && key !== id) {
          activeSessions.delete(key);
          activeSessions.set(id, s);
          s.realSessionId = id;
          rekeys.push({ from: key, to: id });
          return { from: key, to: id, kind: 'terminal' };
        }
      }
      return null;
    },
    deliverBindSignal: (sessionId, hook) => {
      signals.push({ sessionId, ...hook });
      if (typeof onSignal === 'function') onSignal(sessionId, hook);
    },
    // Electron's own parts arrive through ctx, which is what keeps this module loadable here at all.
    dataDir,
    // Async like Electron 44+'s main-process clipboard; `clipboardFails` makes it reject.
    clipboard: { writeText: async (text) => { if (clipboardFails) throw new Error('refused'); clipped.push(text); } },
    log: { info: (line) => logged.push(line), warn: (line) => warned.push(line), debug() {} },
    approvalMemory,
    // Only THIS harness's session (#884). `maintenanceEdge` reads the callback when it fires, and the ctx above is
    // replaced by every harness, so a session of an earlier test that is still dying — a Windows tree kill measured
    // up to 20 s under the suite's load, past `stopped`'s fallback — reported its `exit` into the next test's list.
    // Bind signals were never affected: they are found by tag through `activeSessions`.
    onMaintenanceEdge: typeof onMaintenanceEdge === 'function'
      ? (r) => { if (r && r.handle && r.handle.tag === tag) onMaintenanceEdge(r); }
      : onMaintenanceEdge,
    notifyProjectsChanged,
    maintenanceTurnsOf,
    recordAppTurn,
  });
  const proc = agentRpc.start({
    tag, rpc: rpc || piNative.rpc, command: process.execPath, args: [fixture || FIXTURE], cwd: SESSION_CWD, env: { ...process.env, ...(env || {}) }, label: 'Fake', timeouts, forkFrom, options, appliedOptions, backendId, init,
  });
  let gone = false;
  proc.onExit(() => { gone = true; });
  activeSessions.set('launch-id', { pty: proc, _terminalTag: tag, exited: false });
  return { activeSessions, sent, signals, rekeys, clipped, logged, warned, proc, tag, isGone: () => gone };
}

// Kill the child AND wait for it to be gone, so a file's tests do not pile up processes. Waiting is NOT what
// keeps a late op out of the next test — the tag above is. Node fires a child's 'exit' before its stdout is
// read to the end, and an op parsed after that can arm the partial timer (PARTIAL_INTERVAL_MS) and be sent
// well after the short wait below has ended. And under load the 2 s fallback can resolve before 'exit'
// at all, so the exit handler's own `held` op arrives during the next test.
//
// The child is ended by its pid and not through `proc.kill()`: that runs `taskkill` on Windows, close to a second per test,
// and a stand-in has no process tree to take down. The app's own way of stopping is what the tests that call `proc.kill()`
// themselves are about. A child that has already ended has nothing to wait for.
const stopped = (h) => new Promise((resolve) => {
  let done = false;
  const end = () => { if (!done) { done = true; setTimeout(resolve, 20); } };
  if (h.isGone()) { end(); return; }
  h.proc.onExit(end);
  try { process.kill(h.proc.pid); } catch { h.proc.kill(); }
  setTimeout(end, 2000);
});

const tempDataDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-agent-rpc-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the OS will */ } });
  return dir;
};

// The default budget is generous because every wait here crosses a real process boundary, and the suite's
// own concurrency is enough to push a couple of round trips past a few seconds on a busy machine.
const until = async (cond, ms = 20000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 20));
  }
};

/** Ends the stand-in's `hold …` turn, which otherwise runs until a Stop (#980). */
const finishTurn = (h) => h.proc._agent.write({ type: 'finish_turn' });

module.exports = { harness, stopped, tempDataDir, until, finishTurn, agentRpc, piNative, FIXTURE, SESSION_CWD };
