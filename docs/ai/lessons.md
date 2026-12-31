# Lessons — what actually went wrong, and what it cost

Not rules. The rules live in `CLAUDE.md` and `.claude/rules/`. This is the evidence behind them, kept
because "we tried it, here is what broke" is the part that stops an argument.

A new entry is a `##` heading that names the trap, with the issue number, and answers four things:
the symptom (what broke), the root cause, why the tests or the first assumption missed it, and the
invariant or guard that now prevents it. Record one when a suite passed but the behaviour was broken,
when an architectural assumption failed, or after a critical bug. Search it for
the area before a larger change.

## A green suite is not a working app

| What shipped | What the suite said | What it took to see it |
|---|---|---|
| Codex sessions stuck permanently at "working" — a Claude-only OSC title heuristic ran on every backend | green | opening the app |
| Save with a backend's gear page open silently discarded **every** backend setting | green | one click on Save |
| #218: pulling tag lists out of `openSettingsViewer` left `settingsViewerBody` behind (IIFE-level const, not a global) — the whole Tags section died with a `ReferenceError` the instant the panel opened | **1488 passed** | `node scripts/drive-app.js console`, four seconds |
| #218: cutting the shortcut rebinding out left `stopShortcutCapture` behind — `persistSettings` *and* the Cancel button both call it, so **Save threw for every setting and Cancel threw too** | **1488 passed** | pressing Save. Opening the panel found nothing. |

Both #218 cases have the same shape: the moved block *defined* a name something *outside* it still
called. Hence the rule — after a cut, grep the moved file for every name it declares, and expect more
than one caller.

## Documentation that lied

- The CLAUDE.md claimed the renderer contained no backend-id branches **for eleven issues** while
  #212 counted 23 `|| 'claude'` fallbacks plus id branches. A prose claim in a doc is not a guard;
  `test/backend-integrations.test.js` is.
- #218 shipped a header defect in six of sixteen passes, four of them false claims: an undercounted
  caller, a stale tag count, "eleven" panes that were twelve, "byte-identical" off by one byte, a
  free-globals register naming three of six, functions attributed to the wrong file. Every one was
  caught by a reading verifier; none by the suite.
- #162 "removed the fallbacks" and left 23 standing. #225 then found sixteen sites across eight files
  each patching the same unreliable `window._defaultBackendId` instead of fixing it once.

## Things that were fixed more than once

- The same backend defect got fixed in **one** backend four separate times while its siblings quietly
  kept it. → `test/backend-parity.test.js`.
- Four separate modules composed a path under Claude's home from `os.homedir()` (the MCP bridge's lock
  files, the attention hook's `settings.json`, the Projects admin's `.claude.json` reader **and
  writer**, and the scheduler — which ticked every 60 s on every boot and pre-seeded session files,
  removed since in #246), all inside an instance that promises it touches nothing real. →
  `test/store-isolation.test.js` (#241).
- #193 shipped lineage for Claude+Hermes only and had to be redone as a descriptor hook (#223). That
  is why the neutral seam gets built first, always.

## Things that were invisible because nothing pointed at them

- `scripts/db-migrate-probe.js` sat **broken from #193 to #224**. Every migration swallows its own
  throw, so "it ran" is not "it did something", and that probe was the only thing that could tell the
  two apart.
- #120 was invisible because its diagnostic landed at `debug`, which the packaged default hides.
- 0.7.5's first installer shipped without `backends/` and died on its first `require`. The repo ran,
  `npm start` ran, the suite was green — only the *installer* was missing anything. `build.files` is
  an allow-list and `*.js` in it matches the top level only.
- 0.7.6 got a **second** release on the same tag from a stray `gh release create`, carrying no
  `latest*.yml` — so auto-update from it silently could not work, and the releases page showed the
  wrong one.

## Verification that verified nothing (#309, panes mode)

Six defects shipped in one pass, every one of them past a green suite **and** past scripted checks
that looked like a click. What they cost, and what actually caught them:

- **A synthesised `DragEvent` proves nothing.** Dispatching dragstart/dragover/drop from
  `drive-app.js eval` moved tabs between panes perfectly. Under a real mouse nothing happened: the
  terminal container's own drop handler took the event first and pasted the payload into the shell.
  A scripted event carries a `DataTransfer` nobody else can see, skips the drag controller, and lands
  on the listener the script chose. → `drive-app.js drag` drives a **real** drag through CDP's drag
  interception.
- **Boot order beat the feature.** The display mode is applied before the launch restore mounts a
  single session, so pruning the stored layout against `openSessions` — which is empty at that moment —
  threw the whole split away and rewrote it flat. It looked fine in every session where the app was
  already running. Only a restart shows it, and the flattened result reads as "nothing broke".
- **`dispose()` is not "gone".** xterm's WebGL addon leaves its canvases in the DOM; the DOM renderer
  then draws its rows *underneath* an opaque dead layer, and every suspend/restore cycle stacks
  another pair. The grid had suspended terminals for months without noticing — it only ever suspends
  cards that are off-screen anyway.
- **A shell from an agent harness can hide what a user's app would do.** Such shells set
  `NoDefaultCurrentDirectoryInExePath`, which stops Windows looking in the working directory for a bare program name. With
  it set, a project's planted `git.exe` or `claude.cmd` does not run, and a demo started from that shell inherits it, while
  an app started from Explorer does not have it (#819, #820). A security check of this kind unsets it in the process under
  test, and a control has to run in that same environment: `scripts/measure-planted-exe.js`. A session-start test without
  that told us a planted `claude.cmd` did not run, and it proved nothing.
- **Resolving the CLI to its `PATH` file under cmd was built and removed** (#820). It broke launches with a space in the
  path and a quoted argument, ignored the session's own `PATH`, and left an npm starter's own bare `node` looking in the
  project anyway. The session start needs a decision, not that shape.
- **rAF does not run in a window you are not looking at.** A render scheduled with
  `requestAnimationFrame` never fired while the app sat behind the terminal, leaving a mounted
  terminal outside every pane. A microtask always runs; frame callbacks are for painting, not for
  state.
- Two more of the same family: a flex fraction that only a branch's *children* carried (so a
  single-pane tree shrank to the width of its own strip), and a teardown that cleared `.visible` on
  every container while the mode being switched into does not re-establish it.

The suite was green for all six, at 1835 tests on the day. The pane-tree model behind them was covered
and correct — the model was never the risk.

**#2 (detach) repeated the shape, twice more.** A review found seven defects after the feature was
called done and verified by hand:

- **Two more mount paths.** The "one session, one renderer" guard was put where sessions are opened
  (`openSession`) — but the grid's auto-open calls `attachRunningSession` directly, and the grid
  shortcut still worked *inside* a detached window. Both only fire after a display-mode switch, which
  is not where anyone looks for a detach bug. Either would have put a second xterm on a live PTY.
- **Shared origin, shared damage.** The pane tree was guarded against the detached window writing it;
  the open-sessions restore state was not, so closing that window replaced the main window's whole
  restorable set with one session — in a key deliberately kept across a crash, so the loss surfaces a
  launch later.
- **A renderer reload does not reload the main process.** Two of the fixes read as broken through two
  rounds of live checks that were exercising the previous main process. Any `src/app/**` change needs
  the app restarted before the reading means anything (`docs/ai/driving-the-app.md`).
- **`drive-app.js --target` matched both windows** — every window of this app has `switchboard` in its
  URL — so an `eval` aimed at the main window ran in the detached one and answered truthfully about
  the wrong page.

## Isolation that wasn't

- `SWITCHBOARD_DATA_DIR` alone moves the DB but not `userData`, so a "sandbox" landed on the dev
  instance's `userData` and the two fought over one Chromium cache (#216), then got refused outright
  by the single-instance lock (#220).
- Killing the `npm run start:debug` wrapper leaves Electron alive holding port 9222, so the next
  `drive-app.js` verifies **the old build** and reports a pass (#220).
- A dev enable/quit of the attention hook stripped the **installed** app's live hook, because the
  sentinel carries no instance marker (#219).
- Resource discovery, added for five backends in one evening, read the user's **real** `~/.codex` and
  `~/.agents/skills` from an isolated instance — and the resource list is clickable, so those real
  files opened in the user's editor. Hermes, written the same evening, did it right; the pattern was
  there to copy.

## A guard that lists its targets reports success about code it never opened

Three defects in one session shared one shape, and it is worth naming on its own because each guard
looked reasonable in review:

- **A blanket assertion over all backends.** `for (const b of BACKENDS) assert.equal(b.pageKeyTarget,
  'pty')` passes exactly when every backend was moved together — which was the bug. The fix is one
  pinned entry per backend, so moving one fails by name (`PAGE_KEY_TARGETS`).
- **A hand-written file list.** `store-isolation.test.js` checked six named files; the readers added
  later were invisible to it. The fix is to derive the targets and require a stated reason to opt out.
- **A source regex where behaviour was meant.** The first page-key test matched `scrollPages()` in the
  source, so it proved the key was swallowed — the defect — and the second one only proved the wiring
  existed. Neither pressed the key.

The question to ask of a new guard: *what would still pass if the thing I am guarding against happened
to a part I did not list?* If the answer is "all of it", the guard is a list, not a guard.

## Keyboard handling that guessed at the platform

Both from #207's variable palette, both introduced by a *fix* for an earlier review finding, both
invisible to the suite — the palette's key handling has no automated coverage at all.

- **AltGr IS Ctrl+Alt.** To stop a session switch leaving the palette aimed at the old terminal, one
  pass closed it on any `ctrlKey || metaKey || altKey` chord. On a German (or any European) layout
  that is how `@ \ [ ] { } ~ €` are typed — every one of them would have closed the palette and eaten
  the character. Nobody on a US layout would ever see it. A modifier combination is not a reliable
  "this is a command, not text" signal.
- **A modifier's own keydown already reports its flag.** Pressing Ctrl fires a keydown with
  `key === 'Control'` **and** `ctrlKey === true`. So a check of the shape "has a modifier and is not
  in my whitelist" fires on the bare modifier press, before any letter arrives — a Ctrl tap alone
  killed the palette, and the whitelist behind it was dead code that never ran.

The fix for both was to stop inferring intent from keys: claim only the four keys the widget owns, let
everything else through, and handle the session case where it actually happens (`setActiveSession`).
When a widget must react to something the app does, hook the app's own choke point rather than trying
to recognise the keystroke that led there.

### The backend that already worked was overwritten (#410)

The requirement itself said Claude already paged its visible history with bare PageUp/PageDown. The
implementation intercepted those keys before xterm could send them to the PTY and called
`terminal.scrollPages()` for every backend. That made the requested shortcut appear consistent while
removing Claude's own history and overlay navigation — the known-good path was treated as an
implementation detail to replace rather than as the regression control.

The test encoded the replacement, not the requirement: it source-matched `scrollPages()` and `return
false`. It therefore proved that the key was swallowed, which was the defect. The verification opened
the app and checked the console, but never pressed the key in the backend explicitly named as already
working.

What would have prevented it:

- Write the current/desired behaviour matrix before touching a shared input handler. "Claude works;
  the others differ" is evidence of backend-owned semantics, not permission to erase Claude's answer.
- Treat bare terminal keys as PTY input by default. A full-screen TUI may use them in its transcript,
  overlays or configurable keymap even when xterm scrollback also exists.
- Put differences on the backend descriptor and make unknown values fall through to the PTY. Shared
  renderer code dispatches the declaration; it never guesses from a backend id.
- Test the negative half: a PTY-owned key causes no `preventDefault`, no `scrollPages()` and still reaches
  the application. A regex proving that an interception branch exists is not a behavioural test.
- Live-check the previously working backend, not only the backend that motivated the change. The old
  success path is the cheapest and strongest regression fixture available.

**And then it happened a second time, in the opposite direction.** The correction gave the keys back to
the PTY for *every* backend — restoring Claude, but leaving Pi and Codex, the two the request was
actually about, with a key that does nothing: measured, both ignore `ESC[5~` at their prompt. The
declarations had been filled in from each CLI's keymap documentation rather than by pressing the key.
So the same defect shipped twice, from opposite ends, and both rounds had a green test that asserted the
*shared branch* instead of each backend's outcome.

Two things came out of it, and they are the actual prevention:

- **A per-backend capability is pinned per backend** (`PAGE_KEY_TARGETS` in
  `test/terminal-page-scroll.test.js`). A blanket assertion over all backends is the bug written as a
  test: it passes exactly when everything was moved together. One entry per backend means moving one
  fails by name, and the person doing it has to say so.
- **Measure, do not read.** Every wrong entry came from documentation; every right one came from a live
  session. A backend nobody measured stays on the value it already had — out of scope is not a default.

The same round shipped a cursor "fix" that bracketed every PTY chunk with a hide/show sequence. A chunk
may end mid-sequence, so it tore escape sequences in half and the whole screen rendered as garbage —
found by the user on an installed build, not by the suite. **Never inject bytes into a stream that
arrives in arbitrary chunks.**

## `onData` is not the user (#384)

The away recap was a banner, and the plan said *auto-dismiss on next user input to that terminal*. The
code did exactly that:

```js
entry.terminal.onData(() => dismissAwaySummary(sessionId));
```

`onData` is xterm's **bytes bound for the PTY** — the user's keystrokes, but also everything the
terminal answers on its own. Revealing a session necessarily moves focus, so with focus reporting on
(DECSET 1004) the terminal replied `ESC [ O` and the banner tore itself down in the same beat it was
rendered. Measured in a running instance: one focus switch, nothing typed, one payload.

The repair was a whole-string filter (`isUserInput`) against the shapes a terminal sends unprompted —
focus in/out, cursor-position and device-status replies, device attributes, mouse in X10 and SGR —
while a bare `ESC`, the arrows in either mode and a bracketed paste stayed input, because those are the
user acting. It went away with the banner in #402, and the lesson is not the regex: **a stream named
after the user carries the terminal's own traffic too.**

## Driving the producer answers a different question (#426)

The banner deleted in #402 held one thing that was not about banners: the throttled `keydown` /
`pointerdown` / `wheel` / `focus` listeners that call `reportPresenceActivity()`. Nothing took them
over. So `lastActivityAt` in `app/presence.js` never left null, `absenceEnded` always answered null,
and **no absence was ever detected** — the whole away recap was correct and unreachable from ordinary
use for as long as that stood.

What made it invisible is worth more than the fix: every check of the recap, across two issues, had
called `reportPresenceActivity()` itself. Driving the producer is the natural way to test a consumer,
and it answers a different question than the one being asked — *does the app produce this* was never
put to the app. The measurement that settled it was two real key presses through
`Input.dispatchKeyEvent`, 85 s apart, with the harness touching nothing else.

Two things follow, and both generalise past this feature:

- **Deleting a surface deletes whatever was hosted in it.** Grep the removed file for every name it
  exports *and* for every listener it registered — the #218 rule applied to a deletion.
- **A source-regex guard would have passed** against a file that registers a listener and sends
  nothing. `test/presence-reporting.test.js` runs the real file in a jsdom window and dispatches real
  events at it, so dropping the block fails an assertion and deleting the file fails the load.

## "Not yet" and "never" look identical, and the difference was three minutes (#427)

A Hermes session launched in the demo instance showed nothing. Checked at 25 s, checked again at 150 s:
no bytes at all. From there the reasoning ran downhill fast and every step was defensible — the home
must be broken, so `hermes doctor` was asked (it reported the home healthy); then the CLI must be
starved of something, so it was spawned from a bare node-pty with the same home, the same cwd, the same
env overlay, the same bundled `conpty.dll` and the same early resize (it painted every time, in about
75 s). Conclusion: the CLI is fine, the app loses the bytes, this is a Switchboard bug — written into
the issue as a finding, with a table.

It was none of that. The session comes up in **about three and a half minutes** in a cold home, and
every probe that "exonerated the CLI" had simply run against a warm one. What the app shows meanwhile
is its own startup hint promising ten to fifteen seconds, which is true of a warm home and off by an
order of magnitude for a fresh one.

Three things to take from it:

- **A negative measurement needs a stated deadline.** "Nothing after 150 s" is a fact; "nothing will
  come" is a claim, and only a wait long enough to have been wrong supports it.
- **The throttling trap has a second half.** A five-second poll written into one in-page `eval`
  actually sampled at 5, 11, 17 … 41, 73, 133, 193 seconds — the paint landed in a gap, so the harness
  confirmed the wrong answer. `docs/ai/driving-the-app.md` now says to poll from outside the page.
- **A ruled-out cause is only ruled out for the conditions it was tested under.** Each probe was
  honest and each was answering "does the CLI work in a *warm* home", which nobody had asked.

## A fix that reduces the symptom is not the fix

#140 investigated "grid card renders clean, turns corrupt a moment later" and got the mechanism right:
`loadTerminalWebgl` disposed and recreated the addon unconditionally, Chromium frees a GL context
asynchronously, the burst overshot the context budget, the oldest context was killed, and xterm waits
3 s before falling back to DOM. The comment even named the fix — make the load idempotent.

What shipped instead was "WebGL only on the focused card". That takes the context count to one, so the
symptom cannot occur; the churn was left in place, and the closing comment justified the change with
*shared-atlas contention* — a different cause than the one that had just been established. Two things
followed:

- The policy was copied into panes mode, where it produced a **new** visible bug (#320): the two
  renderers do not agree on the cell box at dpr ≠ 1, so the unfocused pane drew heavier and a line off.
- The real defect stayed in the tree for eleven issues, load-bearing enough that every caller grew its
  own "only act on a difference" guard around it.

When the diagnosis and the fix do not name the same thing, say so in the issue. And when a later mode
inherits a workaround, re-measure before assuming the reason still applies — the measurement that
settled #320 took twenty minutes and needed no code change at all.

**And then #320 made the mirror-image mistake, which is the more useful half of this entry.** That
measurement — two WebGL terminals, ~18 000 distinct codepoints flooded through each, no corruption —
was used to conclude the atlas contention was gone, and every pane got a context. Daily use disproved
it within hours: glyphs went missing in the pane the user was not typing in. The bench test and the
real workload differ in the one dimension that matters here: a **flood through both at once** grows
the atlas once and then hits cache, while **two terminals rendering alternately over minutes**, each
with its own glyph set, is what makes one recycle the atlas under the other's feet.

Two things to take from it:

- **A measurement disproves the thing you measured, not the thing you believe.** "No corruption in
  20 minutes of synthetic load" is not "no corruption"; the honest write-up of that result names the
  workload it used, so the next reader can see what it did *not* cover. The #320 comment did say
  "~18 000 codepoints flooded through each" — that phrasing is what made the gap findable afterwards.
- **When you overturn a workaround, look for the workload it was written from.** #140 and #118 both
  came from real use over time, and neither was reproducible by a burst. A cheap test that contradicts
  an expensive bug report is evidence about the test.

The final rule is one live GL renderer whenever more than one terminal is on screen — in every mode.
The churn fix from #320 was right and stays; only the conclusion drawn from the bench was wrong.

## An invariant asserted from one measurement (#361)

A window snapped to maximized drew its terminal four rows off: the CLI's prompt box appeared above
its own transcript, and doing it a second time corrected it. Three explanations were proposed and
each was killed by the next measurement.

1. **"Panes mode never scrolls back to the bottom after a fit."** True as an observation —
   `refitVisible` calls `safeFit` while every other resize path calls `fitAndScroll` — and irrelevant
   as a cause. `scrollToBottom()` in the broken state moved nothing: it is a no-op on the alternate
   buffer, which is where a full-screen CLI lives.
2. **"The TUI needs a repaint nudge."** `terminal-redraw` in the broken state left the buffer byte
   for byte unchanged. The frame was already correct; only where it was addressed from was wrong.
3. **"On the alternate buffer `ybase` must be 0, so `ybase > 0` is the defect."** This one was worse
   than wrong, because it *fixed the reported bug*. It shipped, the snap symptom went away, and it
   quietly wrecked every freshly detached window — bottom rows blank until the next resize. A healthy
   terminal measured `rows 59, baseY 4, length 63`: a non-zero `baseY` on the alternate buffer is
   perfectly ordinary. The broken one measured `rows 75, baseY 4, length 75`. The difference is not
   `baseY`; it is `baseY + rows > length` — the screen addressing lines the buffer does not have.

The third is the entry. The first two were disproved cheaply because they predicted something that
could be checked in the broken state. The third predicted nothing: it explained the observation, the
repair built on it made the observation go away, and the suite went green — so nothing pointed at the
terminals it was corrupting. What found it was an **A/B run in the app**: the same gesture with the
repair compiled out. Repair off, the snap bug returned and the detach was clean; repair on, the
reverse. Two symptoms that exclude each other are one predicate that is too wide.

- **A rule derived from a single broken sample is a description of that sample.** Before treating a
  value as impossible, measure a HEALTHY one and check the rule still says so. Here that was one
  `eval` away and would have saved a shipped regression.
- **A fix that makes the symptom go away is not evidence the model is right.** It is evidence the
  repair overlaps the fault somewhere. The overlap can be much larger than the fault.
- **The self-check that worked was removing the fix, not adding to it.** When a repair runs on every
  fit, "does the bug come back without it, and is everything else still fine with it" is one run and
  answers both halves.

## A requirement declined on a premise nobody checked (#281)

The ask was "edit the rendered Markdown, like Obsidian". It was read as WYSIWYG and declined on cost:
a second document model, a serialiser back to source, round-trip loss, a fork to maintain. Every one
of those costs is real — **for WYSIWYG**. Obsidian's Live Preview is not WYSIWYG. It is CodeMirror
editing the Markdown source with decorations that hide the markers and style the content, so none of
those costs apply.

The reasoning was sound and aimed at the wrong object. What would have caught it in a minute: the
requirement named a product, and the product's mechanism was one search away.

The same issue carried a second unchecked premise, this one written into the issue body as a
decision: colour and alignment buttons were kept out because they "would widen the sanitiser's
surface (#49)". Measured afterwards, DOMPurify's default allowlist already passes `<u>`, `<mark>`,
`<span style>` and `<div align>` — a hand-typed tag renders in the preview today. The decision had
been standing for weeks on something a five-line script disproved.

- **When a request names a product, look at how that product does it before pricing the work.** The
  price of the wrong architecture is not the price of the request.
- **A design decision that rests on a factual claim needs the claim measured, once, in writing.** Both
  claims here were plausible, both were repeated in an issue body, and both were wrong.
- A concern raised and then reaffirmed by the owner is a decision, not a debate. The correction cost
  here was one message; carrying the wrong premise further would have cost the feature.

## A test that greps for a sentence proves the sentence exists (#447)

The Agent Files tab gained a type filter. Filtering to nothing was supposed to say "Nothing matches
the current filter." — and the test asserted exactly that, by checking the string was present in the
source. Green. The branch was unreachable: the empty check asked whether the RAW data was empty, so
narrowing a non-empty list to zero fell straight past it, rendered no group, and left the panel
**blank**. Every path that could reach the message was a path where the message was not needed.

A reviewer found it by reading; the repro is four seconds in the app (search Agent Files for a string
that matches nothing). Six source-string assertions in that file, and not one of them could have.

The fix was not a better assertion. The decisions moved out of the view into
the Agent Files filter module (`agent-file-filter.js`, removed with the tab in #823) — pure functions, `require`-able — so a test can hand them
data and check the answer. `agentFileSections(data, filters)` returns `shown`, counted from what
survived, and the test asserts `shown === 0` *and* the message for that case. Same shape as
`src/backends/capabilities.js` and `backend-capabilities.js` (#439): the renderer keeps the DOM, the
decisions go somewhere they can be called.

- **A source-regex test is a wiring guard, not a behaviour test.** It can say a name is referenced or
  a tag is registered. It cannot say a line runs. `.claude/rules/renderer.md` already says this about
  `renderer-no-undef`; it is just as true of anything hand-written that matches on source.
- **When the renderer needs a rule, put the rule where it can be called.** The UMD-module pattern
  costs one file and the three-file wiring; it buys tests that fail when the behaviour is wrong
  instead of when the wording changes. Both times it was done here it immediately paid: the same file
  later caught a crash on a malformed payload, and pinned when a badge is drawn.
- The rewrite is the tell. Two of the old assertions broke on the *next* edit — not because the
  behaviour changed, but because a comment moved. A test that breaks on rewording and holds through a
  defect is measuring the wrong thing.

## A single-element PowerShell array is not an array (#281)

An edit script did `$pairs = @( @('old','new') )`, then `foreach ($pair in $pairs) { $s.Replace($pair[0], $pair[1]) }`.
PowerShell **flattens** `@(@(a,b))` to `@(a,b)`, so the loop iterated the two strings, `$pair[0]` was
the first *character* of one — and the script ran `.Replace('f','u')` over an entire source file.
Every `function` became `uunction`. The same pattern with two or more pairs is fine, which is why it
had worked four times before.

`git checkout HEAD -- <file>` recovered it, at the cost of re-applying the uncommitted edits by hand.

- **Prefer the `Edit` tool over a scripted string replace.** It fails loudly on a miss and cannot
  touch anything it was not aimed at.
- If a script must do the replacing, force the shape: `@(,@('old','new'))`, or iterate an array of
  hashtables. Never index into a loop variable whose type you have not pinned.
- Commit before running a rewrite over a file you have uncommitted work in.

## An enumerated ctx is a place a reader can go missing (#449)

The plans list gained a project per row, read through `ctx.db.getPlanRefAttributions()`. The suite was
green, the probe against a real database answered with twelve attributions, and the app showed every
plan as unattributed.

`ctx.db` is not the database module. It is an object literal built in `main.js` naming exactly the
readers a module may use — so a reader added to `db.js` and used in `src/app/**` throws until it is
added there too. The `catch` around the call turned that throw into "no plan has a project", which is
indistinguishable from a machine whose sessions have all been cleaned up.

- **A catch around a dependency lookup must say something.** The one that swallowed this now logs, and
  the difference between "there is nothing to attribute" and "the reader is missing" is one line in the
  log instead of a silent shrug.
- The probe was not wrong and neither was the suite: both asked the database. Neither could ask the
  question the app asks, which is whether the module can *reach* the database. The click could.

## The neutrality guard catches what an id-hunt cannot (#450)

Pointing a project's CLIs at a plans directory needs to know which file to write. The first version put
`path.join(projectPath, '.claude', 'settings.local.json')` in `src/app/plans-memory.js` — no backend id
anywhere in it, and `test/backend-path-neutrality.test.js` failed anyway: a hardcoded store path is a
backend id the id-hunt cannot see.

The fix was the seam, not an allow-list entry: a backend declares `planDirSetup` and answers with the
file, its current contents and what they would become. Which config file a CLI reads is the CLI's
business, and the core is better off not knowing.

Worth remembering when the same shape appears again: the guard is not being pedantic about a string. A
`.claude` literal in the core is the point where a second backend's version of the feature becomes a
branch instead of an answer.

## A backend's GRAMMAR is a backend id no guard can see (#229)

The sibling of #450, and worse, because nothing went red. A session re-keyed by a `/clear` was titled after
the command that ended its predecessor, and fixing that needs one question answered in two processes: is
this row still nothing but the command it opened with? The reader answered it from Claude's transcript
markup; the renderer answered it again, with its own regex over the same markup.

Two copies of a derivation is a named trap in `.claude/rules/renderer-sidebar.md`, so the obvious repair was one
copy in `src/shared/` — and that made it worse rather than better: one CLI's transcript grammar now loaded
in both processes, in the directory whose whole reason is code that must compute identically on both sides.
`test/backend-integrations.test.js` hunts backend IDs and found none; `test/backend-path-neutrality.test.js`
hunts store layouts and found none. A regex carries neither, so it reads as a string helper.

The shape that holds is the one #193 already established for lineage: the BACKEND answers
(`openedWithCommand`), the core carries the answer (`src/index/projects-view.js`), the renderer reads a
field. Four backends decline with a reason and `test/backend-parity.test.js` makes each of them say so.

The question to ask before writing any derivation in the renderer: **whose store does this answer come out
of?** If it is one CLI's, the renderer may hold the answer and never the derivation. Two verifier passes
weighed the shared module without either of them naming this — one asked to delete it, one to keep it, and
both were arguing about the file rather than about which process owns the question. The owner asked "isn't
this backend-near?" and that settled it in a sentence.

## A red test can be the specification working (#472)

Making the per-backend resource lists load lazily turned nine tests in `backend-resources-panel.test.js`
red at once. They mounted the panel and read the rows a microtask later — which only worked because
rendering fetched everything, the exact behaviour the issue existed to remove.

The reflex to reach for is not "what did I break". Ask what the test PINS: if it pins the old behaviour
and the change was the point, the test is the thing to update, and updating it is where the new contract
gets written down. Those nine now open the disclosure first — what a user does — and two more say what
is new: a closed section makes no call, opening it makes exactly one.

The failure mode this avoids is the opposite one, and it is worse: keeping the eager fetch so the suite
stays green, and shipping the issue's title without its content.

## The guard caught the literal the author had a reason for (#468)

`.claude/handoffs` went into the core's default list of handoff directories on purpose — it is where
Claude's own handoff skills write, the coverage was explicitly agreed with the owner, and leaving it out
would have lost real files. `test/backend-path-neutrality.test.js` failed on it anyway, together with the
two settings files that carried the same string.

Both facts were true: the directory had to be covered, and the core must not spell it. The seam that
resolves them is the one the rules already name — a `handoffDirs({ projectPath })` hook on the descriptor,
answered by Claude and by nobody else. Ten minutes, and the core knows nothing about `.claude`.

**A neutrality failure is not a request to weaken the list.** It is the question "whose knowledge is
this?", and the answer is nearly always a descriptor hook that did not exist yet.

## A rule established on one surface, and nowhere else (#444, #457)

#444 asked that no message shown to the user carry a raw filesystem error string. The fix held for the
listing it was filed against, the issue was closed with the acceptance box ticked, and the app went on
answering `EACCES: permission denied, open '<home>/…'` in a dialog on the very next screen — the Agent
Files tab, on the same class of file, one button along. The reading path had been sanitised and the
writing path had not.

An adversarial review found it. Nothing else could have: the four `catch (err) { return { ok: false,
error: err.message } }` blocks had no test over them at all, and a green suite says nothing about code
it never calls. The sweep afterwards ran through `main.js`, `projects/projects.js`, three usage probes,
two trust writers, the PTY spawn and the settings, variable and hook stores — every one written by
someone who had never heard of the rule, because the rule lived in one file's comments.

Then a second review found the sweep's own blind spots, which is the part worth remembering:

- **The guard only saw the shape the sweep already knew.** `error: err.message` has a field name in
  front of it and greps beautifully. `'Scan failed: ' + msg.error` does not, and that one was **live** —
  a scandir error under the user's home, painted into the status bar — while the guard reported success
  about the file it was in. The exemption written for that file even explained, wrongly, why its text
  could never reach a window.
- **A handler that does not catch is not safe from the rule; it is the worst case of it.** Roughly forty
  handlers had no `try` at all, and Electron serialises a thrown Error across `invoke` straight into the
  renderer's own `catch`. The sweep looked inside `catch` blocks, so those were invisible by construction.
  The fix is one wrapper around the registration rather than forty bodies — the version a later handler
  inherits without being told.
- **Counts written into prose go stale immediately, and this lesson said two different wrong ones.** The
  answer is the guard, which is why the rule now refuses to name a number at all.

Four things worth carrying:

- **A rule enforced by one fix is a coincidence.** The question after fixing a class of defect is not
  "is this file right now" but "what else is written this way" — and the answer is a grep, not a memory.
- **Then ask what the grep cannot see.** The first sweep was a grep, and it was still half the problem:
  it matched one syntax for one mechanism. Write down the mechanisms — returned, concatenated, thrown —
  before writing the pattern.
- **Scope the acceptance to the app, not to the diff.** "No message shown to the user contains a raw
  filesystem error string" was false the day it was ticked, and false again after the first sweep.
  Closing on the narrow reading leaves a checked box that is not true, which is worse than an open issue.
- **The guard has to be able to fail, and be shown failing.** `test/no-raw-fs-errors.test.js` derives its
  targets by walking `src/`, its exemptions carry reasons, an exemption that stops matching is reported
  as stale, and it runs its own patterns against every shape actually found in the wild plus the log
  calls that must NOT be flagged. A guard whose pattern has never been shown to catch anything is
  decoration — see the guard-shape lesson above.

And the thing that made it cheap to fix everywhere: the translation drops the message rather than
trimming it, so there is no per-site judgement about which part of a string is safe. Where the detail
matters it goes to the log. Dropping it in both places would have been the tempting version, and it
turns a support question into an unanswerable one.

## A measurement that cannot tell your code from the library's (#459)

The fix was one line of condition: clear a terminal selection when a re-wrap has moved the text under
it. Three live measurements were taken and reported as proof — a font-size change, a UI zoom, a sidebar
collapse, each one dropping the selection exactly as intended. All three were worthless.

xterm clears the selection itself on `rowsChanged`, and on nothing else. A font-size change moves the
column count and the row count together, so the library was clearing it before our line ever ran. The
control that was missing is the boring one: hold the rows constant and move only the width. That
measurement, taken afterwards, is the whole proof — 78 columns to 45, 53 rows to 53, a selection of 270
characters gone — next to its opposite, a raw `fitAddon.fit()` at the same shape leaving all 190
characters of it in place.

- **Before claiming a behaviour, ask what else could produce it.** Both the code under test and the
  library it sits on were plausible causes, and the measurement did not separate them. A proof that a
  fix works has to be a measurement the un-fixed version fails.
- **Read the library rather than inferring its behaviour from yours.** One grep of the bundled
  `xterm.js` for `onResize` answered it: `onResize(e => e.rowsChanged && this.clearSelection())`. That
  is now in the code comment beside the condition, because the next person to widen it to rows would be
  reintroducing something upstream already does.
- **Correct the record where the claim was made.** The issue comment had already been posted with the
  three worthless rows in it. Editing it to say so is cheaper than leaving a false proof behind for
  whoever reads the issue next.

The second half of the same issue cost two more rounds for an unrelated reason: **a window that is not
visible starves `requestAnimationFrame` entirely**, and the code path under test deferred to one. It
read exactly like a function that does nothing. `docs/ai/driving-the-app.md` carries the check.
## The same guard, four surfaces, and only the one asked about (#474, #476, #477)

#474 said containment was decided on the spelled path rather than the real one, and named three places:
the plan directories, the handoff directories, and the folder picked after a refused write. Those three
got the shared check, the acceptance box could be ticked, and an adversarial review found a **fourth**
implementation in `backend-resources.js` guarding read, write and delete of a backend's own files — with
a docstring making almost the identical argument, written by someone who had never heard of the new
module because it did not exist yet.

Two more surfaces followed, one issue each. That is the shape worth remembering: **an issue names the
surfaces its author happened to know.** The acceptance bullet even said "one implementation, used by
every caller that asks this question today" — and the honest way to satisfy that bullet is to go looking
for callers rather than to convert the ones the issue lists. `git grep` for the *shape* (`startsWith`
against a resolved root) found in minutes what three rounds of reading had not.

**And the reason given for leaving one out was wrong.** `vcs.js` was skipped on the argument that it
rejects symlinks outright and is therefore stricter. It is not: `lstat` inspects only the final component
of a path, and every directory above it was already followed by the OS. A junctioned subdirectory with an
ordinary file at the target passed the prefix check, passed the symlink check, and was read. A scope
decision defended by a technical claim is only as good as the claim — and this one was written into a
rules file, where it would have been trusted.

## A guard placed after the early return never sees the case it exists for (#476)

The first fix for the diff readers asked about containment *after* `lstat`. That looked right and closed
the case it was tested against. But `readWorkingFile` answers a missing file with an empty side — that is
how a deletion renders — and that branch returns before the check. So an existing file behind a junction
was refused while a missing one came back as `{ ok: true, text: '' }`: indistinguishable from a file
legitimately deleted inside the project, and never consulting the guard at all.

The fix is not a second check. It is asking a question whose answer does not depend on the thing that
triggers the early return: **containment of the DIRECTORY, before the stat.** A missing file behind a
junction is still a path out of the repository, and the directory is there either way.

The general form: when a function has an early return for "nothing here", check what the guards below it
never see. A guard that only runs on the success path protects the case that was already fine.

Neither of these was found by the suite. Both were found by a verifier told to be adversarial about a
specific function and a specific ordering — and in both cases the first report came back PARTIAL on work
that had already been live-checked, tested and called done.

## A blanket "open everything" defeats a rule it was never told about (#490)

Project settings gained a search box. The search force-opens every `details.settings-adv` so a hit inside
one is visible — code that predates the change and reads perfectly well on its own.

A backend's resources block is a `details.settings-adv`. It is also the thing #472 made lazy, because
listing five backends' resource directories on render was a filesystem walk per backend for lists nobody
had asked to see. And #490 had just put every backend's pane into the DOM at once.

So the first keystroke in the project search box walked the filesystem once per installed backend. Nothing
errored, nothing was slow enough to notice on a warm cache, and the whole suite was green — twice, because
the search path has no test at all and the laziness test only covers the click that opens one pane.

Two things to take from it:

- **A blanket operation over a shared DOM inherits every rule that DOM carries**, including the ones added
  after it was written. `querySelectorAll('details.settings-adv')` is a promise to know what every
  `settings-adv` in the app is for. It did not, and could not.
- **The cost of a rule is where it gets re-broken.** #472 removed exactly this cost; #490 restored it
  through a control that had never heard of it. The guard is now a condition in the code
  (`dataset.loaded === '1'`) and a sentence in `.claude/rules/renderer-settings.md` that describes the BEHAVIOUR
  rather than the intention — the previous wording said the search opens "one" disclosure, which is what
  the author meant and not what the loop does.

## `normalizeShortcuts` is not a migration, and a stored default is not a choice (#491)

Moving the command palette off Ctrl/Cmd+K needed one line: a new default. The first version shipped that
line, and on a real store the chord did not move at all.

The settings panel writes **every** binding whenever the global settings are saved. So anyone who has ever
pressed Save has all twenty-two frozen at whatever they were that day — and "there is a stored value" says
nothing about whether anyone chose it. Giving Ctrl+K back to the shell would have reached new installs only.

The obvious repair — treat a stored value that equals the superseded default as never-chosen — is worse
than the bug it fixes, and that is the actual lesson. `normalizeShortcuts` is not a migration that runs once
at upgrade time: it runs on every settings open, on every boot, and its output is written back on every
save. A comparison alone would therefore fire **forever**, so a user who deliberately rebinds the palette
back to Ctrl+K has that choice quietly undone the next time anything loads. A chosen Ctrl+K and an
inherited one are the same four fields; nothing in the value can tell them apart.

What tells them apart is a stamp: `_defaultsVersion` rides in the shortcuts blob, so the rewrite applies to
a table that predates the move and never again. **Before writing a migration into a normalizer, ask how
often the normalizer runs.** If the answer is "on every read", it is not a migration, it is a rule — and a
rule that erases user intent is a bug wearing an upgrade's clothes.

Both of these were found by a verifier reading the diff, not by the suite, and both were on work that had
already been live-checked and called done.

## The last record is not the last reading (#494)

Codex writes its rate limits into the transcript, and the reader took the last block it found. That is
the obvious reading of "only the newest figure is current", and it was wrong in a way nothing pointed
at: a session ENDS by writing a block with no windows in it at all, only the reason it stopped. So the literal last block was regularly a reason rather than a measurement, and taking it
threw away the forty-odd good readings sitting earlier in the same file.

The symptom was the worst kind. Not an error, not an empty bar — "no data yet", which the user reads
as *the app cannot tell*, while the backend had in fact said exactly what was wrong and Switchboard
had dropped it on the floor. The fix reads two things out of the file instead of one: the last record
that measures something, and the last record of any kind, the second only for its reason.

**Ask what a record MEANS before deciding which one is current.** "Newest wins" is a rule about
position; it answers nothing about whether the thing in that position is the kind of thing you are
looking for.

The same pass found a field that had moved under us — the credits pool changed from a percentage to a
balance with no total — and the honest answer there was to report no quota rather than invent the
denominator. A bar drawn from a number nobody has captured is worse than an absent bar.

## The fix that reproduced the bug it was closing (#495)

A `Stop` hook arriving while a prompt was still queued made a working session read as "Ready". The fix
reads the queue out of the transcript and holds the signal, and the reader did that by counting the
last 128 KB — a tail, because the file runs to megabytes and this is asked while the user waits.

The argument for the tail was written into the file as a comment, and it was persuasive: an enqueue
whose closure is out of frame is impossible, because the closure always comes later. It was also
incomplete in two directions at once. An enqueue that is still OPEN gets pushed out of view by the
very turn that is still running — 7 of 1570 real pairs are further apart than the window and the widest
is 985 KB — and, the queue being FIFO, a closure seen inside the window takes the oldest queued prompt
rather than the one whose enqueue sits beside it. Either way a queued prompt read as none, no hold was
taken, and the bug was back with the timeout that would have caught it never engaging.

Nothing in the suite could see it: every fixture was a handful of lines, so the window was never
reached. It took an adversarial review asking "construct an input where this under-reports", and then
a measurement over the real store to settle whether that input occurs.

Three things worth carrying:

- **A comment that argues an optimisation is safe is a claim, not a proof.** This one covered one of
  the two ways a window can cut a history and read as though it covered both.
- **A fixture that never reaches the boundary does not test the boundary.** The tests were meaningful
  about the logic and blind to the mechanism the feature exists for.
- **The cheap fix was possible only after removing a parameter.** The scan took the caller's cutoff and
  answered a yes/no, which made the result unique to each asker and therefore uncacheable. Reporting
  the newest instant instead, and comparing the cutoff afterwards, made one scan answer everyone — and
  a memo on mtime and size then removed the repeated read entirely. **An answer shaped around the
  question cannot be shared; an answer shaped around the data can.**

## Measuring downstream of the layer you are blaming (#513)

A cursor that flickered between the prompt and the position a TUI was repainting. The investigation
captured the PTY stream with `node-pty`, outside the app, and read the answer straight off it: the CLI
itself parks the cursor at its viewport origin and makes it visible there. Reported as an upstream bug in
the CLI, with byte evidence.

The owner then ran the same CLI in a plain console window. No flicker. Same binary, same version.

What the capture had actually measured was **ConPTY's output**, not the CLI's — on Windows a PTY sits
between the program and the recorder, keeps its own screen buffer, and re-emits a stream of its own. So the
bytes were real and the conclusion drawn from them was about the wrong writer. The second attempt blamed
ConPTY instead, and that was wrong too: the owner ran the CLI under Windows Terminal, which hosts its shell
through ConPTY exactly as the app does, and it was clean there as well.

Only the third measurement asked a question neither party could answer by being blamed: *what happens to
the bytes after they arrive*. Recording the PTY read boundaries instead of concatenating them showed the
redraw arriving in two reads a median of 14 ms apart, never once in the same read across 81 of them — and
the renderer wrote each read on the next animation frame, making the transient state a frame of its own.

Four things worth carrying:

- **A capture taken behind a translation layer is evidence about the layer, not about the program.** The
  fix for that is not a better regex over the same bytes; it is a second observation point.
- **Every backend was a control that controlled nothing.** Four other CLIs ran clean through the same PTY —
  but none of them uses the terminal's own cursor while it works, so none of them could have shown this.
  A control that cannot exhibit the symptom does not exonerate anything.
- **The discriminator was the one the owner ran, not the one that was instrumented.** Two of the three
  turns in this investigation were reversed by someone running the thing by hand for ten seconds.
- **An A/B across two versions can correlate perfectly and still not be the cause.** An older build of the
  CLI placed the cursor differently and the version cut in the rollouts lined up to the second with a
  binary replaced on disk. It was a real difference and it explained nothing about why one terminal showed
  it and another did not.

## The store already knew which events end a turn (#511)

A Codex turn interrupted with Esc left the session reading "Working" for ever. The cause was one event
nobody had told us about — `turn_aborted`, with no `task_complete` ever following it — and the issue asked
whether `error` and `shutdown_complete` leave the same hole.

That question was answerable without guessing, because the rollouts on the machine are the specification.
Counting event types across 29 of them: 776 `task_started`, 766 `task_complete`, 10 `turn_aborted`. The
difference is exactly the aborted turns, which both names the missing event and proves the list is now
complete. The same scan settled the other two: every `error` is followed by a `task_complete`, so it happens
INSIDE a turn that still ends normally, and `shutdown_complete` is written to no rollout at all. Adding
either "to be safe" would have announced idle while the CLI was still working — the failure the issue was
about, in the other direction.

Two things worth carrying:

- **A vocabulary spelled out in three places lets a fourth member past all three.** `deriveState` twice,
  `scanWindow`, and the parser's record each carried their own copy of "task_started or task_complete". The
  fix was one set and one predicate in the backend's own module; the three call sites now ask instead of
  remember.
- **A guess in the safe-looking direction is still a guess.** Not adding `error` needed the same evidence
  as adding `turn_aborted`. Both were checked; the code says which, and why, where the set is defined.

## Making a render cheap moves the risk to whoever reads its output (#516)

A full sidebar render cost 121–157 ms because 65 of 74 rows were built and then hidden inside collapsed
"N older" folds. Not building them took it to 9–16 ms, and every test stayed green.

What the tests could not see is that the sidebar's DOM is an *interface*. Session navigation, the grid's
card membership and the older-group's archive button all read sessions out of it, folded rows included. Two
of those were covered by keeping a fold built when it holds an open session — and the verifier found the
third case that rule does not reach: a session opened from the command palette or a bookmark passes no
render at all, so it had a tab and no row, and the grid gave it no card until something unrelated
re-rendered minutes later.

- **Before you stop rendering something, enumerate its readers.** Not the ones that draw it — the ones that
  *query* it. A hidden node is still a node, and code had been reading it for years.
- **"Keeps its row" is a render-time decision, so something has to trigger a render.** The rule was right
  and unreachable on the one path that mattered. A rule with no event to fire it is a comment.

## Six numbers, one number, and the instrument that lied (#519)

A perf hunt on the sidebar's busy indicators produced a tidy-looking table: baseline 716 ms of style
recalculation per 20 s, `steps()` 648, the `rotate` property 625, `contain: strict` 575, everything off
101. It read as "the spinner cannot be composited, so pause it". Every part of that was wrong, and each
error is one an instrument invited.

- **A duration compared across two runs of a LIVE instance is not a measurement.** Three runs of one
  identical configuration later measured 592, 748 and 879 ms. The whole table sat inside its own noise;
  only the 101 stood out, and that run happened to catch a quiet moment rather than a better setting.
  `perf-trace.js` prints what was animating in every run for this reason — two runs that do not name the
  same state cannot be compared at all.
- **Five "is it composited?" variants all ran with a main-thread animation still going**, so none of them
  could have shown a difference. The conclusion drawn from them — "no property choice helps" — was not
  something the data could say.
- **`LayerTree.compositingReasons` answers it in seconds.** The spinner was composited all along
  (`ActiveTransformAnimation`), and so was the pi icon (`ActiveOpacityAnimation`). The first fix paused the
  one animation that was already free and left the ones that were not.
- **A CPU profile blames `(program)`** when the cost is rendering, and 70 % idle with a busiest JS frame at
  0.5 % reads as "nothing to fix here".
- **Style recalculation was the wrong headline.** Across the pipeline the motion cost about 1.9 s per 20 s
  — paint, layerize, commit and GPU together — five times what the recalculation figure suggested.

What finally settled the design question was a measurement nobody had thought to take: **one running
animation costs what five cost** (69.9 recalculations per second against 72-77 for five, and 0.8 with
none). So reducing the NUMBER of animated indicators — the static dot, animating only the focused row —
would have saved nothing, and both had been weighed as if they would. The lever was zero animations in
a region, which is what the shipped fix does for rows nobody can see. With a long conversation open the
property turned out to matter as well: a painted animation cost a third of a core, the same motion by
`transform` a tenth of that (#999).

The rule that comes out of it: **before optimising an animation, ask Blink whether it is on the
compositor, and before comparing two durations, prove the two runs were in the same state.** Both take
seconds. Neither was done, and the reasoning built on top of them survived three rounds of confident
writing — including into a commit message that had to be amended.

## The app was answering its own reads, and three exclusions found it (#521)

The main process never reached idle: sampled once a minute for three hours, the renderer and the GPU
process both touched 0 % of a core in quiet minutes and the main process never went below 4.9 %. It was
posting a store reconcile every 612 ms — the watcher's debounce interval, so a flush was being scheduled
without pause — and nothing in the log said by what.

What found it was subtraction, not inspection. Three suspects, each excluded by measurement rather than
by reading code:

- **the renderer** — `window.api.getProjects` wrapped and counted: 0 calls in 30 s against ~48 reconciles
- **transcript writes** — not one `postFile` in the same minute as 98 reconciles
- **the VCS poller** — suppressed over alternating two-minute windows, median moved by −0.6 points

Then one `log.debug` of a variable the code already had (`changed`, in the watcher's flush) named it in a
minute: every flush was agy, never another backend. agy keeps one SQLite database per conversation, the
sibling match accepted `-shm`, and a `-shm` moves when a database is merely **opened** — including by the
reconcile that flush had just posted. Reconcile → open → `-shm` moves → "the store changed" → reconcile.
Five of those files had moved in the previous 90 seconds with no agy process running at all.

- **A watcher can be triggered by the reader it triggers.** The match was written for "a commit lands in
  a sibling without touching the main file", which is true of `-wal` and not of `-shm`: one says the
  contents changed, the other says somebody looked. Nothing about the code looked wrong, and the loop
  cost more than every other finding in that session put together.
- **The cheapest flush was the most expensive one.** An empty `changed` set posted `{}`, and `{}` is the
  UNSCOPED request — a full sweep of every backend rather than the one that moved.
- **A floor is invisible in a mean.** 5 % under three hours of ordinary activity is nothing in an average
  and obvious in a minimum. `perf-sample.js` reports the distribution for that reason.
- **The log line stays.** It is per-decision detail at `debug`, where the logging rules put it, and the
  next flush storm will name its store in a minute instead of a night.

## The measurement was right and the cause was wrong (#524)

A day after #521 the reconciles were still there — a median of 12 a minute, peaking at 34, each one a
walk over 963 `.jsonl` files. The first hypothesis was written up, filed as an issue, and was wrong: it
blamed the projects watcher, because a recursive `fs.watch` on Windows does report the containing folder
when a file inside it is appended to, and `src/watch/projects.js` reads any top-level event as "a folder
appeared or vanished".

What settled it was a distribution, not an argument. Over 46 minutes every one of 822 reconcile posts
landed a median of 651 ms after the previous file-lane post, and **none** in the 0-2 ms bucket. A reconcile
posted from the watcher's own flush runs in the same synchronous tick as that flush's `postFile` calls, so
it would show up at 0 ms. It never did. A read-only watcher on the real store confirmed it from the other
side: three minutes, 45 `.jsonl` events, one single top-level event — against ~44 reconciles in the log.

The real path was a loop through the renderer: a file reply is applied, main pushes `projects-changed`, the
sidebar refetches with `get-projects`, and `get-projects` queues a full unscoped sweep. The watcher branch
accounted for about 2 % of the traffic.

- **A plausible mechanism that reproduces in a probe is not the mechanism.** The `fs.watch` behaviour was
  real, reproducible, and almost irrelevant — it fires once every few minutes, not once per append.
  The probes behind the `fs.watch` finding are `scripts/fswatch-probe.js`,
  `scripts/fswatch-probe-rate.js` and `scripts/fswatch-probe-dirs.js`; the every-few-minutes rate came
  from the read-only watcher on the real store, not from them.
- **Timing distributions identify callers.** "Which code posted this?" is answerable without instrumenting
  the code, if two callers would produce different latencies and one of them is zero.
- **The issue was rewritten rather than deleted, with the correction as a comment.** The measurements were
  sound; only the attribution was wrong, and the next person deserves to see which was which.

Then it was closed anyway. The whole loop costs ~76 ms per sweep — 58-75 ms of gate walk in the index
worker plus 11.2 ms of DB work on the main thread — which at 15 sweeps a minute is 1.9 % of one core, or
0.1 % of a 20-core machine. Two follow-ups were measured before that decision: the UI-thread half is the
*smaller* half (a suspicion said otherwise), and the I/O argument does not hold either — 4.9M metadata
operations an hour sounds alarming and moves 569 KB/s, because NTFS answers them from cache.

## Counting the objects is not finding the leak (#525)

The renderer's heap floor — the minimum after GC, sampled once a minute over four hours — climbed from
9 MB to 43 MB while node counts stayed flat and RSS ended 11 MB above where it started. Listeners grew
too. None of that says what is growing.

Two heap snapshots 36 minutes apart said `+297 820 plain Objects, +191 281 heap numbers`, which still
names no code. The retainer walk did, in one run and identically for every sample:

```
size in Object  <-  [35448] in Array  <-  _glyphs in g  <-  [0] in Array  <-  _pages in f  <-  atlas
```

xterm's WebGL glyph atlas. Counted directly: 140 388 entries in the first snapshot, 189 399 in the second.
Six objects and four numbers per entry accounted for essentially all of the growth.

- **A snapshot answers "what", a retainer walk answers "who".** The kind of object is almost never
  actionable on its own; the container is.
- **Check whether the thing you count is shared.** Every WebGL terminal points at ONE atlas. Summing per
  terminal reported eight times the real number, and the first reading of this was four times too bad.
- **A string that looks like a smoking gun usually is not.** 553 strings named `unstaged` looked like one
  retained VCS payload per poll; the retainer walk showed all of them hanging off a single file list in the
  sidebar's cache. Current state, not a leak.
- **Half of it was self-inflicted, and that half was ours to fix.** Every reveal called
  `clearTextureAtlas()`, and a clear empties the atlas cache maps but never a page's `glyphs` array, so
  each re-rasterised glyph was appended while the old entry stayed. One clear plus repaint of a 58-row
  terminal added 1403 entries with the screen unchanged.

## The heal that could not simply be deleted (#525, #118)

Finding that our own clears drove the growth made the fix look obvious: stop clearing. It was wrong twice
over, and both were caught before shipping — the first by a rule file, the second by a reviewer.

`.claude/rules/renderer-terminal.md` records #320 as the previous attempt to relax exactly this protection after a
bench measurement, disproved by daily use within hours. That is why the clear became conditional rather
than absent: a merge rewrites texture coordinates under every other terminal, and only then does the
shared atlas have to be wiped.

The second error survived that. A gate that skipped the clear and repainted instead heals nothing:
xterm's WebGL renderer skips every cell whose code, fg, bg and ext are unchanged, so refreshing a screen
that did not change looks nothing up again. The healing was never the repaint — it was `_clearModel(true)`,
which `clearTextureAtlas()` happens to do as a side effect. The fix is to call the renderer's own `clear()`
on the branch that does not wipe.

- **When you remove a call, list everything it did.** The clear was reached for its shared effect and was
  relied upon for a local one.
- **A green suite and a driven measurement both missed it.** 3377 tests passed, and glyph counting showed
  the growth gone; neither can see a stale texture coordinate. Reading the library's source did.
- **The demo environment is a control group, not a stage.** Its terminals hold no content, so a visual
  check there proves nothing — the corruption test had to write synthetic coloured output first, then
  simulate a sibling's wipe by calling `clearTexture()` on the shared atlas directly.

## A comment can blind a guard, and the guard says nothing (#554)

Two source-scanning guards — `test/backend-path-neutrality.test.js` and `test/store-isolation.test.js` —
removed comments before reading the code, and did it in the order that breaks:

```js
src.replace(/\/\*[\s\S]*?\*\//g, '')            // block comments first…
   .split('\n').map(l => l.replace(/\/\/.*$/, ''))  // …then line comments
```

A `/**` written inside a **line** comment opens a block comment for that regex, and everything up to the
next `*/` disappears. Prose does this constantly here: `~/.claude/projects/**`, `src/backends/**`. Four
files lost real code before anyone scanned them — `src/app/hooks.js` 1060 bytes, `src/backends/cli-probe.js`
1030, `src/backends/rewrite-cwd.js` 811, `src/app/skills.js` 680.

Three things worth keeping from it:

- **Both affected guards are ones whose over-stripping HIDES violations.** They kept reporting success
  about code they had never read. A guard that sees less than it thinks is worse than no guard, because it
  is trusted.
- **The trap needs a second ingredient, which is why it went unnoticed.** A `/**` in a line comment is
  harmless on its own — the regex needs a closer. It only springs in files that also contain a JSDoc block,
  i.e. the documented ones.
- **It was found by measuring, not by reading.** The audit that raised it quoted byte counts; the counts
  were re-derived before anything was changed, and one of them turned out to be about a file the fix had
  already touched. Fixing the ORDER, not the four comments, is what makes the next `/**` harmless.

`test/helpers/strip-comments.js` is the one stripper now. Swapping the order was only half an answer, and
the second half is the more interesting one (#554).

**Neither order works, because the order was never the problem.** Line comments first stops a `/**` in
prose from opening a block, but a `//` inside a string is still read as a comment and a `/*` inside one —
a glob like `'~/.claude/projects/**'` — still opens a block. Measured over `src/**` when the fix landed:
the surviving shape hid 5269 bytes of live code in 27 files from the guards. The blunter reading is that
feeding the tree through it produced source that no longer parses in 88 of 542 files; that is how much
real code two regexes were cutting out. The fault is structural — a comment can be opened from inside
something that is not code — so the helper now walks the text once, knowing whether it stands in code, a
string, a template (including the code inside `${…}`), a regex or a comment.

Three things that made the replacement safe to make, and are worth copying:

- **A property, not a diff.** `test/strip-comments.test.js` asserts over the whole tree that everything
  the old shape left standing is still standing. A mistake in the scanner can then only leave a guard MORE
  text to judge — a loud false failure — never less. That is the direction a guard's errors have to point.
- **Both wrong shapes stay runnable as controls**, built at run time rather than written as literals. Each
  new case asserts what the scanner keeps AND that the old shape dropped it, so the file measures rather
  than describes.
- **The reflex is now refused, not documented.** `test/strip-comments-shape.test.js` fails when anything
  under `test/` or `scripts/` (#570) hands `.replace()` a regex that opens on a comment. It has **no
  exemption list** — the two places that legitimately need the wrong shape assemble it at run time,
  because a list is the thing that grows one plausible entry at a time. It immediately found two more
  hand-rolled strippers (`test/main-ctx-db-wiring.test.js`, `test/projects-wiring.test.js`) that a grep
  for the obvious pattern had missed, both spelling it `[^\n]*` instead of `.*`. A guard finds what a
  search for the shape you imagined does not.

Chosen over a lint rule for a dull reason: `eslint` is a devDependency, but there is no config, no `lint`
script, and CI runs `npm test` and nothing else. The gate that already exists is the one to put the check
in.

## A vendor changelog entry is a lead, not evidence (#531, #535)

`npm run backends:changelog-check` reads what the CLIs say they shipped. The very first issue it produced
was not reproducible: #531 said Antigravity 1.1.24 accepts comments in `mcp_config.json`, and the installed
1.1.26 answers

```
Error: failed to parse <home>/.gemini/config/mcp_config.json: failed to parse JSON config:
invalid character '/' looking for beginning of object key string
```

A JSONC path and a `jsonc-parser` dependency were built against the changelog and reverted against the
binary. The shape to build **if a CLI ever does accept them**: the backend declares which of its base names
are JSONC, and `validateContent` takes that answer as an argument — never "every `.json` is JSONC", which
would let a comment into a settings file whose parser rejects one.

Two more of the same family, both from #535:

- **A CLI at version X does not mean a store at version X.** Hermes migrates its database on open, so a
  machine updated but not yet used still has the old schema. What was measured as "a 0.21.0 store" was at
  schema_version 23 against that release's own `SCHEMA_VERSION = 30` — so every column recorded as "added
  by 0.21.0" had been there all along, and the ten it really adds were absent from the sample.
- **A grep hit is not an enumeration.** Searching for `INSERT INTO sessions` missed the path through
  `create_session` and produced a confident, committed, wrong claim that Hermes writes no child session
  rows. Its own test fixture said otherwise in three lines.

## The rare bug that was three mechanisms, and the last one is not ours (#100)

The Claude working-status line sometimes renders stacked: two spinner rows at once, the upper one
holding an older elapsed time. The marker to recognise it by is a turn with several background agents —
every time `✻ Waiting for N background agents to finish` changes its N, the previous frame is orphaned
as a permanent row.

Three mechanisms were proposed and only the first two were ours:

- **Not a paint.** `terminal.refresh(0, rows-1)` clears nothing, and neither does a `safeFit` that
  no-ops on an unchanged grid. Only a real window resize heals it, because a resize sends SIGWINCH and
  the CLI repaints its whole screen over the stale rows. So they are real buffer content that arrived in
  the bytes — which is what ruled out xterm.js#5801, the suspect the issue named for two weeks.
- **The in-box Windows ConPTY mishandled rapid cursor-up plus erase-line.** Fixed by running PTYs on
  node-pty's bundled `conpty.dll` (#114). Frequency dropped; it did not reach zero.
- **The remainder is the CLI's own redraw.** It clusters where the TUI inserts finished work *above* its
  pinned status area, so the next in-place redraw anchors its cursor-up against a scroll position that
  has since shifted. `anthropics/claude-code#13113` reports the same symptom in Windows Terminal, which
  runs the same conpty code as our bundled DLL. That issue is closed as NOT_PLANNED by an inactivity
  bot, not fixed.

**If this turns up again it is not a regression here.** Two app-side workarounds were weighed. The
user-triggered repaint — a nudge of the PTY by one column, cheap because the settle-repaint machinery from
#27 already exists — **has since been built** as the tab context menu's **Redraw** entry (#479); this
paragraph told a later reader not to build something that had shipped. The automatic nudge on every
busy→idle edge stays rejected: visible flicker after every turn, and mid-output resizes have their own
history in #27.

## Four obvious shapes for spawning a build tool, all wrong (#484)

Writing a wrapper around `electron-builder` looked like ten lines. Each of these was tried or reasoned
through first, and each is the shape somebody will reach for again:

- **`execFile('electron-builder', …)` does not run on Windows.** The bin is a `.cmd` shim, and Node has
  refused to spawn one without a shell since CVE-2024-27980 — `spawn EINVAL`. The extensionless entry
  beside it gives `ENOENT`. What works on every platform is `process.execPath` on
  `require.resolve('electron-builder/cli.js')`, which needs no shim at all. The same trap catches
  `npm` — and `require.resolve('npm/bin/npm-cli.js')` fails outright, because npm is not in
  `node_modules`.
- **`execFile` buffers.** It collects stdout to a 1 MiB cap and hands it over at exit, so a build would
  show nothing for minutes and a verbose one would die at the cap and look like a failed build.
  `spawn(..., { stdio: 'inherit' })` with an args array satisfies reflex 10's intent just as well.
- **The stamp and the artifact cannot be compared.** `build-info.json` carries the commit and no version;
  the installer's name carries the version and no commit. And the stamp is written BEFORE the builder
  runs, so a failed run still leaves a fresh one. The exit code has to be the authority.
- **Re-deriving the artifact's name copies the builder's own rule.** There is no `artifactName` for win or
  mac, and each platform's default differs. Modification time answers the same question everywhere:
  anything older than the run did not come from it.

**And the thing nobody was looking for.** CI bundled CodeMirror and not the PDF viewer, so every installer
it ever built shipped without `pdf-bundle.js` and the PDF panel was empty in them — with the reason only
in a console nobody opens. The guard that was supposed to cover this compared npm scripts to each other
and never read the workflow file, so it agreed with itself. That is the "invisible because nothing pointed
at it" shape again: the check and the thing it checked had the same blind spot.

## One set cannot bound both the walk and the answer (#594)

`worktree-dirs.js` walks a project's conventional directories and reports the real checkouts it finds. The
first version deduplicated with one `Set` on the raw path string. On a live demo instance it reported
**7 worktrees for 3 checkouts**.

The register holds one directory under several spellings — a cwd out of a transcript, a drive-letter case,
a trailing separator — so the same project is handed in more than once, and each spelling composes a
different candidate string for the same directory. Deduplicating on the string therefore deduplicated
nothing, and it compounds with depth: once per spelling of the project, then again per spelling of every
worktree above.

Keying that one set canonically fixed the count and broke the answer: **1 for 3**. A database written
before discovery stopped registering worktrees hands them in AS projects, so a checkout was already in the
set as a *starting point*, and its own discovery then read as a duplicate of itself.

- **What bounds the WALK is not what bounds the ANSWER.** `visited` stops one directory being searched
  twice; `foundKeys` stops one checkout being reported twice. A path can legitimately be in both, and the
  moment one set does both jobs it is wrong in one direction or the other.
- **Both numbers came from the log line, not from a test.** The module logs what it found and under how
  many projects; the tests that now pin both cases were written after the counts had already said
  something was wrong. A collector that does not say how much it collected fails silently in both
  directions — 7-for-3 is invisible in a UI that deduplicates downstream, and 1-for-3 looks like "the
  feature does not work yet".

## A new source riding an existing notification inherits its gate (#594)

The third sidebar row source was correct in the payload and never appeared on screen. `getProjects`
returned the row; the sidebar did not draw it until something unrelated happened.

`afterReconcile` pushes `projects-changed` only when the sweep reports the INDEX moved — which is right
for the two sources that existed, because both are made of rows the index writes. A worktree created on
disk moves no index at all: it is a directory somebody made, not a session anybody wrote. So the collector
ran, found the checkout, and the one notification that would have told the renderer was gated on a
question the new source cannot answer yes to.

- **A collector that rides someone else's notification has to say whether IT changed anything.**
  `refresh()` reports whether the answer MOVED, not whether a pass ran, and main pushes on that as well.
  Reporting "a pass ran" would have rebuilt the sidebar on every quiet pass — the opposite mistake, and
  the one that is easy to reach for because it needs no comparison.
- **The symptom is indistinguishable from "not implemented".** The payload was right the whole time, so
  every check short of opening the app agreed the feature worked. What found it was looking at the
  rendered sidebar after a launch that changed nothing else.

## Three signals that passed the suite and failed on the first click (#614)

The staged-prompt delivery must not type into a line the user is halfway through. Where that "halfway
through" signal was taken from was wrong three times, and every version was green.

- **`terminal.onData` is not "what the user typed".** It is everything xterm sends to the pty: the
  terminal's own answers to the CLI (device attributes, cursor position) and, because the default mouse
  mode keeps tracking on, a report per wheel notch. Reading those as typing held a staged prompt forever,
  silently. It is also not the only writer — a paste from the context menu and a seed insert go straight
  through `window.api.sendInput`, so text landed in the line that the signal never saw and a prompt was
  delivered on top of it.
- **A contextBridge function cannot be wrapped from the renderer.** The second attempt tapped
  `window.api.sendInput` at parse time. `contextBridge.exposeInMainWorld` hands over an immutable object,
  so the assignment does nothing AND raises nothing — `String(window.api.sendInput)` still said
  `[native code]` in the running app while every unit test passed, because a test's `window.api` is an
  ordinary object. **A fake that answers the question is not evidence the question was asked.** What
  works is one renderer-owned helper plus a guard that fails when a new writer calls the preload directly.
- **"Esc clears the line" is a claim about one CLI's composer, not about terminals.** It was measured
  false on the CLI it was written for: after Esc the text was still in the line and the delivery merged
  with it. Only a carriage return may be read as clearing — that is a property of the terminal. Everything
  else leaves the line dirty, which is the conservative direction: a hold that lasts too long is visible
  on the row and one keystroke ends it, while a merge spends the user's tokens on a sentence they did not
  write and no CLI offers an undo for a turn it has already answered.

The suite grew by ~40 tests across those rounds and not one of them could see any of it. What found all
three was the same five minutes in the demo: type into a live session, stage a prompt, watch the row.

## A sum that looked like a measure, and a spread that looked like nothing (#620)

**A total is not a level.** The health badge used cache-read tokens summed over the session as a sign that
the context was getting large. Every turn re-sends the whole cached context, so the sum grows by the
window's contents on each turn: on a 1M model it crossed its threshold while the window was 76 % free.
How full the window is comes from the LAST request's input divided by that model's window. Even "the last
request" had a trap: Codex reports an input of 0 right after a compaction.

**The window was guessed in three places before it was measured.** The transcript does not carry Claude's
`[1m]` variant, a catalog (Pi's) gave the `[1m]` value for models whose bare spec runs at 200k, and "new
models are all 1M" was true for the 5 line and false for Opus 4.6. Two minutes of `claude -p --model <spec>
--output-format json` per model, reading `modelUsage.contextWindow`, settled every one.

**A hook asked per row pays per row.** The first version of the Claude hook built its environment with
`{ ...process.env, ...opts.env }`. `process.env` enumerates slowly, and the sidebar payload asks the hook
once per session: 299 ms for 2 000 rows against 10 ms without it. Nothing in the suite times a payload; a
throwaway benchmark over fake rows found it before the demo would have. Read the one variable you need.

**And the verifier found the false badge three more times.** The hook was right; what it was ASKED with was not.
First the user's per-backend variables (an `ANTHROPIC_MODEL=…[1m]` set in Switchboard), then the same
variables written as `$VAR` references the spawn resolves, then the stored launch `model` option. In each
case the launched CLI knew it ran at 1M while the view asked about 200k. A question asked with different
inputs than the thing it describes was given is the same defect as measuring the wrong layer.

## A hedge that ignores rank turns late into never (#621)

E12 stopped taking the first spec that names a model and took the largest window among them, because
configuration is read as it is now and a bare spec may be stale. The trade was "a badge can be late, never
false". It had a case where late meant never: `opus[1m]` as a user default counted for a session its
project pinned to `claude-opus-4-6`, so a 200k session read against 1M for good. The CLI had taken the pin
over the alias, and the hedge could not know that, because it had thrown rank away.

Both obvious repairs threw rank away as well, and a verifier run showed each one raising a false badge.
Counting an alias only for the model it resolves to today broke the remap an alias exists for. Setting an
alias aside for an exact spec anywhere also set aside an alias the CLI had applied above the pin. The rule
that held asks what the CLI demonstrably overrode: an alias steps aside only for an exact spec that
outranks it.

**Before shipping a rule change like this, run old against new over the whole input space and explain
every answer that moved.** It was about a million combinations here, and every changed answer had the one
shape the fix was for. A handful of hand-picked examples cannot show that.

## A value a reader remembers needs its expiry next to it (#622)

The Claude reader kept "the last `/model` argument" and let it pick the model at once. It had one way to
clear it (a `/model` with no argument) and none for later evidence. A session that typed
`/model claude-opus-4-5` and was later resumed on Opus 5 read every following turn against 200k, although
the transcript already said the switch was over: a later turn ran on a model the spec does not name.

- **Every "last X" a parser keeps says what ends it**, not only what sets it, and later entries that
  contradict it count.
- **A changed meaning is a changed field.** No column moved, but stored rows still carried the stale value,
  and only a `PARSER_SCHEMA_VERSION` bump re-reads a finished session.
- **A gap written down as "not measured" can have a quick answer.** The in-flight case took one interactive
  session, and it found a second form of the command, a `system` / `local_command` entry, that the reader
  had never looked at. One command can take more than one form in the transcript: measure it typed mid-turn
  as well as at an idle prompt.
- **And one ordering is not the answer.** The first mid-turn run showed the switch held back until the turn
  ended, and the gap was written off as closed. With a prompt queued behind the turn, the same command was
  written at once, between two entries of the request still streaming — the exact case the gap described.
  When a CLI has a queue, measure with something in it.

## The measurement ran the relation backwards (#627)

The rule under test was "does a trusted folder above a project trust the project". The probe trusted a
project and then started a session in its parent — which asks whether a trusted CHILD trusts its parent, and
the answer to that is correctly no. It was written down as a measured negative, in a doc and in an issue
comment, and undoing it took a second round of measurements, a new inheritance path in the reader, a fourth
dialog in the manager and a comment that opens by retracting the earlier one.

- **Name the direction in the sentence you are testing.** "A trusts B" and "B trusts A" read alike in a note
  and are two different runs.
- **A negative result deserves the harder setup.** The positive case needed one more fresh directory; the
  negative one was cheap, which is why it was the one that ran.
- **A "not measured" list is safer than a measured wrong answer.** The honest gaps in the same commit cost
  nothing to close later; the confident negative had to be retracted in public.

## When the KEY stops being the path you were handed, every get/set pair changes (#627)

Trust is keyed by a repository's root, so one entry answers for every checkout of it. Changing only the key
derivation left the remap's `get`-then-`set` looking right and being wrong: un-trusting a gate the old path
only sat inside would have un-trusted every other checkout, and granting one the new path only sits inside
would have trusted a whole repository with none of the confirmation every other grant asks for. A verifier
found four such regressions in one flow.

The backend that knows the key rule is the only place that can decide those, so the move became a hook of its
own rather than two calls in the core — and each case got a test that fails without its guard.

## A MutationObserver reads the state NOW, not the state it was told about (#618)

The panes observer decides "shown or hidden" from `rec.target.style.display`. That is the element's
current style when the callback runs, not its style at the moment of the mutation. Re-opening a viewer
queues a `none` → `flex` pair, and both records read `flex`, so the hide was never seen. The observer only
opened a tab when none existed, so a re-open of a viewer that already had a tab did nothing, from #342
until #618. The #342 click tests missed it because the FIRST open worked. Collapse the records per element
and decide once from the current state, and click the second open too.

## A setting the feature cannot use falls back; a path the user named is refused (#623, #630)

Two surfaces ask where a project keeps its documents, and for years they disagreed. The handoff prompt
asked `convention-dirs.js`, which drops a `handoffDir` that leaves the project and names `.handoffs`
instead; the SAVE read the setting itself and answered "outside its project" for the same value. So an
agent was told one directory and the button beside it refused that very setting. Nobody noticed, because
each half is correct read on its own and no test loads both.

What settles it is not "route everything through one module" — that was already the rule, in CLAUDE.md,
written after the first time. It is the distinction the rule was missing:

- a **setting** the feature cannot use falls back silently. The user is not standing in front of it, there
  is no question on screen to answer, and the alternative is a prompt that sends an agent outside the tree.
- a **path the user just named** — the folder chooser after a refused write, the directory typed into the
  plan-convention dialog — is refused. They picked that one; writing somewhere else is not an answer to it.

Get that backwards in either direction and it looks reasonable. Refusing the setting is what shipped, and
it made the two halves contradict each other. Falling back on the picked path would silently move a file
the user had just pointed at.

Three things came out of doing it properly that the issue did not name. The escape guard was only half of
"unusable": a setting naming the project ROOT passed containment and is nonsense for both features — every
`.md` in the tree offered as a handoff packet, and a plans directory Claude refuses outright. An absolute
setting pointing INSIDE the project was handed on as it was and then joined to the root again, so the
prompt's absolute token was the two roots one after the other. And the same second reading existed one
setting over, in the plans convention, where the preview refused what the prompt fell back on — found by a
reader again, not by a test, which is why there is now a sweep of `src/` for either key, with `SECOND_READERS`
in `test/convention-dirs.test.js` as the only door out of it. An addition to that map is a claim that one
more surface may answer this question itself, and the claim has been wrong both times it was made.

## A dev restart that skipped the teardown, and a reloader that forgot most of the app (#665)

A dev run restarted after an edit and did not come back: the window was gone, the debug port was dead,
the log stopped, and it stayed that way until `npm run stop:dev`. The issue listed four suspects — the
single-instance lock, the debug port, the wrapper, a detached child — and the cause was none of them.

`electron-reloader` restarted with `app.relaunch()` and then `app.exit(0)`. `exit` skips `before-quit`
and `will-quit`, so the whole ordered teardown in `lifecycle.js` never ran. Reproduced on an isolated demo
run: with no terminal open the old process exited, and Electron's relauncher started a new one. With two
plain terminals open the old process lost its window and closed its port, and then it never exited. The
relauncher waits for the old process to die before it starts the new one, so it waited indefinitely.
Killing the old process by pid was enough for the relauncher to start the new one at once. The lock and
the port were released because the process died. Neither was ever held by a live instance in the way.

The same reproduction turned up a second defect. The reloader decided what counted as "main process"
from `module.children` at the line where `main.js` required it, near the top. `spawn.js`, `db/`,
`windows.js`, `lifecycle.js` and most of `src/app/` are required further down. A touch of `build-dirs.js`
restarted the app. A touch of `spawn.js` only reloaded the renderer and left the old main process
running, with nothing on screen to say so. That is the stale-code reading `driving-the-app.md` already
warned about, produced by the tool that was supposed to prevent it.

`src/app/dev-reload.js` replaced it. It restarts through `app.quit()` so the teardown runs, and it decides
by place: `src/renderer/**` reloads, the rest of `src/` restarts. One launcher behaviour stays: the
relaunched process belongs to Electron's relauncher and not to `npm start` or `demo:start`, so those exit
when the old process does. Changing that would take a supervising launcher, which is a separate decision.

## A cherry-pick without a commit cannot be aborted (#737)

**Symptom.** The worktree flow brings a step back with `git cherry-pick --no-commit`, so
the step lands uncommitted and is committed only after the click test. A dry run in a throwaway clone
showed what happens on a conflict: the file is left with conflict markers (`AA`), and
`git cherry-pick --abort` fails with "no cherry-pick or revert in progress".

**Root cause.** `--no-commit` does not create `CHERRY_PICK_HEAD`, so git has no operation to abort.
Getting back would take `git reset` or `git checkout --`, both banned in the shared tree.

**Why it was missed.** The rule said "on a conflict, stop and hand back to the user", which assumed
there was a clean state to stop in. Nobody had run the failure path.

**Invariant.** Before the pick, a read-only preflight (`.claude/agents/implementer.md`): the
step is exactly one commit; its files, listed with `--no-renames`, are clean in the main tree
(ignored files included) and identical in `HEAD` and in the step's parent. The first draft listed
files with plain `git diff --name-only`, whose rename detection reports only the new path: a step
that renamed and edited a file which `main` had also edited passed the check and still conflicted,
reproduced in a throwaway repo. With `--no-renames` both paths are listed and the check fails as it
should.

The same dry run measured the rest of the flow: the clean pick lands
staged without a commit; a foreign staged change elsewhere ends up mixed into the index, which the
pathspec commit keeps out; an untracked file at the same path makes git refuse without touching the
tree; a worktree under `.claude/worktrees/` resolves the main checkout's `node_modules`, so targeted
tests run there without an install.

## An id through a `data-*` attribute is a string, and a SHA nobody checked never goes away (#870)

Two defects of the session Changes feature passed their unit tests and showed on the first click.

- **A tick id came back from a `data-*` attribute as a string.** The strict integer validator on the way in read it as "not an
  integer" and replaced it with `null`, so the range picked on the timeline strip silently fell back to the default. The tests
  passed numbers straight to the function and never went through the DOM. Anything read back from an attribute is text: parse it
  at the edge, and click the control once.
- **A SHA taken from a transcript was trusted, so "gone" never fired.** The review point was used as recorded, without asking
  git whether the commit still exists, so a history rewrite produced an empty list instead of the "review point is gone" state.
  A recorded SHA is resolved first and accepted only when the full SHA starts with what was recorded (`src/app/session-changes.js`).
