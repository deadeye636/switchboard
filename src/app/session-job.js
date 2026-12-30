// app/session-job.js — what a session has started ends with it (#986, spec 60).
//
// Windows only. Closing a terminal's console ends what is attached to it, and a CLI's shell tool starts its programs without one: a dev
// server or a build ran on with nobody to stop it, also when the app quit. `taskkill /T` misses a program whose own shell has ended
// (`server &`). So each CLI goes into a Windows job object of its own right after its start (`native/session-job`), and the job knows
// everything that descends from it. macOS and Linux need none of this for a CLI on a pipe: there its process group is signalled.
//
//   - Stop, closing the tab, a relaunch and quitting the app all end a session through `endPrograms`, and so all do the same.
//   - A CLI that ends BY ITSELF leaves its programs running, as before: nobody asked for them to end.
//   - A program with a window the user can see stays, with what it started and a Node program that started it. It can hold the user's work (a browser an agent has opened),
//     and the user can close it.
//   - A server a CLI shares between all sessions of its user stays as well, whichever session has started it: other sessions are at work
//     in it. The backend says which one that is (`isSharedHelper` of the descriptor, spec 09).
//   - A terminal's CLI gets the time to end by itself first: it may still be writing. Through a shell it is not the terminal's first process,
//     so all that shares the terminal's console is waited for. A CLI on a pipe never had that time (`agent-rpc.js`).
//   - What stays, runs on after the app too, and `leave` sees to that at the end of the quit.
//   - A `!` line the app runs itself has a job of its own, and its Stop spares nothing (`agent-shell.js`, #988).
//   - Not in a job: a plain terminal, and a CLI that declares `sharedDescendants` (#864), whose helper belongs to every client of the machine.
//
// Without the native module (it is built at `npm install` and needs a C++ compiler) there is no job, and a session ends as it did before.
'use strict';

// How long the CLI may take after its terminal was closed. Below the 3 s after which a quit ends what is left of it by force
// (`session-shutdown.js`), so that this comes first: it spares the windows.
const CLI_MS = 2500;
const POLL_MS = 50;
// The waits between the passes. One is enough unless a window stays: then the programs are ended one by one, and one may start another.
const PASSES_MS = [50, 100, 200, 400, 800];
// How long a terminal may take to say which process it runs.
const PID_MS = 10000;

let native; // undefined: not tried yet; null: not available

function loadNative() {
  if (native !== undefined) return native;
  native = null;
  if (process.platform === 'win32') {
    try { native = require('../../native/session-job/build/Release/session_job.node'); } catch { /* not built on this machine */ }
  }
  return native;
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The ends that are still under way, over all sessions: the quit waits for them (`settled`).
const underWay = new Set();
// Every job that still holds a program, also of a session that has long ended, for `leave`. Emptied of the others when one is opened.
const holding = new Set();

/**
 * The job of the CLI with this pid, or null when there is none to be had. `isSharedHelper(commandLine)` says which program is a server that
 * other sessions use too. `api` stands in for the native module, for tests.
 *
 *   - `endNow()` — ends the CLI and everything it started.
 *   - `endWithCli()` — lets the CLI end by itself first, for a terminal that is closed right after.
 *   - `endAll()` — ends everything in the job, also a program with a window and a shared server. For a `!` line (`agent-shell.js`).
 *   - `release()` — the CLI ended by itself: its programs run on, and no end after that touches them. Does nothing once an end was asked for.
 *
 * An end resolves when it is done and never rejects.
 */
function openJob(pid, { api = loadNative(), log = null, isSharedHelper = null } = {}) {
  let job = null;
  try { job = api && Number.isInteger(pid) && pid > 0 ? api.open(pid) : null; } catch { job = null; }
  if (!job) return null;
  for (const held of holding) if (!held.members().length) holding.delete(held);
  let asked = false;
  let released = false;
  let polite = null;

  let ending = false;
  const members = () => { try { return api.members(job) || []; } catch { return []; } };
  holding.add({ api, job, members, ending: () => ending });
  const shared = () => (isSharedHelper ? members().filter((p) => isSharedHelper(api.commandLine(p) || '')) : []);

  function track(work) {
    if (released) return Promise.resolve();
    asked = true;
    ending = true;
    const promise = work().catch((err) => { if (log) log.warn(`[session-job] pid=${pid} not everything was ended: ${err.message}`); })
      .finally(() => { ending = false; underWay.delete(promise); });
    underWay.add(promise);
    return promise;
  }

  // `clis`: the pids that never stay, asked for again in each pass.
  async function passes(clis = () => [pid]) {
    let ended = 0;
    let kept = [];
    for (const ms of PASSES_MS) {
      const pass = api.end(job, clis(), shared()) || { ended: 0, kept: [] };
      ended += pass.ended;
      kept = pass.kept;
      await wait(ms);
      const stay = new Set(kept);
      if (members().every((p) => stay.has(p))) break;
    }
    if (log && (ended || kept.length)) log.info(`[session-job] pid=${pid} ended ${ended} process(es)${kept.length ? `, ${kept.length} with a window or shared stay` : ''}`);
  }

  return {
    endNow: () => track(() => passes()),
    endAll: () => track(() => passes(members)),
    endWithCli() {
      polite = polite || track(async () => {
        // Read before the console closes: the callers ask for the end first and close the terminal then.
        const clis = [...new Set([pid, ...api.attached(job, pid)])];
        for (const end = Date.now() + CLI_MS; Date.now() < end && members().some((p) => clis.includes(p));) await wait(POLL_MS);
        await passes(() => clis);
      });
      return polite;
    },
    release() { if (!asked) released = true; },
  };
}

/**
 * The job for a terminal's process. node-pty names the pid only once the terminal is connected, so the job is opened as soon as it does;
 * an end that is asked for before that waits for it.
 */
function followTerminal(ptyProcess, options = {}) {
  const api = options.api === undefined ? loadNative() : options.api;
  if (!api) return null;
  let released = false;
  let job = null;
  const opened = (async () => {
    for (const end = Date.now() + PID_MS; !released && Date.now() < end; await wait(2)) {
      if (ptyProcess.pid > 0) {
        job = openJob(ptyProcess.pid, { ...options, api });
        return job;
      }
    }
    return null;
  })();
  opened.then(() => { if (job && released) job.release(); });
  return {
    endWithCli() {
      if (job) return job.endWithCli(); // at once: the caller closes the terminal next, and its console is read before
      const promise = opened.then((late) => (late ? late.endWithCli() : undefined)).finally(() => underWay.delete(promise));
      underWay.add(promise);
      return promise;
    },
    release() { released = true; opened.then(() => { if (job) job.release(); }); },
  };
}

/** Ends what a terminal session started. Called right BEFORE its terminal is told to close, while everything still hangs on its console. A session on a pipe does it in its own `kill()`. */
function endPrograms(session) {
  if (session && session._job) session._job.endWithCli();
}

/** Resolves when no end is under way any more, or after `timeoutMs`, with how many are left. */
async function settled(timeoutMs) {
  if (!underWay.size) return 0;
  let timer;
  await Promise.race([
    (async () => { while (underWay.size) await Promise.all([...underWay]); })(),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  return underWay.size;
}

/**
 * The last thing before the app exits: what is still running of its sessions runs on without it. Node would end the programs of a session
 * on a pipe with the app (`native/session-job/session_job.cc` says how that comes).
 */
function leave() {
  // One whose end did not get done within the quit's deadline is not among what was left on purpose.
  const held = [...holding].filter((h) => !h.ending() && h.members().length);
  if (!held.length) return false;
  try { return held[0].api.leave(held.map((h) => h.job)); } catch { return false; }
}

module.exports = { openJob, followTerminal, endPrograms, settled, leave, loadNative };
