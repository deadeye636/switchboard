// app/shell-line-tree.js — which processes a `!` line has started, and which of them are left when its shell is gone (#983).
//
// Windows only, and only where `native/session-job` is not built: with it a line has a job object, which needs none of this (#988).
//
// `taskkill /T` needs the shell as the root of the tree: once the shell has ended (`server &`, `start /b server`) it
// answers "not found" and leaves the children alone, and a child that starts while the kill runs survives it. A process keeps the
// pid of its parent when that one ends, so the children can still be told by it. macOS and Linux need none of this: the process group
// outlives its leader.
//
// Ending the wrong process costs somebody their work, so a pid alone proves nothing:
//
//   - Windows never clears the parent's pid, so a process whose parent died long ago (`explorer.exe` is one) looks like a child of
//     whoever gets that pid next. What was there BEFORE the line started is therefore never the line's: the caller takes a list
//     first and starts the shell after it. Without that list nothing is followed. The same holds for what a look has seen and not found
//     to be the line's: a program the user opens while a long line runs.
//   - The shell counts as a parent only until two answers have come after its end, and any other process until the first look that finds
//     it gone. Two, because the module answers a request with a snapshot that is already under way.
//   - A process that is known is only still the same one when its parent and its name are the same. Looks go on for as long as the
//     line does, so that a pid cannot change hands unseen for long.
//
// What it does not find:
//
//   - What a program started that came and went between two looks. One look at the shell's end is not enough: Git for Windows'
//     `bin/bash.exe` starts a second bash that does the work and ends with it (measured), so what is left is the child of that one. Hence
//     the close looks at the start. When Git Bash itself starts slowly, its second bash lives between two later looks, about 5 s and
//     10 s after the start, and its child is not found (#988).
//   - Anything, when the list from before the line does not come in time (`BEFORE_TIMEOUT_MS` in `agent-shell.js`).
//   - Anything, without `@vscode/windows-process-tree`, an optional dependency, and on a machine with so many processes that the
//     module cuts its list. Stop then does what `taskkill /T` on the shell does.
'use strict';

const { execFile } = require('child_process');
const { closeProbeStdin } = require('./terminal/shell-profiles');

// The pauses between the looks at the start of a line, in ms, and after those. A look takes 20 to 40 ms, off the main thread.
const FIRST_PAUSES = [0, 20, 20, 20, 40, 40, 80, 80, 150, 300, 600, 1200, 2500];
const PAUSE = 5000;
// How often what is left is looked for and ended again after one Stop: a child can start its own while it is being ended.
const END_ROUNDS = 4;
// Pids in one `taskkill`; the command line has a limit.
const PIDS_PER_KILL = 100;
// A list that has not come by then counts as none. Stop must not wait for one that never comes.
const LIST_TIMEOUT_MS = 3000;
// The module's native code stops at this many processes. A list that may be cut proves nothing about who is missing from it.
const LIST_MAX = 1024;
// Until when after its end the shell counts as a parent although no list came.
const SHELL_PARENT_MAX_MS = 10000;

let nativeTree; // undefined: not tried yet; null: not available

/** Every process of the machine as `[{ pid, ppid, name }]`; an empty list when that cannot be asked, or not in time. */
function listProcesses(timeoutMs = LIST_TIMEOUT_MS) {
  if (nativeTree === undefined) {
    try { nativeTree = require('@vscode/windows-process-tree'); } catch { nativeTree = null; }
  }
  if (!nativeTree) return Promise.resolve([]);
  return new Promise((resolve) => {
    // One turn of the event loop more: after a stall the answer may be there already and only wait for its turn.
    const timer = setTimeout(() => setImmediate(() => resolve([])), timeoutMs);
    if (timer.unref) timer.unref();
    const answer = (list) => { clearTimeout(timer); resolve(list && list.length < LIST_MAX ? list : []); };
    // With the memory flag: requests at the same time share one answer, and `process-usage.js` needs the memory in it.
    try { nativeTree.getAllProcesses(answer, 1); } catch { answer([]); }
  });
}

/** Ends these processes. Without `/T`: how that decides whose child a process is was not measured, and every one is named here. Resolves when `taskkill` is through, whatever it says. */
function killProcesses(pids) {
  return new Promise((resolve) => {
    const args = pids.slice(0, PIDS_PER_KILL).flatMap((pid) => ['/PID', String(pid)]);
    try {
      closeProbeStdin(execFile('taskkill', [...args, '/F'], { windowsHide: true }, () => resolve()));
    } catch { resolve(); }
  });
}

const same = (a, b) => !!a && !!b && a.ppid === b.ppid && a.name === b.name;

/**
 * Follows what the shell `pid` starts. `before` is the process list from before the shell was started. `list` and `kill` stand in for
 * the two functions above and `pauses` for the looks on a timer, for tests.
 *
 *   - `look()` — takes a look now.
 *   - `shellEnded()` — the shell is gone; takes the last looks that may still count it as a parent.
 *   - `endLeft(done)` — ends what is known and still there, again while `done()` says no. Never rejects.
 *   - `close()` — the line is over, no more looks.
 */
function followShellLine(pid, before, { list = listProcesses, kill = killProcesses, pauses = FIRST_PAUSES, pause = PAUSE } = {}) {
  let strangers = new Map(before.map((p) => [p.pid, p]));
  let known = new Map(); // pid -> { ppid, name }
  let shellEndedAt = null;
  let answersSinceEnd = 0;
  let closed = false;
  let timer = null;
  let looks = Promise.resolve();
  const shellIsParent = () => shellEndedAt === null || (answersSinceEnd < 2 && Date.now() - shellEndedAt < SHELL_PARENT_MAX_MS);

  function take(processes) {
    const now = new Map(processes.map((p) => [p.pid, p]));
    const parents = new Set(shellIsParent() ? [pid] : []);
    const next = new Map();
    for (const [id, was] of known) {
      const is = now.get(id);
      if (is && !same(is, was)) continue; // the pid is somebody else's by now
      parents.add(id);
      if (is) next.set(id, was);
    }
    // Until nothing is added: the list is in no order.
    for (let size = -1; size !== parents.size;) {
      size = parents.size;
      for (const p of processes) {
        if (p.pid === pid || parents.has(p.pid) || !parents.has(p.ppid) || same(p, strangers.get(p.pid))) continue;
        parents.add(p.pid);
        next.set(p.pid, { ppid: p.ppid, name: p.name });
      }
    }
    known = next;
    strangers = new Map(processes.filter((p) => !next.has(p.pid)).map((p) => [p.pid, p]));
  }

  // One after the other, so that the second look after the shell's end asks for a snapshot of its own.
  function look() {
    looks = looks.then(async () => {
      if (closed) return;
      const processes = await list();
      if (closed || !processes.length) return; // no answer says nothing; what is known stays
      take(processes);
      if (shellEndedAt !== null) answersSinceEnd++;
    }).catch(() => {});
    return looks;
  }

  function again(i) {
    if (closed) return;
    timer = setTimeout(() => { look().then(() => again(i + 1)); }, i < pauses.length ? pauses[i] : pause);
    if (timer.unref) timer.unref();
  }
  if (pauses.length) again(0);

  async function endLeft(done) {
    for (let round = 0; round < END_ROUNDS && !done(); round++) {
      await look();
      if (done()) return;
      if (known.size) await Promise.resolve(kill([...known.keys()])).catch(() => {});
      else if (!shellIsParent()) return;
    }
  }

  return {
    look,
    shellEnded() { shellEndedAt = Date.now(); look(); return look(); },
    endLeft,
    close() { closed = true; clearTimeout(timer); },
  };
}

module.exports = { followShellLine, listProcesses, END_ROUNDS };
