---
paths:
  - "src/main.js"
  - "src/preload.js"
  - "src/app/**"
  - "src/watch/**"
---

# Main process, ctx, IPC

## `src/main.js` is a composition root

a couple of thousand lines, down from 5011 — the split is done (#213), #227 moved nine more handlers out. What is
left: the requires, `DATA_DIR` (before anything requires db.js), the module wiring (count the `.init(`
calls rather than trusting a number written here — this one said "thirteen" through at least one
module being added), and the **small IPC handlers** that stayed on purpose (thin, no shared state;
moving them buys churn).
`GRANDFATHERED` in `test/main-no-new-ipc.test.js` is the list — count it there rather than here.

`src/app/`, one line per module. Details, warnings and measurements are in the module's header and its spec
(`docs/specs/`); read both before changing one.

- `agent-rpc.js` — a session driven over a runtime protocol on a pipe instead of a PTY; specs 30, 32, 49
- `agent-shell.js` — a `!` line run by the app for a runtime without a shell command; spec 32
- `approval-memory.js` — what the user already allowed for a runtime-driven session's approval questions; spec 30
- `backend-models.js` — a backend's model discovery, and its notes on a typed option value; spec 09
- `backend-resources.js` — a backend's own files: list, expand, read, write, create, delete; spec 24
- `browser-access.js` — the built-in browser's allow and block lists, and their one writer; spec 52
- `browser-page.js` — one page of the built-in browser over the DevTools protocol; spec 52
- `browser-view.js` — the built-in browser's pages, navigation guard and pane; spec 52
- `build-dirs.js` — directories a walk or watch never enters, and never touching an `.asar` (#483)
- `check-changes.js` — what applying a project check changed, and taking it back; spec 57
- `check-prompts.js` — what a project check's session is told; spec 57
- `check-run.js` — one run of the project check: the judging session and its findings; spec 57
- `child-runner.js` — the machinery a session uses to start and follow another; specs 39, 41, 51
- `clipboard-insert.js` — what the system clipboard hands a `{clipboard}` insert; spec 12
- `consent.js` — allow once, always or deny for an agent's action; specs 52, 53
- `context-report.js` — the context window a CLI reports in its hooks; spec 28
- `convention-dirs.js` — **the** answer to where a project keeps its handoffs and plans (CLAUDE.md reflex 12); specs 20, 25
- `db-upkeep.js` — when the database is compacted, and how much of it (#430)
- `detach.js` — detached session windows, and which window renders which session; spec 17
- `dev-reload.js` — a dev run follows an edit under `src/`, after its sessions at work (#665, #975)
- `dialog-dirs.js` — where a native file dialog opens (#843)
- `discovery-reader.js` — the project-scoped reader behind the session-discovery tools; specs 35, 51
- `docs-folders.js` — which ignored folders of a project the documentation tools may read; spec 59
- `docs-reader.js` — the reader behind the documentation tools, and the project page's status line; spec 59
- `documents.js` — opening a document an agent read, only a path its backend reported; spec 33
- `external-links.js` — a link in any app window opens in the browser; every new window calls `keepLinksOutside`
- `external-mcp-check.js` — the static check of a project's external MCP server entries; spec 36
- `external-mcp.js` — the per-project `externalMcpServers` list: validator and reader; spec 36
- `file-access.js` — whether a file can be written; anything unknown counts as writable (#281)
- `file-restore.js` — a session's files back to before a prompt, and the undo; spec 55
- `file-watch.js` — keeping an open document live while something else rewrites it (#452)
- `flow-app-events.js` — the browser's and the SSH hosts' questions as steps of a flow; spec 46
- `flow-export.js` — the Flow tab's export: formats, save dialog, write; spec 46
- `flow-mermaid.js` — the Mermaid form of the Flow export; spec 46
- `flow-pages.js` — the Flow export cut into A4 pages, pure; spec 46
- `flow-pdf.js` — prints those pages to PDF in a hidden window; spec 46
- `flow-svg.js` — the SVG form of the Flow export; spec 46
- `forge-issues-follow.js` — the timer that keeps an open, visible issues list fresh; spec 42
- `forge-issues.js` — a project's GitHub or GitLab issues, read-only through their CLIs; spec 42
- `format-validate.js` — whether a text still parses, chosen by file extension; spec 24
- `handoffs.js` — where a handoff packet lives: read, write, format, delete; spec 25
- `hooks.js` — the Claude Code hook server and its token check; spec 05
- `idle-maintenance.js` — the schedule that keeps a pipe-driven session's cache warm or compacts it; spec 45
- `index-sweep.js` — when the index-repair sweep of a `get-projects` runs; spec 11
- `instruction-files.js` — the instruction, memory and settings files of one scope, and work files; spec 44
- `lifecycle.js` — boot, the single-instance lock and the ordered teardown
- `line-diff.js` — two texts as a unified diff, without version control; spec 57
- `live-owners.js` — whether something OUTSIDE Switchboard runs a session (#172; `.claude/rules/backends.md`)
- `live-sessions.js` — what main knows about a running session the index has never seen (#461)
- `mcp-inject.js` — the per-spawn MCP injection; specs 34, 36
- `mcp-packages.js` — installing, updating and removing an MCP server in a terminal tab, what uv, pipx and npm hold and who uses it; spec 38
- `mcp-prune.js` — the per-spawn MCP prune; spec 36
- `mcp-registry.js` — the list of MCP servers from GitHub's registry, the official one as a search's fallback; spec 38
- `mcp-reload.js` — which running sessions owe a live MCP reload, and when; spec 50
- `network-path.js` — whether the app may touch a network path, answered before any stat (#780)
- `notifications.js` — native notifications, the badge and the tray; spec 01
- `path-completion.js` — what an `@` in a session's text input completes to (#643)
- `path-containment.js` — whether a path is inside another, on real paths (CLAUDE.md reflex 13)
- `path-resolve.js` — where a command lives on PATH, without blocking the main process; spec 36
- `plans-memory.js` — the Plans tab, the plan convention and the work-file walk; spec 20
- `plugins-inventory.js` — the installed plugins and reported apps the Plugins manager lists; spec 40
- `presence.js` — whether the user is at the machine, one global fact (#386, #673)
- `process-usage.js` — the CPU and memory of a session's process tree; spec 43
- `project-access.js` — what a session may reach in ANOTHER project, and the grants; spec 51
- `project-check.js` — what a project's agent setup costs and where it breaks, measured; spec 57
- `quit-guard.js` — what to ask before the window closes, and the wording
- `readable-error.js` — what a thrown filesystem error may say to a user (#444)
- `renderer-stalls.js` — a window's own thread held for long, written to the log; spec 11
- `resource-inventory.js` — the agents, commands and rules the Plugins manager lists; spec 44
- `resource-sources.js` — which of another backend's resources a session takes over; spec 31
- `review-runner.js` — the read-only review policy over `child-runner.js`; spec 39
- `safe-write.js` — how this app overwrites a file a CLI also owns (CLAUDE.md reflex 11)
- `search-fill.js` — whether the sessions' index by turn is filled, checked per launch; spec 54
- `search-place.js` — from a search hit to its place in the transcript; spec 54
- `search-repair.js` — when the search index is checked, repaired and rebuilt; spec 54
- `session-changes-model.js` — the pure model behind the Changes group and Details; spec 47
- `session-changes.js` — what a session changed since the last review; spec 47
- `session-context.js` — a session's context figures for its own agent, and its scheduled compaction; spec 56
- `session-flow.js` — the Flow tab's read, one short-lived worker per request; spec 46
- `session-notice.js` — the app's own message to a running session; spec 34
- `session-shutdown.js` — stopping every CLI process and CHECKING that it stopped (#424)
- `session-view.js` — taking back the view stored for a session (#670)
- `settings-transfer.js` — export and import of the global settings and the project list; spec 10
- `settings.js` — the settings blob, its scrub, the cascade; spec 26
- `shell-line-tree.js` — what a `!` line has started and what its shell left behind, Windows; spec 32
- `skill-delivery.js` — what one skill is to one target backend; spec 40
- `skills.js` — what a session can be asked to run, and the skill editor's doors; specs 21, 40
- `spell-check.js` — the spell check of a text field and its menu; spec 32
- `spell-suggest-windows.js` — corrections from the Windows spell checker; spec 32
- `ssh-exec.js` — runs the installed `ssh`, `scp` and `ssh-add`; spec 53
- `ssh-hosts.js` — the SSH hosts agents may use, the grants and their one writer; spec 53
- `ssh-service.js` — SSH for a session's agent: questions, jobs, the settings pages' doors; spec 53
- `stats-export.js` — the Stats page's export to CSV or JSON; spec 48
- `stats.js` — the Stats page's answer: filter, range, folds, payload; spec 48
- `storage-flush.js` — commits the renderer's localStorage after a re-key (#669)
- `store-record-notice.js` — which live sessions their backend has no record of; spec 09
- `task-actions.js` — what the user can do with a task's row; spec 41
- `task-runner.js` — the writing-task policy over `child-runner.js`; spec 41
- `task-worktree.js` — the checkouts the app creates for a writing task; spec 41
- `timeline.js` — what happened to a session; the one writer of that record (#396)
- `turn-hold.js` — holds an "agent finished" that is about to be wrong (#495)
- `usage-windows.js` — the usage windows of the Stats page and their projection; spec 48
- `variables.js` — saved variables and the materialization of their secrets; spec 12
- `vcs-ignore.js` — whether a directory will be committed, asked before suggesting one; spec 25
- `vcs.js` — the VCS poller and its changes and diff windows; spec 15
- `vscode-tasks.js` — a project's VS Code tasks, read-only, for the launch popover (#616)
- `windows.js` — the main and settings windows, the close guard, zoom (#34)
- `terminal/` — `spawn.js` (open-terminal, `resume-launch-preview`), `io.js` (input, resize, redraw, flow control), `session-identity.js` (whose exit a late exit is, #854), `stop-session.js`, `images.js`, and the PTY's pure logic: list the folder.

**A plain terminal WRAPS nothing, and says what it is instead (#588).** It used to install a `claude`
shim 300 ms after the spawn — a shell function, a PowerShell function or a doskey macro — that printed
"use the + button" and refused. The text was never the problem; the wrapper was. `export -f` carried it
into every child process, so a script that shelled out to the CLI got the refusal; a custom launcher's
command is typed into that same shell at 600 ms and was refused by the app that typed it; `ENV` and
`BASH_ENV` were set to the wrapper TEXT while both name a file to source, so they defined nothing and
leaked two junk values into every child; and it had to be spelled per shell syntax, where "bash-like"
meant anything that was not pwsh or cmd — fish and nushell were handed bash. It also named a backend
binary in `src/app/**`, which is reflex 5.

What replaced it is one dim line in the session's own buffer, through the same path as the startup hint
and the resume notice, naming no backend. Two things about it are not obvious and are measured, not
chosen: it **waits for the shell to stop drawing** (a Git Bash login shell under ConPTY sends its
mode-set at 267 ms and its `ESC[2J` at 268 ms, so a notice written at open and a notice written on the
first byte were both wiped one millisecond later), and a **launcher terminal does not get it** — that
terminal was opened to run one command the user saved, and telling them it is unmonitored answers a
question they did not ask. A shell that prints nothing never shows it either; the silence notice covers
that case and says something more useful.
**The directory is the truth** — this enumeration has now silently missed modules twice, most recently
five at once including `convention-dirs.js`, which CLAUDE.md reflex 12 sends you here to find. It is
kept complete rather than cut down to the pointer, because the alternative was tried and the pointer is
what people skip: a reader who does not already know a module exists has no reason to list a directory.
So the price of the list is that **whoever adds a module to `src/app/` adds its line here** (one line,
details go into the module header) — and until
that has a guard, list `src/app/` yourself before assuming an area has no home yet.

## The post-reconcile upkeep is THREE steps, and the third decides whether anyone is told (#594)

`afterReconcile` in `src/main.js` is what the index worker calls after it applies a sweep, and it is the
one place main's own bookkeeping hangs off. It runs `syncRegistry`, `applyAutoHide` and — since #594 —
`sessionCache.refreshWorktreeDirs()`, which re-collects the worktrees the visible projects hold on disk.

**Its answer joins the push condition, and that is the part to keep.** The sweep notifies the renderer
only when the INDEX moved, and a new worktree checkout moves no index at all: it is a directory somebody
created, not a session anybody wrote. So the row was in the payload, correct, and never rendered until
something unrelated happened to change a row. `if (changed || worktreeDirsMoved)` is what fixes that, and
the collector reports whether its ANSWER moved rather than whether it ran — pushing on "a pass ran" would
rebuild the sidebar on every quiet pass instead.

What keeps this affordable is not this file: the collector carries a floor of its own (`src/index/worktree-dirs.js`,
`.claude/rules/db.md`), so how often `afterReconcile` fires decides nothing about the filesystem cost. A
fourth step added here inherits the same obligation — say whether it changed anything, or the push
condition silently stops covering it.

## Quitting WAITS, and both kill sites go through one module (#424)

`pty.kill()` is asynchronous. Firing it at every session and letting the process exit is not a teardown,
it is a hope — a CLI that had not wound down by then was orphaned in the background, with no window left
to reach it from. A single kill works; what was missing was the second half.

`app/session-shutdown.js` REMEMBERS every pid it asked to stop, waits for them, and tree-kills whatever
is still alive at the deadline. The remembering is load-bearing: the main window's `closed` handler
empties `activeSessions` immediately, so by the time `before-quit` runs there is no session list left to
check — but there is still a list of pids.

Three things in `lifecycle.js` that look like paranoia and are not, each a failure someone can trigger
from the keyboard:

- **`before-quit` cancels its own first pass** (`event.preventDefault()`), waits, then quits again.
  Without the `sessionsConfirmedStopped` flag the second ask cancels itself and the app never closes.
- **A repeat while that wait is in flight is HELD, not re-run** (`teardownStarted`). Running the body
  twice re-kills from an emptied list, starts a second wait on the same pids, and can let a late
  `flushSessionBackends` write after `will-quit` closed the DB — the #90 class of bug.
- **A system logoff is not held** (`session-end` → `systemShuttingDown`). Windows is not waiting for us;
  holding the quit there only risks being force-killed mid-wait, which re-creates the orphan.

**What the teardown CANNOT reach is deliberately NOT in the close dialog.** A CLI that put itself under a
daemon of its own is not one of our PTY children — `taskkill /T` walks the tree from `session.pty.pid` and a
detached daemon is not in it, so it survives a clean quit and keeps holding its session (measured: still
running the next day, which produced a resume conflict on the next launch). #608 once listed those
sessions in the dialog as a second "keeps running" group; the owner had it taken out again, because the
user can do nothing about them from there and a row nobody can act on is noise in a question about what
they are about to lose. The conflict is answered at the other end — the conflict dialog names the
process and offers to stop it. Do not put the group back.

`stopForeignPid` beside the rest is the one thing here that kills a process the app did not start
(#607) — same primitive, deliberately different bookkeeping: it never enters `pendingPids`, because a
foreign pid in the set the quit waits on would hold the teardown open for a process the app has no claim
to. `.claude/rules/backends.md` has which process it may be, and why it is the leaf and not the daemon.

And a hard deadline inside `awaitAllStopped`, because everything it waits on belongs to someone else: a
`taskkill` that never calls back would otherwise leave the promise pending forever. **An app that will
not close is worse than the leak this fixes** — so the answer is guaranteed to arrive, and whatever
survived is reported rather than swallowed.

**Every step of the teardown logs that it ran, including the ones that worked (#397).** The one observed
hang ended on `[detach] the app is going` — the same line a *successful* quit ended on, so the log could
not tell a finished teardown from a stuck one. `lifecycle.js`'s `step()` writes the breadcrumbs and the
last of them comes **after** `closeDb()`: a log that stops before it names the step that hung, and one
that reaches it says the handle belongs to something this file never opened. Keep that ordering, and do
not make the good path silent again to save lines — quitting happens once.

**A restart is a quit too: `app.relaunch()` then `app.quit()`, never `app.exit()` (#665).** `exit` emits
neither `before-quit` nor `will-quit`, so none of the above runs. `electron-reloader` restarted a dev run
that way, and with a terminal open the old main process never finished exiting — window gone, debug port
closed, threads alive — while Electron's relauncher waited for it to die before starting the new one.
Nothing came back until the old process was killed by hand. `app/dev-reload.js` replaced it and restarts
through the quit; any other restart this app grows goes the same way.

**And the other half of quitting: a write that lands AFTER `closeDb()` (#76).** The teardown above is
about processes; this is about continuations. `will-quit` runs synchronously, closes the database, and
anything still holding a `.then`, a `setImmediate` or a queued worker reply will run afterwards against
a connection that is gone. It has been hit twice in one afternoon at two different seams, both new that
day: the streamed cold-scan apply outlived the worker it belonged to (#567), and a full scan chained
behind a gated one spawned a fresh Worker as a microtask after the database had closed (#589). Both were
closed the same way — a flag the cancel path sets SYNCHRONOUSLY, checked by the continuation before it
does anything. A third seam was a timer: the VCS heartbeat in `src/app/vcs.js` had a `stop()` nothing called,
so a tick read the settings after `closeDb()` (#797). `before-quit` stops it now, and the same `stop()` sets the
flag that a `git status` still in flight finds when it returns.

So when you add an async seam anywhere near the index, the scan or a PTY: ask what happens if `will-quit`
runs between the two halves. "It cannot, because the worker is terminated first" is exactly the answer
that was wrong both times — a MessagePort delivers what was posted before `.terminate()`, and a microtask
queued before the cancel runs after it.

## Never `fs.writeFileSync` a file a CLI reads (#441)

`src/app/safe-write.js` is the one way. Three properties, and the reason each exists is a failure that
had already happened somewhere:

- **A baseline compare**, so a stale editor cannot overwrite what an agent wrote while it was open. It is
  CONTENT, not an mtime — `viewer-panel.js` argued that first and the argument holds: an mtime has a
  resolution and a clock behind it. Check-then-write, not a lock, and the module says so.
- **A temp file and a rename**, so a CLI reading its config mid-save never gets half of one. With a short
  retry, because Windows fails a rename-over-target while anything holds a handle — and never a fallback
  to a truncating write, which is the thing atomicity is for.
- **The file's own line endings and BOM**, because CodeMirror hands back LF with neither, and the first
  save would otherwise rewrite every line of a CRLF file.

`format-validate.js` decides whether the text still parses, by EXTENSION rather than by backend. Syntax
only, never schema: the CLIs change their own schemas whenever they like. It parses on this process, so
each parser has a ceiling (`CHECK_CEILING`, #610): above it the save goes ahead UNCHECKED with `tooLarge`,
never refused, and `writeTextFile` hands back its validator's `verdict` so a caller reports the check
without parsing the text a second time.

Every writer goes through it — `saveInstruction`, `savePlan`, `saveHandoff` (#468), `save-file-for-panel`, the
resource writer in `backend-resources.js`, the attention hook's settings writes, `planConventionApply`, and
the three backend config writers (`claude/config.js`, `codex/trust.js`, `pi/trust.js`).
Grep for `writeTextFile` rather than trusting this list. A new writer that does not use it is a second set
of guarantees for the same files — and the two that landed last were both a settings blob written by a
feature whose subject was something else, which is where this rule gets forgotten.

**Two exemptions are recorded, and CLAUDE.md reflex 11 has both.** The per-spawn files the app generates for
one launch (the live bindings, Pi's prompt templates and resources extension, pi-native's runtime extension)
are a class of their own: nobody else writes them, so there is nothing for a baseline to protect. The
other is one writer, and its header says why: `src/backends/rewrite-cwd.js` (#557). Every
file above is a small settings blob a human edits in a dialog, and `writeTextFile`'s two answers fit that
shape — refuse a racing write and hand the conflict back, and re-apply the file's majority EOL to the whole
document. Neither fits a session's transcript. Refusing is not an answer when the other party appends a
line per assistant turn and the file can go stale again on every attempt, so that write is **append-aware**
instead: only the bytes present at read time are rewritten, and everything appended past that offset is
copied over as bytes. And the EOL is kept **per line**, because normalising an append-only log written by
several versions of a CLI rewrites every line nobody touched. What it does NOT re-implement is the rename:
`renameWithRetry` is exported from `safe-write.js` under its own name for it, so the Windows
EPERM/EBUSY retry has one implementation rather than two that drift.

## A probe here closes its OWN stdin (#541)

Running a CLI just to read what it prints — shell discovery's `wsl.exe --list --quiet` — must end the
child's stdin. A probe never writes to the child, so the pipe Node hands it by default is only a way to
hang: a CLI that reads standard input before answering waits for an EOF that never comes, and the probe
burns its whole timeout instead of failing. **`execFile` silently IGNORES a `stdio` option** (Node hands
`spawn` an allow-list of options and `stdio` is not on it), so the pipe is ended by hand and the call is
**wrapped** — `closeProbeStdin(execFile(...))`, never a separate call on the next line, because only the
wrapper form is greppable. `spawnSync`/`execFileSync` honour a `stdio` option and take one instead.

**`src/backends/cli-probe.js` holds the same fix and does NOT move.** Its header says its scope is
`src/backends/**`, and importing it from here would be an `src/app/` module reaching into a backend
folder — the direction `.claude/rules/backends.md` forbids. So the app side keeps its own few lines
(`closeProbeStdin` in `src/app/terminal/shell-profiles.js`, which names the sibling in its comment), and
the duplication is the deliberate price of the import direction; spec 9's decision 11 is the record.
`test/shell-profiles-probe.test.js` sweeps `src/app/terminal/**` for both call shapes the way
`test/cli-probe.test.js` sweeps the backends. `pty.spawn` is exempt: a terminal with no standard input is
not a terminal.

Not swept, and deliberately: `src/app/vcs.js` and `src/main.js` run `git` with the same open pipe. `git
status`, `diff` and `worktree remove` do not read standard input, and nobody has watched one hang — a
sweep on suspicion would have touched half the file for nothing.

## A FRESH spawn does not arm the redraw nudge (#560)

`src/app/terminal/io.js` follows a resize with a `cols+1` / `cols` wiggle when the session carries
`firstResize: true`. `src/app/terminal/spawn.js` sets that flag on the **reattach** path and NOT on a
fresh spawn, and the asymmetry is the point rather than an oversight somebody forgot to tidy.

The nudge exists to make a TUI that has been drawing all along repaint into a terminal that was just
re-mounted. A CLI that started three milliseconds ago has drawn nothing to repaint. What the nudge does
there is hand it two more geometry changes inside its first 150 ms — the PTY spawns at 120x30,
`syncPtySize` pushes the real size, then the wiggle adds two more. Three geometry changes while the CLI
is drawing its first frame.

That is not free, because **Claude Code counts a fullscreen session as started only once it has drawn a
frame and survived** — and after two failed starts it moves that machine to its classic renderer,
silently, until the CLI is updated or the user runs `/tui fullscreen`. `.claude/rules/renderer.md` has
the consequence from the other end: the conversation leaves the alternate screen, and PageUp/PageDown
change meaning under the user (#558). This app was one of the things causing those failed starts.

`test/spawn-first-resize.test.js` pins it, as a SOURCE check — `node-pty` is required at module load, so
there is no seam a test can reach a fresh spawn through. It exists for the regression that will actually
happen: someone restores the symmetry between the two branches because it looks like a bug.

The other half of #560 — four CLIs plus a cold scan starving the first frame, measured at 10-13 s to the
alternate screen — was **#567**, closed since. Do not re-derive it here; `docs/specs/11-performance.md`
and the issue's closing comments carry the measurements, including that the 18.5 s figure was a first-ever
launch and a gated second launch costs a fraction of it (#589). The half that landed: the cold scan's database apply used to take the main
thread in one 0.8-2.2 s bite. The worker now streams a folder at a time and main writes it in steps, one per
event-loop turn, a large folder over several (`src/index/steps.js`, #951). What that block did not account for turned out to be first-launch cost; the folder
gate of #589 is what an ordinary launch pays instead. **The apply yields now, so a
`get-projects` taken mid-scan can see some folders, or part of one, rebuilt and others not** — a torn read, self-corrected
by the final `projects-changed`, and the deliberate price of not blocking main.

## The alternate-screen flag CARRIES a tail, and the reattach fails toward not injecting (#561)

`spawn.js` decides which screen buffer a CLI is on by searching the raw PTY chunks. ConPTY cuts its
reads wherever it likes, so an eight-byte sequence split across two of them matched neither half and the
transition was never seen — the flag then kept whatever it last said for the life of the session.
`scanAltScreen` therefore takes the previous chunk's tail (`session._altScreenCarry`, one byte less than
the longest sequence) and scans `carry + chunk`. Two properties are load-bearing and easy to undo: the
LAST match in the scan wins (the predecessor applied "on" then "off" unconditionally), and a match whose
final byte lies inside the carry is skipped, because it was already answered when that chunk arrived.

**It is still a substring search, not a parser.** A private-mode set spelled some other way, or bytes
arriving in an order this search does not expect, stays invisible. xterm runs the only real parser, and
#561's second option — have the renderer report the buffer type it has — is what would use it.

**The reattach injection stays, and it is now second-guessed.** It exists for the transition that has
scrolled out of the replay buffer, which trims from the front; where the buffer still carries a
transition, `altScreenFromReplay` reads it and a replay that ends in the NORMAL buffer suppresses the
injection. Forcing the alternate screen on a session that has left it is the worse failure of the two.
**And the scrolled-out case is MEASURED, so the line stays on evidence rather than on caution.** A live
Claude session on the alternate screen, reattached repeatedly while its output grew, replay captured each
time: the enter sequence sat at byte 1862 through 5 296 bytes, 77 671, 149 715 and 221 759 — then at
261 984, against a `MAX_BUFFER_SIZE` of 262 144, it was gone. The offset never moved until it vanished,
which is the front-trim doing exactly what `output-buffer.js` describes. Past that point the injection is
the only thing putting xterm where the CLI is. The first reading of this said the injection was
redundant, and it was taken on a 12 KB replay — a sample far too young to say anything about a 256 KB
buffer.

## What routes per session, and what stays in main (#2, #393, #395)

A session can live in a window of its own. `app/detach.js` owns the map and answers
`windowForSession(id)`. What follows the session:

| Routed to the window that renders the session | Why |
|---|---|
| `terminal-data` | the bytes belong to the terminal showing them |
| `mcp-open-diff` / `mcp-open-file` / `mcp-diff-expired` (to the window that shows it, #912) / `mcp-close-tab` / `mcp-close-all-diffs` (#393) | a review opens where the user is looking and is answered in the terminal underneath it |
| `timeline-signal` (#395) | that window's own timeline and status — **record-only by contract** |
| `agent-event` (#568) | a runtime-driven session's ops are its conversation — the same bytes-belong-to-the-view reason as `terminal-data` |

Everything else — `cli-busy-state`, `terminal-notification`, `attention-signal`, `session-forked`,
`process-exited` for the sidebar's copy, `agent-background` (#691, the sidebar's count of a session's
background tasks) — goes to the **main window**, because that is where the
sidebar, the attention inbox and the badges live. Route those too and the badges stop appearing for
exactly the session the user pushed onto the other monitor.

**The one-inbox rule has three layers, and only two are structural.** `timeline-signal`'s handler
(`recordAttentionSignal`) has no path to the attention sets, the chime or the notification, so what
arrives there *cannot* raise — that holds whoever calls it. `raisesAttention` (#390) gates the four
OS-facing surfaces on top. What is **convention** is the third: that the raising channels above are
addressed to `getMainWindow()` at their producers. Nothing enforces it. Parameterising one of those
sends is a change to this rule, not a refactor.

**Routing a review costs an obligation (#393).** A diff can now live in a window whose ordinary
lifecycle ends while the CLI's `tools/call` is still open, so each pending diff records the window its
view was **sent** to — deliberately not "the window that renders the session", because the view does not
follow a session that moves. `detach.js`'s `closed` handler calls `rejectPendingDiffsForWindow` **first**,
before the session handover the CLI would otherwise wait through; `did-start-navigation` does the same
for a reload; and `hasPendingDiffsForWindow` stops the auto-close from taking a window down under an
open review (grid mode reports no views, so nothing else would notice one).

The corollary bites in the renderer: **nothing may mount a session that is detached**, and there are
more mount paths than `openSession` (`attachRunningSession`, the grid's auto-open). Two xterms on one
PTY echo every keystroke twice and fight over the size — the failure is loud but its cause is not.

**A window owns a SET of sessions (#316).** The map is keyed by session, so several keys may point at
one window, and `move-session-to-window` moves one in any direction — main → detached, detached → main,
detached → detached. Four things follow, and `docs/specs/17-detached-windows.md` §2b is the long form:

- The order inside that handler is load-bearing: **release, re-register, adopt.** The giving window is
  told to let go first, or two renderers hold one PTY for an IPC round trip; the re-registration sits
  in the middle because `windowForSession` decides where the replay the target is about to ask for goes.
- `session-detached` / `session-reattached` are addressed to a **specific window**, not always main.
- `session-reattached` carries a `running` flag from `activeSessions`. The renderer must not answer
  that question itself — its `activePtyIds` is a poll that backs off to 30 s in an idle window, and
  adopting a dead session resumes its CLI.
- …and a `busy` flag beside it (#395). A session that is busy and *stays* busy sends no new edge, so a
  window taking one mid-turn would draw a visibly working session as idle until the turn happened to
  end. The renderer applies it through `setActivity`, never the record half: that file runs in the main
  window too, and the carried flag comes from the title-spinner latch the ready-guard exists to
  disbelieve (#252).
- **`reattach-session` no longer exists.** It was `move-session-to-window(id, 'main')` with a window
  destroy hard-coded, which is wrong for a window holding more than one session.
- **A move does NOT require a live process, and do not put that guard back (#332).** It was there, it
  predated #319, and by the time it was removed it stranded a dormant session in a window it shared —
  the only exit was closing the window, which handed back the live sessions too. The rule it protected
  ("a window change never resumes a CLI") belongs where the mount happens: the renderer gates on it in
  three places from the `running` flag above. Which window can *show* a dormant session is a renderer
  question too — `docs/specs/17-detached-windows.md` §2b has the three answers.

## Where an IPC handler goes

**No NEW handler in `main.js`** — the invariant is "no new ones", not "none".
`test/main-no-new-ipc.test.js` (#222) fails on one and names the module to use instead.

The list of homes is `WHERE_IT_GOES` in `test/main-no-new-ipc.test.js`, and only there; read it before adding a
handler. A new area is a new `src/app/<area>.js` plus one line in that list.

A module exports `init(ctx)` + `registerIpc(ipc)`; `main.js` requires it and calls both;
`src/preload.js` gets the `window.api.*` binding.

`src/watch/*` is deliberately absent from that list: those modules own watching, not IPC. A
watch-related handler goes in an `src/app/` module that calls into them.

The small decision modules beside `src/app/terminal/spawn.js` own no handler either:

- `afk-timeout.js` — what the `afkTimeoutSec` option sends to the CLI (`docs/settings-reference.md`).
- `conpty.js` — the Windows build number reported to xterm for the chosen `conptyBackend` (`docs/settings-reference.md`).
- `live-record-notice.js` — when to say that a backend has no record of a live session (spec 09).
- `missing-cwd.js` — a resume whose folder is gone (#862, spec 30).
- `osc-busy.js` — what an OSC 9;4 progress level does to the busy flag (#120).
- `program-status.js` — a CLI's own OSC 7501 reports as busy, idle, waiting and interrupted, for a backend that declares `programStatus`; the end of a turn waits 400 ms there (#936, spec 05).
- `resume-options.js` — the launch options a resume carries (#754, spec 09).

If a handler really belongs in `main.js`, add its name to the allow-list in that test **with the
reason**. Being a deliberate act is the entire point.

## The ctx object — three rules, each paid for

How every `src/app/*` and `src/watch/*` module gets what main.js owns.

- **A `const` goes straight through; a `let` ONLY as a getter.** `activeSessions`, `liveStoreRef`
  and the other Maps are passed by reference — same object, every writer sees every write.
  `mainWindow`, `appQuitting`, `closeConfirmed` are reassigned, so they arrive as `getMainWindow()`
  / `getAppQuitting()`. A captured `mainWindow` addresses a window that no longer exists after a
  reopen: the UI stops updating, with no error anywhere. A captured `appQuitting` lets a late flush
  hit a closed DB (#90).
- **Never top-level-`require('../db/db')`** — db.js resolves `DATA_DIR` at module load, before
  main.js sets it, and a dev build then silently writes to the installed app's database.
  `test/main-modules-no-db.test.js` enforces both halves.
- **Electron arrives through ctx too** (`dialog`, `safeStorage`, `app`, even `ipcMain` via
  `registerIpc(ipc)`) — not for purity, but because it is what makes the module loadable in
  `node --test`. That is the whole reason #213 was worth doing: the hook server's token check (#77),
  the secret resolver, the settings write path and the cascade (#149) had NO tests while they sat in
  Electron-bound main.js. Their guards could only grep
  main.js's source — and a grep cannot tell you the line does anything.
- **Where a `let` lives is decided by counting readers, not taste.** Still read in main.js → it
  stays there and the module takes a getter. Read nowhere else → it moves into the module.

## A caught error's own text never crosses IPC (#444, #457)

`catch (err) { return { ok: false, error: err.message } }` is one shape of it; `'failed: ' + err.message`
is the other, and the second hid longer because it has no field name in front of it to grep for. That
message names the file it failed on — always somewhere under the user's home — and the renderer puts it in
a dialog, or straight into the status bar. It also says nothing anyone can act on. **How many sites there
were is deliberately not written here**: `test/no-raw-fs-errors.test.js` walks `src/`, and it is the only
answer that stays true.

- **Translate through `src/app/readable-error.js`.** It maps the errno to a sentence and **drops** the
  rest of the message. Not trims, not scrubs: an unrecognised code means there is no way to tell what
  the message carries, so none of it is passed on.
- **The detail is moved, not lost** — pass the module's `log` and the raw text lands there. A failure
  the user cannot explain from the screen and nobody can look up afterwards is the worse trade.
- **A reason you WROTE is not an error.** `'path outside a plans directory'` is already for a reader
  and stays as it is. Only thrown things go through the translator.
- **`src/backends/**` words its own refusals** rather than importing the helper — a backend reaching
  into `src/app/` is the wrong direction. `err.code` in a sentence of the backend's own is enough.
  The one exception is `src/app/safe-write.js`, which CLAUDE.md rule 11 makes mandatory for any file a
  CLI also reads, so `src/backends/claude/config.js` imports it on purpose (#533). That rule is the
  stronger claim: a second copy of the baseline compare is worse than the import.
- **A handler that does NOT catch is the worst case, not the safe one.** Electron serialises a thrown
  Error across `invoke`, so the renderer's own `catch (err)` receives `err.message` verbatim. `main.js`
  installs `guardIpcHandlers` before it requires a single module, which covers every handler and every
  one added later — do not undo that by catching inside a handler and returning the raw text instead.
- **What the renderer receives is not what you threw.** Electron's main half sends `err.toString()` and
  its renderer half re-wraps that, so a toast reads
  `Error invoking remote method '<channel>': Error: <your sentence>`. The prefix carries the channel and
  nothing else — no path, no argument — so it does not undo any of this. It is why nothing may compare an
  error message for equality: assert on a substring, or you are asserting Electron's formatting.
- `test/no-raw-fs-errors.test.js` walks `src/` and fails on all three shapes: the field, the
  concatenation, and a field split across lines. An exemption needs a reason, and one that stops matching
  is reported as stale. Its first version had one pattern, and an adversarial review walked past it
  twice — one of those misses was live, painting a scandir error into the status bar.

## Preload is the only IPC surface

`src/preload.js`: the renderer talks to main exclusively through `window.api.*` defined here
(`ipcRenderer.invoke` for request/response, `.send`/`.on` for streams). Add a binding here when you
add an IPC handler.

## Watching

- `src/watch/projects.js` — fs.watch on Claude's store (folders + per-file refreshes).
- `src/watch/stores.js` — every OTHER backend's store. Scan-generalization is not
  watch-generalization, so this works on `watchTargets()`, not on discovery's per-session handles.
  **The sibling match accepts `-wal` and NOT `-shm`, and that is load-bearing (#521).** A `-shm` is a WAL
  database's shared-memory index, and its mtime moves when the database is merely OPENED — including by
  the reconcile this watcher's own flush posted. agy keeps one database per conversation, so matching
  `-shm` made the app answer its own reads: reconcile opens them, the open touches every `-shm`, the
  watcher calls that a change, and 612 ms later it reconciles again. It cost 5-8 % of a core permanently,
  with no agy process running at all — the main process was the only thing on the machine that never
  reached idle. A commit lands in `-wal`, which is the signal the sibling match exists for; `-shm` says
  "somebody looked".
  **A flush says which store it reconciles, at `debug`** — that one line named agy in a minute, after the
  three obvious suspects (the renderer, transcript writes, the VCS poller) had each been excluded by
  measurement. And a flush with nothing pending posts NOTHING: an empty scope is the unscoped request, a
  full sweep of every backend, so the flush with the least to do would otherwise cost the most.
- `src/watch/adopt.js` — identity adoption + busy/idle for the backends that name their own
  sessions. It owns `liveStoreRef`/`liveBusy` and **exports the Maps themselves**: main's PTY-exit
  handler drops a dead session's claim from them, so a copy would leave the claim standing forever
  and a relaunch would inherit a dead ref.
- `src/watch/record-claim.js` — which live session may claim a store record when several could (#527, spec 09).
- `src/watch/trigger-watcher.js` — file-based input injection for harness scripts. Its directory follows
  the DATA directory, not the home directory (#587): a trigger is an instruction to type into a session,
  so it belongs to the instance that owns those sessions. Composed from `os.homedir()` it made the
  installed app, a `npm start` run and an isolated demo run share one inbox, and whichever noticed a file
  first consumed it — the same failure class as the CLI-home paths above, one directory over. Resolved
  per call, because `main.js` sets `SWITCHBOARD_DATA_DIR` after this module can be required.

## Never compose a CLI-home path from `os.homedir()`

Where Switchboard **looks** is `SWITCHBOARD_STORE_<BACKEND>`. Where the CLI **writes** is a second
thing (#241): each backend declares its home variable through the `cliHomeEnv()` descriptor hook
(Claude `CLAUDE_CONFIG_DIR`, Codex `CODEX_HOME`, Hermes `HERMES_HOME`, Pi
`PI_CODING_AGENT_SESSION_DIR` and `PI_CODING_AGENT_DIR`; agy has none and declines). `app/terminal/spawn.js` merges the answer
into the session's env — below the user's and a template's, so an explicit variable of theirs still
wins, and a non-isolated launch carries nothing.

A path under Claude's home composed from `os.homedir()` is the bug this keeps re-creating: four of
them (the MCP IDE bridge's lock files, the attention hook's `settings.json`, the Projects admin's
`.claude.json` reader/**writer**, and the scheduler that #246 has since removed entirely) kept using
the real home from an instance that promises it touches nothing real.
**Resolve it from `SWITCHBOARD_STORE_CLAUDE`, per call** (these modules are required long before a
path is read). `test/store-isolation.test.js` is the guard; `backend-path-neutrality` does NOT cover
this — it sees that a file knows Claude's layout, not whether it resolves that layout against the
isolated home.

**It happened a fifth and sixth time, and the guard's SHAPE is why** (#424-era audit). The resource
readers added for Codex and Pi read the user's real `~/.codex` and `~/.agents/skills` from an isolated
instance — and `openResource` hands what it lists to `shell.openPath()`. The guard was a hand-written
list of six files, so a file added later was simply never opened by it, and it reported success about
code it had not seen. It **derives** its targets now: every file under `src/` that composes a CLI home
must consult that backend's override, and one that legitimately may not needs an entry with the reason.

Two things that audit is worth carrying:

- **Ask the enclosing BLOCK, not the file.** The old codex descriptor mentioned
  `SWITCHBOARD_STORE_CODEX` in its sessions-root helper while the home helper right above it ignored
  it. A file-level check called that compliant.
- **A module's DEFAULT counts too.** Claude's root is injected by main.js and was correct in the app —
  but the module's own default was the real home, so anything reading before that injection got the
  real one and looked isolated. That is what made the first pass of the audit itself misreport.

## The attention hook stays quiet for a session driven over a pipe (#659)

The hooks in the CLI's global settings fire in a piped child too, and that session already reports busy and
ready from its own stream (`agent-rpc.js` → `deliverBindSignal`). `hooks.js` therefore drops the attention
delivery for a session whose active entry carries `transport` and keeps the transcript refresh beside it.
Keyed on `sess.transport`, never on a backend id. Spec 05 has the reasoning.

## The attention hook is OFF in a dev build (#219)

`~/.claude/settings.json` is a shared, CLI-owned file, and `src/app/hooks.js` writes an HTTP entry
into it. A dev run is force-killed by `npm run stop:dev` (no `before-quit`), so a written hook would
be left behind on a dead port — and because the sentinel carries no instance marker, a dev
enable/quit also strips the **installed** app's live hook. So an **unpackaged** build makes the whole
write/strip path a no-op: enabling returns `{ devBlocked: true }` and writes nothing, disabling
strips nothing, attention falls back to the OSC-9 heuristic.

To work on the hook itself: `SWITCHBOARD_DEV_ATTENTION_HOOK=1 npm run start:debug`.
`test/hook-ingest.test.js` pins both states.

**And `{ devBlocked: true }` is now SHOWN, on both surfaces that can set the toggle (#146).** The handler
returned it from the day it was written, with a comment saying the renderer could note why the toggle did
not take effect — and for as long as that comment stood, nobody did: the settings screen discarded the
answer, so the switch read as on with no hook behind it, which is the one failure a hook-based feature
must not have silently. The welcome tour says it inline; the settings screen says it in a dialog, because
Save closes that panel and Apply rebuilds it 600 ms later, so anything written into its DOM is gone before
it can be read. A refused write (`{ ok: false, error }`) takes the same path.
