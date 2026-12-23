# 27 — The welcome tour

Issue: #146. Built: 0.7.16.
Written after the fact, as a design record.

The enforceable half is `test/welcome-tour.test.js`; what each setting means is
[`docs/settings-reference.md`](../settings-reference.md). This file says why the thing has the shape it
has, and — because most of what follows was arrived at by getting it wrong first — what the obvious
version does instead.

## The problem

A fresh installation is honest and silent, and several of its defaults read as bugs to somebody who has
just installed it.

- **Four of the five CLIs are switched off.** `isEnabled` answers `descriptor.id === 'claude'` for
  anything not explicitly stored, so a Codex user's sessions are never scanned — and nothing on screen
  says why. The only warning in the app fires when *every* backend is off.
- **The attention hooks are off**, and the switch is behind a gear whose tooltip says "Launch defaults
  for Claude". The README promises the behaviour they provide.
- **The sidebar trims itself** by three separate defaults at once, which on a machine with an existing
  `~/.claude` tree reads as "it lost my sessions".
- **The split gesture is invisible** until you are already dragging.
- **Closing a tab does not stop the session, and quitting does** — the mental model "tab = process" is
  wrong in both directions, and getting it wrong loses work.

None of that is a defect. Each is a decision with a reason, and each is a thing the app never says.

## What it is

A welcome pane and one topic pane per `PANES` entry over one dialog, shown once on a profile whose global settings carry no
`welcomeDismissed`, and reachable again from **Settings → Maintenance**. The welcome pane carries #146's two
actions (Import settings, Open settings); the others are one topic each. The list is the `PANES` array in
`src/renderer/dialogs/welcome-tour.js`, and the rail and the dots follow it, so no number is written down
here. One pane can drop out: the keep-warm pane is skipped when no installed, enabled backend declares the
`idleMaintenance` capability (D6).

Two properties separate it from a splash screen, and both were asked for after the first draft:

**Every pane that names a setting also writes it.** A pane that says "switch this on" and then sends the
user looking for the switch has explained a problem and left it standing.

**Every pane with a `figureOf` draws what the setting does, and redraws as the controls change** — the split zones against the
grid of cards, the sidebar with its fold, the session sidebar open or closed, the × on a tab against a
still-running agent, the directories a plan and a handoff are
written to, and the keep-warm timeline. A figure that follows a control is a `figureOf` on the pane; the
attention pane's figure is fixed.

## The decisions

### D1 — the panes are data, not markup

One array of descriptors (title, where-line, body, controls, figure) and one renderer. That is what keeps
the panes consistent, and it is what makes the guard possible at all: a test can read the descriptors and
ask what they write.

### D2 — a control appears only where the pane's point IS that decision

Not "every setting mentioned". The palette (F1) names a setting and deliberately carries no control:
rebinding needs the key capture in `settings-shortcuts.js`, which `index.html` does not load, so a control
there would be a button that cannot capture a key. Since #871 it is one line of the welcome pane, not a pane.

### D3 — the tour writes its own labels, and the guard matches KEYS

The first plan required the settings screen's label word for word, as an anti-drift device. That does not
survive contact: eight of fifteen labels would have to become the screen's wording, and one of them is
`IDE emulation (MCP bridge)`. A tour that has to speak the settings screen's shorthand is not an
introduction.

So the anti-drift job moved to something a guard can hold. **Every key the tour writes is also written by
the settings screen**, which stays the complete list — and each pane's where-line names the screen and
section its setting lives in, which is what stops two labels reading as two settings.

### D4 — there is no single door, and assuming one is the expensive mistake

`merge-setting` is a **shallow** spread and deliberately does not re-arm the backends. The settings screen
does not use it for any of these settings: it builds one full object and calls `set-setting`.

| Pane | Route | What the merge would have done |
|---|---|---|
| Your CLIs | read the blob, patch `backendEnabled` (and `defaultLaunchTarget` when the mode moves it) or `pickerModeByBackend.<owner>` (the "Default in the picker" switch), `set-setting` | replaced the whole map, dropping every other backend's state, and skipped the re-arm — a backend switched on would not be watched until relaunch |
| Attention | the flag **plus** `configureAttentionHook` | stored an intent nothing acts on; the hook is a file in the CLI's own home |
| Attention (the two notification switches), Usage | read-modify-write of one field of `notifications` / `usageTray` (type `nested`), `set-setting` | replaced the whole object, dropping the other notification switches or the tray's mode, backend and style |
| Keep warm, Splitting, Sidebar, Session sidebar, Issues, Closing, Documents | `merge-setting` — flat keys (`idleMaintenanceMode`, `sessionSidebarDefault`, `forgeIssuesEnabled` among them) | fine |

The Edits pane (the review panel, a read-modify-write of `backendDefaults`) went with #871 W9, and its route with it.

### D5 — the window that writes is the one window the broadcast skips

`broadcastSettingsChanged` excludes the sender. The tour runs in the main window, so **it applies its own
change** (`reapplyGlobalSettings`) and then tells the others (`notifySettingsChanged`; since #829 that includes
detached windows). Without the first
half, four panes appear to do nothing until the next launch — a defect no test can see, because the
setting IS written.

### D6 — it names no backend

The attention pane is about a CLI's own option, and the tour is in `src/renderer/**`, where a backend id may
not appear (CLAUDE.md reflex 5). So the tour names a **capability** id — `attentionHooks` (and, until #871
dropped the Edits pane, `mcpEmulation`) — and asks the registry which backend declares it. A pane whose
capability nothing installed declares is skipped rather than rendered empty.

Since #958 the pane also says whose hook it is: its text shows the label of the backend that declares the option, read
from the registry when the pane is drawn. No CLI name is written in the file.

Two limits, so this is not read as more than it is. The **write** is not generic: `attentionHooks` needs
`configureAttentionHook`, keyed on that id in the settings screen too, so the tour keys on it as well — a
second copy of one special case, not a mechanism. And the resolution takes the FIRST backend that
declares the capability, which is unambiguous today and would not be if two declared the same option id.

### D7 — the figures are drawn, not photographed

A picture that has to answer to a number cannot be a PNG, and most of these do. They are inline SVG in the
module: crisp at any size, a fraction of a screenshot's weight, and they do not go stale when the app is
restyled. The plan called for pane 2's to be a real screenshot, since it is about *where* a control is
rather than what it does; it is drawn too, and the reason is in the code — a screenshot of the settings
screen has to be re-shot and re-checked for a stray project name every time the screen changes (rule 6).
**There is no image file and no `src/renderer/assets/`.**

### D7b — the CLIs pane groups by CLI, like the Backends list (#761)

The pane builds its controls from `backendModes.cliGroups` (`src/shared/backend-modes.js`), the module the Backends
list asks. The two cannot group differently, and the tour still names no backend.

Since #873 a row looks like the Backends list's row: the same `.settings-field.backend-row` markup, the `built-in` and
`not installed` pills, the backend's description, the mode badge and the "Picker: …" badge with their popover, the
toggle and the gear. The tour keeps its own code for it (owner decision on #873: match the look, not share the row
builder), so a change to the Backends row has to be repeated here. What still differs on purpose: the tour writes each
change at once, Settings on Save; the gear closes the tour and opens Settings on its Backends category (a deep link,
`backends` in `SETTINGS_SEED_CATS`), because the Settings window is a snapshot and must not sit beside the tour; and
templates, planned backends and the default-target select stay in Settings.

A CLI with one mode gets the toggle it always had. A CLI with a GUI mode also gets the mode badge (Terminal | GUI |
Both in its popover), which is disabled while the toggle is off. A combination the choices cannot offer is the badge's
text with no choice marked. With Both chosen, the "Picker: …" badge appears beside it. It writes
`pickerModeByBackend.<owner>`, the same value Settings saves. An open popover takes the first Escape; the second
closes the tour.

Every write goes through the whole-blob route. A mode choice writes `enabledForChoice` into `backendEnabled` and moves
`defaultLaunchTarget` with `targetAfterModeChange` when the target was the mode that went off. With no target stored
it starts from the target the app resolved, as the Backends list does. Toggling a CLI off and on again brings back
the mode it had in this tour, else Terminal. If one of a CLI's modes is not installed, the row gives that mode's
reason under its name.

Switching a CLI on or off can change which panes exist, because the keep-warm pane needs an enabled backend with
the capability. The tour therefore rebuilds its panes after a change in this pane (`rebuildPanes`). The pane on
screen and the panes already seen are kept by their rail label, since their positions move. The Backends list and
the tour build their writes from `enabledForChoice`, so a mode chosen in one reads the same in the other.

### D8 — reopening opens the tour; it does not reset the flag

Resetting `welcomeDismissed` would make the tour reappear unasked on the next launch, which is the one
thing that flag exists to prevent. The button therefore opens it directly.

It lives under **Maintenance**, not About: About is a plate to read — version, lineage, license, runtime —
and this is a thing you do, beside the other things you do to an installation.

### D9 — the settings window cannot sit beside the tour

The settings window is a **snapshot editor**: seeded from the blob when it opens, and it never re-reads
(the renderer's `onSettingsChanged` registrations are in `app.js` and the tour, neither of which `settings.html`
loads). So its Save writes that snapshot back over anything a concurrent writer changed. Pane 0's **Open
settings** therefore closes the tour rather than opening a second editor beside it — which is also #146's
own shape: Import and Open settings are alternatives to the tour, not companions.

Neither of those two actions writes the flag. Cancelling an import file dialog must not cost the tour
permanently.

### D9b — two panes were added with #761

**Session sidebar** (`sessionSidebarDefault`, open or closed) says what the per-session sidebar holds and how to
open it, and that order and hidden sections are set on the sidebar itself. Its figure is a session with the sidebar
open or closed. The section names are read from `src/renderer/lib/sidebar-groups.js` when the pane is drawn; the tour
keeps no list of its own. **Keep warm** (`idleMaintenanceMode`: Off, Keep warm, Compact only, Warm then compact) says plainly
that every refresh and every compaction is a real model turn and that a compaction cannot be undone, and draws a
timeline from the last turn that changes with the mode. It is skipped without an enabled backend declaring
`idleMaintenance`, the same capability rule as D6. The what and why of idle maintenance is
[spec 45](45-idle-maintenance.md).

### D9c — the review of the panes (#871)

Owner decisions of 2026-11-12 on #871 (W1–W13), applied with the test "does the pane explain something a fresh
installation hides, or a default that surprises?":

- **Kept:** Welcome, Your CLIs, Attention, Keep warm, Splitting, Sidebar, Session sidebar, Closing, Documents.
- **Attention** gained the two notification switches, `notifications.notifyOnReady` and `notifications.sound`
  (both off by default), because they answer the same subject: being told when a session needs you.
- **Session sidebar** says what the useful sections answer: Repository (branch, changed and unpushed), Context (how
  full the window is and what fills it), Processes (CPU and memory). It names the Changes group since #958 (D9d).
- **Edits** was dropped: on by default, the review panel explains itself the first time it opens, and it applies to
  terminal Claude only. **Palette** was merged into the welcome pane as one line.
- **New:** **Issues** (`forgeIssuesEnabled`, off by default, with a line on `gh` / `glab` and their login) and
  **Usage** (the status-bar segment explained, `usageTray.enabled`, off by default), both after Session sidebar.
- **Keep warm** was checked against spec 45 and the per-session Idle button and still matches.

### D9d — the audit of 2026-12-23 (#958)

The panes stayed the same; some of their statements were wrong or missing.

- **Splitting:** Grid was described as equal cells with nothing to drag. A card moves by its header and resizes at its
  corner (`src/renderer/views/grid-gestures.js`), so the text, the option, the caption and the figure say so.
- **Session sidebar:** the pane names Changes ([spec 47](47-session-changes.md)). "Each session keeps its own state"
  is true for the default of `sessionSidebarScope` only, so the pane says it can be shared. The figure draws every
  section of the list instead of the first seven. The claim that a closed section costs nothing is gone: Processes and
  Changes read a figure for their closed header. The pane is shorter than before.
- **Attention:** the text names the CLI the hooks belong to (D6), and says the switch changes nothing for others.
- **Sidebar:** a pinned session does not fold behind "+N older" either. Both can still sit in a collapsed project.
- **Your CLIs:** one paragraph on what GUI means, because the choice is made there; not a pane of its own. One more says
  that agents can be given extra tools, off by default, without a control.
- **Keep warm** says "in the GUI" instead of "driven over a pipe", the word the CLIs pane now explains.
- **No panes** for the browser, SSH hosts, reviews and tasks, plugins, the session flow or Stats: they are found where
  they are used.
- **A dismissed tour stays dismissed.** The changes are named in the release notes, and Settings → Maintenance opens it.

### D10 — four ways out

The × in the corner, a button labelled **Close the tour** (not "Skip", which reads as "skip this pane"
from pane 2 onwards), Escape, and a click on the backdrop; Done on the last pane is the fifth path to the
same place. It opens by itself in front of somebody who did not ask for it, so leaving is the half that
must be easy — and nothing in it holds work a stray click could lose, because every control writes as it
is changed.

**Escape is bound to the document, in the capture phase.** Bound to the overlay it fires only while focus
is inside it, and one click on the dialog's padding or on a figure moves `activeElement` off — after
which Escape reached the app's own handlers instead, and the tour had no keyboard dismissal at all.

### D11 — a figure draws what the app will DO with the value, not the value (#630)

The Documents pane's figure is a project tree showing where the next plan and the next handoff will be
written, and it redraws on every keystroke in the two path fields. It drew the name as typed. But
`planDir` and `handoffDir` are not free paths: a value that leaves the project (`../plans`) or that names
the project root (`.`, `docs/..`) is replaced by the default everywhere it is read — so the figure drew
`../plans/` as a real directory of `my-project/`, a tree no project will ever have, under a caption
promising that is where the file goes. D7 says a picture that has to answer to a number cannot be a
screenshot; this is the same obligation one step on. A figure that follows a control has to draw the
outcome, or it is a picture of the setting rather than of the app.

**It cannot ask the main process for that outcome.** `src/app/convention-dirs.js` is the one answer to
where a project keeps its documents (CLAUDE.md reflex 12), and it needs both a project and the
filesystem: it decides "inside" against the REAL path of either side, because a junction is spelled
inside a project it is not in (#474). The tour has neither. It edits the GLOBAL setting, before any
project exists, and it redraws synchronously while somebody is typing — a round trip per keystroke would
be the wrong shape even if there were a project to ask about.

So the **lexical** rule moved to `src/shared/convention-dir-name.js`, which both processes load:
`conventionDirNameProblem(name)` says what a name means with nothing to resolve it against — blank,
climbing out, resolving to the project root, or absolute. `convention-dirs.js` asks it on the one path
where it has no project either, and **not** as a pre-check in front of the filesystem: a first version did
that and it refuses `../<the project's own name>/.plans`, which climbs out lexically and lands back inside
on disk. Where there is a project, `isInside` decides alone.

**An absolute path is reported as unjudgeable rather than guessed at**, and the tour prints that. One
pointing inside its project is legal and is spelled back out relative (#623), and whether it points inside
is a question about a project this pane does not have — so the figure says an absolute path is resolved
per project and cannot be drawn here. It used to draw it as a child of `my-project/` under the neutral
caption, which is the same defect as `../plans`, surviving for one input class after the first fix.

Otherwise the figure draws the fallback and names which mistake it was, in an amber caption — "outside the
project" or "the project itself", because those read as two different things to whoever typed one. **The
wording is the tour's, the classification is not.** The first version tested for `..` beside the figure and
therefore called `docs/..` "outside the project" when it is the root: three words long and still a second
derivation of the rule, and the guard written to refuse one walked straight past it. A blank value is not a
mistake and keeps the neutral caption — an empty setting simply means the default.

**The caption has 340 px and no more.** It is centred inside the figure's box, so a longer one hangs out of
the panel on both sides rather than being clipped — which reads as a mistake and not as a limit. The
absolute wording shipped at 345.7 px and did exactly that, measured in a running instance after the tests
were already green about its content. `test/welcome-tour-documents-figure.test.js` now measures every
caption it renders. jsdom lays out no text, so `getComputedTextLength` does not exist there and the width
is summed from a table of glyph advances instead — which reproduces the readings taken in the app to a
tenth of a pixel, and three of those readings are pinned in the same file so the table cannot drift away
from the font. A character count was tried first and is not good enough: it permits a wider average than
any caption in use actually has, so a caption that capitalises a word passes it and still overflows.

The box is read out of `figDirs()` rather than written down here, and the budget keeps a tenth of it in
reserve for one thing the measurement cannot settle: `sans-serif` is whatever the machine resolves it to,
and a platform whose default is a wider face draws all of this wider.

**There are two fields and one caption, and when they fail differently it names neither reason.** It used to
take the plans field's and say nothing about the handoffs field, which had been replaced just as silently as
the value the pane was fixed for — the same defect at one quarter the size. The two-problem wording says the
values could not be *drawn* rather than that they cannot be *used*, because those are not the same claim: a
path that leaves the project is one the app refuses, while an absolute one may be perfectly good and is only
unplaceable in a figure with no project behind it. Both rows still draw their own fallback either way.

The field beside the figure goes on showing what was typed, which is what an editor does; the figure is the
half that promises an outcome, and this is the divergence #623 closed for the handoff save and #630 for the
plan-convention preview, arriving at the one surface further out that only draws.

## The trigger

The flag's **absence** is the trigger, so **every existing installation sees the tour once** after
updating. That is intended and belongs in the release notes rather than being discovered.

Two things about where the call sits:

- **After the session restore resolves.** `restoreOpenSessionsOnLaunch` ends in `showSession` →
  `terminal.focus()`, so a dialog opened before that has its focus taken by a terminal. It is chained onto
  the boot promise rather than placed inside the boot callback, which returns early on three paths.
- **Gated on `!isDetachedWindow()`.** Detached windows load the same shell (#390); without the gate an
  existing user with restored detached windows gets a copy in each of them.

`scripts/demo-settings.js` stamps the flag when it seeds a demo store, so a demo run does not boot behind
a modal — but only when the key is **absent**, because that script runs on every `demo:start` and would
otherwise undo any attempt to see the tour. Set `welcomeDismissed: false` to watch the first-launch path.

## Known gaps

- **A number field is capped but not validated against the screen's other rules.** Blank means the
  default (never 0, which means "no limit" for these keys), and the caps match the settings screen's;
  anything else the screen does to a value it does not do here.
- **The capability resolution takes the first declaring backend** (D6).
- **Pane 2 is the only surface that shows a `devBlocked` hook INLINE.** The settings screen shows it too
  since #146/O19, but as a dialog, because Save closes the panel and Apply rebuilds it 600 ms later.
- **The tour is not covered by a click test.** `test/welcome-tour.test.js` guards the wiring; the panes
  themselves are `node scripts/drive-app.js` territory, and a fresh store now opens the tour in front of
  whatever a script was about to click.
