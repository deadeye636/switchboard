---
paths:
  - "src/renderer/app.js"
  - "src/renderer/style.css"
  - "src/renderer/shell/sidebar*.js"
  - "src/renderer/shell/session-nav.js"
  - "src/renderer/shell/session-ipc.js"
  - "src/renderer/session/session-card-details.js"
  - "src/renderer/session/session-health.js"
  - "src/renderer/session/session-status.js"
  - "src/renderer/session/live-session-rows.js"
  - "src/renderer/lib/sidebar-groups.js"
  - "src/renderer/lib/session-changes-rows.js"
  - "src/renderer/views/grid-view.js"
  - "src/renderer/views/stats-view.js"
  - "src/renderer/handoff/handoff.js"
  - "src/renderer/session/conversation-view.js"
  - "src/renderer/shell/prompt-staging.js"
---

# The sidebar and its rows

The rules for the whole area are in `.claude/rules/renderer.md`.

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

## The Stats sidebar list is not the session list (#877)

`#stats-content` (the Stats tab's project list, `renderStatsSidebar` in `views/stats-view.js`) lives outside
`#sidebar-content`, so the session list's morphdom and `preserveSidebarState` rules above do not apply to it. The list
is replaced as a whole on each answer and returns at once when `#stats-content` is not shown. Do not route it through
the session sidebar's render path (spec 48).

## Motion is paid for BY THE FRAME, wherever it is (#519, #999)

An animation that Blink cannot accelerate recalculates style on the main thread every frame for as long
as it runs — and it runs whether or not anybody can see it. Measured on a live instance, across the
pipeline rather than style alone: about 1.9 s of rendering work per 20 s with the sidebar's spinner,
shimmer and icon blink going, against ~0.3 s with them off. Paint was the biggest line of it and never
showed up in a style-only reading.

What was measured, and which obvious fix each result killed:

- **The spinner IS composited.** `LayerTree.compositingReasons` answers `ActiveTransformAnimation`, the
  pi icon answers `ActiveOpacityAnimation`. The first attempt paused the one animation that was already
  free while leaving the two that were not.
- **A composited animation still recalculates style per frame** — by design: Blink ticks a main-thread
  copy so the element's computed style stays in step with the compositor.
- **The property decides what a frame costs** (#999). A painted animation makes the
  browser check the visibility of every entry in each frame: the title glint as a `background-position` and
  the tab halo as a `box-shadow` took 31 to 35 % of a core each with 2000 entries on screen. By `transform`
  and `opacity` they take 3 to 4 % and 1.5 to 2.5 %. A pseudo-element updates the main thread about four times as
  often as a real element. `test/endless-animations.test.js` holds the property.
- **One running animation costs what five cost** (69.9 recalculations a second against 72-77 for five,
  0.8 with none). So reducing the NUMBER of animated indicators saves nothing; the static-dot and
  animate-only-the-focused-row options were both weighed against a benefit that does not exist.
- **Selector complexity is not it either.** The row's dot, reached through five compound selectors and
  three negations, cost 135 µs per element; a probe `div` with one class nothing else targets cost 142.

So there are two rules. **What runs endlessly moves by `transform` and `opacity`.** And **pause by PLACE, never by
property**: everything inside a row nobody can see stops.
`.session-item.offscreen > .session-row *` and `body.window-hidden` over `#sidebar-content`, `.sidebar-tab` and
`.session-tab` in style.css, `animation-play-state: paused` so a row scrolled back resumes mid-spin. With
`*::before` and `*::after` beside each `*`, and `!important`: an `animation` shorthand in a more specific rule sets
the play state back to running (#999).
A new decorative animation inside a session row is covered on the day it is written; do not "tidy" that
into a list of the animations that exist today.

Four parts that look redundant and are not:

- **`visibilitychange`, not focus.** A window can sit unfocused in plain view, and a spinner frozen
  there reads as a session that stopped working.
- **`preserveSidebarState` carries `.offscreen` across a render.** The observer re-delivers after
  morphdom, but a frame or two later — long enough for every paused animation in the sidebar to start up
  again, twice per render.
- **The strip of the title glint blends with `darken`**, so it needs the row's ground behind it. A row drawn at half
  strength (archived, dragged, a missing project, a soft lineage link) or in a project that glides is a group of its
  own and gets no strip.
- **`> .session-row`**, like every state rule in that file: a row CONTAINS other rows, each observed on
  its own, and a nested row still on screen must not be paused by the head it sits under.
  `test/sidebar-nested-row-scoping.test.js` catches the descendant form.

**And measuring this is its own trap.** Three runs of ONE identical configuration on a live instance gave
592, 748 and 879 ms — a spread of nearly 50 %. `scripts/perf-trace.js` prints what was animating in every
run for that reason; two runs that do not name the same state are not comparable, and a whole issue's
worth of conclusions was drawn from a table that sat entirely inside that spread.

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
