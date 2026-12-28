# Driving the app (no clicking required)

Electron speaks the same DevTools protocol Chrome does, so the running app can be scripted. This is
the missing half of "run it and look": a test cannot see a sidebar, and a green suite has twice
hidden a feature that was plainly broken on screen (Codex stuck at "working"; a Save that discarded
every backend setting).

```
npm run start:debug                                   # app + DevTools port 9222
node scripts/drive-app.js eval "<js>"                 # run JS in the renderer, print the result
node scripts/drive-app.js text "<selector>"           # innerText of the first match
node scripts/drive-app.js count "<selector>"          # how many match
node scripts/drive-app.js click "<selector>"          # a REAL click at the first match's centre
node scripts/drive-app.js clicktext "<sel>" "<text>"  # click the first match containing <text>
node scripts/drive-app.js drag "<from>" "<to>" [zone] # a REAL drag: center|left|right|top|bottom of <to>
node scripts/press-key.js "<sel>|-" "<keys>"         # REAL key presses (a separate script): End,Enter,Shift+Tab
node scripts/drive-app.js console [seconds]           # renderer console (default 2 s) — finds a ReferenceError in seconds
node scripts/drive-app.js dims ["<sessionId>"]        # active terminal geometry: cols/rows, cell box, WebGL state
node scripts/drive-app.js shot [out.png]              # screenshot the window (default app.png)
node scripts/drive-app.js --target=settings shot s.png  # …a SECOND window, by title or URL
node scripts/mcp-call.js <mcp-config.json> <tool> '<json>'  # call an app MCP tool as a session, no model (dev tool; header has details)
node scripts/ax-names.js "<selector>"                 # what a screen reader is told: role + accessible name (AX tree)
pwsh -NoProfile -File scripts/demo-window.ps1 -Action move -Width 1567 -Height 902  # place/size the dev or demo window (Windows)
pwsh -NoProfile -File scripts/demo-window.ps1 -Action close -ProcessId <pid>         # close it the way a user does (WM_CLOSE)
```

`ax-names.js` reads the accessible name Chromium computes, from the accessibility tree over CDP: a jsdom test sees the
markup, this sees what is spoken (#842). `demo-window.ps1` moves, maximizes, minimizes or restores this checkout's dev or
demo main window through Win32 and prints where it is: for a window-state check across a restart (#846), and for README
screenshots at one size.

`click` and `clicktext` press and release the mouse at the element's centre through CDP, so a handler on
`mousedown`, `pointerdown` or `click` sees what a hand would give it (#682). They used to call `el.click()`,
which fires one synthetic `click` and nothing else: a command palette row, which runs on `mousedown`, stayed
put while the tool printed `clicked:`. The point is hit-tested first, so an overlay or a backdrop over the
element is reported as `COVERED by …` instead of taking the press, and an element of zero size as
`NOT VISIBLE`. The pointer stays where it pressed, as a hand would leave it, so a hover tooltip may open
there and cover the next target. There is no synthetic form left; when a script really wants one, `eval` says so in its own text.

The keyboard half of the same lesson is `scripts/press-key.js` (see "A key press has to be a real key press" below); it takes a
key sequence too (`"#flow-scroller" "End,Enter,Tab"`, then `- "Shift+Tab"` to continue from where the focus is).

The other half of "run it and look" is what the app costs while nobody looks. `scripts/perf-sample.js`
reads the same port on an interval and writes one JSON line per sample — the per-page counters that are
not supposed to grow (`Nodes`, `JSEventListeners`, `JSHeapUsedSize`) next to the process tree's working
set and CPU seconds. It only reads: nothing is injected into a page and nothing is clicked, so it can be
left running for a working day without becoming a suspect itself.

```
node scripts/perf-sample.js --minutes=240             # sample every 30 s into .claude/scratchpad/
node scripts/perf-sample.js --os-only --interval=60   # no debugging port: the process tree only
node scripts/perf-sample.js report <file.jsonl>       # first/last/peak, per-hour rates, restarts split
```

For the twenty seconds in front of you rather than the eight hours behind you, `scripts/perf-trace.js`.
A CPU profile is the wrong instrument for this renderer — style recalculation, layout and paint are not JS
frames, so it blames `(program)` and shows the busiest JS frame at half a percent. The trace names the phase,
the reason, the node and the JS frame that scheduled it.

```
node scripts/perf-trace.js 20                        # where the frame went, and who dirtied it
node scripts/perf-trace.js composited ".status-dot"  # is that animation on the compositor?
```

**Two runs of a live instance are not comparable unless they name the same state.** Three runs of ONE identical
configuration measured 592, 748 and 879 ms — a spread of nearly 50 %, because session activity varies. Every run
prints how many animations, busy dots and rows were live while it ran; if those differ, the durations do not mean
what a comparison would make them mean. A whole issue's worth of conclusions was drawn from that mistake first.

When a counter that should not grow does grow, the counter says nothing about WHAT is growing.
`scripts/heap-snapshot.js` takes a V8 heap snapshot over the same port — the snapshot forces a full GC
first, so everything in it survived collection, which is the only interesting question once a floor
climbs. Take one now and one an hour later; `heap-summary.js` aggregates and diffs them, and
`heap-retainers.js` walks the edges backwards to name the container.

```
node scripts/heap-snapshot.js --out=heap-a.heapsnapshot        # …and again later for heap-b
node --max-old-space-size=8192 scripts/heap-summary.js heap-a.heapsnapshot heap-b.heapsnapshot
node --max-old-space-size=8192 scripts/heap-summary.js heap-b.heapsnapshot --field=_glyphs
node --max-old-space-size=8192 scripts/heap-retainers.js heap-b.heapsnapshot Object 200 5
```

**The kind of object is not the answer; the retainer is.** "+297 820 plain Objects" names no code. The
retainer walk answered `_glyphs in g <- [0] in Array <- _pages in f <- atlas` in one run, and #525 was
found. Two costs to plan for: a 50 MB heap writes ~130 MB of JSON (hence `--max-old-space-size`), and the
snapshot pauses the renderer for a second or two — on a live instance that is a visible freeze.

`scripts/io-sample.js` answers the same question for the disk, from Windows' per-process counters. The
useful one is neither read nor write: metadata calls land in the OTHER bucket, so a directory walk is
visible there and nowhere else.

```
node scripts/io-sample.js --minutes=15
node scripts/io-sample.js report <file.jsonl>
```

**Two traps in that number, both cost this project a wrong conclusion.** A `statSync` on NTFS is measured
at **4.1 kernel operations** — CreateFile, query, CloseHandle — so a syscall count converted straight into
expected I/O lands five times too low. And metadata operations are not proof of filesystem work: a
terminal relaying PTY output through a conpty pipe produces them at the same rate a store walk does. An
instance sitting at 1383 ops/s looked like a scan storm and was terminal traffic. Read the BYTES beside the
ops — high ops with low bytes is cache-served metadata, not disk load — and compare against an instance
with no terminals before blaming the filesystem.

**Reading a library's internals live is often faster than either.** `drive-app.js eval` runs in the
renderer's global scope, where a classic script's top-level `const` is reachable by name — so
`openSessions`, `activeSessionId` and the addon objects hanging off them can be inspected and counted
between two clicks, with no snapshot and no rebuild:

```
node scripts/drive-app.js eval "openSessions.size"
node scripts/drive-app.js eval "(()=>{const e=[...openSessions.values()].find(x=>x.webglAddon);const r=e.webglAddon._renderer;const at=(r&&r.value?r.value:r)._charAtlas;return at._pages.reduce((s,p)=>s+p.glyphs.length,0)})()"
```

**Ask whether the thing you are counting is SHARED before you sum it.** Every WebGL terminal points at one
glyph atlas, so summing "per terminal" reported eight times the real number and made a first reading of
#525 look four times worse than it was.

**An instance that is already running cannot be given a debugging port.** The flag is read at launch, so
the full page-level measurement costs a restart — on a live instance, every session in it. `--os-only`
is the reading that costs nothing: it answers whether something grows, not which renderer grows it. Take
the page-level run at the next restart that was going to happen anyway.

No dependency (Node 22 ships a global `WebSocket`; CDP is JSON over one). `window.api.*` is reachable
from `eval`, so the app's own IPC can be exercised directly — e.g. `await window.api.getProjects(false)`
to read what the sidebar would render, or `await window.api.unhideProject(path)` to do what a click
would do. Give the renderer a second after launch; a query fired too early answers about an empty page.

## A fresh store opens the welcome tour in front of you (#146)

The tour shows on any profile whose global settings carry no `welcomeDismissed`, and a sandbox created
for one agent run is exactly that. It is a modal overlay, so the first `click` or `clicktext` of a script
that has not accounted for it reports `COVERED by …`, naming the tour's overlay or dialog, and presses nothing.

`npm run demo:start` is covered — `scripts/demo-settings.js` stamps the flag when it is absent — but a
sandbox pointed at a bare `SWITCHBOARD_DATA_DIR` is not. Two ways out, and the first is the cheap one:

```
node scripts/drive-app.js eval "window.welcomeTour?.close?.(); 'closed'"
```

or write the flag before launching, the way the demo seed does. To see the first-launch path ON PURPOSE
in the demo, set `welcomeDismissed` to `false` rather than deleting it — the seed re-stamps an absent key
on every start.

## `drive-app.js` talks to the FIRST page — unless you name one

Every command attaches to the first target CDP lists, which is normally `index.html`. Open a standalone
window — settings (always its own window since #365), a changes window, a diff window (#287) — and it may go
to the front of that list, so the next `eval` runs in **that** window and a selector from the main UI
comes back empty. Nothing errors; you just get an answer about the wrong page.

`--target=<substring>` settles it either way: it matches a page by title or URL, so
`--target=settings shot s.png` photographs the settings window whatever the list order is, and the
ordering stops mattering. Without the flag the behaviour is unchanged — first page wins.

**A DETACHED session window is the same file, so the obvious targets stop being unique.** It loads
`index.html?win=detached&detached=<id>`, which means `--target=index.html` matches it as readily as the
main window — and so does `--target=Switchboard`, because the repo path itself contains the word. Detach
one session and every reading taken that way is about whichever page CDP happens to list first, silently.
The one substring that is always unique to a detached window is its session id; the main window has no
unique substring at all, so address it by **closing the children** and dropping the flag, or by picking
the page whose URL carries no query:

```
curl -s http://127.0.0.1:9222/json/list        # the detached ones carry ?win=detached
curl -s http://127.0.0.1:9222/json/close/<id>  # close a child, main is addressable again
```

Cheap guard on any reading that matters: have the page say which one it is — `!location.search` is true
only in the main window.

```
node scripts/drive-app.js --target=settings shot settings.png   # the settings window
node scripts/drive-app.js --target=changes eval "…"             # the changes window
```

That cuts both ways, and the second way is useful: to drive a standalone window, open it and then talk to
it directly. To get back to `index.html`, close the child.

```
curl -s http://127.0.0.1:9222/json/list            # ids + titles, first entry = what drive-app hits
curl -s http://127.0.0.1:9222/json/close/<id>      # close a child window, main page is first again
```

A worked example — the whole #287 verification was driven this way: open the changes window from the main
page (`window.api.openChangesWindow(cwd, label)`), then `eval` in the changes window itself to click a file
row and read back the diff pane, then click *Open in window* and `eval` in the diff window to assert the
CodeMirror merge view rendered. Three pages, one port, no clicking.

## `window.close()` is NOT closing the window

`drive-app.js eval "window.close()"` makes the main window disappear — and `BrowserWindow`'s `close`
event never fires. Everything hanging off it is skipped: the running-sessions guard, the settings
window teardown, `detach.closeAll()`, the final bounds write. What is left behind looks exactly like a
broken teardown — the main window gone, its detached windows still standing, the app alive with no way
back to them — and reading it that way cost most of an afternoon in #371.

To close it the way a user does, send `WM_CLOSE` to the window itself:
`pwsh -NoProfile -File scripts/demo-window.ps1 -Action close -ProcessId <pid>` (#891). The two rules it
follows, and why both matter:

- **Enumerate top-level windows**, not `Process.MainWindowTitle`. Every Electron window belongs to one
  process, and that property names exactly one of them, arbitrarily.
- **Filter by process.** Two windows can be titled `Switchboard` — the demo instance and the user's
  *installed* app. The installed build runs as `Switchboard.exe`, a dev run as `electron.exe` from the
  checkout, so the command line tells them apart. Closing the wrong one throws away someone's work. A dev
  run and a demo run are both this checkout's `electron.exe`, which is what `-ProcessId` is for.

Expect the close to be **held**, not performed, while a session is running: that is the quit guard, the
answer comes from the renderer, and `window.api.confirmCloseResult(true)` is what a click on "Close and
stop them" sends.

## A renderer reload does NOT reload `src/app/**`

`location.reload()` (and `drive-app.js eval "location.reload()"`) re-parses the renderer only. Every
main-process module — `src/main.js`, `src/app/**`, `src/watch/**`, `src/session/**` — is still the code
that was on disk when Electron started. So a main-process fix "does not work" until the app is
restarted, and the reading you take in between is about the old build.

This cost real time in #2: the exit banner and the no-respawn fix both read as broken through two
rounds of live checks that were, in fact, exercising the previous main process. Restart with
`npm run stop:dev && node scripts/demo-start.js --debug` and take the reading again.

**Saving a file does the restart for you since #665** — `src/app/dev-reload.js` restarts a dev or demo
run on any edit under `src/` outside `src/renderer/`, and reloads the windows for an edit inside it. The
old `electron-reloader` restarted only for the modules `main.js` had loaded above its own line, so an
edit to `spawn.js`, `lifecycle.js`, `db/` and most of `src/app/` reloaded the renderer and left the old
main process running — a likely part of what #2 ran into. What to expect after a save:

- The window closes and a new one opens a few seconds later. The quit waits for running PTYs first
  (`session-shutdown.js`), so a run with terminals open takes longer. The log shows
  `[dev-reload] <file> changed — restarting the app`, the `[shutdown]` steps, then a fresh boot.
- **While a session of the run is working, the restart waits** (#975), and a renderer edit reloads nothing
  either. The window says so with *Restart now*, the log with `the restart waits`. Look for that line before
  you trust a click test made after an edit.
- **The launcher does not follow the restart.** Electron's relauncher starts the new process on its
  own, so `npm start` / `demo:start` exits (code 0) when the old process does, and a background task
  running it reports "completed" while the app is running. The new process keeps the debug port and
  its log file; `npm run stop:dev` still finds it.
- Wait for the debug port before driving: `drive-app.js` against a port that is not up yet fails, and
  one that answers belongs to the new process — the old one has closed its port by then.

## `--target` matches the title AND the URL — which is ambiguous here

The needle is tested against `"<title> <url>"`, and every window of this app has `switchboard` in its
path. With a detached session window open (#2), `--target=Switchboard` matches **both** windows and
the first one in the CDP list wins — so an `eval` meant for the main window silently ran in the
detached one, and every answer it gave was true, about the wrong window.

Pick a needle that only one of them can match:

```
node scripts/drive-app.js "--target=Switchboard file" eval "…"   # the MAIN window (title + a URL word)
node scripts/drive-app.js --target=win=detached eval "…"         # a detached window (its query string)
```

`win=detached` is the marker every window of its own carries, and the only one that matches all of them:
`detached=<sessionId>` is in the URL only when the window was opened ON a session, so a view window
(#370) and a restored one that has not been filled yet have no such pair to match — measured with all
three open at once, `?win=detached&view=stats` against `?win=detached&detached=<id>` against a bare
`index.html`. It is written `--target=win=detached` — the flag splits on its FIRST `=`, so the needle
keeps the second. With more than one detached window open it matches all of them and the first in the
CDP list wins, which is the same ambiguity one paragraph up: add `view=<kind>` or the session id when
you mean a particular one.

The main-window needle survives that, and for a reason worth knowing: a detached window renames itself
(its session's name, its view's name), so `Switchboard` alone stops matching it once it has loaded.
**Once it has loaded** is the caveat — a window that has just been opened still carries the frame's
`Switchboard`, so give a fresh one its moment before addressing the main window by title.

**And a RESTORED detached window may never load a name at all**, which makes that caveat permanent
rather than a moment. Detached windows are persisted and come back on the next launch (`persistWindows`),
and one whose session is not mounted keeps the frame's `Switchboard` for as long as it is open — so
`--target=Switchboard file` matches it as well as main, and the first in the CDP list wins. There is no
needle that excludes them: the matcher tests a contiguous substring of `"<title> <url>"`, and every
window's URL contains `index.html`. Measured with four restored detached windows open — the needle
answered from one of them, and the answer was true about the wrong window.

So when any window of its own may be open, **make the eval say who answered** rather than trusting the
needle:

```
node scripts/drive-app.js "--target=Switchboard file" eval "JSON.stringify({win: location.search, …})"
```

`location.search` is `''` in the main window and `?win=detached…` in every other, and
`window.isDetachedWindow()` answers the same thing by name. An answer that does not carry one of those
is an answer about an unknown window. This cost an afternoon once: several readings of "the main window
still holds this session" were taken from a detached window that did, and a defect was nearly reported
against code that was behaving correctly.

When in doubt, ask the page who it is: `window.isDetachedWindow()` answers from the URL and never
changes, and `window.__detachedSessionId` is the session that window currently treats as its own —
since #325 the **active** one, not the one it was opened with. Neither tells you the whole set, and
`--target=win=detached` matches every detached window. For what is where, ask main:
`await window.api.listSessionWindows(sessionId)` returns one entry per window
(`{id, title, isMain, sessionIds, current}`), with `current` on the one holding that session.
`sessionIds` is `null` for the main window — it renders everything the detach map does not claim, so
the answer is not knowable from main (#327). An empty array would read as "holds nothing".

## A drag has to be a real drag

`drag` exists because dispatching `DragEvent`s from `eval` proves nothing. A synthesised event carries
a `DataTransfer` only the script can see, never enters the drag controller, and reaches whichever
listener the script picked — so it happily "passes" against handlers a real mouse never gets to. That
is how #309 shipped a tab drag that answered every scripted check and did nothing under a mouse: the
terminal container's own drop handler took the event first, which only a genuine drag reveals.

`drag` presses, moves until Chromium starts a native drag, and replays the intercepted payload as
dragEnter/dragOver/drop over the target — every listener sees exactly what the mouse would produce.
The zone picks the point inside the target, which is what a split-on-drop UI keys off:

```
node scripts/drive-app.js drag ".pane .session-tab" ".pane[data-pane-id='pane-2'] .pane-body" right
```

It reports the payload's MIME types, so "the drop did nothing" and "the drop carried the wrong data"
stay distinguishable.

## A key press has to be a real key press — and it answers TWO questions at once

Same reason as the drag. `el.dispatchEvent(new KeyboardEvent(...))` reaches whatever listener the
script picked; it does not go through the browser's key pipeline, so xterm's
`attachCustomKeyEventHandler` and the PTY behind it are never exercised. CDP's
**`Input.dispatchKeyEvent`** is the real thing: focus the terminal's `.xterm-helper-textarea`, dispatch
the key, and both halves become observable. `scripts/press-key.js` does exactly that for any
selector: `node scripts/press-key.js ".xterm-helper-textarea" PageUp`, or `... ".ssb-grip" ArrowDown 1` for Alt+Down
(the last argument is CDP's modifier mask: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift). It also takes a sequence and named modifiers,
`... "#flow-scroller" "End,Enter,Tab"` or `... - "Shift+Tab"` (`-` keeps the focus), so a keyboard-reach check is one call;
an unknown modifier is refused rather than dropped.
A key that produces a character (Enter, Space, a printable character) goes as `keyDown` with `text`: Chromium activates a focused button on Enter or Space at the char stage, which a bare `rawKeyDown` + `keyUp` never reaches. Keys without text (Escape, arrows, Tab, F-keys, PageUp) stay `rawKeyDown` + `keyUp`.

Both halves is the point. For any terminal key, ask who got it:

```js
// before: watch what leaves for the PTY, and where the viewport stands
const spy = entry.terminal.onData(d => sent.push(d));
const before = entry.terminal.buffer.active.viewportY;
```

- bytes in `onData` and an unmoved `viewportY` → the **application** got the key
- nothing in `onData` and a moved `viewportY` → **xterm** consumed it

That distinction is what #410 got wrong twice in opposite directions. Two more things it taught:

- **`window.api` is frozen** (contextBridge), so `window.api.sendInput = spy` fails silently and your
  recorder records nothing. Hook `terminal.onData` instead.
- **A full-screen TUI MAY run on the ALTERNATE screen**, where `baseY` is 0 and there is no scrollback
  at all — `scrollPages()` there cannot move anything, however correct the call looks. This used to say
  it always does, and #558 measured otherwise: Claude 2.1.261 answered `alternate` with `baseY: 0` in a
  fresh session and `normal` with 226-2470 lines of scrollback in four long-running ones, on one machine
  on one afternoon. It has two renderers and had switched itself to the inline one after two fullscreen
  starts failed. So this is not a property you can look up per CLI, nor one that holds for a whole
  session: read `buffer.active.type` on the session in front of you before concluding anything about
  scrolling, and read it *after* the CLI has finished starting, because a measurement taken too early
  describes the startup screen.

**Timers are throttled in a background window.** A `setInterval` sampler at 20 ms fires about once a
second while the window is not in front, so a sampling loop reports two data points and looks like
"nothing changed". Drive the code path directly, or bring the page to front, rather than believing the
gaps.

**And a window that is not VISIBLE starves `requestAnimationFrame` outright — it is not throttled, it
never fires.** Neither do `ResizeObserver` callbacks (not even the initial one on `observe()`), `scroll`
events, or `matchMedia` `change` events. `Page.bringToFront` does not fix it; the window has to genuinely
be on screen, which on Windows means asking the user to bring it up. What this looks like from the
outside is a code path that does nothing: a function whose whole body sits inside a frame callback
returns, and nothing happens, forever. `refitActiveTerminal` in `views/file-panel.js` is one, and
believing its silence cost two rounds in #459.

Check before trusting any deferred measurement, and read `visibilityState` rather than `hasFocus()` — an
`eval` never takes focus, so `hasFocus()` is false even on a window in front:

```
node scripts/drive-app.js eval "window.__raf=0; requestAnimationFrame(()=>{window.__raf=1}); document.visibilityState"
node scripts/drive-app.js eval "window.__raf"    # 0 after a second → nothing deferred will run
```

Layout still measures correctly there: `clientWidth`, `getBoundingClientRect` and a synchronous
`safeFit` all answer honestly on a hidden window. It is only the deferred and the observed that stop.

**A window COVERED by another window counts as hidden, after a delay** (#723, measured on Windows 11 with
the demo instance). Chromium's native occlusion tracking is on: about six seconds after another window
covers it completely, `document.visibilityState` turns `hidden` and `requestAnimationFrame` stops. Before
that the page is `visible` and draws at 60 fps. Two more measured details:

- **The renderer process drops to `Idle` priority** (base priority 4 instead of 8) while covered. The
  same DOM work then took 6.5 times as long. A covered window is slow for every renderer job, not only
  for the ones that wait on a frame.
- **Only an ordinary window covers it.** A form without a taskbar entry (a tool window) laid over it
  left the page `visible` for 24 seconds. To cover the window in a test, use a window with a taskbar
  entry.
- **A conversation view in a covered window draws nothing new** (#795). `drawable()` in
  `src/renderer/session/conversation-view.js` holds every entry back while `document.hidden` is true and
  draws them all when the window is shown again. The approval card and the activity line are drawn anyway, so
  a driven run can show a card with nothing above it. That is the deferral at work, not lost entries. Count
  ops with `window.api.onAgentEvent`, not DOM entries, or bring the window to the front by hand first:
  CDP's `Page.bringToFront` does not un-hide the Electron window.

The tools for this, Windows only for the first two: `scripts/cover-window.ps1` covers this checkout's
window for a given time, `scripts/renderer-priority.ps1` prints the priorities,
`scripts/watch-visibility.js` reads the visibility state from outside once a second, and
`scripts/conversation-replay.js` sends the same synthetic stream of ops into a conversation view on
every run, so a covered run and a visible one can be compared without a model turn.

`drive-app.js console` shows a `VERBOSE Rendering was performed in a subtree hidden by content-visibility`
from `conversation-view.js` once per time a conversation view is shown again. That is expected: `shown()`
reads `log.clientHeight` to put the reader back, and that one layout is the cost of showing the view. Measured
in #723 as four lines for three hide/show cycles and no lines while ops arrived. Many of them while
nothing is being shown would be a regression.

## Opening several terminal tabs to verify (WebGL, shared atlas)

To reproduce more than one live terminal at once — needed to see the tabs-mode shared-atlas behaviour
(#262) — open sessions with the **renderer** function `openSession(session, undefined, {show:true})`
(a top-level fn in `app.js`, reachable from `eval`), NOT `window.api.openTerminal(...)`. The latter is
the low-level PTY spawn in main and creates neither a tab nor an `openSessions` entry, so a second
call just replaces the first and `dims` still reports one open terminal. Session objects come from
`await window.api.getProjects(false)`. Tabs exist when `getSetting('global').sessionDisplayMode`
is `'panes'` (a stored `'tabs'` resolves to it — #357). With two tabs open, `dims <id>` on each confirms both hold a live WebGL
context (`webglAddon: true`) — the shared-atlas state to test against.

**Tabs mode is the only place several terminals hold a context at once.** Panes drops every terminal to
DOM from two panes up, grid keeps WebGL on the focused card alone — both because two *visible* WebGL
terminals corrupt each other's glyphs with no reveal repaint to heal it (#320, #140).

**And a burst of output through two terminals does not reproduce that corruption** — #320 measured
exactly that, saw nothing, and drew the wrong conclusion. What reproduces it is two terminals rendering
**alternately over minutes**, each with its own glyph set. If you are testing an atlas question, drive
it that way and give it time; a flood proves the opposite of what it looks like it proves.

## A dev run you stopped may not be stopped (#220)

Killing the `npm run start:debug` wrapper leaves its Electron processes alive, and they keep port
9222 — so the next `drive-app.js` attaches to the **old** process and reports on code that is no
longer on disk. That is a verification that reads as a pass and is worth nothing.

Two things now stop it: every build takes the single-instance lock (dev included — #216 gave dev its
own `userData`, and Electron scopes the lock to `userData`), and `start:debug` refuses to launch when
9222 is already bound (`scripts/check-debug-port.js`).

**A refusal only helps if you read it.** The guard exits non-zero and explains itself — and then the
old process is still answering on 9222, so `drive-app.js` connects, the console is clean and every
query returns something sensible. The reading looks exactly like a successful one. There is no symptom
to notice, because the symptom is that nothing changed.

So the check after launching is the **exit code**, not whether CDP answers:

```
node scripts/demo-start.js --debug   # non-zero here means you are about to test the old build
npm run stop:dev                     # …then this, and launch again
```

Backgrounding the launcher makes this easy to miss — the exit arrives as a notification long after the
queries have already run. If a fix "does not work", check this before checking the fix. It cost a full
round of live verification in the #455/#457 session, and the same trap in reverse is the one #220 was
filed for.

To run two dev builds deliberately: `SWITCHBOARD_ALLOW_MULTIPLE_INSTANCES=1`, or better, the two-var
isolation in `docs/ai/running-and-data.md`. When stopping a leftover run, filter on
`node_modules\electron\dist` and stop **only** those PIDs — a blanket kill of `electron.exe` takes
the user's installed app with it (`npm run stop:dev` does exactly that filtering).

## Prefer the demo instance

`npm run demo:start` is the default for dev/verify work: fully isolated stores, consistent test
projects and sessions every run.

**It opens NO debug port without `--debug`, and that is a trap with no symptom.** The port check and the
`--remote-debugging-port` flag are both behind the flag (`scripts/demo-start.js`), so after a bare
`npm run demo:start` there is nothing for `drive-app.js` to attach to — and it will happily answer from
whatever *other* Electron holds 9222 (an installed app, an older `start:debug`, a demo instance from an
earlier run). The guard that would have refused never runs. Use `npm run demo:start -- --debug`.

**And read the launcher's output, not only the tool's.** With `--debug` the guard DOES refuse when the
port is taken, exits 0, and prints why — so a backgrounded start looks like it succeeded while the app you
then drive is the previous one, running the previous code. That happened here for five restarts in a row
during one afternoon, and every "confirmed live" claim from that stretch had to be re-run. Stop the old
instance first, or check the output for `Debug port 9222 is already in use`. Plain `npm start` scans the **real** `~/.claude` store and is the
exception, for when you deliberately want live data.

## Timing a renderer function from outside (#516)

An issue that asks for a cost "before and after" wants numbers from a real sidebar, not a benchmark.
`eval` reaches the renderer's own functions, so measuring one is a loop around a call:

```
node scripts/drive-app.js eval "JSON.stringify((function(){var r=[];for(var i=0;i<5;i++){var t=performance.now();refreshSidebar();r.push(+(performance.now()-t).toFixed(1));}return r;})())"
```

To find out WHERE the time goes, wrap the parts. A top-level `function` in the renderer is a rebindable
binding every file shares (see `.claude/rules/renderer.md`), so a wrapper installed from `eval` is called
by the real code and can be put back afterwards — that is how #516's split (row building vs. morphdom vs.
the event rebind) was measured without touching a source file.

Three things that made the numbers honest:

- **Take several runs and report the spread**, not one figure. The same call measured 62.7 to 100.4 ms
  before the change on the same sidebar.
- **Use the same snippet for before and after.** Instrumented and uninstrumented runs differ by more than
  the effect on a small change.
- **Say what the instance held.** "9-16 ms" means nothing without "seven projects, 74 rows, 65 of them
  behind collapsed folds" — the cost scales with what is on screen.

Single quotes around the JS, double quotes inside it: the shell eats the outer pair.

## Launching a REAL CLI session from a driven app (#243)

`window.api.openTerminal(id, projectPath, true, {backendId})` spawns a genuine CLI. Three things make
a driven session look like "the CLI wrote no transcript", and all three are the harness, not the app:

1. **The session id must be a UUID.** Claude's launch carries `--session-id <id>`, and a non-UUID id
   kills the CLI on the spot with `Error: Invalid session ID. Must be a valid UUID.` — the PTY stays
   open, our MCP server is up, the row looks alive, and nothing is ever written. The renderer always
   mints `crypto.randomUUID()`; a hand-made id like `test-123` does not. This one has burned two
   verification passes.
2. **The CLI needs far longer than the app does.** `[mcp] … CLI connected` / `CLI initialized` in the
   log is the first moment input can land — measured at ~45 s on this machine, sometimes longer.
   Input sent before that goes nowhere. Wait for that line, do not sleep a fixed amount.
3. **`sendInput` does not submit.** Text arrives in the composer, but Enter written this way is
   absorbed as a literal newline (Claude uses the kitty keyboard protocol). The app's own submit path
   (`src/watch/trigger-watcher.js` `submitToPty`) writes the text, waits ~50 ms and then writes `\r`
   as a **separate** PTY write for exactly this reason. Driving a turn from `drive-app.js` needs the
   same shape — and a driven session that never submitted has no user message, so the CLI correctly
   writes no transcript at all.

4. **A COLD home starts far slower than a warm one, and the two are indistinguishable while you wait.**
   A demo instance hands the CLI an empty home, so the first session there also downloads its model
   caches and runs its plugin discovery before anything is drawn. Measured for Hermes: about **three
   and a half minutes**, against the ten to fifteen seconds its own startup hint promises — and the
   hint is what the terminal shows meanwhile. Two checks taken at 25 s and 150 s read as "the CLI
   writes nothing", which then reads as an app that loses bytes; both were wrong, and proving it cost
   an evening (#427).

To see what a driven session is actually showing, attach to the data stream instead of guessing:
`window.api.onTerminalData((id, data) => …)`, strip the escapes, print the tail. That is how the three
above were told apart — the composer still held the un-submitted prompt.

**Poll from OUTSIDE the page, or not at all.** The throttling above turns an in-page sampling loop into
a liar in exactly this situation: a five-second poll written into one `eval` actually sampled at 5, 11,
17 … then 41, 73, 133, 193 seconds, and the paint happened inside a gap. The reading it produced was
"still nothing" for a session that had already come up. One `drive-app.js` call per sample costs a
round trip and cannot lie about when it looked.

For a live session in the **demo** instance, check `npm run demo:auth` first: an isolated home needs a login of its
own, which the user makes in their terminal (`npm run demo:auth -- <backend>`). Never copy a credential file there
(see `docs/demo-env.md`).

## Measuring a CLI outside the app

A transcript format or a dialog is sometimes only answered by driving the CLI itself, with no app in
between (#622 measured `/model` that way). Five things make such a harness measure the wrong thing:

1. **Strip the Claude session markers from the child's env.** A CLI started from inside a Claude Code
   session inherits `CLAUDECODE` and `CLAUDE_CODE_*`, and with `CLAUDE_CODE_CHILD_SESSION` it writes no
   transcript ("Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker"). The app strips them
   for its own spawns (`src/main.js`); a script does not.
2. **node-pty here is built for Electron's ABI.** Run the script as
   `ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron <script>.js`, not with plain `node`.
3. **Expect the trust dialog under another spelling.** Claude keys folder trust in `.claude.json` by the real
   path of the git root, or of the directory outside a repository, with the drive letter and (since 2.1.311,
   #796) the folder names as the cwd spelled them, and looks the key up exactly — with one exception: outside a repository a trusted folder ABOVE a
   directory trusts it (#627, `docs/backend-formats.md` has the measured rule). A session whose
   cwd spells the drive letter in upper case, after one that spelled it in lower case, shows the trust
   dialog again, even in a trusted demo project; the harness has to answer it or start where the trusted key
   was written. And a probe directory inside this repository is keyed by the repository's root, so it
   writes that root's trust into the home it runs under.
4. **A confirmed `/model` changes more than the session.** With a cache in the conversation the CLI asks
   first ("Switch model? … Yes, switch / No, go back"), at an idle prompt and when held back alike, and
   writes nothing until confirmed. A confirmed switch is saved as `model` in the user settings of the home it
   ran under, so every later session there resolves it. Remove it after measuring.
5. **A measurement on another platform needs a login there.** The CLI installs in WSL in a minute, but a
   fresh configuration directory asks for a browser login of its own — credentials copied from the demo home
   are not accepted (#628). So a Linux or macOS measurement needs a machine where the CLI is already logged
   in, and the Windows answers stay Windows answers.

For a one-shot answer `claude -p … --output-format json` is enough: its `modelUsage` names the model a
request ran on with its `contextWindow`. Read the requested model's key, never the first one — a
`claude-haiku-4-5` side call sits beside it.

## Driving a full-UI Axis-B session to test live-id adoption (agy/Codex/Pi)

To reproduce identity adoption and busy/idle for a backend that names its own session (the
`matchLiveSession`/`liveState` path), you need a session with a **real xterm attached**, not a bare
PTY. `window.api.openTerminal(id, path, true, {backendId})` spawns the PTY but creates no tab and no
xterm — a TUI (agy is a bubbletea TUI) never initialises and silently swallows every keystroke, so no
prompt lands and the store `.db` is never written. Drive the **renderer** launcher instead:

```
node scripts/drive-app.js eval "(async()=>{const ps=await window.api.getProjects(false); \
  const proj=ps.find(p=>String(p.projectPath).includes('<name>'))||ps[0]; \
  return await launchNewSession({projectPath:proj.projectPath},{backendId:'agy'});})()"
```

`launchNewSession(project, {backendId}, seedText)` (a top-level fn in `app.js`) is what the `+`
new-session button calls: it mints the uuid, builds the pending row, creates the terminal entry and
`syncPtySize`s it — so the TUI renders and accepts input. It returns the **launch** id (the id the app
spawned under, before the backend names its own).

Then submit a prompt the same way `trigger-watcher.js` `submitToPty` does — text, a pause, then `\r`
as a **separate** PTY write (one write with a trailing `\r` is absorbed as a literal newline):

```
node scripts/drive-app.js eval "(async()=>{const id='<launchId>'; \
  window.api.sendInput(id,'<prompt>'); await new Promise(r=>setTimeout(r,120)); \
  window.api.sendInput(id,'\r'); return 'sent';})()"
```

What to watch, and the gotchas that cost time here:

- **The `.db` appears only on the first prompt**, not at launch (agy behaves like `agy --print`). Until
  it exists, `matchLiveSession` has nothing to correlate, so adoption cannot fire — wait for the turn.
- **Adoption is visible in the main log:** `[<backend>] session <launchId> → <realId> (adopting the
  backend's own session id)` then `[<backend>] session=<realId> → BUSY|IDLE`. If the busy edge names
  the **launch** id after that adopting line, the edge is being addressed to a re-keyed-away card
  (the bug class in `adopt.js`).
- **agy cannot run in the demo instance.** It has no store env var (`cliHomeEnv()` → null), so a
  demo-launched agy writes to the real `~/.gemini/antigravity-cli` while the app scans the empty demo
  agy store — adoption never reproduces. Use `npm start` / `npm run start:debug` (real stores) for
  agy. Codex and Pi **can** be isolated, so `demo:start` reproduces them. The same applies to
  **anything else read out of agy's home**: its resource list comes back empty in the demo and full
  against the real stores, so a reading taken there describes the sandbox — `docs/demo-env.md`
  ("Known gaps") has the derivation.
- **Paths through `drive-app.js eval` lose their backslashes** (`one\two\three` → `onetwothree`). Never
  hand-build a Windows `projectPath` in the eval string — read the real object from
  `await window.api.getProjects(false)` and pass `proj.projectPath`.
- **A live-but-idle Axis-B session still reads "Running", not "Idle"**, in the sidebar: `cli-busy-state
  false` only drops the `status-busy` ("Working") state, and `session-status.js` then falls through to
  `status-running` while the PTY is alive (same model as Claude). "Idle" needs the PTY gone. Don't read
  a green "Running" on a live session as a stuck indicator by itself — check the log edge.
