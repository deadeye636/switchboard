// app/agent-shell.js — a `!` line run BY THE APP, for a session driven over a pipe whose runtime has no shell
// command of its own (#786).
//
// pi-native's runtime has one: Pi's `bash` RPC runs the line and books the output into its context, so the
// core only forwards the request (`rpc.shellCommand`, #643). Claude Code's stream-json protocol has none — its
// `!` is a feature of the terminal interface, and over the pipe `!ls` is a prompt like any other. So for such
// a runtime the core runs the line here and hands the result to the backend, which carries it into the next
// turn in its own format (`rpc.shellLineResult`, `rpc.carriesShellLines`, `sendCommand`'s `shellLines`).
//
// What this module decides, and nothing else: how the line is started, what it may write, and how it ends.
//
//   - The shell is the one a terminal of this app would open in the session's directory — the caller resolves
//     it from the project's terminal profile and passes its path. Started as a login shell, not an interactive
//     one: there is no terminal behind it (`commandArgs` in `./terminal/shell-profiles.js`).
//   - Standard input is closed. Nothing can type into it, and a command that waits for input would otherwise
//     wait for good; with no stdin it reads an end of file and gets on with it.
//   - Each stream is kept up to OUTPUT_CAP characters, the head, and the line says whether it cut. The app only
//     draws this text and the backend sends the model a smaller cut of its own; a command that writes megabytes
//     must not hold them in the main process.
//   - Stopping takes all the line has started, because a shell line is usually a shell running something else, and
//     killing the shell alone leaves that running. Off Windows that is the process group. On Windows it is a job
//     object of the line's own (`./session-job.js`, #988), which also knows what an ended shell has left behind. A
//     program with a window ends too, unlike in a session: it can hold the output, and the line would then run on after
//     Stop with nothing left to stop it. Where the native module is not built, `taskkill /T` ends the tree while the
//     shell lives, and `./shell-line-tree.js` follows what it started (#983), which can miss a program on a busy machine.
//     A Stop that did not end the line can be repeated.
//   - A line that ended by itself leaves its programs running.
//   - No timeout. `!npm test` runs for minutes; Stop and the session's end are the bounds. A line counts as
//     finished when its output streams close, so one that leaves a background child holding them (`!server &`)
//     stays running until Stop — the honest reading, since its output is still coming.
'use strict';

const { spawn, execFile } = require('child_process');
const { commandArgs, closeProbeStdin, absoluteSystemShell } = require('./terminal/shell-profiles');
const { followShellLine, listProcesses } = require('./shell-line-tree');
const { openJob, loadNative } = require('./session-job');

const OUTPUT_CAP = 200000;

// How long a line may wait for the process list that has to be taken before it. Without one it runs all the same.
const BEFORE_TIMEOUT_MS = 1000;

/**
 * Runs one shell line. `onOutput(text)` is called with everything written so far, both streams in the order
 * they arrived, each time more arrives. Answers `{ done, stop, pid }`: `done` resolves once with
 * `{ stdout, stderr, exitCode, cancelled, truncated, failed }` — `failed` when the shell could not be started,
 * in which case nothing ran — and `stop()` ends the line and its tree. `pid` is the shell's, null until it runs.
 * `jobApi` stands in for the native module, for tests; null is a machine without it.
 */
function runShellLine({ command, cwd, shellPath, env, onOutput, log = null, jobApi = loadNative() }) {
  let stdout = '';
  let stderr = '';
  let shown = '';
  let truncated = false;
  let cancelled = false;
  let settled = false;
  let shellEnded = false;
  let child = null;
  let job = null;
  let tree = null;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const finish = (exitCode, failed = false) => {
    if (settled) return;
    settled = true;
    if (tree) tree.close();
    if (job) job.release();
    resolveDone({ stdout, stderr, exitCode: exitCode == null ? null : exitCode, cancelled, truncated, failed });
  };

  const keep = (have, chunk) => {
    if (have.length >= OUTPUT_CAP) { truncated = true; return have; }
    const room = OUTPUT_CAP - have.length;
    if (chunk.length > room) truncated = true;
    return have + chunk.slice(0, room);
  };
  const take = (which) => (chunk) => {
    if (which === 'stdout') stdout = keep(stdout, chunk); else stderr = keep(stderr, chunk);
    shown = keep(shown, chunk);
    if (typeof onOutput === 'function') {
      try { onOutput(shown); } catch { /* a view that went away is not the line's concern */ }
    }
  };
  const endLeft = () => { if (tree) tree.endLeft(() => settled); };

  // `before`: the processes from before the shell, on Windows without a job. None means that what it starts is not followed.
  function start(before) {
    if (settled) return; // stopped before it began
    const { args, verbatim } = commandArgs(shellPath, command, cwd);
    try {
      child = spawn(absoluteSystemShell(shellPath), args, {
        cwd,
        // A login Git Bash or MSYS2 shell changes to the home directory unless it is told it was started where
        // it should stay.
        env: { ...(env || process.env), CHERE_INVOKING: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        // Its own process group off Windows, so a stop reaches what the shell started too.
        detached: process.platform !== 'win32',
      });
    } catch {
      finish(null, true);
      return;
    }
    // Right after the start: what the shell starts before this is not in the job.
    if (child.pid) job = openJob(child.pid, { api: jobApi, log });
    // Not seen so far. The line then ends through `taskkill /T`, which misses what an ended shell has left.
    if (child.pid && jobApi && !job && log) log.warn(`[agent-shell] pid=${child.pid} Windows gave no job for a shell line`);
    if (child.pid && before.length) tree = followShellLine(child.pid, before);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', take('stdout'));
    child.stderr.on('data', take('stderr'));
    child.on('error', () => finish(null, true));
    child.on('exit', () => {
      shellEnded = true;
      if (settled || !tree) return;
      tree.shellEnded();
      if (cancelled) endLeft(); // the Stop came first and something outlived it
    });
    // 'close', not 'exit': the streams are read to the end first, so the last of the output is in.
    child.on('close', (code) => finish(code));
  }

  if (process.platform === 'win32' && !jobApi) listProcesses(BEFORE_TIMEOUT_MS).then(start).catch(() => finish(null, true));
  else start([]);

  function stop() {
    if (settled) return;
    cancelled = true;
    if (!child) { finish(null); return; }
    const pid = child.pid;
    if (!pid) return;
    if (job) { job.endAll(); return; }
    if (process.platform === 'win32') {
      // The pid of a shell that has ended may be somebody else's.
      if (shellEnded) { endLeft(); return; }
      if (tree) tree.look(); // what the kill takes away the parent of has to be known before
      closeProbeStdin(execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {}));
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* already gone */ } }
    }
  }

  return { done, stop, get pid() { return (child && child.pid) || null; } };
}

module.exports = { runShellLine, OUTPUT_CAP };
