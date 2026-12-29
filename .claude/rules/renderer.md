---
paths:
  - "src/renderer/**"
  - "src/shared/**"
---

# Renderer

Vanilla JS, **no framework**. Modules are plain `<script>` tags in `src/renderer/index.html` (load
order matters — `test/script-tags.test.js` guards it). Sorted into folders (`shell/`, `session/`,
`terminal/`, `views/`, `jsonl/`, `panels/`, …). DOM reconciliation via morphdom. Terminal =
`@xterm/xterm`. Diffs = CodeMirror, PDFs = pdf.js — **three esbuild bundles from two roots**
(`jsonl/codemirror-setup.js`, `views/pdf-setup.js`, and pdf.js's worker), all produced by
`scripts/bundle.js`, which since #484 is the one place their flags live and the one thing every start and
build path runs. Don't add a framework, a build step, or a bundle outside that script.

## THE RULE: on any renderer change, the click IS the test

The suite has no opinion about most of the renderer. A green run means "I have not broken the main
process", nothing more. `node scripts/drive-app.js console` is the four-second version of the click.

Two shipped-green disasters, both from #218, both the same shape — the moved block *defined* a name
something *outside* it still called:

- Pulling the tag lists out of `openSettingsViewer` left `settingsViewerBody` behind (an IIFE-level
  const, not a global). The entire Tags section died with a `ReferenceError` the instant the panel
  opened. **The whole suite passed** — 1488 tests on the day, a fraction of what it holds now.
- Cutting the shortcut rebinding out left `stopShortcutCapture` behind — and both `persistSettings`
  *and* the Cancel button call it. The panel looked perfect, the rebind showed in the button, and
  **Save threw for every setting** while **Cancel threw too**. Green again. Opening the panel
  found nothing; only pressing Save did.

So after any cut: **grep the moved file for every name it declares**, and expect more than one caller.

## Scope: a top-level `const`/`let`/`function` is NOT on `window`

It lives in the global lexical scope every classic script shares. One file's function can read (and
rebind) another's `let` — that is how the renderer has always been wired.

- **A reference inside a function resolves at CALL time** — tag order cannot break it. Only what runs
  at PARSE time (`let x = f()`, `document.getElementById(...)`, a top-level listener) needs its
  dependency already loaded. That distinction is the whole of "the load order carries meaning".
- **`window.foo` is not the same binding as a top-level `let foo`** — it shadows. Never "fix" a
  cross-file read by reaching through `window`, and never wrap a file that WRITES another's `let` in
  the UMD factory the pure modules use: the write lands on a window property the `let` shadows, the
  reader never sees it, and the suite stays green. (#218 measured this on `gridInteracting`.)

## Adding a file is a THREE-file change

The `<script>` tag, `test/fixtures/script-order.json`, and `ALLOWED_BINDINGS` in
`test/backend-integrations.test.js` — those guards iterate that map, not the directory, so a file
left out is silently unchecked. For app.js's siblings the tag and the script-order entry go in the
`index.html` set, not `settings.html` (app.js is not loaded there).

**Unless it is inside the bundle**, and then it is a one-file change with a different rule. A module
`import`ed by `src/renderer/jsonl/codemirror-setup.js` is esbuild's problem, not the script list's:
no tag, no `script-order.json` entry, and `renderer-no-undef` never sees it (the bundle is excluded
from every lint environment on purpose — see the CSP note below). It reaches the renderer only
through what `codemirror-setup.js` puts on `window`, so **the export is the seam** — add it there,
and reach for it as `window.foo` from a classic script, never as a bare global.

`src/renderer/jsonl/live-markdown.js` (#281) is the pattern: a CodeMirror extension that needs
`@codemirror/view` at parse time and therefore cannot be a `<script>`. Its wiring is guarded by
`test/live-preview-wiring.test.js` reading the source, because nothing else can.

## A new HTML PAGE is a different three-file change

The app has standalone windows beside `index.html`/`settings.html` — the changes window
(`changed-files.html`, #277) and the diff window (`diff-window.html`, #287). Each is its own environment
with its own script list, so adding one means: `PAGES` in `test/script-tags.test.js`, its own key in
`test/fixtures/script-order.json`, and its own `lintEnvironment(...)` test in
`test/renderer-no-undef.test.js`. Miss one and the page is simply unguarded — nothing fails.
**And every page loads `shell/presence-report.js`** (#673): review in a window of the app's own is presence,
and a page without the tag counts as time away. `test/presence-reporting.test.js` checks it over every
page in the directory (`rendererPages()` in `test/helpers/page-scripts.js`), so a new page without the
tag fails there by name.

Two things these pages do differently, both forced by the CSP (`script-src 'self'`, set in
`src/app/lifecycle.js`): the script is **external**, never inline, and `codemirror-bundle.js` is pulled in
**at runtime** (`document.createElement('script')`, the `loadCodeMirrorBundle` pattern) rather than with a
static tag. A static tag would put the minified bundle into that page's lint environment, where the browser
globals it uses (`Window`, `DOMRect`, `requestIdleCallback`) are not in the test's curated list and it fails
`no-undef` — `index.html` avoids this the same way. Reach for the bundle's exports as `window.createMergeViewer`
(member access), not a bare global, so the reference does not depend on the bundle being parsed at all.

`test/renderer-no-undef.test.js` (#228 follow-up) now catches the ReferenceError half mechanically:
it builds each HTML environment's shared scope from `script-order.json` — every top-level
declaration plus every UMD/window export — and runs eslint `no-undef` over each file. It does NOT
replace the click: it sees undefined names, not wrong behaviour (a rebind landing on a `window`
shadow, a stale header). eslint is a devDependency, not part of the shipped renderer.

## The header IS the import graph

A module cut out of a monolith has no `import` line to say what it reaches into — the header comment
is the only record, and nothing checks it. #218 shipped a header defect in six of sixteen passes,
four of them false claims (an undercounted caller, a stale tag count, "eleven" panes that were
twelve, "byte-identical" off by one byte, a free-globals register naming three of six, functions
attributed to the wrong file). Every one was caught by a reading verifier, none by the suite. Treat
any caller-count, dependency or "identical" claim in a header as unverified until checked.

## No backend id in the renderer

`src/renderer/**` contains no `if (backendId === 'codex')` and must not gain one. **Trust the guard,
not this line:** it claimed the renderer was clean for eleven issues while #212 counted 23
`|| 'claude'` fallbacks plus id branches. `test/backend-integrations.test.js` runs over every file in
`ALLOWED_BINDINGS` (id comparison check, literal counter, no-table-keyed-by-backend-id) — **read the
list there rather than a number here**: this line said "eleven files" while the map held dozens. Clean a
file → add it to `ALLOWED_BINDINGS`.

**A backend's FORMAT is the same rule, and no guard here can see it.** `test/backend-integrations.test.js`
looks for an id; `test/backend-path-neutrality.test.js` looks for a store layout. A regex over one CLI's
transcript markup carries neither, so it lives in `src/renderer/**` looking like a string helper and
nothing fails. #229 got that far twice: the rule for "this row is still only the `/clear` it opened with"
was written in Claude's reader AND beside the renderer, and the obvious repair — one copy in
`src/shared/` — only made Claude's grammar load in both processes, which is what that directory's own
paragraph at the end of this file exists to refuse.

The shape that holds: the BACKEND answers, the core carries the answer, the renderer reads a field.
`openedWithCommand` on the descriptor, stamped by `src/index/projects-view.js`, read as
`session.openedWithCommand` in `lib/continuation-title.js`; four backends decline until their formats are
measured, and `test/backend-parity.test.js` makes each of them say so. The test to apply before writing a
derivation here: **whose store does this answer come out of?** If the answer is "one CLI's", the renderer
may hold the ANSWER and never the derivation — a second backend then costs a line in its own folder
instead of an edit here.

**`window._defaultBackendId` is already resolved — never rescue it.** It is the stored target while
still launchable, else the first launchable, else `''` (`resolveDefaultTarget`). So
`_defaultBackendId || <anything>` means the `<anything>` is a bug. That is the whole of #225: sixteen
sites across eight files each patched the same value instead of fixing it once.

**A per-backend TABLE in the renderer is the descriptor's data in the wrong process.** The blurbs
lived in `backends-panel.js` as `{ claude: '…', codex: '…' }` — a new backend had to edit the
renderer to look finished, and one whose author forgot rendered a blank line. Declare it on the
descriptor and project it through `backends-list`. Same for artwork (`icon`), the Endpoint fields
(`endpointEnv`) and backend-owned extras (`integrations`).

## Only the main window announces (#390)

Every window loads the same shell, so every window runs the attention engine and the notification
funnel — and `set-badge` / `set-tray-summary` do not look at which window sent them. A window of its own
therefore sent "0 waiting" and cleared what main had just set.

`raisesAttention` in `shell/attention-engine.js` is the one answer to "may THIS window announce". It
gates the OS-facing surfaces — the badge, the tray summary, the native notification and the attention
chime — plus the away recap and its inbox entry (`shell/away-overview-view.js`, #402), which is not
OS-facing but is just as wrong coming from two windows at once. **Grep its callers rather than counting
from here**; this sentence said "exactly four" while there were five. **A new OS-facing surface has to consult it**, or it fires from every window. It deliberately
fails open — a missing identity answer announces — because a silenced main window is the worse failure.

Recording is not gated: a window of its own still learns and records everything about its own sessions.
What it must not do is announce.

**There is a third category, and #615 is the first thing in it: a DRAW inside a surface this window
holds.** The attention caption on the terminal (`terminal/terminal-attention-notice.js`) is neither a
record nor an announcement — it is painted on the `.terminal-container` this window mounted, for the
person typing into it, and a detached terminal is exactly where that person is. So it is reached from
`recordAttentionSignal` as well as `applyAttention`, and `raisesAttention` has nothing to say about it.
The line that decides which of the three a new surface is: **who else can see it.** The badge, the tray,
the notification and the chime leave this window, and the away recap feeds an inbox only main owns — all
of those consult the gate. A row in the sidebar belongs to the inbox, so it stays main's. Something drawn
inside a window's own terminal reaches nobody but the person at that window, and duplicating it in main
would be the bug rather than the rule.

## `openSessions` is NOT "the sessions this window holds" (#394)

It holds **mounted terminals**. In panes mode a dormant session is in the window — drawn with a Launch
placeholder, selectable, and still flaggable, because the flags outlive a pty exit (#259) — and it is
not in that map. One exception to that outliving: a session the USER stopped loses its "Needs You" flag at the exit
(#898, `onProcessExited` in `shell/session-ipc.js`), because the question died with the process the user just ended;
its unread reply stays. The same for one the APP ended (#943: a task cancelled, timed out or left by its caller), which main
says with the exit (`how.endedByApp`, set by `stopSession`'s `byApp`), never a backend id or a task's kind. The user-stop mark is per window, so a Stop pressed in a detached window does not clear it in main. `window.sessionIdsInThisWindow()` (`shell/detach-window.js`) is the answer: the panes
layout when panes mode is on, `openSessions` otherwise. It was derived twice before it was named, and
the second derivation got it wrong.

**And a mounted terminal is not what makes a session THIS window's (#514).** `rekeySessionState`
(`shell/session-ipc.js`) used to refuse the whole re-key on a missing `openSessions` entry, which threw
away the half that has nothing to do with a terminal: `sessionMap`, `pendingSessions`,
`launchExitedSessions` and the pane tabs are keyed by the session id whether or not one is on screen.
For a backend that adopts its own session id (`src/watch/adopt.js` — Codex, Pi, agy) main drops the
launch id from `activeSessions` in the same breath, so **no later `process-exited` can name that id
again**: a row left on it asserts `running` through `getSessionStatus`'s pending branch
(`pendingSessions` minus `launchExitedSessions`) for the life of the window. That branch is read by the
sidebar row, the tab strip dot AND the grid card — all three go through `getSessionStatus`, which is why
they were wrong together — while the pane's placeholder asks `sessionIsLive` (`activePtyIds`) alone and
was the one surface telling the truth. Gate the terminal half on the entry; move the id-keyed half
regardless.

**The exit is a fact, not a hint: it lands in `activePtyIds` at the push.** That set is the one answer
every status surface reads, and it used to be written by the 3 s/30 s poll alone — so main's push and
the poll's answer described the same moment at two different times, and anything repainting in between
kept a Running that had already been retracted. `onProcessExited` deletes the id now, the way
`confirmAndStopSession` already did for a user stop. This is not a second reading: the poll still owns
the set and replaces it wholesale on the next tick, which is what heals a relaunch.

## The session sidebar is part of the terminal's container (#817)

`session/session-sidebar.js`, spec 43. It is a child of `.terminal-container`, so three things follow.

- **Room comes from padding, not from the box.** FitAddon subtracts `.xterm`'s own padding, so the open sidebar is that
  padding (`.xterm-viewport` gets the same inset) and `safeFit` needs no change. The container keeps its size, so
  `scheduleObservedRefit` sees nothing to do: a change of width refits through `fitAndScroll`.
- **A handler on the container sees clicks in the sidebar.** Right click, mouse release and wheel each return early on
  `.closest('.session-sidebar')`. A new handler on the container makes the same check, or a click in the sidebar acts on
  the session.
- **Anything anchored to the container's right edge moves with it** while `.sidebar-open`, as the background list and the
  search bar do.

## An `openSessions` entry may have NO terminal (#568)

A session whose backend declares `transport` is mounted by `createConversationEntry`
(`session/conversation-view.js`), reached through `createTerminalEntry` so every launch path gets it.
The entry carries `terminal: null`, `fitAddon: null` and `conversation`. **Nearly every site that touches
`entry.terminal` checks it first** — fit, repaint, WebGL, font, theme, scrollback, the exit banner — and a
launch error is written through `writeEntryError`, not `entry.terminal.write`. A new site that reaches for
the xterm without asking crashes on exactly the sessions nobody tests by hand.
**The three sites that TAKE the caret on activation each fall back to `entry.conversation.focus()`**: `showSession` (single
layout), `focusGridCard` (#636) and `applyPendingFocus` in `views/panes-view.js` (#649) — the last is the
only focus path panes mode has, because `showSession`'s panes branch deliberately takes no focus (#425).
Before #649 it called `entry.terminal.focus()` unchecked inside a `try/catch` that swallowed the
`TypeError`, so the caret went nowhere and nothing said so. A `try/catch` around a surface call is for a
DISPOSED surface, never for a missing one. The sidebar's refocus after a morphdom pass (`shell/sidebar.js`)
restores only a terminal on purpose: a text field with the caret counts as the user typing there. Do not read
this list as a promise, grep for `entry.terminal.`.
It detaches, moves between windows and gets a grid card like any other session (#636): the two refusals
that said otherwise were the first version's cut, and the reason under the detach one — "a detached window
mounts by replaying its PTY" — had stopped being true, because `createTerminalEntry` is the one place that
chooses a surface and `attachEntrySurface` loads the conversation from the runtime instead of from a
replay. Its input is a text field, and **`insertResolvedText` asks the entry for a `conversation` before it looks at the terminal
it was handed** — a picker opened there gets an anchor object, not an xterm, so a new insert path that
reaches for `terminal.paste()` first would send the text down the pipe as keystrokes nobody submits.

## A working backend is the control, not the thing to normalize away

When a request says a terminal interaction already works in one backend, write the behaviour matrix
**before** changing shared xterm handling: one row per backend, current owner (TUI/PTY vs xterm), desired
owner, and evidence. The working row is the regression control and must still work after the change.

Bare terminal keys are application input unless a backend descriptor explicitly gives them to
Switchboard. Never intercept an unmodified key globally because another TUI does not use it; full-screen
TUIs own history, overlays, lists and user-customizable bindings that xterm cannot see. Build the neutral
descriptor seam first, then declare every backend's answer. Unknown answers fall through to the PTY.

Verification must prove both directions: for a PTY-owned key, no `preventDefault`, no xterm scroll and the
key reaches the TUI; for an xterm-owned key, the PTY receives nothing. A source-regex test is only a wiring
guard, not that behaviour test. Live-check the previously working backend as well as the backend that
motivated the change — testing only the new success path is how a regression gets called consistency.

**PIN THE ANSWER PER BACKEND, or the next change will move the ones it was not aimed at.** This went
wrong twice in opposite directions on the same keys: once by giving every backend to xterm (which took
the key from the only backend that already worked), once by giving every backend to the PTY (which left
the two backends the request was actually about with a key that does nothing). Both passed their tests,
because both tests asserted the shared branch rather than each backend's outcome.

`PAGE_KEY_TARGETS` in `test/terminal-page-scroll.test.js` is the shape that stops it: one entry per
backend, so changing any backend's behaviour fails by name and has to be spelled out. A per-backend
capability gets that table; a blanket assertion over all backends (`for (…) assert.equal(x, 'pty')`) is
the same defect written as a test — it passes precisely when everything was moved together.

**And do not fill such a table from a CLI's documentation.** Every wrong entry in both rounds came from
reading a keymap; every correct one came from pressing the key in a live session and watching both
directions. Where a backend was not measured, leave it on the value it already had and say so — an
unmeasured backend is out of scope, not a default to guess at.

**A descriptor declares what its CLI does with the key; it cannot declare which RENDERER that CLI is
running** (#558). Claude has two — classic draws inline on the normal buffer, so the conversation is
xterm's scrollback; fullscreen draws on the alternate screen, where the conversation is the CLI's and
PageUp/PageDown are its own documented half-screen scroll. And it moves between them **by itself**:
after two fullscreen sessions fail to start it switches that machine to classic until the CLI is updated
or told otherwise. Measured on one machine on one afternoon: four long-running sessions on `normal` with
226-2470 lines of scrollback, a fresh one on `alternate` with `baseY: 0`.

**And this app was causing some of those failed starts** (#560). A fullscreen session counts as started
only once it has drawn a frame and survived; a fresh spawn used to arm the reattach path's redraw nudge
too, so the CLI met three geometry changes inside its first 150 ms while drawing that frame. It no longer
does — `.claude/rules/main-process.md` carries the rule and `test/spawn-first-resize.test.js` the guard,
and the remaining half (four CLIs plus a cold scan starving the first frame) was **#567**, now
closed: the scan's writes stream a folder at a time, and an ordinary launch is gated by folder (#589). It belongs in
this file because the symptom lands in this file's territory: nothing in the renderer is wrong when a
user's conversation suddenly appears in xterm's scrollback and the page keys change meaning.

So a `viewport` declaration alone is wrong for whichever half is on the alternate screen, and wrong in
the expensive direction: `scrollPages()` moves nothing there, and the key that IS that user's only way
to page their conversation never reaches the CLI. That is #410's mistake in a new disguise. The routing
therefore asks `buffer.active.type` at the press, and a key whose conversation is not ours falls back to
the application — the same default an unknown declaration gets, for the same reason. **Read it live**:
the buffer can switch partway through a CLI's start, so a value captured at mount describes the startup
screen.

## A fold must not be able to hide something that is running (#598)

The sidebar's worktrees fold groups a project's worktrees under one caret. A worktree with a RUNNING
session is rendered **beside** it, never inside — the same split `processProjectSessions` already makes for
sessions, where `item.running || item.pinned` goes into `visible` and can never land in the "N older"
bucket. The first attempt held the fold open instead when a child was running, and that is a rule one
click beats: the collapsed state is carried across every render, so a single click would have hidden a
running worktree until its session ended. Structure, not a rule.

**A fold that defaults OPEN needs its state carried in BOTH directions by `preserveSidebarState`.** The
clauses there carry "the user opened it", which is the whole answer for a fold that defaults closed and
reopens a user's collapse on every render otherwise. The worktrees fold copies `display` and toggles
`expanded` explicitly for that reason.

**The review rows under their caller follow the same rule (spec 39), and so does a task row that is in its caller's list
(spec 41).** A writing task's row is in its worktree's block instead, never in the caller's list; the caller reaches it
through `taskChildIndexOf` (`sidebar-state.js`) and its "N tasks" pill, whose reveal (`revealStartedTask` in
`sidebar-events.js`) is one more reader of the sidebar's rows in the #516 sense: a row in a closed "N older" fold is not
built, so the reveal opens that fold through its own toggle and looks again. A closed review fold hides only rows with
nothing running, and a running review makes its caller's item running, so the caller never lands in "N older" with a
running child. The caller's item also carries its reviews' ids, so an OPEN review behind a folded caller keeps its row
(#516). `nestReviews` in `shell/sidebar-state.js` decides, `appendReviewChildren` in `shell/sidebar-subagents.js` draws.

**Where the fold is INSERTED is three constraints, and each one is a bug if you get it wrong.** It goes
before both the `.sessions-more-toggle` and the `.sidebar-orphan-subagents` anchor (the orphan group is
appended last in either shape); it matches DIRECT children only, because `appendSubagentChildren` drops
carets of its own into that list; and it sits INSIDE `.project-sessions`, because it is part of the project's session list. Project
collapse hides every sibling after the header (`.project-header.collapsed ~ *`, #744), so a row placed
between the header and that list (the VCS badge row, the second line) folds with it as well.

**What "a project's worktrees" means has widened twice since, and the fold holds both.** Since #586 a
worktree of a worktree is in there too, flat at one level — it attaches to the top-most project and is
named `agent-a / hotfix-1` by `worktreeLabelOf`, because the indentation no longer says where it sits.
Since #594 a fold row need not be backed by any session at all: the third row source is the worktrees a
project holds on disk, so `processProjectSessions` can return a row with an empty session list and the
header still carries the new-session, hide and delete buttons.

## A new control inherits NO styling

A button with only a behaviour class renders as the browser's native control — a white box with
black text next to your styled ones. Reuse an existing class (`.settings-action-btn`,
`.new-session-secondary-btn`, `.backend-btn`, …) or add one; never ship a bare `<button>`. Same for
popovers and overlays. This has bitten repeatedly — most recently `.worktree-delete-btn` (#597), which
had **no rule in `style.css` at all** and shipped as a light box with a black glyph, 14 × 19.5 px, next
to two 16 × 16 transparent siblings in a dark sidebar. Nothing failed; it simply looked wrong to whoever
opened that project.

**And when you fix one, check what the ROW's hover does to it.** Those three buttons used to be hidden
until `.worktree-header:hover` revealed them, and that rule outranks a button's own `:hover` on `opacity`
(three compound selectors against two) — so a hover on the button was capped at the row's value. The old
rules answered that with `!important`. Making the controls permanently visible let the row rule go
entirely, and the `!important`s with it: a specificity fight is a smell that two rules are trying to own
one property.

**A dialog carries `role="dialog"`, `aria-modal="true"` and a name** (#966). A sidebar render gives the focus back to the terminal unless a
dialog is open, and `aria-modal` is how it knows one; without it the next Enter or Escape goes to the CLI.
It also keeps the focus (#978): `trapControlDialogFocus(overlay, dialog)` once it is on the page, and the release that answers after
`overlay.remove()`, on every way out. `test/dialog-modal-markup.test.js` finds every `overlay` hung on the page and checks both.

**A key has one owner (#979).** A dialog's listener on the document asks `dialogOfKey(e) !== overlay` first, or it answers the Escape
meant for a confirm on top; a view behind asks `dialogOfKey(e)` before it takes an Escape, or it closes with the dialog. Enter for the main
action is `isMainEnter(e)`: on a button Enter presses that button, Cancel too. `test/dialog-keys.test.js` checks the dialogs, not the views.

**A dialog that holds work must not be dismissible by accident.** A stray backdrop click or a
reflexive Escape closes a `showControlDialog` — fine for a question, wrong for anything holding
something the user cannot get back (a handoff packet an agent spent tokens writing). Pass
`dismissible: false`, or ask before discarding.

## An action that depends on FOCUS means `activeSessionId`, and it says which one (#473)

The command palette lists what the app can do, and since #473 some of that depends on what has focus —
"write a handoff" is the first. Two decisions there, and both are the kind a later action answers
differently unless it is written down.

**Which session it means is `activeSessionId`, never the DOM focus.** `setActiveSession` in app.js is the
choke point every focus path funnels through — tabs, grid cards, pane focus, the attention inbox — so it
stays right while the caret sits in the sidebar, a settings field or a plan view. A rule that read the
focused element would go blank exactly when someone is reading a plan and decides to hand over.
`focusedActionSession()` is that rule, in one place; a second focus-dependent action calls it rather than
deriving its own answer.

**What keeps it unambiguous is the ROW, not the rule.** The action names the session it is about (`Write
a handoff for “…”`). That is why `title` and `group` in `registerCommandAction` may be functions: they are
resolved per open, like `available()` already was, because the subject is not knowable at registration.
A resolver that throws or returns nothing falls back rather than dropping the row — failing to name itself
is not a reason for an action to disappear.

**Offered when it applies, absent when it does not.** `available: () => !!focusedActionSession()`. An
action offered everywhere and failing on use is the shape this replaces. Ask again inside `run` as well:
the palette may have been open while the session ended.

`paletteMetaWithDate` (palette-core.js) belongs to the same family — one answer to "when was this last
changed", worded through `formatDate` so a picker row reads like the Plans list rather than inventing its
own wording (#475).

## A window that writes a setting must apply it ITSELF, and the settings window is a snapshot (#146)

Two invariants that everything writing a setting from the renderer depends on, and neither is guessable
from the code that does it.

**`broadcastSettingsChanged` excludes the sender** (`src/app/windows.js`). So the window that made the
change is the one window that does not hear about it — the settings screen has always applied its own
save locally, and it looked like belt and braces until a second writer appeared. The welcome tour calls
`reapplyGlobalSettings()` after every write for that reason; without it the display mode, the sidebar
numbers, the close behaviours and the shortcuts are written correctly and appear to do nothing until the
next launch. `notifySettingsChanged()` beside it is for the OTHER windows. Since #829 the broadcast goes to
every window of the app but the sender, so a detached window, which loads this same shell (#390), runs the
whole `reapplyGlobalSettings` live. Before #829 it listened and was never sent anything, and took a global
setting at its next start. **So `reapplyGlobalSettings` runs on every global write anywhere** — a section moved
in a session sidebar included — and a step in it that is expensive must run only when its value changed
(the GPU switch does).

**The settings window never re-reads.** It is seeded from the blob when it opens, and the renderer's
`onSettingsChanged` registrations are in `app.js` and the welcome tour, neither of which `settings.html` loads. So it holds a
snapshot for as long as it is open, and its Save wrote that snapshot back over anything another writer
changed in the meantime. That is why the tour closes when Settings opens rather than sitting beside it —
and why a third writer has to answer the same question before it exists.

**Both Saves compare since #977** (`keepNewer`), because an install sends the user into the main window with the settings
hidden behind it: a key that still holds what it was filled with, and that the stored blob has changed since, keeps the
stored value (`test/settings-save-snapshot.test.js`). An edited field wins. Two limits: an object value
(`runningInbox`, `backendDefaults`) is compared as a whole, and a global default is known only for a field filled through
`fieldValue` (the tray icon sets its own, from what its controls show).

## The settings screen: grouped by subject, counted, and closed by default (#471, #472)

Three things there are decisions rather than styling, and each is the kind a later change undoes without
noticing.

- **A category is a subject, and its name says which.** `settings-global-html.js` holds one
  `<section class="settings-cat" data-cat="…">` per category and a nav button per section; the nav
  switching is generic, so adding a category is those two. A field goes where its subject is — the reason
  this rule exists is that Terminal accumulated documents, editor settings and secrets under a heading
  that sounded plausible, and held 26 fields when the screen said 10.
- **Both scopes have the nav since #490**, and one function wires it (`wireTwoPane` in
  `settings-panel.js`). It queries `.settings-nav-item` / `.settings-cat` on every use and delegates the
  clicks, because the project scope grows an entry and a pane **per backend** after main has answered —
  a list captured at wiring time leaves every one of those dead. The project nav's BACKENDS group is
  built by `addBackendNav` from what `backendsPanel.mount` reports (`onBackendPanes`), never written down.
- **The counts beside the names are counted** — `settings-panel.js` fills them from each section's
  `.settings-field` elements after the markup is in. Do not write a number into the markup; the ones that
  were there had been wrong for a while. A category another module fills in later counts nothing and
  shows nothing. `data-count-own="1"` opts an entry out: a project's backend shows how many launch options
  it **overrides**, because every backend has the same fields and that is the question the screen answers.
- **A field's text is one short line; the rest sits behind the "?" toggle** (`.settings-help` / `.settings-more`, `bindHelp`
  in `src/renderer/lib/model-choices.js`). Do not write a paragraph under a label; `test/settings-short-text.test.js`
  refuses it (spec 26, #919).
- **A backend's resources are read when its pane is SHOWN, never before.** A filesystem walk per backend
  before anyone has looked is what the closed disclosures avoided until #490, and the pane keeps that
  promise a different way: `showCat` fires `settings-cat-shown`, the pane opens its own disclosure, and
  `bindLazyResources` fetches on `toggle`. One backend's walk, never every backend's. No remembered state,
  so two people looking at one project see one screen.
  **The search is the hole in that** and it is guarded, not assumed: `applyGlobalSearch` force-opens every
  `details.settings-adv` so a hit inside one is visible, and `.backend-resources` is a `settings-adv`, so the
  first keystroke would have opened all of them and walked the filesystem once per backend. It now force-opens
  a resources disclosure only when `dataset.loaded === '1'` — one already read has nothing left to pay, one
  nobody has opened stays closed and is not searched. Any future "open everything" over the settings DOM has
  to answer this same question.
- **The Plugins group is one module in both windows (#803, spec 40).** `panels/settings-plugins.js` writes its nav
  head, its sections and its wiring; `panels/plugins-views.js` draws Plugins, Apps and Skills, and
  `panels/settings-external-mcp.js` the MCPs and the Marketplace, all over `panels/plugins-kit.js` so the list-to-detail
  behaviour cannot drift. Agents, Commands and Rules (#823, `plugins-agents`, `plugins-commands`, `plugins-rules`) are
  `panels/plugins-resources.js` over `pluginsViews.mountItemView`, the Skills page's own builder with another door, so the
  editor, the conflict UI, New and Delete exist once. Category ids: `plugins-plugins`, `plugins-apps`, `plugins-skills`, `mcp-addons`
  (Marketplace, the #790 id kept), and for MCPs `mcp` in a project window, `plugins-mcps` in the global one. A deep link
  `{ cat }` must name one of `SETTINGS_SEED_CATS` in `src/app/windows.js`; `test/settings-plugins.test.js` compares that
  list with the renderer's both ways, so a new view id goes in both.
  - **Instructions (#823, `instructions`) is NOT in this group**: its own nav item and `panels/settings-instructions.js`, the same
    `mountItemView` with the instruction doors (spec 44). The id is in `SEED_CATS` like the others.
  - **The views read on their first `settings-cat-shown`, never at bind** (`pluginsViews.bindLazy`). Their nav badge
    is `data-count-own`, the view's row count once it has read; a new view follows both rules.
  - **A view can hold unsaved work, so anything that drops the screen asks `pluginsMayLeave` first** — Cancel, Save,
    Apply, Hide, Remove, the search, both hand-offs. A new action that rebuilds, closes or replaces the window joins
    that list. `leave()` reaches every kit view through `pluginsKit.viewsIn(body)`, never a list of names.
- **The Marketplace's PATH check and project list run on the category's first `settings-cat-shown`** (#790, spec 38), when the catalog has entries (none since #977), and so does the registry's first page, always,
  so `bindAddons` is bound before anything can show the category (in the global window before `wireTwoPane()`, in a
  project window inside `settingsPlugins.bind`). Its "Add to project" in the global window hands a catalog id through
  the URL as `addon`; settings-window.js turns it into `window.__SETTINGS_SEED__`, and the project branch takes and
  clears it once, so Apply's rebuild (no reload) does not reopen the form. In a project window it opens that window's
  own Add form instead (E9).
- **An action that takes the screen's SUBJECT away closes the screen (#565).** Hide Project and Remove
  Project are the two; `closeAfterProjectAction` flashes the pressed button and calls
  `closeSettingsViewer`. Neither staying nor going "back to the project list" is on the table: every field
  writes to `project:<path>` and every BACKENDS entry describes a project that has just left the list, and
  the scope is settled once from the URL while the window loads (`settings-window.js`), so this window
  holds no list to land on.
- **This panel runs in `settings.html` and nowhere else.** `#placeholder`, `#terminal-area` and the
  viewers belong to index.html, and the panel stopped being an overlay in that page at #365 — which is why
  `openSettingsViewer`'s hide loop is null-safe. The close path was not, so Remove Project hid the viewer
  and then threw on the null: an empty window, no confirmation, no error, and the reason #566 looked like
  nothing at all had happened. **`toast` is not here either** — it lives in app.js, so
  `typeof toast === 'function'` is quietly false and anything reported through it reaches nobody. Say it
  with `showControlMessage`, which both windows load.

## The Stats sidebar list is not the session list (#877)

`#stats-content` (the Stats tab's project list, `renderStatsSidebar` in `views/stats-view.js`) lives outside
`#sidebar-content`, so the session list's morphdom and `preserveSidebarState` rules above do not apply to it. The list
is replaced as a whole on each answer and returns at once when `#stats-content` is not shown. Do not route it through
the session sidebar's render path (spec 48).

## Panes mode hosts the app's own view elements (#310, #342, #311)

In `sessionDisplayMode: panes`, a tab whose kind is not `terminal` does not build a view. `VIEW_KINDS` in
`views/panes-view.js` is the list; read it there rather than from here. **Two flavours, and mixing them up
is how the app loses its only preview panel:**

- **Singleton kinds** (`jsonl`, `plan`, `stats`, `projects`, `variables`, …) — the tab **moves
  the app's single existing element** into the pane and hands it back to the exact slot it came from on
  close. Those MUST be parked at home before a rebuild, or `replaceChildren` destroys them.
- **Instanced kinds** (`preview`, `diff`, since #311) — one instance per thing shown, built by
  `file-panel.js` (`createPanelInstance`) and keyed `<kind>:<ref>` (the session plus the file path / diff
  id, #619 — panes-view treats a ref as opaque and never takes it apart). They have **no
  home**: created with their tab, destroyed with it, so they must never go through `viewHomes` /
  `releaseViewElement` / `hideViewElement`.
- **A `diff` has no tab at all since #398.** It rides with its session's tab (`buildPane` asks
  `filePanelReviewHostFor`), because a review is read on top and answered in the terminal underneath it —
  the accept/reject buttons are the CLI's. Several reviews of one session share that surface and are
  paged, with a counter, because the bridge dispatches tool calls without awaiting the previous one. The
  obligation that comes with having no tab: **whatever takes the surface away must answer the review** —
  the session's tab close, the pane close, an answered review freeing its own surface. Every path that destroys a diff instance has to ANSWER it
  (`mcpDiffResponse(..., 'reject')`) unless the CLI already decided — otherwise its `tools/call` hangs for
  ten minutes. `docs/specs/16-panes-mode.md` §4.3 has the full rule set.
  **Over a session with a composer (an entry with `conversation`, no terminal) the review is hosted in the conversation's message area** (#913): `buildPane` appends it to `entry.conversation.reviewSlot` (`.conversation-log-wrap`) with `pane-review-above-composer`, so it ends above the composer and follows its height by layout, with no measuring. A terminal session keeps the full-pane overlay. **The slot outlives a render** (it is part of the session's container, unlike the pane body), so `buildPane` keeps only the current review in it and removes any other one; a paged-away review is re-hosted when it comes back. `disable()` strips slot-hosted reviews when panes mode ends, and the CSS is scoped to `body.display-mode-panes`.

`test/helpers/file-panel-dom.js` is the harness for that file (it had none until #311); the diff/accept
logic is testable without Electron.

**It is EVERY main-area surface, not the session-shaped ones** (#342). `#terminal-area` is the last
child of `#main` and these viewers are earlier siblings at `z-index: auto`. In grid mode they
take over by hiding `#terminal-area`; panes mode keeps that area alive on purpose
(`display: flex !important`), so DOM order decides and the pane tree paints over anything not adopted.
Projects and Variables sat behind the tree for exactly that reason while Activity worked — the only
difference was being in the table. A new main-area viewer must be added to it.

Consequences that are easy to break:

- **`views/panes-view.js` parks every hosted element at home before it rebuilds** `#terminals`.
  Anything still inside the old pane DOM is destroyed by `replaceChildren` — and these are singletons,
  so that would take the app's only preview panel with it.
- **Closing the tab has to close the VIEW**, and there are **two routes**, the same two the viewers'
  own header buttons use: `close: 'admin'` → `closeAdminView()` for the surfaces a SIDEBAR TAB drives
  (Projects, Variables, Activity), the viewer teardown for the rest. Hiding an admin surface without
  moving the sidebar tab back leaves the sidebar asserting a view that is gone, and `hideAllViewers()`
  does not know `#variables-admin-content` at all.
- **Only a USER close may run a route.** The `MutationObserver` also fires when the app hides a
  surface to show another one; answering that with the app's close route undoes the switch — clicking
  Projects then Variables left the sidebar on `sessions` with no tab. Hence `closeTheView`.
- **A shown viewer always comes to the front, even when it already has a tab** (#618). Re-opening one
  queues a `none` → `flex` pair (`hideAllViewers()`, then its own show), and the callback reads the style
  the element has NOW, so the pair reads as visible. Gated on "has no tab yet", the click did nothing. The
  observer answers once per kind, closes before opens, and `openViewTab` focuses an existing tab in the
  pane the user put it in. **This relies on only a user action writing an inline `display` on a watched
  host** — a background refresh that did would pull focus away mid-typing. A tab that is not on top is
  hidden with the `pane-hosted-hidden` class, not with an inline `display`.
- **A second window shares this origin.** A detached window (#2) must not write the layout, the
  open-sessions restore state, or `gridViewActive` — see `docs/specs/17-detached-windows.md` §4.

## WebGL is decided per MODE, and the three answers differ

Each terminal that runs the WebGL renderer holds its own GL context; they all share one glyph atlas.
Three layouts, three policies, and the reason they differ is measured, not assumed. Tabs mode itself is retired (#357); its row is what a single visible terminal does now:

**One live GL renderer whenever more than one terminal is on screen.** That is the rule in every mode,
arrived at twice from opposite directions:

| Mode | Policy | Why |
|---|---|---|
| single view | every open terminal keeps its context | only one is *visible*; a reveal heals whatever a sibling did to the atlas meanwhile (`forceRepaint`, #118 — and read what it heals with, below). **Nothing bounds the count** — see below |
| **panes** | **WebGL only while ONE terminal is visible; two or more panes → every terminal on DOM**, never a mix | two visible terminals have no reveal moment, so the one nobody touched keeps the holes. All-or-nothing because a split renderer is a split *cell metric* — at dpr 2, 8.000 px under WebGL against 8.2065 px under DOM (#320) |
| grid | only the focused card | same reason, reached first (#140) |

**The LRU cap does NOT bound the live count, and this file used to say it did** (#352). `lruEvictOne`
skips everything active, everything with a live PTY and everything not already `closed` — which is
every session a user actually has open. Measured: `open 22 · webgl 22 · lruCap 12 · lruLen 22 ·
closed 0 · canvases 45`. So with one terminal visible the context count is whatever the user opens, and
past roughly 32 Chromium starts killing contexts. Two or more visible panes are saved by the two-visible rule;
one pane is not, because at `visible <= 1` every mounted tab gets a context. Do not reason from the cap until something makes it true.

**#320 is the cautionary tale.** It doubted the atlas, measured two WebGL terminals under a flood of
18 000 codepoints, saw no corruption, and gave every pane a context. Daily use disproved it within
hours: two panes rendering *alternately over minutes* drop glyphs, which a burst through both at once
never reproduces. The context-churn fix from that issue was right and stays; the conclusion drawn from
the bench was not.

Three things that are easy to undo by accident:

- **Never load WebGL from a view path in a layout that decides the renderer.** `showSession`'s panes branch used to, and
  in an all-DOM layout that created a context per click for the policy to dispose a microtask later — the churn #140
  actually died of. There the layout decides and a reveal only repaints. Its single-view branch still calls
  `restoreTerminalWebgl`, because nothing else decides there.
- **A refused load must roll back.** If one pane's load refuses (setting off, WebGL given up after
  repeated losses), the panes that got a context give it back. Half-applied is the split the policy
  exists to prevent.
- **`loadTerminalWebgl` is idempotent, and `disposeWebglAddon` runs even with no addon** — the
  context-loss handler drops the reference without touching the DOM, and the orphaned canvases sit on
  top of the DOM renderer's rows as an opaque layer (#309's shape).
- **A reveal heals by rebuilding ITS OWN model, and wipes the shared atlas only when that atlas
  restructured (#525).** `terminal.refresh()` alone heals nothing across terminals: `_updateModel` skips
  every cell whose code, fg, bg and ext are unchanged, so a repaint of an unchanged screen looks nothing
  up again. What heals is `_clearModel(true)` — reached through the renderer's public `clear()`, or as a
  side effect of `clearTextureAtlas()`. Only the second one is shared, and it is what a merge or a new
  page needs, because then the coordinates everyone holds have actually moved (`_mergePages` rewrites
  them, `_deletePage` shifts `texturePage`). Wiping on every reveal is what made #525: `AtlasPage.clear()`
  resets the canvas and row layout but never the page's `glyphs` array, so each re-rasterised glyph is
  appended and the old one is kept — 1403 entries for one clear of a 58-row terminal, 219 063 entries and
  ~65 MB in a day. `atlasStructure` (page count plus each page's canvas size) is the local stand-in for
  upstream's `_pageLayoutVersion` — which is on master and the 0.20.0-beta line, so a consumer on stable
  0.19.0 cannot reach it. **The stand-in is weaker than the original in one specific way**, and that is
  what makes the model rebuild load-bearing rather than optional: upstream bumps its version inside
  `clearTexture()` too, so a sibling's wipe reaches every renderer, while a structural signature cannot
  see a wipe at all — nothing moved. Delete the non-wiping branch's `renderer.clear()` as "redundant" and
  #118 comes back. **And do not put `page.version` in that signature** — this xterm bumps it per glyph
  added, so it would gate nothing.
- **Every renderer switch re-fits, `suspendTerminalWebgl` included (#322).** The two renderers do not
  agree on a cell (8.2065 px against 8.000 px at dpr 2, xterm.js#6015), so a terminal demoted to DOM
  keeps a stale fit and clips its bottom row — the #81 family. Load re-fits, the context-loss handler
  re-fits, and suspend now re-fits on a deferred frame like it does. Do not hand that back to a
  caller: panes mode looked covered only because `render()` calls `refitVisible()` right after the
  policy, which `focusPane` does not.

## PTY bytes are written on a settle, not on the next frame (#81, #513)

`terminal-manager.js`'s `scheduleFlush` decides when the buffered PTY chunks reach `terminal.write()`,
and its shape is load-bearing in a way that looks like pointless latency:

- **A pending flush is REPLACED by the next chunk, not left to fire.** ConPTY hands a TUI's redraw over
  in small reads — measured at 5-56 bytes, a *median* of 14 ms apart — and cuts the redraw across them.
  Flushing on the very next animation frame wrote the first read alone, so a CLI that parks its cursor
  at the viewport origin before the correcting read arrives had that origin painted for one frame: a
  cursor visibly flickering between the prompt and the redraw position (#513).
- **Three ordinary bounds, and all three matter.** The floor is the ~30 fps cap (#81); `FLUSH_SETTLE_MS` is how
  long a still-receiving buffer waits; the ceiling is one interval past the buffer's FIRST chunk, and it
  is what keeps a continuously streaming session on its old cadence instead of waiting forever on its own
  steady arrival of data. Remove the ceiling and streaming stalls; remove the settle and #513 returns.
- **One structural state gets a bounded exception.** Some TUIs complete a synchronized-output block by
  showing the cursor at column 1, then send the real composer placement in a separate frame. The ordinary
  ceiling presented that transient state and the floor delayed its already-arrived correction. A visible
  session whose last completed DEC-2026 block has exactly that shape is held until a later placement joins
  the buffer or `TRANSIENT_CURSOR_FRAME_HOLD_MS` expires. This is terminal semantics, never a backend-id
  branch; hidden sessions keep their background cadence, and the timeout preserves a legitimate column-1
  placement.
- **Do not "fix" the echo latency by dropping the settle.** A lone chunk with nothing behind it waits
  `FLUSH_SETTLE_MS` instead of one frame. That is the price, and it is the whole mechanism.

`test/terminal-background-write.test.js` holds the three ordinary bounds plus the structural hold and its
timeout. The old test asserting an immediate rAF for a visible session was replaced, not weakened — that
guarantee is what #513 removed on purpose.

## Motion is paid for BY THE FRAME, wherever it is, and by PLACE is the only lever (#519)

An animation that Blink cannot accelerate recalculates style on the main thread every frame for as long
as it runs — and it runs whether or not anybody can see it. Measured on a live instance, across the
pipeline rather than style alone: about 1.9 s of rendering work per 20 s with the sidebar's spinner,
shimmer and icon blink going, against ~0.3 s with them off. Paint was the biggest line of it and never
showed up in a style-only reading.

Four things were measured before the rule below was settled on, and each killed an obvious fix:

- **The spinner IS composited.** `LayerTree.compositingReasons` answers `ActiveTransformAnimation`, the
  pi icon answers `ActiveOpacityAnimation`. Choosing a different property fixes nothing, and the first
  attempt paused the one animation that was already free while leaving the two that were not.
- **A composited animation still recalculates style per frame** — by design: Blink ticks a main-thread
  copy so the element's computed style stays in step with the compositor.
- **One running animation costs what five cost** (69.9 recalculations a second against 72-77 for five,
  0.8 with none). So reducing the NUMBER of animated indicators saves nothing; the static-dot and
  animate-only-the-focused-row options were both weighed against a benefit that does not exist.
- **Selector complexity is not it either.** The row's dot, reached through five compound selectors and
  three negations, cost 135 µs per element; a probe `div` with one class nothing else targets cost 142.

So the rule is **pause by PLACE, never by property**: everything inside a row nobody can see stops.
`.session-item.offscreen > .session-row *` and `body.window-hidden #sidebar-content *` /
`.sidebar-tab *` in style.css, `animation-play-state: paused` so a row scrolled back resumes mid-spin.
A new decorative animation inside a session row is covered on the day it is written; do not "tidy" that
into a list of the animations that exist today.

Three parts that look redundant and are not:

- **`visibilitychange`, not focus.** A window can sit unfocused in plain view, and a spinner frozen
  there reads as a session that stopped working.
- **`preserveSidebarState` carries `.offscreen` across a render.** The observer re-delivers after
  morphdom, but a frame or two later — long enough for every paused animation in the sidebar to start up
  again, twice per render.
- **`> .session-row`**, like every state rule in that file: a row CONTAINS other rows, each observed on
  its own, and a nested row still on screen must not be paused by the head it sits under.
  `test/sidebar-nested-row-scoping.test.js` catches the descendant form.

**And measuring this is its own trap.** Three runs of ONE identical configuration on a live instance gave
592, 748 and 879 ms — a spread of nearly 50 %. `scripts/perf-trace.js` prints what was animating in every
run for that reason; two runs that do not name the same state are not comparable, and a whole issue's
worth of conclusions was drawn from a table that sat entirely inside that spread.

## An icon is markup, and markup is parsed (#520)

`el.innerHTML = '<svg…>'` invokes the HTML parser. The row builder did it twelve times per row, for a
constant string, on every render: 12 778 `ParseHTML` events in 20 seconds, all attributed to
`buildSessionItem`. `setIcon(el, markup)` in `lib/icons.js` parses each distinct string once and hands
out `cloneNode(true)` copies — measured at 5040 parses before against 1820 after, same window, same
forced render loop.

Keyed by the markup itself, not by a name: the callers hold their SVG inline, and a key they have to
invent is a key that goes stale against the string beside it. **A new icon-bearing control uses
`setIcon`**; the other builders (project headers, chips) still assign `innerHTML` and are the remaining
1820.

## A change that only moves numbers inside a rendered row does not rebuild the sidebar

`refreshSidebar()` used to cost 121-157 ms of main thread at seven projects and 78 sessions, nearly all of
it in `renderProjects` (split evenly between building the tree and morphdom diffing it), and more than ten
call sites reach for it. Two patch paths exist for the high-frequency ones — `patchSidebarStatuses` (#80)
for a busy/idle edge, `patchSidebarChips`/`patchCardChips` (#515) for a VCS status — and a third belongs
wherever a caller fires repeatedly during ordinary work.

**Two things make the full render cheap, and both have a rule attached** (#516, measured 63-100 ms → 9-16 ms
on the same instance):

- **A row behind a fold nobody opened is not built.** `buildSessionsList` builds the "N older" rows only
  when the live fold is showing or one of them is an OPEN session — 65 of 74 rows in the measured instance
  were built and then hidden. So an item is *described* (`id`, `topLevelId`, `sessionIds`, `build()`) and
  built later, and **anything that reads sessions out of the sidebar's DOM has to say so here**: session
  navigation and the grid derive their order from the rows, folded ones included, which is why an open
  session keeps its row; the older-group archive reads `data-deferred-session-ids` instead. Add a reader
  and you add a case to that list, or it silently sees a shorter sidebar than the user does. "Keeps its
  row" is decided at RENDER time, so `openSession` renders when the session it just opened has no row —
  the palette and a bookmark open one without passing a render, and until one came the grid gave that
  session no card and `Ctrl+Shift+[`/`]` skipped it.
- **A node that already is what the builder wants is skipped.** `preserveSidebarState` ends in
  `fromEl.isEqualNode(toEl)`, so morphdom does not walk a subtree it would not have changed. Native deep
  compare on purpose: a hand-written signature that forgets a field is a row that goes stale.

A patch is only safe when **the render can re-derive it**: update the cache first, then patch, and derive
what you paint from the same function the builder calls. Two copies of a derivation, one in the builder and
one in the patch, is the #229 trap wearing a different hat — it agrees today and drifts on the next edit.
Report structural change (a thing that has to appear or disappear) back to the caller and let it rebuild.
#516 (closed) took a full render from 63-100 ms to 9-16 ms on the measured instance; the two rules above are
what keeps it there.

## A project group is found by SPELLING, through one lookup (#671)

A group carries the spelling of the first row main read (#245); a session the index has not read yet
carries the spawn's, and the two can name one directory with different slashes or drive-letter case. So
`.find(p => p.projectPath === …)` opened a second group for a running session until the index caught up.
`findProjectGroup` in `lib/project-name.js` is the one answer: the group's own spelling first, then every
spelling its sessions carry, across both project lists — main's bucketing by `pathKey`, READ, never
recomputed. The renderer still compares no two paths itself: a spelling no bucket holds matches nothing, and
a new group is right for a directory whose first session this is. `test/pending-session-group.test.js` walks
the renderer for the raw compare; `SAME_SOURCE` there names the files whose two sides come from one source,
with the reason, and a stale entry fails. The click found the second copy (`launchNewSession`) after the
first fix, so count the callers there rather than here.

**A background refresh of the Projects manager morphs, it does not reload (#672).** A working session pushes
`projects-changed` on transcript writes, and answering each with the "Loading…" rebuild threw the table back
to the top, took the caret out of the search and dropped a half-typed rename. The push is debounced on its
own timer in `app.js` and calls `refreshProjectsAdmin`, which morphs only the `<tbody>`, keyed by
`data-path`, and leaves a row under rename alone. A `load()` already out answers for itself, and with no
table on screen (an error screen) it falls back to the ordinary `load()`; an added or removed project is a row morphdom adds or removes, which is
what #382 wanted the reload for.

## Session health is a field the core measured, and the callers pass the threshold (#620)

`getSessionHealth(session, options)` decides the badge from `session.contextFill`, which
`src/index/projects-view.js` stamps from each backend's `contextWindow` answer. The points below are
decisions, and each is easy to undo while "tidying":

- **No `contextFill` means no badge at all** — not Growing, not Marathon Risk. The old length thresholds on
  their own were exactly what flagged a session with three quarters of its window free, so a backend that
  cannot measure the fill (Hermes, agy) must not fall back to them. The handoff dialog likewise leaves out
  its "Recommendation" row for such a session rather than calling it Healthy.
- **The threshold is passed in, never read here.** `session-health.js` is also loaded by `settings.html`,
  which has no `appGlobalSettings`, so a global read there fails `test/renderer-no-undef.test.js`.
  `session-card-details.js` is a UMD module the tests load without app.js, so it takes the fill-text toggle
  as an argument too. `sessionHealthOptions()` and `contextFillShown()` in `app.js` are the one reader each;
  every caller (sidebar row, grid card twice, handoff dialog, the conversation view's session line) passes
  them — grep for `sessionHealthOptions(` rather than trusting this list.
- **The badge judges by `contextRoomPercent`, the text shows `percent` (#957).** The first counts toward the CLI's compaction
  point where that is known, the second is always the share of the full window. The conversation line's warm colour uses the first.
- **A row's metrics text follows the badge OR a shown fill.** The fill text ("62 % context") is one of those
  metrics, so gating them on the badge alone would hide the fill for exactly the sessions that are fine.

A setting change reaches the sidebar through `reapplyGlobalSettings`'s `refreshSidebar()`; the grid is
updated there too, because a card only re-reads its health on a status update. Spec 28 has the rest.

## The session timeline is READ here, never written (#396)

`session/session-timeline.js` is a read-through **cache** of what the main process holds, not a record.
A window fetches a session's history once (`window.api.getSessionTimeline`) and is kept current by
`onTimelineAppended`, which main broadcasts to EVERY window — which window draws which session changes
while the app runs, so routing it would make the copy correct only until something moved.

- **`recordTimelineEvent` is gone.** Every former caller described something main already knows, and a
  second writer is how the two copies drifted. Do not reintroduce one.
- **A fact only the UI can see** goes through `window.api.noteTimelineEvent`, which main validates
  against a short list of kinds and then writes itself. A window cannot forge a busy edge or an exit.
- **`loaded` is load-bearing.** A session with no events and a session not yet fetched look identical
  from the events map alone, and answering the second as "nothing happened" is the failure the whole
  feature exists to prevent. `addTimelineEvent` drops events for a session this window has not fetched.
- Readers are synchronous, so `ensureTimelineLoaded(sessionId)` runs BEFORE them —
  `showTimelineViewer` and `handleSessionViewed` are async for that reason alone.

## The Flow tab draws only the visible rows (#826, spec 46)

`session/flow-view.js` is the Flow tab of the timeline viewer. It reads a `FlowSnapshot` the worker built and lays it out
through `FlowLayout`; it names no backend and no format. The owner's performance rule is binding there: only the rows in view
are built (fixed 40 px rows, windowed by index), nothing is computed on scroll, the status poll runs only while the tab is on
screen, and the detail panel and the Events marks are rebuilt only when the selection or the layout changes. Its pure helpers
are exported and tested in `test/flow-view-logic.test.js`; the click test is `scripts/drive-app.js` plus `scripts/press-key.js`
for the keyboard. Spec 46 has the rest.

## The document card and its viewer own their keys only while open (#755)

`jsonl/document-card.js` draws a card for a tool result that carries a neutral `document` element, and
`jsonl/document-viewer.js` is the overlay it opens. What to keep, none of it visible in a green suite:

- **The viewer's keys sit on the overlay element, never on `document`.** Closed, nothing listens, so the composer
  cannot be shadowed by construction; open, focus is inside it and returns to what had it. A key handler moved to
  `document` "for convenience" breaks typing in the conversation. Click it both ways: keys work while it is open,
  and the composer takes them after it closes. **The one exception is an HTML document's frame** (#764): keys pressed
  there stay in the frame's own document, so the viewer listens on that document too. It is created and destroyed
  with the overlay, so nothing listens once the viewer is closed.
- **A thumbnail gets its `src` when it scrolls into view**, and the page data stays in the result the entry already
  holds. Do not copy the pages into a second structure or set `src` up front: a long log would decode every page.
  The card reads no backend and no tool name, only the element and the image blocks (reflex 5).
- **A Markdown, HTML or page-less PDF card reads its file on the click, never on draw** (#764, #781). The owner wanted
  no preview ahead of time; a read per drawn card would also put a file read behind every scroll through a long log.
  A PDF is drawn by the preview tab's `renderPdfInto`, loaded through `window.loadPdfBundle` — never a second pdf.js.
  **The one exception is the page-less PDF's thumbnail** (#782, `documentPdfThumbnails`, default on): read when the
  card scrolls into view, one at a time, cached per session and path. It is the owner's choice and a setting; do not
  widen it to another kind without asking.

Spec 33 has the rest.

## A transcript image path loads a LOCAL file or nothing (#77)

The history viewer draws `[Image: source: <path>]` as an `<img>` with a `file://` source
(`src/renderer/jsonl/jsonl-viewer.js`). The transcript is agent-written, so the path is checked first: an image
extension, no `..`, and an absolute local path — a POSIX path with **exactly one** leading slash, or a drive
letter with **one** separator. A second leading slash or backslash (`//host/x.png`, `/\host\x.png`) is a UNC path
on Windows and would load from a network share; that loophole was open until CodeQL alert 18. Anything that fails
the check is drawn as plain text. Loosening the check means an agent's text can make the app fetch from any host.

## `src/shared/`

The modules **both processes load** — `attention-source`, `custom-launchers`, `variable-insert`,
`preview-kind`, `worktree-path` (#582), `convention-dir-name` (#630), `partial-args` (#664), `backend-modes` (#761: the CLI grouping, mode choices, shared launch fields, the picker default and, since #970, the app's tool groups, their consent sentences and their global layer), the Flow trio
`flow-snapshot` / `flow-layout` / `flow-text` (#826: the neutral shape, the pure layout the Flow tab in `session/flow-view.js` draws, and the words the tab and every export in main (SVG, PDF pages, Mermaid) draw with; each adds one
global and no helper name), `terminal-queries` (#887: the terminal queries taken out of output written into xterm a second
time, by the main reattach replay and the renderer's hidden-tab drain), and two that only `settings.html` loads on the renderer side: `external-mcp-validate` (main's
`external-mcp.js` and `external-mcp-check.js` validate with it too) and `mcp-addon-catalog` (main's `mcp-registry.js` and
`windows.js`). The Backends panel, the welcome tour and the New Session picker read a CLI's modes from `backend-modes` (#761) and derive no
group of their own. **List the directory rather than trusting this line.**
`require()`d in main, a global in the renderer (which has no require — plain `<script>` tags). The
preview in main must compute with the same code the insert runs in the renderer; two copies would be
a bug factory. `worktree-path` is what that reads like when it is ignored: the pairing that decides
"is this a worktree, and of what" existed four times, three of them forward-slash-only, and the
sidebar's nesting therefore never ran on Windows at all. `convention-dir-name` (#630) is the second
worked example: the welcome tour draws where the next plan and the next handoff will land, synchronously
on every keystroke, with no project to ask about and nothing to stat — so it cannot reach
`src/app/convention-dirs.js`, and a copy of the rule beside the figure would have made it one more
surface deciding for itself where a project keeps its documents (CLAUDE.md reflex 12). Only the LEXICAL
rule moved — what a name means with nothing to resolve it against — and main asks it on the one path where
it has no project either, never in front of the filesystem check. **A three-word copy is still a copy:** the
figure decided its own wording with a `..` test and therefore called `docs/..` "outside the project" when it
is the root, and the source guard written to refuse a second derivation did not match three characters.
**Nothing else belongs here**, with two exceptions that ended up in this directory: `env-expand` is required by the main
process alone, and `external-mcp-form` is loaded by `settings.html` alone.
