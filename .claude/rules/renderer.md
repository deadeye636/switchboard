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

This file is what holds for every renderer change. The rest is in narrower files, each loaded by its own paths:

| Before you change | Read as well |
|---|---|
| terminal keys, WebGL, when PTY bytes are written, anything on `.terminal-container` | `.claude/rules/renderer-terminal.md` |
| a pane kind, the panes layout, a document or transcript viewer, the Flow tab | `.claude/rules/renderer-views.md` |
| a sidebar row, a fold, an animation, the health badge, `refreshSidebar` | `.claude/rules/renderer-sidebar.md` |
| the settings screen | `.claude/rules/renderer-settings.md` |

**`refreshSidebar()` is a full render.** A caller that fires repeatedly during ordinary work patches instead; the patch paths and
what makes one safe are in `renderer-sidebar.md`.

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

## `src/shared/`

The modules **both processes load** — `attention-source`, `custom-launchers`, `variable-insert`,
`preview-kind`, `worktree-path` (#582), `convention-dir-name` (#630), `partial-args` (#664), `backend-modes` (#761: the CLI grouping, mode choices, shared launch fields, the picker default and, since #970, the app's tool groups, their consent sentences and their global layer), the Flow trio
`flow-snapshot` / `flow-layout` / `flow-text` (#826: the neutral shape, the pure layout the Flow tab in `session/flow-view.js` draws, and the words the tab and every export in main (SVG, PDF pages, Mermaid) draw with; each adds one
global and no helper name), `terminal-queries` (#887: the terminal queries taken out of output written into xterm a second
time, by the main reattach replay and the renderer's hidden-tab drain), and three that only `settings.html` loads on the renderer side: `docs-limits` (#1005: the documentation tools' limits, also read by main and the docs worker), `external-mcp-validate` (main's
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
