# 60 — What a session started ends with it

Issues #986 and #988 (`!` lines). Status: **built**, Windows only. Code: `src/app/session-job.js` (when), `native/session-job/` (how). Read first: the quit in
`.claude/rules/main-process.md`, `sharedDescendants` and `isSharedHelper` in spec 09.

A dev server, a watcher or a build that an agent had started ran on after its session had ended, also after the app had quit. Nobody could
stop it from the app any more, and it kept its port and its files.

## Decisions (owner)

| ID | Decision |
|---|---|
| E1 | Everything a session started ends with it. |
| E2 | Stop, closing the tab, a relaunch and quitting the app do the same. |
| E3 | A small native module of our own. Not chosen: a general library for calling Windows functions (`koffi`), which is a large dependency for five calls, and a PowerShell helper, which takes about a second to start and is one more process per session. |
| E4 | A program with a window the user can see stays. It can hold the user's work, and the user can close it. |
| E5 | A `!` line is the exception to E4: its Stop ends a program with a window too (#988). |
| E6 | After a crash of the app, what a `!` line has left ends as well. Before #988 it ran on. |
| E7 | `src/app/shell-line-tree.js` stays as the fallback of a `!` line where the native module is not built. |

## What was measured first

Windows 11, Claude Code 2.1.358 on Haiku (`-p`), one `ping` started in each way the shell tool offers.

| Session | In the foreground | `run_in_background` | `cmd &` |
|---|---|---|---|
| on a pipe | ended | ended | **ran on** |
| in a terminal | **ran on** | **ran on** | **ran on** |

Interactive sessions in a terminal, ended with and without the job (what was left):

| CLI | Without | With |
|---|---|---|
| Claude, interactive | all three | none |
| Pi, interactive | in the foreground, `cmd &` | none |
| Codex, `codex exec` | the detached one | none |

Closing a terminal ends what is attached to its console, and the shell tool starts its programs without one. `taskkill /T` follows parents,
and the parent of `cmd &` has ended by then.

Following the process list, as a `!` line did then (#983), is not enough here: it missed `cmd &` in 2 of 4 sessions, then in 3 of 4. A child
whose parent comes and goes between two looks is never seen.

A Windows job object has neither problem. Windows keeps the list itself, so everything that descends from the CLI is in it, and nothing else
can be. With it, all four sessions left nothing.

## How it works

Each CLI is put into a job of its own right after its start. A session on a pipe opens it in `agent-rpc.js`, one in a terminal in
`terminal/spawn.js`. node-pty names the pid late, so there the job is opened as soon as it does.

| What happens | On a pipe | In a terminal |
|---|---|---|
| Stop, tab closed, relaunch, quit | the CLI and its programs at once | everything on the terminal's console gets up to 2.5 s to end by itself, since the CLI may still be writing; then the rest |
| The CLI ends by itself (`/exit`) | its programs run on | the same |

The console is read before the terminal is told to close, because through a shell the CLI is not the terminal's first process. A stand-in that
wrote a file 1.5 s after its terminal had closed got it written with the job as it did without (cmd, PowerShell and Git Bash, bundled ConPTY).
Started without a shell it never did, with or without: node-pty ends it with the terminal.

The quit waits for all of this within the deadline it already had (`awaitAllStopped`). The 2.5 s are below the 3 s after which it ends a CLI's
process tree by force, which would take a window along.

**What stays:**

- **A program with a window**, what it started, and a Node program that started it. Node ends what it has started itself when it ends, so the
  Electron app behind an `npm start` would close with it. Shells and other programs above a window end. A window counts when it is shown or minimised, has a size, and is no tool tip, no
  overlay and not hidden by the desktop.
- **A server that all sessions of a CLI share**, whichever session has started it. Other sessions are at work in it. The backend names it by
  its command line (`isSharedHelper`), and every backend is asked, because an agent of one CLI may run another.
- **Everything of a plain terminal** and of a CLI that declares `sharedDescendants` (Hermes). They get no job.

| CLI | Shared server | In the job of the session that started it |
|---|---|---|
| Codex 0.179.0 | `app-server … --managed-daemon` and `app-server daemon pid-update-loop`, started by the first resumed TUI | yes, spared |
| agy 1.6.5 | `server run`, after `agy server start`; a plain TUI starts none | yes, spared |
| Hermes | `hermes_cli.main gateway run` | only when another CLI's agent runs Hermes; spared, not measured |
| Claude 2.1.358 | `daemon run`, for `claude --bg` | no: Claude has Windows start it (WMI), so a background agent runs on |

## A `!` line

A line the app runs itself (spec 32, "Shell lines") has a job of its own, opened right after its shell has started (`src/app/agent-shell.js`,
#988). At most 0.5 ms passed between the two, with every core of the machine busy. A shell takes far longer to start anything.

| What happens | The line's programs |
|---|---|
| Stop on the line, or its session ends while it runs | all end, a program with a window and a shared server too (`endAll`) |
| The line ends by itself | they run on, also after the app has quit |
| The app crashes or is ended by force | all end. Before the line had a job, what an ended shell had left ran on |

A window does not stay here because a line counts as running until its output closes. A program that stayed could hold the output, and the
line would run on after Stop with nothing left to stop it.

## Two properties of the job that are easy to get wrong

- **It allows nobody to leave** (no `JOB_OBJECT_LIMIT_BREAKAWAY_OK`). Git Bash leaves a job that does, and then nothing is in it (measured).
- **It does not end its programs when its handle closes** (no `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`). A CLI that ends by itself leaves its
  programs, and so does the app when it exits.

**No pid of an earlier look is ever ended.** One call reads the members, and each is checked for being in the job right before it is ended, so a pid that
has changed hands in between is left alone.

**The app's own job.** Node puts every program it starts into one job, which does end them when the app exits. What those programs start leaves
it by itself, but with a session job in between it cannot. A window that Stop had left open closed with the app because of that (measured, in
Node and in Electron). `leave`, called at the end of `will-quit`, ends what else is in Node's job, as the exit would have, and takes the
ending away from it. The app is in that job itself and must be spared there.

## Limits

- **A Node program that has opened a window itself runs on with it**, also when it does more than that: a browser test that opens one window after
  the other, or a server that has started a browser as its own child. It ends when the user ends it, not when the window closes.
- **A program that insists on leaving its job does not start** in a session (`CREATE_BREAKAWAY_FROM_JOB`, error 5). Hermes' gateway asks for
  it, so Hermes run by another CLI's agent or in a `!` line may be affected. Not measured.
- **A windowed program that a CLI has started itself, without a shell between them, may close with it.** A CLI written in Node ends such a program
  through Node's own job.
- **A console program shown in Windows Terminal has no window of its own**: the window belongs to Windows Terminal. It ends.
- **A crash of the app** ends the programs of sessions on a pipe and of `!` lines, windows included, because `leave` does not run. Those of terminals run on.
- **Without the module nothing changes** compared to before; a `!` line then follows the process list (spec 32). It is built at `npm install` and needs the C++ compiler that `better-sqlite3`
  needs too; a build of the installer stops when it is missing (`docs/build-windows.md`).
- **macOS and Linux:** a session on a pipe has its process group signalled, as before. What a terminal's CLI leaves there was not measured.

## Tests

`test/agent-shell.test.js` runs `!` lines in cmd, PowerShell and Git Bash. `test/session-job.test.js` covers the order of things with a stand-in for the module, then the module with real processes. The second half
needs the built module and is skipped without it. `test/shared-helpers.test.js` holds the measured command lines of the shared servers.
