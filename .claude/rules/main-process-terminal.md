---
paths:
  - "src/app/terminal/**"
---

# Main process: the terminal

The rules for the whole area are in `.claude/rules/main-process.md`.

## A plain terminal gets a line of its own, not a wrapper (#588)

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
silently, until the CLI is updated or the user runs `/tui fullscreen`. `.claude/rules/renderer-terminal.md` has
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
