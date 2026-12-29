# 10 — The project list is a list

**Status:** implemented (#167).
**Design record**, written after the fact: what the project list is now, why it had to change, and the
traps that only showed up in the running app.

## The problem it fixes

The sidebar's projects were **derived**, on every render, from the transcripts on disk. Three things
followed from that, and all three were bugs:

1. **A project with no transcript could not exist.** `deriveProjectPath()` reads a project's path out of
   the `cwd` of a session file, so no session, no project — whatever else the app knew about it. A
   project could be trusted, carry a cost history, be listed in the Projects admin, and still be
   impossible to see or start a session in.
2. **"Add project" could not add.** The manual-mode allowlist (`addedProjects`) was a *filter* over the
   derivation, applied only in manual mode, and a filter can only ever **remove**. Adding a path with no
   sessions ticked a box that changed nothing. To paper over it, `addProject` created a store folder and
   wrote a **fake transcript** into it — a session that never happened, saying "New project".
3. **"Remove" could not remove.** The transcripts stay on disk, so the next scan would derive the project
   straight back. So remove was implemented as a permanent **hide** — and hiding and deleting became the
   same operation, neither of which was what the other should be.

## The model

The list is a **stored list**: `project_meta` gains `registered`, `registeredAt`, `hidden`, `removedAt`.
It is the same row that already held the favourite and the auto-hide timer — a project is one row, not a
row plus two entries in a settings blob that can disagree with it.

Both modes feed the same list. What the mode governs is **who may write to it**:

| mode | who registers a project |
|---|---|
| **auto** | discovery does — a session found in **any** backend's store (Claude, Codex, Hermes, Pi), including one started outside Switchboard. The user may also add one by hand. |
| **manual** | only the user. |

An **explicit act registers in both modes**: adding by hand, and launching a session there. Manual mode
means "nobody but me writes to the list", not "I cannot start anything anywhere".

### The three invisible states, kept apart

They always existed as three. Two of them shared one code path, and that was the bug.

| state | on the list? | what brings it back |
|---|---|---|
| **auto-hidden** (#57) | yes | activity, or an unhide. It is a staleness *view* and it resets itself. |
| **hidden** (manual) | yes — **except a worktree**, which may carry this flag with no registration at all (see "What a worktree IS") | only an unhide. New sessions do **not** unhide it — that is the point of saying "hide". Its sessions keep being indexed, so unhiding shows them at once. |
| **removed** | no (+ tombstone) | a session **newer than the tombstone**, or a manual add. The sessions it left behind do not. |

Precedence: **removed > hidden > auto-hidden**. A removal clears the hide flags — `hidden` qualifies a
*listed* project, and a removed one is not on the list — so a project that comes back comes back
**visible**. Anything else silently swallows a project the user just re-added.

## Remove needs a memory

The sessions that put a project on the list stay on disk when it is removed. A register with no memory
would re-register it on the very next scan, so a removal would be a no-op — which is exactly why the old
code turned remove into a hide.

So a removal records **when**: `removedAt`. Auto-registration then re-registers the project only on a
session that **started** after that — see *A session that was already running is not a new one* below for
why the word is "started" and not "newer".

### The sweep, and the trap in it

A tombstone exists to stop **old** sessions from re-registering the project. Drop it while those sessions
still exist and the project **resurrects itself** on the next scan — the cleanup would undo the deletion.

```
drop a tombstone when:
      no session remains, in ANY backend store, for that path
  AND it is older than 30 days                     <- the safety belt
```

The age is the belt, not the criterion. An unmounted network drive looks exactly like a deleted one;
without the grace period every tombstone on a `Z:\` would be swept the moment it went offline, and every
project on it would come back on reconnect.

**"Delete for good"** needs no second button: *Delete this project's sessions* already exists. Removing
the transcripts makes the tombstone collectable on the next sweep. Permanence is a consequence, not a
mechanism.

## Two traps that only the running app found

Both were green in every unit test.

**1. "Removed" quietly meant "banned for good."** A removed project is deliberately not indexed — that is
what makes the removal stick. But discovery looked at the **cache**, so a brand-new session in that
project produced no row and was never noticed: the project could never come back, whatever you did in it.
The scan is now the one that reports it (`src/index/session-cache.js` → `getStoreProjectPaths()`, `path → newest
session seen`), because the scan parses the transcript **before** it decides to skip it. The same map is
what keeps the sweep from being blind: ask the cache whether a removed project still has sessions and it
says "none" **by construction**.

**2. The project came back empty.** While it was removed the scan skipped its folder — and stamped the
folder's mtime memo as up to date on the way past. After re-registration nothing would ever index it
again: the project sat in the sidebar with no sessions, its transcripts on disk, and no way to bring them
in. `syncRegistry()` now refreshes the folder at the moment it registers a project that had a tombstone.

## Migration

One rule: **the sidebar shows exactly what it showed the day before.** The catch is that the old list was
not one list — it depended on the mode:

| mode | the old list |
|---|---|
| auto | everything derivable from the store, minus `hiddenProjects` |
| manual | `addedProjects`, and nothing else (a *subtractive filter* over the derivation) |

So the seed depends on the mode too. Seeding a manual-mode install from the derivation would flood its
sidebar with every project it had spent months not showing.

- `hidden` = the old `hiddenProjects`, **except** the ones that are only hidden because they went stale —
  those already carry `autoHidden`, and conflating the two is the bug this feature fixes.
- A store folder that has since been **deleted** leaves its `cache_meta` row behind. Seeding from that row
  would resurrect the project as a `missing` row that was not in yesterday's sidebar, so only folders that
  are still on disk count.
- `registeredAt` is left **NULL** for a seeded project. It is the recency an *empty* project sorts by, and
  stamping it with the migration time would send every session-less project to the top of the sidebar as
  if it were brand new. A project put on the list from here on gets a real one; these were already there.

No tombstones are seeded: nothing has been removed yet under the new meaning of the word.
`hiddenProjects` and `addedProjects` are **migration input only**; nothing reads them any more.

### Settings export / import

The list used to be in the settings blob, so an export carried it for free. It is a table now, so it is
carried **explicitly** — a `projects` section next to `global`. Without that, an export silently drops the
whole list: a restore arrives with every hidden project visible again and, in manual mode, with no
projects at all.

- A **tombstone does not travel.** It is about the transcripts on *this* disk; carrying it over would
  suppress a project on a machine whose sessions were never removed.
- A file with **no list at all** (an older export, or a machine that never had a project) changes nothing.
  Importing "nothing" must not mean "wipe it".
- A **legacy file's** `addedProjects` / `hiddenProjects` are folded into the register on import — that is
  where the list used to live.

## The auto-hide never gave anything back (#184)

The table above says an auto-hide *"resets itself"*. It did not. `applyAutoHide` only ever **set** the
flag; the only things that cleared it were an unhide by hand and a remap. A project that went quiet long
enough was gone for good, however much work went into it afterwards — and the one thing that separates the
machine's decision from the user's is that the machine takes its own back.

The sweep now releases as well as hides: back inside the window, or a live session running there, and the
flag goes. **Only** the flag — stamping the grace timer as well would hand the project a reprieve it did
not earn and it would never age out again. A hide the **user** made is skipped entirely; activity does not
undo it. And switching the feature off (`autoHideDays = 0`) releases everything it was holding: it used to
`return` before looking, so every project it had ever taken stayed hidden with no machine left to give it
back.

## What the sidebar is NOT showing (#183)

A session in a project that is not on the register is indexed and searchable and painted **nowhere**. That
is the design working — the register decides, and in manual mode discovery may not write to it — and it was
also silent: the session you were in an hour ago was simply not there, with nothing to click and no reason
given. The only way to find out was to read the database.

A line under the project list says how much is being withheld (*"4 sessions in 1 project not on your list"*)
and opens the project manager filtered to exactly those projects, where the **Listed** toggle adds one. It
adds nothing by itself: the register stays the single source of truth, and manual mode stays manual.

What it offers is exactly what auto-add **would** have taken — it asks `registry.shouldRegister` itself, so
the offer can never contradict what the register would do — with the same time, which is why the admin row
carries `lastStartedAt` beside its recency. The tombstone therefore holds: a project you removed is not
offered back until a session that **started** after the removal turns up (#575).

### What a worktree IS (owner's model, 2026-09-06)

A worktree is a **sub-unit of its project**. It has no settings of its own and inherits the project's; it
is visible whether or not it has sessions, so a user can start one in it; and it can be hidden.

Where each half stands:

- **Identity — a worktree is not on the list, and discovery may not put it there.** It keeps its own
  `projectPath` and its own sessions (#147/#157); what it does not keep is a registration.
  `syncRegistry` used to register every path a session pointed at, with no exception, so an
  agent-driven checkout filled the register with rows for directories that existed for an afternoon —
  measured at eight in one dev database, none in the installed one, because the two modes disagreed and
  nothing said so. Only DISCOVERY is refused; a user adding one by hand is answering a question nobody
  asked them.
- **Visibility is the project's.** `buildProjectsFromCache` walks up from a worktree to the project it
  belongs to and asks the register there. A worktree does **not** answer for itself even when a row for
  it exists — one written before this, or one a user added by hand — because two answers to one question
  is what the walk exists to remove. That walk is the ONE reading: a second raw `visible.has` a few lines
  down was the reason every worktree vanished the first time this was tried.
  **What it costs, stated:** a worktree of a project that is not on the list is not shown either. The
  unlisted-projects notice is then the only surface that says the checkout exists (#583), and putting the
  project on the list brings its worktrees with it.
- **Hiding works, and it did not before.** The header's hide button called `hideProject`, which refuses a
  path that is not on the list — and the renderer threw the answer away, so it was a confirmation dialog
  followed by nothing at all, with no way to tell. A worktree is now the one shape that may carry
  `hidden` **without** `registered`: the refusal exists to stop a flag that nothing shows and nothing
  clears from ambushing a project the day discovery registers it, and discovery can never register a
  worktree. Unhiding one does not put it on the list either — that would hand it back the row this model
  says it has not got.
  **Where it is cleared is not where you would guess.** A hidden worktree draws no header, so its own
  hide button is gone the moment it is used — the project manager's eye is the way back, and that cell had
  to stop gating itself on `registered` before that was true at all. For a while it showed a dash for the
  one kind of row that can be hidden, which made hiding a worktree a one-way door.
  Unhiding clears `autoHidden` as well as `hidden`: a row from before this could carry the second, and
  clearing only the first reported success and moved nothing.
  Hiding the PROJECT hides its worktrees with it. They are its sub-units, not two things the user has to
  hide separately.
- **The auto-hide sweep reads a worktree's activity as its project's.** A project whose work all happens
  inside worktrees never touches its own recency, so the sweep took it while a worktree was busy — and
  now that the worktree's visibility is the project's, that would have hidden the busy worktree too. The
  fold walks to the top, so a worktree of a worktree reaches the project. A worktree is never judged on
  its own.
One write path is NOT covered and it is named here rather than discovered later: the settings import
(`importProjects` in `src/app/settings-transfer.js`; `src/app/settings.js` only calls it) writes
`registered: 1` for every project in the file without asking what it is, so an export made before this
can put a worktree back on the list. Little follows from the registration — visibility, the sweep and the
settings cascade all ignore a worktree's own. **It writes `hidden` too, though, at the raw path**, and
since #599 that flag is read: an import can hide or un-hide a worktree as a side effect of restoring a
project. Still a note rather than a guard, and now a note with a consequence.

- **Settings are the project's (#593).** `effectiveSettings` resolves the owner through
  `settingsOwnerPath` and then cascades its ordinary two levels — no third scope, because nobody
  configures a worktree: it is made by `git worktree add`, usually by an agent, and it lives for hours.
  A third level would also need a per-option inherit/override/empty state, which #149 already paid for
  once. It used to read the worktree's own key, find nothing and fall back to **global**, so an agent two
  directories below a project ran with its shell profile, terminal shell, handoff and plan directories and
  per-backend launch defaults all reset. Not the log level — that key is global-only (it is not in
  `SETTING_DEFAULTS`) and never cascaded, so a worktree could not lose it.
  Three consequences worth having written down: a blob under a worktree's own path is **ignored** rather
  than winning; the settings window opened for a worktree opens on its project (resolved in
  `settingsQuery`, so the tags and the per-backend panes describe the same thing the fields do) **and says
  so** — the clicked row named the worktree and the title names the project, so the worktree's name rides
  along in the query as a label and the screen carries a note; and
  `displayName` deliberately does **not** resolve — that blob holds identity as well as settings, and
  renaming a worktree must not rename its project.
  Every hand-rolled reader of `project:<path>` has to ask the same question or it disagrees with the
  cascade: the AFK timeout at spawn and the custom launchers in the renderer both do now.
  **A worktree inherits the NAME, not the directory.** `conventionDirs` resolves the project's relative
  `handoffDir`/`planDir` against the path it is handed, so a packet written from a worktree lands inside
  the worktree — which is what you want. An **absolute** setting is not inside the worktree, so the escape
  guard drops it to the default there: the one case where a worktree does not get its project's answer.
  Against the PROJECT it is handed, an absolute setting pointing inside is kept and spelled back out
  relative (#623), except when it names the root itself — that falls back like anything else the feature
  cannot use (#630).
- **Visible without sessions (#594).** A sidebar row came from a registration or from a cached session,
  and a worktree has neither: not registered by design, and no session when it is fresh. So there was no
  row and nowhere to click "new session" — the only way to get one was to start a session from outside
  the app and wait for the scan. The third source is what a project holds ON DISK, and it is
  `src/index/worktree-dirs.js`. Two decisions in it, both costed below.

`worktreeRootOf` (`src/shared/worktree-path.js`) is the one answer to "whose sub-unit am I", beside
`parseWorktreePath`'s "who is my parent". **Since #586 every ownership question asks the first** — the
register, the admin rows, the settings cascade, the sidebar's nesting, the delete handler's repo, the
unlisted notice and the auto-hide fold. Grep for the callers rather than trusting that list. The
one-level answer survives as a yes/no "is this a worktree at all" (discovery's refusal, the hide/unhide
exception, `derive-project-path`), and the sidebar's nesting is the reader that moved between the two.

**Two questions the model did NOT answer by itself, both now settled — the reasoning is under #583
below.** #591 asked whether the unlisted-projects notice suppresses a worktree while its parent is
*listed* or while it is *shown*, and the sub-unit reading argues for the literal "listed" while the shipped
code says `isVisible`. It stays `isVisible`: the two costs are not symmetric, and only one of them is
silent. #599 is the hole that came with the hidden-without-registered shape — a worktree the user hid was
offered back as a project to add — and that row is skipped now.

### The worktree layout is spelled once (#582)

A worktree is paired with its parent by matching its path against a layout — `<parent>/.claude/worktrees/
<name>`, and the two older spellings beside it. That pattern existed **four** times, and the copies had
drifted in both directions: the sidebar accepted one layout where the delete handler accepted three, so a
worktree under `.worktrees/<name>` could be deleted as a worktree and was never displayed as one; and the
sidebar, the delete handler and the session card's label accepted **forward slashes only**, while the path
they are handed is the resolved `cwd` out of a transcript — backslash-spelled on Windows. So the nesting
that had been built and tested never ran on Windows at all, and nobody noticed because the fallback is a
worktree standing in the list as an unrelated project, which looks like a choice.

`src/shared/worktree-path.js` is the one answer now — both separators, all three layouts — and a guard
walks `src/` and fails on a copy of the layout wherever it appears. **Do not write down how many callers
there are**; grep for the require. `buildProjectsFromCache` joined them in #596 and
asks it once per project so the renderer no longer has to. The renderer had been pairing the worktree with
its parent by a raw `===` on two path spellings, and `buildProjectsFromCache` exposes a DISPLAY spelling
per row — whichever source filled the bucket. One directory therefore arrived spelled two ways, the compare
missed, and the worktree was drawn NOWHERE: it is excluded from the top level for being a worktree, so a
parent that is not found is a row that does not exist. The pairing is answered in main against `normPath`
now and rides on the row as `nestUnder`; the renderer still asks the pattern for the worktree's NAME, which
is a question about the spelling. Two things that hunt is worth remembering by: the issue said the
pattern existed twice and it existed four times, and a **fifth** consumer did not hold the pattern at all
but an INJECTED copy of it (`vcsPoll.init({ worktreePathRe })`), which is why deleting the constant left a
`ReferenceError` that no test could see — nothing under `test/` loads `main.js`. That injected copy was
also forward-slash only, so the worktree-delete dialog's dirty check had been refusing every path on
Windows, and the refusal reads like a legitimate "not a worktree layout".

What `parseWorktreePath` does **not** answer: it is one level deep by design — "who is my parent", which
for a nested worktree is another worktree. `worktreeRootOf` beside it answers "whose sub-unit am I" and
walks to the top, and that is what every ownership question asks (see above). The worktree-delete dialog's
dirty check used to hand that one-level parent to `git` as a first `-C` (#624). It no longer does: a second
absolute `-C` replaces the first, so the parent only added a chdir that can fail — and it does, with
`fatal: cannot change to '<parent>'`, exit 128, whenever a nested worktree's parent directory has been
removed while the checkout it names is still there.

**The three layouts are a LIST, and the pattern is built from it.** `WORKTREE_DIRS` holds them as
segments; the regex is composed from that list, and `worktreeDirsIn` composes the candidate directories
to go and LOOK in from the same one (#594 needs those, because listing what a project holds on disk is
asked before there is a path at all). So "where a worktree can be" and "what counts as one" cannot drift
apart, and a fourth layout is one edit. Adding a function that spells a layout itself is the fifth copy
the guard exists to catch.

### The third row source: what a project holds on disk (#594)

`src/index/worktree-dirs.js` walks the three conventional directories under every VISIBLE project,
follows what it finds down to `MAX_DEPTH` levels (three — a second level is ordinary in an agent-driven
checkout, a third has never been seen, and a filesystem walk does not get to be open-ended), and
remembers the paths.
`buildProjectsFromCache` reads that list after its two existing sources and adds a row for anything that
has none yet — so a worktree with sessions keeps the row its sessions built, and one without gets an
empty row carrying the name, the new-session button, and the hide and delete buttons the header already
had.

**Only a real `git worktree add` checkout gets a row.** `parseWorktreePath` answers about the SPELLING of
a path, and an ordinary folder somebody left under `.worktrees/` matches it — the demo seeds exactly that
case on purpose. Offering "start a session here" for that folder would be the app inventing a checkout,
so the walk asks `isRealGitWorktree`, which reads the `.git` FILE. What it costs: one `stat` and a first
line per candidate, and a worktree whose `.git` is momentarily unreadable is missing until the next pass.

**Collected on the sweep, with a floor of its own — never per `get-projects`.** A directory listing per
project per refresh is the cost shape #521 and #590 each paid for once: individually invisible,
permanent in aggregate. `refreshWorktreeDirs()` is called from main's post-reconcile upkeep and returns
immediately inside its 30 s floor, so what bounds the cost is the clock rather than how often anything
asks. What it costs: a worktree created right now can take up to that floor to appear.

**And the pass says whether the ANSWER moved, not merely that it ran** — that is what the push is
conditioned on, alongside the sweep's own. The sweep notifies only when the INDEX moved, and a new
checkout moves no index at all: measured in the demo, a fresh worktree sat in the payload, correct and
unrendered, until something unrelated happened to change a row. Pushing on "a pass ran" instead would
rebuild the sidebar on every quiet pass, which is the opposite mistake.

**Two deduplication bugs were measured here, in opposite directions, and the code carries both.** One set
keyed on raw strings gave 7 answers for 3 checkouts: the register holds a directory under several
spellings, and each spelling composes a different candidate string for the same directory, which compounds
with depth. One set keyed canonically then gave 1 answer for 3: a database written before discovery
stopped registering worktrees hands them in AS projects, so a checkout was in the set as a starting point
and its own discovery read as a duplicate of itself. What bounds the WALK and what bounds the ANSWER have
to be two sets.

It is deliberately **not** in the Claude cold-scan worker, which was the first idea and is what the issue
suggested. That worker walks STORE folders rather than project paths, and its #589 gate skips almost all
of them on a warm start — a listing hung off that loop would be blind exactly when it matters. A worktree
also belongs to no backend, and a backend-neutral fact does not live in one backend's scan.

The row is gated by the same visibility as every other: `isVisiblePath` resolves a worktree to its
project, so a hidden project contributes none of these and a worktree the user hid keeps its own flag.
**And the WALK asks that question too** — `refreshWorktreeDirs` collects for the projects
`registry.isVisible` accepts, not merely the registered ones, because walking a hidden project's
directories produces rows that are dropped one function later.
And the row disappears when the checkout is deleted, which is the second reason the source has to be the
filesystem rather than a remembered list.

### The sidebar gathers a project's worktrees under one caret (#597, #598)

A project with several checkouts pushed its own sessions off the screen, so its worktrees sit behind one
fold carrying the count. Three things about it are decisions rather than styling, and each is a bug if it
is undone.

**A worktree with a RUNNING session is drawn BESIDE the fold, never inside it.** The first attempt held
the fold open while a child was running, and that is a rule one click beats: the collapsed state is
carried across every render, so a single click would have hidden a running worktree until its session
ended. Structure, not a rule — the same split `processProjectSessions` already makes for sessions, where
`item.running || item.pinned` can never land in the "N older" bucket.

**A fold that defaults OPEN needs its state carried in BOTH directions** by `preserveSidebarState`. The
existing clauses there carry "the user opened it", which is the whole answer for a fold that defaults
closed; this one copies `display` and toggles `expanded` explicitly.

**Where it is INSERTED is three constraints.** Before both the `.sessions-more-toggle` and the
`.sidebar-orphan-subagents` anchor; DIRECT children only, because `appendSubagentChildren` drops carets of
its own into that list; and INSIDE `.project-sessions`, because it is part of the project's session
list. Project collapse hides every sibling after the header (`.project-header.collapsed ~ *`, #744).

What "a project's worktrees" means has widened twice since: a worktree of a worktree is in there too, flat
at one level (#586), and a fold row need not be backed by any session at all (#594).

### A worktree of a worktree hangs from the project (#586)

An agent working in `.claude/worktrees/agent-a` creates a worktree there to try something, and until #586
that checkout appeared on no surface at all. Every worktree is skipped as a top-level group and the nesting
pass only runs for top-level projects, so `nestUnder` was filled in with a row that never gets to attach
anything. Silent: no error, no empty group, and the sessions stayed indexed and searchable the whole time.

Two routes were drawn and the owner chose the second:

- **Nest one rail deeper.** The indentation keeps meaning "inside" at any depth. It costs about 34 px of a
  340 px panel per level, and a third level would cost another.
- **Attach to the top-most project.** The tree stays two deep and the row sits beside its own parent, so
  the indentation stops being the thing that says where the checkout is — **the name says it instead**.

So `nestUnder` asks `worktreeRootOf`, and the label is `worktreeLabelOf`: every level between the checkout
and its project, joined — `agent-a / hotfix-1`. A one-level worktree reads exactly its own name, which is
why nothing about the ordinary row changed. The cost is stated rather than rediscovered: that name is what
truncates first in a narrow sidebar, and it is the only place the relationship survives.

Three readers moved with it, and each was a defect of its own once the row could be nested:

- **The delete handler** ran `git worktree remove` in the immediate parent. Every worktree of a repository
  is registered in that repository's own `.git`, whichever checkout `git worktree add` was run from — so
  the project answers for all of them, while the immediate parent answers only while it is still there.
  Deleting the middle worktree first left the inner one undeletable, `git -C` failing on a directory that
  was gone before it reached the removal.
- **The unlisted-projects notice** asked the immediate parent whether it was on screen. A worktree carries
  no registration, so that lookup answered "not visible" whatever the project was doing, and the notice
  offered a checkout the sidebar was already drawing. It also named the middle worktree as the parent — a
  directory the user has never been offered and would not recognise.
- **The hide and delete dialogs** named the last path segment, so two nested checkouts called `hotfix-1`
  under different agents read identically. They ask `worktreeLabelOf` now, like the row does. So does
  every other surface that names a worktree to a user — the session card's `Worktree <name>` line, the
  settings window's title (which was pinned to the leaf by a test that predates the flattening), and the
  project manager's row since #595. `NAMES_A_WORKTREE` in `test/worktree-path.test.js` is the list, by
  file with the reason each is on it; this sentence counted two while there were four, and then five.

### The project manager groups a worktree under its project (#595)

The manager is where a project is hidden, renamed, remapped or removed, and a worktree was an ordinary row
in it: `shortName` takes the last two path segments, so it read `worktrees/<name>` — not its project's
name, no hint that it belongs to one, and identical for two worktrees of two different projects that share
a name. The only thing saying where the checkout sat was the full path printed underneath.

Three routes were weighed and the owner chose the third with the first as its fallback, because the third
needs the first anyway:

- **The name carries the parent.** No structural change, and it still works when the parent has no row.
- **A "belongs to" column.** An eleventh column in a table that already scrolls sideways, filled on one
  row in twenty. Rejected.
- **Group the rows under the parent, indented** — what the sidebar does, in the manager.

An HTML table cannot nest rows, so the grouping is **ordering plus indentation**: `groupWorktrees` pulls
each worktree out and re-inserts it after its parent, `rowHtml` takes a `grouped` flag, and the `<tbody>`
stays flat — so `refreshRow`'s single-row swap and the delegated `data-path` handler are untouched
(`refreshRow` READS the flag the table was drawn with, out of the `groupedNow` map `rowsHtml` fills — it
swaps one `<tr>` into a table it did not build, and it replaces `data` first, so re-deriving there would
answer about a row set nobody is looking at). **Only worktrees move.**
The panel had no ordering at all and a full sort would have reordered every row in the table to group the
handful that needed it.

The grouping tears in three ways — a search that matches the child and not the parent, the "Not on the
list" chip, and a parent with no row of its own (manual mode lists a worktree while its project is not) —
and all three have one answer: the row falls back to flat and names its parent in the cell, `in
<project>`. That is why the fallback ships either way.

The row it groups under is `nestUnder` on the admin row, which is the same field, the same name and the
same canonical match `buildProjectsFromCache` hands the sidebar. The two surfaces cannot disagree about
which project a worktree belongs to, including a nested one. `worktreeRoot` stays beside it as the raw
path, because that is the answer when there is no row and the cell still has to name something.

**And it is answered TWICE, which is not a redundancy.** `buildProjectsAdmin` fills it in for the rows it
built; `getProjectsAdmin` then appends the projects that exist only in a backend's own config, and re-runs
the pairing over the whole set. Two cases force that second pass: a worktree known only to a backend's
config arrives with nothing filled in, and a config-only PROJECT is a row a cached worktree can now group
under. A reader who fills it in once, in the builder, gets a flat unglyphed row for the first case and a
missed grouping for the second. Both cases are covered since #601 (`test/projects.test.js`, a fake backend whose config
names the rows): each test fails when the second pass is taken out.

### The trust column says how far a toggle reaches (#627)

A backend may keep one project's trust answer somewhere else: Claude keys a repository by its root, so a
worktree and a subdirectory share the repository's gate, and outside a repository a trusted folder above a
project decides for it. A chip that only said yes or no therefore hid what a click would do.

`projectTrust.describeMany` answers that in neutral words — `own`, `shared`, `inherited`, plus the gate —
the payload stamps it per row as `trustScope`, and the manager warns before any toggle that reaches further
than the row: granting on a shared row names the gate, removing on a shared row names every checkout,
removing on a row that others on the list hang off says how many they are, and removing on an inherited row
offers to remove trust at the folder that decides, which is the only change the CLI would notice. The
measured rule behind all of it is in `docs/backend-formats.md`; the manager holds no backend's key rule, and
neither does this spec.

**Two things were left unresolved on a worktree row when #595 shipped, and both were settled afterwards.**

**Remove is no longer offered there at all.** It used to mean "off the list, cached sessions cleared"
while the sidebar's worktree header offered "Delete worktree from disk" — two meanings of deleting one
checkout, in two places, neither mentioning the other. Measured against `removeProject` before deciding,
and only one of its four effects was right on a worktree: the live-session refusal. The tombstone does
nothing, because `resolveVisible` asks a worktree only about `hidden`/`autoHidden` and a removal clears
both, so the walk carries on to the project and that one is visible. The cleared cache rows come back on
the next cold scan, since the transcripts are still on disk. And `deleteSetting('project:<path>')` takes
the worktree's OWN display name with it — the one effect no rescan restores, because a worktree is
renamed against its own key on purpose. So the row returned inside the sweep's 30 s floor wearing its
path instead of its name. Hide and "Delete worktree from disk" are what remain, and both do what they say.

**What that took away is real and is #602:** the Remove dialog was also the only place to delete a
worktree's transcripts per backend, and that half worked. The project's settings screen is not a
substitute — it resolves to the project (#593), so it would delete the project's history.

**Settings stays, and now names what it opens.** It opens the PROJECT's settings (`settingsQuery`
resolves through `settingsOwnerPath` before the URL is built, #593), which is correct because a worktree
carries none of its own — and the button's title says so before the click: `Open the settings of
<project> — a worktree has none of its own`, through the same `parentName(row)` the `in <project>` cell
uses, so the two cannot disagree. The settings screen repeats it once open; this is the half that reaches
the user first. **Rename** beside it is deliberately not relabelled and writes against the worktree's own
key: `displayName` is identity, and renaming a worktree must not rename its project.

### A worktree is not a project to add (#583)

A worktree is a project of its own — that is #147/#157, and it is deliberate — it is not registered, and it
has sessions. That is exactly the shape this offers, so it was offered, and in a checkout where agents work
in worktrees it was most of what the notice contained.

Two readings were available and the answer is the owner's: the hybrid. A worktree whose parent is **shown**
is suppressed — the sidebar already draws it nested under that parent (#582), so the notice would be
offering a second row for something the user can already see and reach. A worktree whose parent is **not
shown** is kept, carrying `worktreeOf` so the notice can name the project it belongs to. Leaving that one out
would remove the only surface that says the checkout exists at all, and losing the sighting is the worse of
the two.

**Shown, not on the list, and the difference decides a real case.** `registry.isVisible` is registered AND
not hidden AND not auto-hidden, and it is what `buildProjectsFromCache` builds the sidebar from. A parent
that is on the list and hidden draws no header, so its worktree has nothing to nest under — suppressing it
on `registered` alone would take the last surface that mentions it and produce exactly the outcome this
decision ruled out. Auto-hide makes that ordinary rather than exotic: a parent whose work all happens inside
its worktrees never touches its own recency, so the sweep takes it while the worktree is busy. And hiding a
project was never a statement about the worktree — they are two projects, and the user hid one of them.

**That one word was resolved by the implementer and has since been asked properly: #591 settles on
`isVisible`, what shipped.** The decision had said "while its parent is **listed**", which in this
codebase means `registered`, and the third state — listed but hidden — was never in the two-reading
framing it answered. The sub-unit model argues the other way and was weighed: a sub-unit of something
hidden is arguably hidden. What decided it is that the two costs are not symmetric. `registered` costs a
checkout that exists and is named on no surface at all; `isVisible` costs Hide a second effect nobody
asked for — the notice starts mentioning the worktrees of the project that was just hidden. The second is
visible and undoable, the first is silent.

Two of the arguments the shipped line used to rest on have gone, and it stands without them: the sweep
folds a worktree's activity into its project, so a parent whose work all happens in its worktrees is no
longer swept, and hiding a project hides its worktrees with it.

**And the worktree's OWN hide is answered separately (#599).** The notice skipped a row that was
`registered`, and `shouldRegister` never looked at `hidden` — sound while the two travelled together, but
a worktree is the one shape that carries `hidden` without `registered`. So a worktree the user had
explicitly hidden was offered back as a project to add, and adding it would register the row this model
says it has not got. It is skipped now. The cost is the narrowing: a worktree hidden long ago whose
project was later removed is named on no DISCOVERY surface — not the sidebar, not this notice. It is
still a row in the project manager, and it has to be: a hidden worktree draws no header, so its own hide
button is gone the moment it is used, and the manager's eye is the only way back. A click on Hide means
"I do not want to see this", and a row that offers it straight back contradicts the click. `hidden` alone, never `autoHidden`: the sweep judges no worktree on its own, so an
`autoHidden` flag on one is a row written before that and a statement by nobody.

What it costs, written down so nobody rediscovers it: the notice has two behaviours where it had one, and a
worktree offered here is still a worktree — adding it puts a second sidebar row beside the one it would
otherwise sit under. That was weighed against silently hiding a found checkout.

The question is asked through `src/shared/worktree-path.js` (#582), the same pattern the sidebar nests by
and the delete handler validates against. A copy here would inherit both defects that issue fixed: one
layout where three exist, and forward slashes against the backslash cwd Windows hands over.

**The project manager's own filter is not this list.** `src/renderer/panels/projects-admin.js` decides
`unlistedOnly` from `row.inAllowlist` over the admin rows — a second derivation of the same idea, which
predates this and still lists a suppressed worktree once the notice is clicked through. Bringing the two
together is a change of its own.

## As built — where the pieces are

| Piece | Where |
|---|---|
| The decisions (register / skip / resurrect / sweep / visible) — pure, no db, no fs | `src/projects/project-registry.js` |
| The columns + the seeding migration | `src/db/schema.js` (columns) + `src/db/migrations.js` (the seed) |
| The sidebar reads the register; the scan reports what the stores hold | `src/index/session-cache.js` |
| The store sighting itself — the newest write AND the newest session start, kept apart (#575) | `src/index/index-writes.js` (`noteStoreProject`), fed by `src/backends/parse.js` + `src/backends/claude/folder-parse.js` |
| add / hide / unhide / remove / discovery + sweep (it releases too, #184) | `src/projects/projects.js` |
| What is indexed but not listed (`unlistedProjects`, #183) | `src/projects/projects.js` |
| `syncRegistry()` before the list is built; one visibility rule for every view | `src/main.js` |
| "Listed" toggle (both modes), hide ≠ remove | `src/renderer/panels/projects-admin.js`, `src/renderer/shell/sidebar.js` |
| The "not on your list" line + the manager's filter (#183) | `src/renderer/app.js`, `src/renderer/panels/projects-admin.js` |
| Is this a worktree, of what, and what is it called — one pattern, one segment list, plus the remembered list of checkouts outside the layout (#582, #586, #594, #757) | `src/shared/worktree-path.js` (`parseWorktreePath` / `worktreeRootOf` / `worktreeLabelOf` / `worktreeDirsIn` / `settingsOwnerPath`; `setKnownWorktrees` / `worktreeRepoOf` / `repoOfGitdir` for the remembered list) |
| A checkout outside the layout, recognised by its `.git` file and owned by the nearest listed project (#757) | `src/projects/known-worktree.js` (detection, once per path per run), `src/db/worktree-store.js` (the stored `worktree_repo` fact) |
| The saved manual project order after a drag, and where a drop lands (#772, #773) | `src/renderer/lib/project-sort.js` (`sortProjects`, `moveInProjectOrder`), `src/renderer/shell/sidebar-events.js` (`pickProjectDropTarget`, the edge scroll) |
| The third row source: the worktrees a visible project holds on disk (#594) | `src/index/worktree-dirs.js`, driven by `refreshWorktreeDirs` on `src/index/session-cache.js` from main's post-reconcile upkeep |
| Which row a worktree nests under, on both surfaces (#586, #595, #596) | `src/index/projects-view.js` (`nestUnder`), re-answered for config-only rows in `src/projects/projects.js` |
| A worktree reads its project's settings, and the window says which worktree it was opened from (#593) | `src/app/settings.js` (`effectiveSettings`), `src/app/windows.js` (`settingsQuery`) |
| Which sidebar group a path the renderer holds belongs to — a pending session, the empty pane's project, the favourite toggle (#671): the group's own spelling first, then every spelling main put into that bucket through its sessions, across both project lists. The renderer compares no paths itself; a spelling no bucket holds opens a new group | `src/renderer/lib/project-name.js` (`findProjectGroup`), guarded by `test/pending-session-group.test.js` |
| The manager answers a `projects-changed` push by morphing its `<tbody>` in place, keyed by row path, instead of a full reload (#672) — so the scroll, the search box and an open rename survive a working session | `src/renderer/panels/projects-admin.js` (`refreshQuietly`, exposed as `window.refreshProjectsAdmin`), debounced in `src/renderer/app.js` |
| Adding by hand with a name and tags, and Add & Edit (#675): the path is settled first, and the name, the tags and the settings window are keyed on the spelling `addProject` answers with (the register's), not the one typed. The name goes to the row's own key; a worktree's tags go to its project (`settingsOwnerPath`) | `src/renderer/dialogs/dialogs.js` (`showAddProjectDialog`), `src/projects/projects.js` (`addProject`) |
| Grouping worktree rows under their project in the manager (#595) | `src/renderer/panels/projects-admin.js` (`groupWorktrees`), `src/renderer/style.css` (`.pa-worktree-nested` — the only rule; `pa-worktree` itself is the row's KIND and carries no styling) |

## Which project a session belongs to (#157, #182)

A session is attributed **per session**, not per store folder: the folder is keyed on the directory a
session *started* from, and a session that walks out of it — into a worktree — belongs where it is working
(#157).

That rule read "the git root of the current cwd", and it misfired on an ordinary layout (#182): a directory
that coordinates several repositories, with the session launched in the coordinating directory. Ask it to
look at one of them, its shell cwd follows it in, and from that moment the session belonged to
`<project>/<sub-repo>` — a project nobody added, never registered in manual mode, and therefore **painted
nowhere**. Indexed, searchable, invisible; it did not come back.

**The launch directory decides.** A session that merely went *deeper* into its own project stays with it —
a subdirectory that happens to carry a `.git` is still a subdirectory. Claude names its own transcript
folder by the same directory, so this keeps us in step with it. Re-attribution is for a session that
genuinely **leaves** the tree:

| the session is working in | it belongs to |
|---|---|
| a plain subdirectory (`build/`, `.claude/scratchpad`) | the project (unchanged) |
| a nested repository inside its own project | **the project** (#182) |
| a worktree (`<project>/.claude/worktrees/<name>`) | the worktree — the explicit exception (#147, #157) |
| the parent repo, having started in a worktree | the parent (an ancestor is not a descendant) |
| an unrelated repository elsewhere on disk | that repository |

The rule lives in `sessionProjectPath` (`src/session/derive-project-path.js`); `PARSER_SCHEMA_VERSION` was bumped with
it, or the sessions v3 had already scattered into phantom projects would never be re-read — their mtimes
settled long ago.

## What a removal clears — and what it does not

A removal purges the project's cached rows **from every backend, row by row**. Not folder-scoped: a store
folder is keyed on the cwd a session *started* from, so since #157 it can hold rows of other projects, and
clearing by folder would drop those while their transcripts sat on disk. And not Claude-only: a removal
that leaves the Codex and Pi rows in the cache, the search index and the stats has removed a sidebar row,
not a project.

**No session file is touched.** Deleting the history is a separate act (*Delete this project's sessions*).

**And when the Remove dialog runs both, a delete that kept a history stops the removal (#580).** The two
are ordered — the delete reads the project's cached rows to find the transcripts, and the removal clears
those rows — so carrying on past a delete that did not happen leaves the history on disk, the project
gone, and no way to ask again. #574 established that for a delete that *errored*; the same shape was
reachable through the success path, because a backend whose `deleteSessions` threw was logged and skipped
and one answering `{removed: 0}` was skipped in silence, leaving nothing for the renderer to report and
nothing to stop it. `deleteProjectSessions` names every backend that kept its history and why, and the
renderer stops on any of them except the one that was known before the dialog opened — a backend that
cannot hand over its history at all, which the dialog has already said and which must not block a removal
the user asked for.

Every write path is gated on the removal, or the removal would not stick: `refreshFolder`, `refreshFile`,
the backend scan — **and the worker rebuild**, which walks the whole store and knows nothing about the
register. Miss that one and a "Rebuild session cache" puts a removed project's sessions back into the
cache and the search index as an invisible, searchable zombie that nothing ever purges again (the register
hides the sidebar row; the tombstone stops it from ever being listed and swept).

## An act on a project has to FIND its row (#566)

Remove Project on a project's settings screen reported success and left the project in the sidebar. There
was no error to report and nothing to catch, because from the register's point of view nothing had gone
wrong: it had removed a project that was not on the list, and left alone the one that was.

`project_meta` is keyed on the projectPath string and `setProjectState` upserts on it, so a write lands on
whatever spelling the caller happens to hold — and the caller rarely holds the registered one. The sidebar
hands out the spelling that HAS SESSIONS (`buildProjectsFromCache`: the session loop runs first, so the
spelling that has sessions wins), the settings window carries that string through its URL, and the button
sends it straight back. A cwd a CLI wrote with a different drive-letter case, a project opened through a
junction, a symlink or a `subst` drive — any of those, and the removal opened a *second* row with the
tombstone on it while the first row kept `registered = 1`.

So the rule is the one #563 established, applied one layer up: **#563 made the COMPARE answer about the
real path; #566 makes the WRITE address the row that identity names.** `registeredPathFor` in
`src/projects/projects.js` resolves a caller's spelling to the row the project is filed under — a
registered row first (that is the row the act is about, and the caller's own spelling wins among those),
then the exact spelling, then any row for the same
directory — and `ensureProjectAdded`, `hideProject`, `removeProject`, `unhideProject` and discovery's own
bring-back all write through it. The two register writes that do not are the two whose path came out of
the register to begin with: the tombstone sweep iterates the tombstones themselves, and a remap writes at
the path `renameProjectRefs` has just filed the row under.

The Projects admin was never affected, and the reason is worth knowing: `buildProjectsAdmin` already
overwrites its display path with the REGISTERED spelling when it meets one ("that is the one the user's
actions are stored against"). `buildProjectsFromCache` deliberately does not — the sidebar shows the
spelling its sessions carry — so the same button reached the right row from one surface and the wrong one
from the other. Fixing it at the write covers both, and covers a path that arrives from neither.

Two things it deliberately does not do:

- **A path with no row at all comes back unchanged.** A removal of a project that exists only in a
  backend's own config still has to leave its tombstone somewhere, and the Projects admin's hard delete
  calls `removeProject` unconditionally. "Nothing to remove" is not an error here, unlike `hideProject`,
  where `hidden` qualifies a listed project and there is genuinely nothing to set.
- **It resolves the row; it does not merge rows.** Two registered rows for one directory (a database that
  already had them) still render as one project — the sidebar buckets on the canonical key — and an act on
  either now reaches the registered one. Collapsing them is a migration, not a lookup.

### And the READ side asks it too (#579)

#566 fixed the writes and left "which row is this" as a rule that only writers followed. A read that
resolves differently from the write is the same bug facing the other way, and three readers still decided
by the raw string. The precedence moved out of `registeredPathFor` into `src/projects/register-lookup.js`
— a pure module over `src/app/path-containment.js` — so `src/index/index-writes.js` can apply it without
importing the projects module; `registeredPathFor` is now its path half rather than a second copy of it.

- **`unlistedProjects`**, and this one was measured before it was fixed: a tombstone filed under one
  spelling, an admin row under another whose sessions all began before the removal, and the offer handed
  the removed project straight back. The admin row's spelling is `deriveProjectPath`'s — the raw cwd the
  CLI wrote — which is the same divergence #245, #563 and #566 are all about, so nothing exotic is needed
  to reach it. Its own docstring claimed the offer could not contradict the register.
- **`isRemovedProject`**, which runs per session in the scan loop and therefore may not read and key the
  whole register the way an act does. Three tiers, and the ordering is what makes it affordable: the
  primary-key lookup it always was (a registered row for the caller's own spelling settles it, at the old
  cost), then the tombstones — a short, two-column read, usually empty — keyed through the memoised
  `pathKey`, and only then the whole register, for a directory that really carries one. Nothing is
  remembered between calls, because the reconcile re-asks this on main precisely to get past the worker's
  snapshot.
- **`pruneProjectIfGone`**, the only act here that destroys data, and the one #566 could not have found:
  `deleteProjectRefs` is an exact-match `DELETE` and this writer never passes through `setProjectState`,
  which is what that follow-up grepped for. It addresses the register's row **and** the caller's own,
  because what it drops is wider than the register — the tags and the `project:<path>` settings blob are
  keyed on the string it was called with. **It keeps a tombstone (#684).** Its "nothing left" is the cache and
  Claude's store, and `removeProject` has just purged the cache, so a project whose Codex or Pi transcripts
  are still on disk reads as gone; dropping its tombstone let the next scan list it again. The prune writes
  the tombstone back with its time, as a bare removal row, and the sweep in `syncRegistry` stays the one
  place that decides a tombstone guards nothing: it asks every store and keeps the grace period.

## A session that was already running is not a new one (#575)

The register's rule always read "only a session **newer** than the removal brings the project back", and
the code could not tell what that meant. The scan handed it one time per project — the newest **recency**
(`newestAt: row.lastEntryAt || row.modified`) — so a CLI that was live in the project at the moment of
removal moved that time past the tombstone with its next line, seconds later. "Remove" was therefore a
no-op for exactly the project the user was working in, which is the one they are most likely to remove.

The scan reports a **start** now, alongside the recency, and the tombstone is compared against the start.
A session that began after the removal registers the project; one that was merely still running does not,
however recently it wrote. The recency stays in the reply and in the scan-state — it is what a sighting
means, and the bring-back log line names both — but nothing decides on it any more.

This was Option B in #566's closing discussion. It changes the **scan protocol**, not the register's
model: `storeProjects` entries carry `{ projectPath, newestAt, startedAt }`, `noteStoreProject` keeps the
two maxima apart (the newest start and the newest write need not come from the same session), and
`shouldRegister` takes `sessionStartedAt` instead of `sessionAt`.

Where each reporter gets a start, because they differ and the difference is the interesting part:

| Reporter | Start from |
|---|---|
| The generic Axis-B loop (`src/backends/parse.js`) | the reader's own `startedAt` — the row already carried it |
| Claude's cold scan (`src/backends/claude/store-indexer.js`) | the newest `startedAt` across the batch it fully parsed |
| Claude's REMOVED-folder branch (`src/backends/claude/folder-parse.js`) | the newest first-entry timestamp across the folder's transcripts, read from their **heads** |

The last one is the one that needed deciding, because that branch deliberately parses nothing — a removed
project's rows were purged and re-reading them would put them back — and all it used to have was the
folder index mtime, a recency it reported as if it were a start. It reads the head of each transcript
instead (`readSessionStartedAt`), memoised per file: a session's start never changes, so steady state is
zero reads and a file that appears after the removal is read once. The reads are bounded anyway by the
reconcile gate, which trips this branch only when the folder's index mtime moved.

### The two decisions inside it

**A backend that cannot report a start is refused the bring-back, not given the recency.** agy's store
carries no timestamp at all, so its parser sets `startedAt: null` on purpose; a Claude transcript whose
head holds no entry yet says the same thing. Falling back to the recency there would restore the whole
bug for precisely the cases that cannot argue with it — and for agy it would be maximally wrong, because
its `lastEntryAt` **is** the file mtime. The two failure modes are not symmetrical:

- Refusing costs a project that discovery will not offer back. The user can still put it back at any
  time: adding it by hand, or launching a session in it, is `source: 'user'`, which registers in both
  modes and buries the tombstone. The 30-day sweep also still applies once nothing is left at that path.
- Falling back costs a removal that silently never happens, and there is nothing the user can do to make
  it stick.

So the refusal is the affordable mistake, and it is stated where the fallback would have gone —
in `shouldRegister`, in `parse.js`, and in the reply-replay comments in `scan.js` and `store-indexer.js`.

**Equal timestamps do not bring the project back, and a missing start beside a present recency does not
either.** A start that is not *newer* than the removal is not a session that began after it, and at the
same instant the removal is the later act — the same answer the recency comparison gave, kept deliberately
rather than inherited. A start that does not parse takes the same route: `ms()` reads it as 0, older than
any removal. A recency is never consulted as a substitute in any of these.

Both are pinned in `test/project-registry.test.js`; the reporting half is in
`test/store-project-start.test.js`, which also covers the agy-shaped reader and the header-only transcript.

## A live session refuses BOTH acts, and hiding is the way out (#574, #578)

Two acts can take a project away from the user while a CLI this app started is running in it, and they
now answer the same question the same way.

**Deleting its history refuses (#574)** because it removes transcripts from the backends' own stores
while a process of ours appends to them. Nothing comes back afterwards.

**Removing it from the list refuses too (#578).** This was Option C in #566's discussion and stayed open
through #575, on the reading that a row which reappears is an annoyance and a file that does not is a
bug. The reading was right about the cost and wrong about what happens: since #575 only a session that
*started* after the tombstone brings the project back, so the one that is running never will. The
removal therefore takes the project the user is working in off the list and leaves it there, silently,
for as long as that terminal is open. That is not the cheap half of anything, and the symmetry matters
on its own — a delete that refuses beside a removal that does not is a pair of buttons the user has to
learn separately.

Neither offers to do it anyway. An "anyway" on one of them is how the two start to differ again.

What the user does instead is **hide** the project, and both refusals say so. Hiding writes a flag,
takes nothing off the list, touches no file and is reversible, so a running session is no reason to
refuse it — `hideProject` has no guard and must not grow one, or the refusals would point at a door
that is also shut.

**Live has one definition and both acts ask it**: `liveSessionsIn` counts the non-exited entries in
`ctx.activeSessions` for that path. Not "wrote recently" and not "has rows in the cache" — a transcript
on disk says a session existed; only the map says one is alive with a process behind it. Asked
canonically through the same `samePathKey` `applyAutoHide` folds, so a terminal opened under the other
spelling of the directory — a junction, a `subst` drive, another case — still counts (#245, #563), and
about the path alone, never about which backend the session is. Each act phrases its own sentence,
because they offer different ways out; neither decides for itself what running means.

**A refused act changes nothing else, and that half lives in the renderer.** `projects-admin.js` runs
the delete, the removal and the per-backend config deletes as one sequence, and each step used to fall
through to the next — the removal's comment said `// always`. A refusal that carries on reads as
"history kept, project gone" or "project kept, its Codex entry gone", neither of which the dialog
offered, and the removal clears the cached rows the delete reads to find the transcripts, so the user
cannot even ask again. Both steps stop the whole action now, and so does the on-the-list toggle, which
used to throw the answer away entirely.

## Cleaning up what is gone (#679)

"Missing" means `existsSync` said no. A deleted directory and an unplugged drive look the same, so the
cleanup treats the two kinds of row differently.

A worktree whose checkout is gone is almost always an agent's finished one. A tombstone does nothing for
it (see c3d67b07 in the manager's comment), so it leaves the list only when its transcripts and its config
entry are gone. That is what the cleanup deletes for it, followed by the prune, which also drops its
display name. No tombstone is written. After the whole act each repository involved is asked once to forget
its gone checkouts, through the VCS seam (`pruneWorktreesArgs`, `git worktree prune` for git), so
`git worktree list` stops reporting them as prunable. That prune is not scoped to the ticked entries: git
forgets every checkout of the repository whose directory is missing, an unticked one included. Accepted,
because a worktree lives inside its repository and the unplugged-drive case is a project's, not a checkout's.

A top-level project may only be offline, so it starts unticked and goes through the same steps as the
Remove dialog. Its tombstone is kept while any of its history was kept: the prune that follows a config
removal decides by the cached rows and by Claude's store alone, and `removeProject` has just purged those
rows, so a project whose Codex or Pi history was kept would read as gone and lose its tombstone. The cleanup
therefore asks whether history was kept before the removal, and skips that prune when it was. Since #684
the prune keeps a tombstone on its own, so that check is now a second guard rather than the only one, and
the Remove dialog, which runs the same steps in the same order, no longer loses the tombstone either.

A cleaned entry can still come back when something names it: kept history, a store folder that is not
empty (Claude removes a folder only once nothing is left in it), or a config entry. The summary says so
instead of promising the row is gone.

The routes in: "Clean up missing (n)" in the manager's header for everything, and Delete on a missing
worktree row, in the manager or in the sidebar, for one entry. Both open the same dialog and call
`cleanupMissing`. Each entry runs on its own. A refused entry (a running session, a delete that removed
nothing, a directory that has come back) is skipped with its reason, and the others still run.

**A row under a missing folder reads, and starts nothing (#902, owner's decision for every such row).** A session
row under a missing project or a missing worktree is dimmed and cannot resume, fork, archive or take any other
action, because its directory is gone. A click on the row, or Enter and Space on it, opens its transcript
read-only (a subagent's in the subagent viewer, without its "Resume in terminal anyway" button), and its
transcript, timeline and copy-id buttons work; the lineage toggle still folds, so the older sessions of a chain are
reachable. The row is not dragged onto a pane, whose Launch would resume it. `sessionUnderMissingFolder` in
`src/renderer/shell/sidebar-events.js` is the one answer, and `dispatchSidebarActivation` the one branch.

**A cached row whose transcript is already gone is dropped before the delete.** Measured in the demo: a
store folder deleted by hand kept its rows through rescans, and the delete answered "nothing was removed"
for them. That stopped the entry (#580), so no act could ever clear the row.

**When a missing worktree row exists at all.** A transcript read after its checkout was deleted is folded
into the parent project (`resolveWorktreePath`), so it never gets a row of its own. The missing row is one
whose session was indexed while the checkout was still there, and whose file has not changed since.

## A gone checkout leaves the sidebar, and a worktree outside the layout is recognised (#757)

Agents create worktrees, work in them and delete them. Two things followed from that, measured on a real
install: the sidebar kept every gone checkout, and the "not on your list" notice filled with checkouts an
agent had put **beside** the project (`git worktree add ../feature-x`), which the layout pattern above cannot
see, plus the leftovers of test runs. Most of those folders no longer existed.

**A worktree whose checkout is missing is left out of the sidebar.** Derived on every build in
`buildProjectsFromCache`, nothing stored: the row is a worktree (`worktreeRootOf`), `missing`, its project
exists, no session in it runs (the #598 rule — a fold must not hide something running), and no row in it is a task
the app started (#900, spec 41: a removed task worktree stays as a missing block, so its caller can still reach it). Its transcripts,
config entry and display name stay; the project manager keeps the row, marked missing, with a tooltip saying
the sidebar leaves it out; "Clean up missing" removes it for good, and it comes back by itself when the
folder does. A project that is missing too keeps everything visible: an unplugged drive is the likelier
cause. No "N hidden" count in the fold — the manager is where a missing row is found (owner's decision).

**A worktree outside the layout is recognised by its `.git` file.** `git worktree add` leaves a FILE there,
`gitdir: <repo>/.git/worktrees/<name>`. `syncRegistry` hands every session path to
`src/projects/known-worktree.js` before discovery runs, which reads that file once per path per run
(`worktreeRepoAt` in `src/session/derive-project-path.js`; how git lays the pointer out is spelled in
`src/shared/worktree-path.js`, `repoOfGitdir`). A hit is stored in `worktree_repo` (migration, append-only):
the evidence goes with the folder, so a checkout deleted after its work was done would otherwise turn back
into a project of its own. The fact is stored, the project is not: it is the **nearest listed project whose
directory holds the repository** (owner's decision), recomputed when the list of projects changes.

**Only checkouts that come and go by themselves.** A path somebody acted on keeps the behaviour it had
(owner's decision): one on the list stays a project of its own however its `.git` reads (#147 — a long-lived
checkout listed on purpose keeps its own settings, visibility and hide), and one that was removed stays
removed rather than coming back nested. Nothing automatic lists one of these checkouts, because being listed
would make it a project for good: discovery never registers a path with a worktree fact (also not while its
project is removed — it is then offered in the notice, like a layout worktree in the same spot), and opening a
session in a recognised checkout does not list it (`ensureProjectAdded(…, { fromSession: true })` from the
spawn path). Only an explicit add does. A remembered path
whose folder still exists is read again once per run (a directory that stopped being a worktree is
forgotten); a gone one keeps its fact. "Clean up missing" forgets the fact with the history.

The detection runs before every payload build (`refreshKnownWorktrees`, injected into `projects-view.js`)
as well as in `syncRegistry`, because the first payload must already nest a new checkout: a group that
moved from the top level under a project in one morph made morphdom throw `insertBefore` (reproduced in the
demo). A worktree moving from one project to another nested position does not (also reproduced).

**One seam, every caller.** The remembered list is handed to the shared module (`setKnownWorktrees`), and
`parseWorktreePath`, `worktreeRootOf`, `worktreeLabelOf` and `settingsOwnerPath` answer for such a path as
for a layout path — so discovery does not register it, the notice suppresses it under a shown project, the
sidebar nests it, the manager groups it and its settings cascade to the project, without any of those callers
changing. The renderer's copy learns the same list from the payload: each group carries `knownWorktreeParent`,
and `loadProjects` hands it over before anything renders. Where git has to run (`delete-worktree`, the
cleanup's prune) the answer is `worktreeRepoOf`, the repository the `.git` file named — which need not be the
project the row is listed under.

**The notice offers no folder that does not exist.** `unlistedProjects` skips a missing row that was never on
the list (a removed project keeps the offer it had): adding it would
register a missing project. That covers what was never recognised as a worktree — a checkout deleted before
this shipped, a test run's folder. The cost, stated: a never-listed project on a drive that is not connected
is not offered while the drive is away, and is offered again once it is back.

## Manual sort: the drop holds, and only the dragged project moves (#772, #773)

`projectSortMode: manual` is a sort mode, not the registration mode of the same name above. These decisions
make a drop stay where it was put:

**Only favorites stay pinned.** `activity` and `alpha` move missing and empty projects to the end; manual mode
used to as well, so a drop across that line was saved and then undone by the next render. In manual mode the
user placed every project, so `sortProjects` keeps only the favorites block, and only while
`favoritesOwnList` is off. The drag offers no position across the favorites divider for the same reason.

**A drop moves one entry of the full saved order.** The order used to be rebuilt from the rendered groups, so a
project a filter, a search or the hidden list kept off screen fell out of it and came back at the end.
`moveInProjectOrder` takes the saved order, appends the projects it does not hold yet in render order, and moves
only the dragged project next to the neighbour it was dropped beside. Entries no list knows are kept, never
pruned; the order grows by one short path per project ever seen.

**Where it lands is decided by height alone.** `pickProjectDropTarget` measures the project HEADERS, not the
groups: the pointer goes before the first header whose middle is below it, or after the last group. A gap
between groups and the space above the first or below the last all resolve to a position, and an expanded
project no longer has to be passed halfway down its session list. The list scrolls while the pointer is held
near its top or bottom edge, and the target is re-measured after each step. A release sideways outside the
list or well past its ends, or a `pointercancel`, drops nothing. Guarded by `test/project-sort.test.js` and
`test/sidebar-project-drop-vm.test.js`.

### The Activity order holds while the list is in use (#867)

A session writing in another project moves that project up, and the row under the pointer slid away before the
click landed. While the pointer is over the project list, a popover opened from one of its rows is showing (the
new-session popover, marked `data-project-list` by `showNewSessionPopover`; a bare `.popover` anywhere else does
not count, the composer keeps a hidden one), or keyboard focus (`:focus-visible`) is in the list, `renderProjects`
draws the order already on screen instead of the sorted one. The render is **not** skipped, so status, counts and
new sessions keep updating. `holdProjectOrder` (`src/renderer/lib/project-sort.js`) keeps a drawn project in its
place, appends one the screen lacks at the end (the only spot that moves no row), drops a vanished one, and keeps
the favorites block together. `applyProjectOrderHold` (`src/renderer/shell/sidebar-sort.js`) decides; when the held
order differs it schedules one plain `refreshSidebar()` after `PROJECT_ORDER_RELEASE_MS` (300 ms), restarted by
`mouseleave` and re-armed only while a release is pending and the list is still in use. A hidden window
(`document.hidden`, `body.window-hidden`) re-arms nothing; `visibilitychange` resumes a pending release.
Only the Activity sort holds, and an explicit `resort` (Refresh, a sort or filter change) never does.

**Actions inside the list hold too.** A session pin and a project favorite toggle pass
`refreshSidebar({ resort: true, keepProjectOrder: true })`: the items re-sort as before, the project order
keeps holding. A favorite toggle still moves that one project across the favorites divider, because the
favorites block stays one block; inside its new block the project keeps its previously drawn rank, and the
Activity position follows at release. A group is matched to its drawn place through `findProjectGroup`, so a
spelling change of its path does not drop it to the end. Guarded by `test/sidebar-order-hold-vm.test.js`
(including the `renderProjects` wiring).

### Re-ordered projects glide into place (#868)

When an Activity render changes the relative order of the project groups, `finalizeSidebar` measures every group
before morphdom (`beginProjectGlide`, `src/renderer/shell/sidebar-sort.js`), and after it plays a ~180 ms
`translateY` from the old place to the new one (FLIP; morphdom keeps the elements, keyed by id). The decision is
`shouldGlideProjects` in `src/renderer/lib/project-sort.js`: Activity sort only, order actually changed (an added
or removed project alone is not a re-order), not under `prefers-reduced-motion`, not in a hidden window. Each
animation ends by itself, so nothing keeps running (`.claude/rules/renderer-sidebar.md`, "Motion is paid for BY THE
FRAME"). The release of a held order (#867) is an ordinary render, so it glides too. Guarded by
`test/sidebar-project-glide-vm.test.js`.

### Re-order a manual list once (#866)

With the sort set to Manual, the View menu has a **Sort once by…** group: Last activity, Name A-Z, Name Z-A, Date
added. It is a one-off, not a mode: the choice REPLACES the dragged `projectOrder` and the user keeps dragging from
there. `reorderOnce` (`src/renderer/lib/project-sort.js`) answers the full order; `window._reorderProjectsOnce`
(`src/renderer/shell/sidebar-sort.js`) writes it through `_persistProjectOrder`, the same writer a drag uses, and
renders with `resort: true`. A toast with **Undo** (15 s) puts the previous order back; it goes away as soon as
anything else writes the order (the next drag, another one-off sort), because Undo would otherwise discard that. The group is absent under
Activity and A-Z, where the order is computed and there is nothing of the user's to replace.

- **Last activity** is `recencyOf`, the value the Activity sort uses; a project with none goes last.
- **Names** compare the label the sidebar shows (a custom display name, else the last two path segments), with the
  same compare the Alpha sort uses (`compareLabels`), so A-Z once equals what Alpha shows.
- **Date added** is `addedAt`, the project's `registeredAt` from `project_meta`, stamped on every project by
  `src/index/projects-view.js`. A project with none (a seeded one, `registeredAt` NULL) **falls back to its oldest
  session** (`created`, else `modified`, over the sessions the sidebar holds); with neither it goes last. The menu
  entry's tooltip says so. `registeredAt` is the LAST registration: adding a project again, rediscovery and a
  remap reset it. A worktree is never registered, so it always uses the fallback.
- Favorites keep their Manual semantics: the favorites block is pinned by `sortProjects` at render unless
  `favoritesOwnList`, so the written order needs no block handling of its own.
- Entries of the saved order that no listed project names (a hidden project, say) are not dropped, but they lose
  their relative slots: they are appended after the sorted ones, in their old order.

Guarded by `test/project-reorder-once.test.js`.

## Known gaps

- A removed project's sessions are out of **search** until it is registered again. Intended — it was
  removed from Switchboard — but it is a behaviour change worth knowing.
- **Three worktree consequences, each stated where it was decided and collected here so they are not
  rediscovered one at a time.** A worktree the user hid, whose project is later removed, is on no
  discovery surface at all — the project manager's row is the only thing that still names it (#599).
  The manager no longer offers "Remove" on a worktree row — three of its four effects there were wrong,
  and the one that worked (deleting the transcripts per backend) went with it, which was #602. A worktree
  whose checkout is gone has that route back through the cleanup (#679); one whose checkout is still there
  does not, and its way out is the sidebar's "Delete worktree from disk". And the settings import writes a
  worktree's `hidden` flag at the raw path, so restoring a project can hide or un-hide its worktrees.
- The sweep's "no session anywhere" check sees a backend store only once that backend has been scanned in
  the current run. It errs on the safe side: an unscanned store means the tombstone is **kept**.
- ~~Whether removing a project should be refused while a CLI this app started is running in it~~ —
  **decided (#578): it is refused**, the way deleting its history already was (#574). Both acts and the
  one definition of "live" they share are described above, under *A live session refuses BOTH acts*. What
  is left is not a gap but a consequence worth stating: the refusal does not stop the session either, and
  nothing here does. Ending a session is the user's act, in the terminal that owns it; a project action
  that killed a process to get its way would be a much larger promise than any of these buttons make.
- **A backend with no start time cannot be brought back by discovery at all** — the deliberate half of
  #575's start-time rule, and the honest name for what agy's users will see. The way back is an explicit act. If a
  future agy release stamps its store, that is the change to make; a recency fallback is not.

  **The file's own creation time was the other candidate, and it was measured and declined (#576).** Over
  1 070 transcripts in a real Claude store, `readSessionStartedAt` found a start in 1 068 — it fails on
  **0.19 %**. Both failures were classified by reading the whole file: one a 250-byte header-only
  transcript with no timestamp anywhere, which is a session about to exist and for which `birthtime` would
  answer "now" — precisely the wrong-clock bring-back the tombstone exists to prevent; the other a 3.37 MB
  transcript whose first timestamped entry sits at byte 81 939, where the start IS stated and the 64 KB
  head simply ends 18 KB short. Neither argues for a different clock. Trading a safe failure (a refusal
  the user undoes by adding the project back) for an unsafe one (a removal that silently never happens)
  does not pay at that rate.

  The second case leaves a smaller question behind, and it is a bounded-read one rather than a clock one:
  whether the head should grow, or read on until a timestamp is found with a cap. One file in 1 070, and
  it fails safe when it misses.
- The register keys on the path as written. What the lookups COMPARE is no longer a string (#563), and
  since #566 neither is what a WRITE addresses (the section above). The tombstone, the state
  lookups, the "does this project still have sessions on disk" check and the store-folder refresh all key
  on `app/path-containment.js`'s `pathKey` — the real path of the directory, with case ignored only where
  the filesystem ignores it. That closes the half of this gap that a user could not see coming: a project
  reached through a junction, a symlink or a `subst` drive used to answer "different directory" about its
  own store folders, so it grouped as two projects and a remap moved half of them. A register row is
  still FILED under the string the user added — that has not changed, and does not need to.

  Two decisions inside that change are worth keeping, because both look like details and are not:

  - **Grouping needs the canonical form itself, not a predicate.** `samePath` answers about two paths;
    a sidebar bucket needs a key. So `path-containment.js` answers both, and there is no second canonical
    form beside it — two copies of it is how #245 started.
  - **That key is memoised and the containment GUARDS are not.** Asking the filesystem costs ~92 µs
    against ~0.7 µs for the string compare it replaced; one sidebar rebuild over 2 000 session rows in 200
    real directories measures 16 ms as it stands and 311 ms with the memo taken out, and a rebuild that
    begins with nothing remembered costs ~28 ms — the number a 15-second scan pays. The guards keep asking
    the disk every time, because a remembered answer about where the app may WRITE is a weaker guard,
    while a remembered answer about which bucket a row belongs in costs a regrouping.

  And one thing the change deliberately took AWAY, which is easy to read as a regression and is not.
  The old key rewrote every `\` into `/` on **every** platform, so the two separators folded even on
  Linux and macOS. The real path folds them only where the host's own `path` module does — Windows.
  That is the correct answer rather than a narrower one: on POSIX a backslash is an ordinary character
  in a filename, so `/x/a\b` is one directory named `a\b` and folding it into `/x/a/b` merged two
  genuinely different paths. What it costs is a store written on Windows and then read on a POSIX
  install, where the backslash spellings no longer group with the forward-slash ones — a case the old
  behaviour got right by accident while getting native POSIX paths wrong on purpose. It is also why the
  `\`-vs-`/` fixture in `test/projects-view-path-spelling.test.js` is Windows-only now, and why the
  POSIX half of that fixture uses a trailing separator, which folds everywhere.
