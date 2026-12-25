# 47 — Session changes (the sidebar's Changes group)

Issue #870. Status: **built** (owner decisions of 2026-11-12, 2026-11-13 and 2026-11-16 are recorded below; "As built"
says what the code does and "Known gaps" what it does not). The working plan was local and is not part of the repository;
this file is the lasting record. The decisions of 2026-11-13 (D1–D5, section "Timeline, range and views") override E1's
`/clear` rule and widen Clear; the places they change are corrected in place.

## What it does

A compact **Changes** group in a session's sidebar (spec 43) that answers one question: *what did THIS session do
since I last looked?* It shows the files the session edited with how often, the commits it made with their messages,
whether it pushed, and totals in the collapsed header. **Details** opens the commits, the files and their diffs. **Clear**
means "I have reviewed this": the review point moves to now and the Clear stays on the timeline as an entry.
Nothing is ever dropped: the start, every Clear, every `/clear` typed in the CLI and every push are entries of one
timeline, a range picks which part to show, and a view toggle shows it as one list (**All**) or split at each push
(**Split**). See "Timeline, range and views".

It is review only. It never blocks, gates or undoes anything, and it never writes to the repository. Putting files back to before a
prompt is an action of the conversation view, carried out by the CLI (#924, spec 55); it did not change this rule.

## Decided by the owner (2026-11-12, issue comment)

- **O1 = B, the transcript decides attribution, git supplies the content.** Which files this session edited and how
  often, which commits it made and which pushes it ran come from its own transcript (commit SHAs from the `git commit`
  tool output, the push from the `git push` output). `git diff --numstat <baseline>`, `git log <baseline>..HEAD` and, on
  Details only, the full diff supply the content. It stays correct when several sessions share one working tree, because
  a file or a commit is listed only when this session's transcript says it did it.
- **O2 = C2, Clear moves the baseline AND keeps a review log** (time, from/to SHA, transcript offset). Earlier reviews
  can be reopened.
- **O3, the transcript is read inside the existing incremental scan** (session cache / index worker), one aggregated row
  per session and file. This changes what the parsers store, so `PARSER_SCHEMA_VERSION` is bumped in every affected
  parser in the same step and one full rescan follows (`.claude/rules/db.md`). Not a separate on-demand worker.
- **Git side only while the group is open and shown**, triggered by the poller's `vcs-status-changed` pushes (as the
  Repository group does, spec 43 #858). No timer of its own. A closed group makes no git call.
- **The logic lives in `src/app/`**, not in the renderer, so MCP tools and rules can use it later.

The other decisions are written where they apply and collected here by name:

- **E1 to E10** (2026-11-12): every recommendation under "The E points" was taken. E1's `/clear` child baseline was replaced
  by D1.
- **D1 to D5** (2026-11-13): one timeline per lineage, Split at push only, the range picker, per-block counts from push
  snapshots, Clear hides nothing. Built in v1, not as follow-up steps (2026-11-16). Section "Timeline, range and views".
- **V1 to V4** (2026-11-16, with the approved mockup): the closed header figure always counts "Since last review"; the
  review log is the Clear entries on the strip (no separate list); "Today" snaps; range and view are kept per session.
- **Planner and main-session decisions** that follow from those: commits and pushes are small capped event rows beside the
  per-file aggregate (a planner decision, reported to the owner); one `PARSER_SCHEMA_VERSION` bump after
  the storage and every extractor, then a second one when the push SHA came from the push output; D6 and G3 in
  "Timeline, range and views".
- **Hermes and agy** declare `reportsChanges: false`. T1 found no Hermes signal. agy has a readable but schema-less one, and
  the owner decided on 2026-11-17 not to build an extractor for it (see section 2).

## Design (approved by the owner on 2026-11-12, with the open points below decided)

### Data flow

```
transcript --(parser, inside the incremental scan)--> row.changes --(index-writes)--> session_change_* tables
                                                                                            |
sidebar group opens / vcs-status-changed / scan notice --> src/app/session-changes.js --> git (read only)
                                                                                            |
                                                              neutral view model --> renderer group, Details window
```

### 1. Attribution: a neutral accumulator, a per-backend extractor (reflex 5)

No backend id and no transcript format leaves its folder. The pieces:

- **src/backends/change-events.js** (shared, requires nothing): the accumulator the parsers feed. `noteEdit(path, pos, at)`,
  `noteCommit({ sha, subject, pos, at })`, `notePush({ ok, pos, at, summary })`, and `toRow()`, which returns the neutral
  `row.changes` shape below with its caps applied. It also keeps the **pending-call map** (tool call id to the intended
  event), bounded, so a call counts only when its result arrives and is not an error (a failed `Edit` is not an edit).
- **src/backends/git-command-events.js** (shared, like `flow-command-patterns.js`): git's own command line and output
  language, which no CLI owns. It finds `git commit` and `git push` inside a command string (reusing `splitSegments`
  from `flow-patterns.js`, so `a && git commit -m "x" && git push` and `git -C <dir> commit` work and quoted text is data),
  reads the new commit's SHA and subject from the commit's output (`[branch abc1234] subject`), and the push outcome from
  the push output (a ref update line, `Everything up-to-date`, `! [rejected]`, `error:`). A commit whose output carries no
  SHA (a hook failed, nothing to commit) is not a commit. Push results are read from git's English output; a localized
  git yields no push event, which is an under-report, not a wrong claim. The commit line is read by its shape, so a
  localized `(root-commit)` label still parses. `git push --porcelain` and `git commit -q` print nothing it reads. An
  output over 64 KB is read as its head and its tail half.
- **`<backend>/change-events.js`** (per backend, in its folder): how THAT backend finds a file edit (its tool names and
  fields), a shell command and the result that belongs to it. The parser calls it per transcript entry. It hands the shell
  command and its output to `git-command-events.js` and the edit paths to the accumulator.
- **Descriptor declaration `reportsChanges`** (`true` or `false` with a comment naming why), a capability row
  `sessionChanges` in `src/backends/capabilities.js` (`yes` / `limited` / `no`, a `limited` answer says which half is
  missing), pinned in `test/backend-parity.test.js`. A template and a driver forward their base's / owner's answer
  (`profileToDescriptor`; `test/template-descriptor-shape.test.js`). The core never calls a hook per entry: it reads
  `row.changes`, which a backend either fills or leaves absent.

`position` is the one ordering key. For the file backends it is the transcript **byte offset** of the line that carried
the event (the owner's "transcript offset"); a store backend uses its own monotone message id. The review log, the
baseline and the "since" filter all compare positions and nothing else.

### 2. Which backends can answer

Decided by T1, **verified against real transcripts and stores** (measured 2026-11-16; the shapes, the output grammar and the
fixtures are in `docs/backend-formats.md`, "File edits, commits and pushes", and `test/fixtures/change-events/`). A
signal that cannot be verified is an honest `no` (the descriptor rule in `.claude/rules/backends.md`), never a guess.

| Backend | Edits | Commits / pushes | Position | Decision |
|---|---|---|---|---|
| Claude (and claude-native, which reads Claude's rows) | `Edit`, `Write` (`file_path`) counted unless the result has `is_error: true`; `MultiEdit` and `NotebookEdit` are not in any local transcript (names from the CLI, synthetic fixtures) | `Bash` and `PowerShell` call + its result; a commit is read from its `[branch sha] subject` line, not from `is_error` | byte offset of the result line | **yes** |
| Codex | the apply-patch text inside an `exec` script names its files; a failed patch answers `Script failed` (a script that catches it itself still reports success), and a shell write is not attributable | `tools.exec_command` inside the same script; its output is tied to the command only when the script holds one command; no commit or push exists in the local rollouts (synthetic fixtures) | byte offset of the output line | **limited**: edits by patch text only (over-count risk), commits and pushes from one-command scripts only |
| Pi (and pi-native) | `edit` and `write` (`path`), result `isError` | `bash` tool, `arguments.command` + result text | byte offset of the result line | **limited**: a delegated agent (the `subagent` tool) runs its child with `--no-session`, so what it changes is not seen; the parent's own edits, commits and pushes are read from every branch |
| Hermes | no edit or shell call exists in the local store (only `read_file` and `search_files`), so no shape is verified | same | `messages.id` | **no** |
| agy | `replace_file_content`, `write_to_file` (`TargetFile`); call, status and result are in one `steps` row; `status` 7 is a failed edit | `run_command` (`CommandLine`) with `The command exited with code N.` and the output lines in the same row | `steps.idx` | **limited**: readable only by scraping strings out of a protobuf blob; no failed commit or rejected push seen |

The first pass of this table said agy was `no` (no verified signal). T1 found one: agy's tool steps carry the tool name, the
JSON arguments and the command result as readable strings, so the signal is `limited`, not `no`. **Decided by the owner
(2026-11-17): agy keeps `reportsChanges: false`.** The strings are scraped out of a protobuf blob with no schema, so an agy
update can change what they hold without notice, and the extractor would then report less without saying so. That is the
silent under-report R2 exists to avoid. Revisit it if agy publishes a schema or its users ask for the group.

A subagent of a Claude session writes its own file (`isSidechain: true`, an `agentId` on every line) and its edits never
appear in the parent's, so they are told apart by file and cannot be counted twice (E4). Pi's transcript is a tree; a file
edit on a branch the user left still happened on disk, so the extractor does not follow the active branch.

A session of a backend that does not report (Hermes) shows the group with one sentence ("This CLI does not report which files it
changed.") and no figure. The group is not hidden, so the user is not left wondering where it went (hiding is the user's
choice, spec 43 #835).

### 3. What the scan stores

New tables, appended migrations (`src/db/migrations.js`, never inserted; `test/db-migrations.test.js` pins them), a store
src/db/changes-store.js and a pure src/db/changes-record.js (shape, caps, normalising; outside the store because no
test loads a module that opens the database):

| Table | Holds | Written by | Lifetime |
|---|---|---|---|
| `session_change_file` | one row per session and path: edit count, first / last position, last time | the scan | derived, replaced whole per session |
| `session_change_event` | the session's commits (SHA, subject, position, time) and pushes (outcome, position, time) | the scan | derived, replaced whole per session |
| `session_change_meta` | the session-level `truncated` flag | the scan | derived, replaced whole per session |
| `session_change_entry` | one row per timeline entry of a lineage (`start` = the baseline with SHA, repository root and how it was found; `clear` / `cli-clear` with from / to SHA, the position and the per-file counts at that time, capped JSON). Pushes are not stored here: they are the event rows | the app | user state |
| `session_meta.changesView` | the range and view picked for a session (V4) | the app | user state |

(As built in T3. The first design named a baseline and a review table; the timeline entry replaced both, V2.)

Rules:

- **Derived vs user state.** The derived tables are replaced in one transaction by `replaceSessionChanges` when a parsed
  row carries `changes`. **The write contract:** a full (non-incremental) parse of a reporting backend always emits
  `changes`, empty included; an incremental parse emits the cumulative aggregate whenever it moved;
  `replaceSessionChanges` is whole-session; absent `changes` = keep. That is why a folder wipe (backend-scoped, like the
  metrics) and the "source gone" delete drop the derived rows with the cache rows: the reparse writes them again. Entry
  and view rows are the user's and are **not** touched by a wipe or by the "source gone" delete; they go with a deliberate
  delete, per session (`deleteProjectSessions`, `removeProject`, the worktree delete; `test/scoped-folder-deletes.test.js`).
- **Caps** are named constants in `changes-record.js` (files per session, commit and push events per session, timeline
  entries per lineage, bytes of a snapshot's file list). A row over a cap says `truncated` and the group says so.
- **A re-key** (`/clear`, resume under a new id) moves nothing in the derived tables: each session id keeps its own
  rows. The timeline follows the lineage (`src/session/session-lineage.js`), so a `/clear` child continues its
  parent's timeline instead of starting a fresh one (D1). A fork is a new timeline of its own.
- **Push snapshots (D4).** Each push event row also stores the per-file edit counts at that position (capped JSON, the
  same shape as `session_change_entry.files`). A Split block's counts are the difference of two snapshots; no
  per-edit table.
- **Counts since the baseline** are a subtraction, not a second table: total edits of a file minus the edits it had when
  the last review was taken (`session_change_entry.files`). A file is "touched since" when its last position is greater
  than the baseline position. Determinism of the parser is what keeps this stable across a rescan; a parser bump that
  changes what counts as an edit is a known cause of a one-off skew (stated, not hidden).
- **Subagents** of a Claude session are separate rows (`parentSessionId`). See E4.

### 4. The git side, src/app/session-changes.js

One `src/app/` module (IPC registered in it, bound in `src/preload.js`, no handler in `src/main.js`, reflex 4). The
renderer sends a **session id**, never a path: main resolves cwd and backend from its own cache row. The core is
VCS-blind: every argv comes from a **provider hook** in `src/vcs/git.js` (`numstatArgs`, `logRangeArgs`, `revExistsArgs`,
`headArgs`, `revBeforeArgs`, `diffArgs` gaining a `rev`, `showCommitArgs`), pinned in `test/vcs-parity.test.js`. Every
call is async `execFile` with `provider.bin` (absolute, reflex 10), `--no-optional-locks` first, the repository as cwd,
a timeout and an output cap. Nothing runs through a shell.

What a refresh costs, per session whose group is open and shown:

1. `rev-parse --verify -q <baseline>^{commit}`: does the baseline still exist.
2. one `diff --numstat -z --no-renames <baseline>` (whole tree, then **filtered in JS to the session's files**, which is
   what keeps a shared tree correct and avoids a pathspec list that grows with the session).
3. one `log --format=... <baseline>..HEAD` with a cap; the rows whose SHA matches one the transcript recorded are the
   session's commits, the rest are counted as "other commits".
4. untracked files the session created (`Write`) are not in `git diff <baseline>`; the poller's status summary already
   lists them, so the group reads that, and the line count of a new file is read lazily in Details with the hardened reader
   of `readUntrackedDiff`.

Paths from a transcript are untrusted input: each is resolved against the session's checkout with
`src/app/path-containment.js` (real paths, reflex 13) before it is used; a path outside the checkout is listed as
"outside this checkout" without a diff and is never passed to git.

**Triggers.** The group listens to main's `session-changes-updated` for its session and reads again when main sees the
poller's status for the session's directory change branch, counts, files or ahead / behind (the first status of a
folder nobody polled before counts as a change, because the opening read had no untracked files), when the scan notice for
that session says its `changes` moved, and on the reload button. While a session is followed
(`session-changes-follow`), main follows its folder with the poller itself, so the poller polls it when the Repository
**or** the Changes group is open and shown and the renderer reports nothing extra. A closed or hidden group, a closed
sidebar and a destroyed tab end the subscription. One refresh in flight per session; a push during it marks it dirty and
runs one more.

**The collapsed header figure** ("3 files · 2 commits") needs no git: it is two small reads of the derived tables since the
baseline position (like Context's figure, spec 43 #840). It is refreshed on the same scan notice and shows no figure
rather than `0` when there is nothing.

### 5. Clear and the review log

Clear sets an entry and moves "Since last review"; it hides nothing (D5). With the range "Whole session" everything
stays visible after a Clear.

Clear writes one `session_change_entry` row of kind `clear`: the session and transcript position it was made at, the
current `HEAD` (`toSha`), the previous review point (`fromSha`) and the per-file counts at that position. That row IS the
review log entry (V2) and the new "Since last review" start. It runs no git write. It is one click, no confirmation
(nothing is lost: the entry stays), and a toast says what was cleared. Reopening a review is the range from the previous
entry to that Clear on the Details timeline; it is read-only and shows that range's commits (`from..to`), its files with
the counts they had, and the committed part of its diff. Uncommitted content of a past review is not reconstructible and the entry
says so.

### 6. Renderer

- **Group `changes`** added to `SESSION_SIDEBAR_GROUP_NAMES` (`src/renderer/lib/sidebar-groups.js`), so the order and
  hide mechanisms of spec 43 (#829, #835) apply unchanged. Default place and open state: E6.
- **Rows use the existing pattern** (`.ssb-row`, `.ssb-row-main`, `.ssb-row-meta`, `.ssb-subhead`, `.ssb-note`,
  `.ssb-sublist`; spec 43 "The row pattern (#822)"). A file row: path (folder name dimmed), edit count in the meta slot.
  A commit row: subject, short SHA in the meta slot, a pushed / not pushed mark. Click on a file or commit opens Details at
  that item; hover buttons follow `sidebarRowActions` (open the file, copy the path / SHA). A plain click does not insert into the
  prompt, unlike the other groups: a changed file is not something one pastes by reflex. That deviation is E5.
- **Buttons** "Details" and "Clear" reuse the existing small-button styling (no bare `<button>`, reflex 8).
- All text is escaped (a commit subject and a path are someone else's).
- Pure parts (`changesRowModel`, `changesHeadFigure`, `changesStateOf`) in `src/shared/` or the renderer's pure file, with
  tests in the style of `test/session-sidebar-rows.test.js`.

### 7. Details

A standalone window per session, like the changes window of spec 15 (focus-if-exists, destroy-on-close, destroyed with
the main window), with an external script because of `script-src 'self'`. Sections: **Commits** (subject, short SHA,
time, pushed mark, "rewritten" mark), **Files** (path, edit count, `+/-` lines, "new"), a **diff pane** (the colouring and
the `Open in window` bar of spec 15 / #287 are factored into one shared renderer file both windows load; large diffs open
in the existing CodeMirror diff window with `fileVersions` learning a `rev` mode: old = `<baseline>:<path>`, new = working
copy). There is no separate review list (V2): the timeline strip above the sections carries one tick per entry, the range
is highlighted, and two clicked ticks are "Pick entries". A Clear tick range is a past review, opened read-only. Every diff
line is escaped; the diff text is read only when a row is opened.

**List / Tree (#894).** The head carries the same List / Tree switch as the changes window (spec 15), drawn with
`src/renderer/lib/file-tree.js`. In Tree each section's files (the one list, or one split block) form their own tree,
and the commit rows stay above them as they are. Folded folders are held by the window alone and keyed by section and
folder path. A window opened at a file inside a folded folder unfolds that folder first, so the landing still finds its
row. The choice is the `changedFilesLayout` key in `localStorage`, shared with the changes window. The session sidebar's
Changes group (§6) keeps its flat list: it is a capped list in a narrow column, with no room for an indent.

## Timeline, range and views (owner decisions of 2026-11-13)

Mockup: docs/plans/870-session-changes/mockups/timeline.html (local). Recorded in #870.

- **D1. One timeline per lineage.** A session is a chain of entries: its start, every **Clear** in the app, every
  **`/clear`** typed in the CLI and every **push**. The `/clear` child (a new session id) continues the parent's
  timeline through the lineage; its work stays in the same list. Replaces E1's "a `/clear` child gets its own
  baseline".
- **D2. Split at push only.** The **Split** view cuts the range into blocks that each end at a push; the newest block
  ("Not pushed yet") is open on top, older ones fold to one line. Clear and `/clear` inside a block are shown as marks,
  they do not cut. A pushed block is an exact commit range (`<previous push>..<push>`), so its diff is exact; only the
  open block is against the working tree. **All** shows the whole range in one list, counts summed.
- **D3. Range picker.** "Since last review" (the default, today's behaviour), "Today", "Since last push", "Whole
  session", and "Pick entries…", which opens Details on the timeline strip to choose a from and a to entry. A range
  always snaps to entries, so no block is cut in the middle. The choice and the view are kept per session.
- **D4. Per-block counts from push snapshots.** Each push event stores the per-file edit counts at its position (see
  "What the scan stores"); a block's counts are the difference of two snapshots. No per-edit rows. Caps as for reviews.
- **D5. Clear hides nothing.** Clear only sets an entry and moves "Since last review". Any wider range still shows
  what was cleared.

- **D6. Positions compare only within one session id.** (Planner decision at T2, from the verifier's findings.) A
  `position` is a byte offset of one transcript (or one store's row id), so two sessions' positions say nothing about each
  other. A lineage is ordered by its entries, each entry belongs to exactly one session (a parent and its `/clear` child
  run one after the other). For a range, the boundary entry's own session is cut by position (the difference of two
  snapshots, D4); a session of the lineage wholly between the boundaries is included whole; one wholly outside is
  excluded (`rangeSessions` in `src/db/changes-record.js`). A **subagent** session is atomic: included whole when its last
  activity time falls inside the range, otherwise excluded. This is an approximation, stated: a subagent's edits are not in
  the parent's push snapshots, so they cannot be cut by position. D6 is applied where the model resolves a range
  (`rangeSessions` for the lineage, `subagentInRange` for the subagents, both used by `session-changes-model.js`), and
  positions of two sessions are never compared. A push snapshot that was cut by a cap carries
  `truncated`, and a file missing from such a snapshot is unknown in a difference (never its full total).
  A partial push (one ref refused, another moved) still ends a Split block (`moved`).
- **G3. A fork is a timeline of its own, starting at its first own position.** (Main session, from the T4 verify.) A
  Claude fork's file copies the parent's lines, so its derived row includes the parent's edits and commits. The fork's
  `start` entry is placed at its first own position with the counts there as its snapshot, so every range from it
  leaves the inherited part out. The parser does not mark that line, so the app takes the highest position the fork's
  row holds the FIRST time the fork is seen (its header figure or a refresh, with or without a repository) and stores the
  start then, once, from the database alone (`sha` empty, `how` = `fork-first-seen`); it never moves afterwards, and its
  SHA is filled later when a repository answers (or stays empty, as G7 allows). A fork first seen after it already
  worked therefore starts at first sight: its earlier own work is not counted (a known gap). Sidechain lines in a main
  file (old CLI versions) count in the main row; no child file doubles them.
- **Push tips.** The pushed SHA comes from the push output: git's ref line (`<old>..<new>`, forced `<old>...<new>`) of
  the first ref that moved is read, and `<new>` is stored as the push event's `sha` (resolved like any recorded SHA,
  accepted only when the full SHA starts with it; a full-length one is resolved too, only a SHA the app wrote from HEAD
  output, a start's baseline or a Clear's HEAD, is used as it is). A pushed block's range is then `<previous push>..<this push>`, its
  start the previous push's tip or the range's baseline. Refs after the first moved one (`+N more`) are ignored. Only a
  push with no such SHA (a new branch or a deleted ref prints no range) falls back to the tip rule: the newest recorded
  commit before the push. A push with neither has no range of its own (its block shows counts, no `+/-`).

Owner decisions of 2026-11-16 (approved with the v1 mockup):

- **V1. Closed header figure.** Always counts "Since last review", whatever range is picked inside. A closed group reads
  the database only, and "what is new since I looked" is the figure that drives the next action.
- **V2. The review log is the Clear entries.** Every Clear is an entry on the timeline and keeps the data O2 asked for
  (time, from/to SHA, transcript position). Reopening review N is the range from Clear N-1 to Clear N, read-only. There is
  no separate review list in Details. A Clear's range starts at the PREVIOUS entry's session id and position (D6: a
  position is comparable only inside one session); the stored `fromPosition` is informational only.
- **V3. "Today" snaps.** It starts at the first entry of today, or at the first edit of today when no entry falls on it
  (a derived tick, not stored).
- **V4. Range and view are kept per session** in app state, not as a setting. A new session starts with "Since last
  review" and "All".

The sidebar group carries the range select and the All / Split toggle above its rows (existing select and
`.ssb-issue-toggle` styling, reflex 8). Details carries the same two controls in its header and a timeline strip with
one tick per entry, the range highlighted.

## States the group must draw (each is a test case)

| State | Shown |
|---|---|
| Nothing since the last review | "Nothing since the last review." No Clear button (nothing to review). |
| Edits, no commit | files with counts; no commits subhead |
| Commits, none pushed | commits with "not pushed" |
| Commits pushed | commits with "pushed" and the time of the last push |
| Not under version control | transcript-derived files and counts, no diff, "No repository: diffs are not available." |
| Baseline gone (garbage-collected, history rewritten) | transcript-derived list stays; "The review point is no longer in this repository's history." and a **Set review point to now** action (same as Clear without a log entry for a missing SHA, E2) |
| A file diff whose baseline or end commit is gone (a row from an answer taken before the rewrite) | "A commit this diff needs is no longer in this repository's history: no diff." Only when the repository still answers (the other revision or HEAD); otherwise the generic failure below |
| Git unavailable / a read failed | the last good view stays with a note; the failure's text is generic (git's stderr carries paths) |
| Backend does not report | one sentence, no figure |
| Truncated | "Only the first N files are listed." |

## The E points (all decided)

Numbered `E`; each has options and a recommendation. **All decided by the owner on 2026-11-12: every recommendation
below is taken** (E1 (a) with the (b) fallback and a `/clear` child's own baseline, the latter replaced by D1 on
2026-11-13, E2 (a), E3 (a), E4 (a), E5, E6, E7
(b), E8 (b), E9 commit baseline with the footer note, E10 list as outside, no diff). Also accepted: commits and pushes
are small capped event rows beside the per-file aggregate, and the single `PARSER_SCHEMA_VERSION` bump comes after
storage and all extractors. The byte-offset cost (more than 10 % on a full Claude parse) is measured in the build and
brought back to the owner before the sequence-number fallback is used.

- **E1. Initial baseline for a session that has none** (every session existing before the rescan, and every new one).
  - (a) **The commit that was `HEAD` when the session started**: `rev-list -1 --first-parent --before=<session start> HEAD`.
    Deterministic, works for old sessions, needs nothing recorded live. Weak on a shared branch that moved a lot (the
    commit "at start" is a time guess), and a session resumed days later has an old start.
  - (b) **`HEAD` at the first time the app sees the session** (or first opens the group). Cheap and exact for new sessions,
    but an old session starts "clean" and hides everything it already did.
  - (c) **Lazy: the first time the group is opened**, as (b) but explicit ("since you first looked"), and until then no baseline.
  - **Recommend (a), falling back to (b) when the start time is missing or the repository has no commit before it.** Old
    sessions then show real history, and (a) is reproducible. Transcript-derived lists never depend on the SHA.
    ~~A `/clear` child starts its own baseline by the same rule (not its parent's).~~ **Replaced by D1 (2026-11-13):**
    a `/clear` child continues its parent's timeline; the `/clear` is an entry, and the child's baseline is the
    parent's current one. Rule (a)/(b) applies only to the first session of a lineage.
- **E2. When the baseline SHA is gone** (prune, history rewrite): the transcript-derived list stays; the diff and the log
  cannot be built. (a) say so and offer "Set review point to now"; (b) silently re-anchor to the merge-base with the
  upstream or to the current `HEAD`. **Recommend (a):** (b) hides that something was rewritten. The review log entry
  made by that action records `from = (missing)`.
- **E3. Amend / rebase after the baseline.** A commit the transcript recorded may no longer be in `baseline..HEAD`.
  (a) show it with its recorded subject and a "rewritten" mark (not in history); (b) try to match its replacement by
  subject / patch-id; (c) drop it. **Recommend (a):** it is honest and free; (b) is a heuristic that can attach the wrong
  commit. The session's own `git commit --amend` is a new commit event whose SHA replaces the old one in the list.
- **E4. Subagents.** A Claude subagent's edits are in its own row (`parentSessionId`). (a) the parent's group **includes**
  its subagents' edits, commits and pushes (read-time union), each file counted once with summed edits; (b) parent only.
  **Recommend (a):** the user reviews what the session's agent did, and a delegated edit is still this session's work.
  Cost: a join on `parentSessionId` at read time, nothing more in the scan.
- **E5. Row click.** Spec 43's row pattern says a click inserts into the prompt. For files and commits that is the wrong
  default. **Recommend:** click opens Details at the item, hover buttons "Open file" and "Copy path / SHA", Shift+click
  inserts the path / short SHA (so the pattern's text insert is still one gesture away).
- **E6. Place and default state.** **Recommend** right after Repository, closed by default (it reads git when open, E10 of
  spec 43), the header figure visible when closed. It is new to a user's saved order, so `orderSidebarGroups` puts it
  after the section that precedes it by default. Settings reference: the default order list.
- **E7. Manual edits outside any session.** A file nobody's transcript names is never listed (attribution is the point of
  O1). But a file the session edited and a person edited afterwards shows the combined diff. (a) say nothing;
  (b) in Details only, "N other files changed in this working tree and not by this session", from the poller's status
  summary, no diff. **Recommend (b),** one line, because a reviewer who sees a clean list and a dirty tree should know why.
- **E8. Two sessions edited the same file.** The diff cannot be split by session. (a) show it as is; (b) mark the row
  "also edited by N other sessions" from `session_change_file` rows of other sessions in the same repository root since the
  baseline (a DB read, no git; sessions whose project directory is at or inside the checkout root, decided on real
  paths through `pathKey`, capped per read by `MAX_OTHER_PROJECTS` and `MAX_OTHER_SESSIONS` in
  `src/app/session-changes.js`). **Recommend (b):** it states the limit instead of leaving the user to find it.
- **E9. Baseline is a commit, not a snapshot.** Clear sets the baseline to `HEAD`. Uncommitted edits made before Clear
  still differ from `HEAD`; they are not listed (transcript position) but appear inside the diff of a file the session
  edits again afterwards. The alternative is a working-tree snapshot (a tree object written with a temporary index), which
  is more exact and is a git write (objects only) and a second concept. **Recommend the commit baseline**, stated in the
  Details footer ("diffs are against <short SHA>, which may include earlier uncommitted work in a file edited again").
- **E10. Worktree sessions.** The session's cwd is a linked worktree; the object store and refs are shared, `HEAD` and the
  working tree are the worktree's. All git calls run in the session's checkout (`-C` is not repeated, `vcs.md` invariant 3),
  paths are relative to that checkout, a path in another checkout of the same repository is "outside this checkout".
  Not an open question as such; the owner is asked only whether a session that edits a file in the **main** checkout from a
  worktree session should list it (recommended: list it as outside, no diff).

## Constraints that are not open

- **Performance.** The parse cost is the byte-offset bookkeeping and a per-entry check on lines the parsers already
  decode. It was measured on a large real transcript before and after (`docs/specs/11-performance.md` method) against a
  budget of 10 percent on a full parse and nothing measurable on an incremental append. The budget held: a full Claude parse
  cost about two percent more, Codex and Pi no more, and an incremental read stayed inside the noise, so the fallback (a
  per-session event sequence number instead of a byte offset) was not needed. The write cost is bounded by the caps: an
  incremental read writes only when the aggregate moved; a full parse always replaces the session's rows.
- **No new IPC in `src/main.js`**, no backend id outside its folder, English only, no personal paths.
- **Privacy of the stored data.** Paths are stored as the transcript spelled them (they are already in the transcript and
  in `session_cache`); nothing from `session_change_*` leaves the machine except through the existing exports, which
  do not include it.

## As built

**Scan side.** `src/backends/change-events.js` is the accumulator and `src/backends/git-command-events.js` reads git's
commands and output; `claude/`, `codex/` and `pi/` each have a `change-events.js` that finds that CLI's edits and shell
calls. `claude-native` and `pi-native` resolve through their owner. The Claude, Codex and Pi parsers are bumped, and the
index write (`src/index/index-writes.js`) calls `replaceSessionChanges` when a row carries `changes`. A push event
stores the pushed SHA read from git's ref line, and a snapshot of the per-file counts at that position.

**Storage.** Migrations in `src/db/migrations.js`, the store `src/db/changes-store.js`, the pure shapes and caps
`src/db/changes-record.js`. Derived and user-state rows are separated as in section 3.

**Version control.** The git provider (`src/vcs/git.js`) has the argv hooks named in section 4 and `src/vcs/parse-git-changes.js`
reads their output. `fileVersions` in `src/app/vcs.js` has a `rev` mode, so a diff window can show the baseline side.

**Model and module.** `src/app/session-changes-model.js` is pure (ranges, All and Split, snapshot differences, the states
table, rewritten and pushed marks, truncation). `src/app/session-changes.js` gathers the lineage, the rows and the git
facts, keeps what it answered per session so a diff is asked by row id, and registers the IPC. A refresh makes at most
`SPAWN_BOUND` git calls; the constant is exported and `test/session-changes-git.test.js` holds it, so its value is not
written here.

**IPC channels** (bound in `src/preload.js`, handlers registered by the module, none in `src/main.js`):
`session-changes-summary` (the header figure, database only), `-state` (the group's view model), `-details`, `-diff`
(by row id), `-open` (a file row's contained path, for the editor), `-open-details`, `-open-diff-window`, `-versions`
(the two sides for the CodeMirror diff window), `-clear`, `-entries`, `-view-get` / `-view-set`, `-follow` / `-unfollow`.
Main sends `session-changes-updated` { sessionId } to the windows that follow a session. The renderer sends a session id
and a row id, never a path or a SHA.

**The group.** `src/renderer/lib/session-changes-rows.js` is the pure row model and markup; `src/renderer/session/session-sidebar.js`
builds the group, with the range select and the All / Split toggle above its rows, the *Details* and *Clear* buttons, and
the header figure. Following starts when the group is open and shown and ends when it is closed, hidden, the sidebar
closes or the tab is destroyed.

**Details.** One window per session (`src/renderer/session-changes.html` and `session-changes.js`, opened through
`vcs.js`), with Commits, Files and a diff pane, and the timeline strip. `src/renderer/diff-render.js` is the diff
colouring and the large-diff bar shared with the changes window. A large diff opens in the CodeMirror diff window by row id.
The range and view are the same ones the sidebar group uses: a change in one window is read again in the other.

**Review reopened.** A range from the previous entry to a Clear is a past review. It opens read-only: the commits of
`from..to`, the files with the counts stored at that Clear, and the committed part of the diff. Uncommitted content of that
time is not reconstructible, and the view says so. A review whose SHAs are gone says that instead.

## Known gaps

- A commit or push made **outside** the session (another terminal) is invisible by design (O1).
- A shell command that writes a file (a code generator, `sed -i`) is an edit git sees and the extractor does not. Only the
  edit tools and `Write`-like calls count, so shell-made writes are not attributed: an under-report, not a wrong claim.
- **Backends.** Hermes has no signal (no edit or shell call exists in its local store). agy declines (`reportsChanges:
  false`): a readable but schema-less protobuf string signal exists, and the owner decided not to read it (section 2). Codex counts edits by the patch text only and ties a command to its output only in a one-command script; a
  failed patch inside a script that catches it itself still reports success, and so over-counts. Pi does not see what a
  delegated agent (the `subagent` tool, run with `--no-session`) changes.
- **Two sessions on one file** cannot be split in the diff; the row says another session also edited it (E8), and the
  diff is the combined one.
- **A baseline is lost with its session.** A deliberate session delete drops the timeline entries, and a database restore
  does the same.
- **An earlier own period of an old fork** is not counted: a fork first seen after it already worked starts at first sight
  (G3).
- **A background tab keeps its follow.** A group in a tab that is not visible marks itself stale and does not read; it
  reads when shown again. It does not end its subscription.
- **An unrecorded Clear** (one whose SHA was not known when it was made) shows its stored counts and no diffs when reopened.
- **The Details header has no branch**, and the diff bar shows the line count, not "path · base → working tree".
- A transcript path on a network share is answered "outside this checkout" lexically, before any filesystem call; a
  mapped network drive letter is not detected that way (the same limit as `src/app/network-path.js` everywhere else).
- A session row that is dropped (a failed stat, a removal and bring-back) while the index worker's read memo is still
  alive, and that the watcher lane re-creates before a reconcile pass reaches it, comes back without its change rows. Since #951
  only for a moment: its report does not fit the search index either, so the file is read again in full right away, the change
  rows included (spec 54, "A report that does not fit").

## Files

Scan: `src/backends/change-events.js`, `src/backends/git-command-events.js`, `src/backends/claude/change-events.js`,
`src/backends/codex/change-events.js`, `src/backends/pi/change-events.js`, the three parsers and `src/backends/claude/session-reader.js`,
`src/backends/capabilities.js`, the descriptors' `reportsChanges`.
Storage: `src/db/changes-record.js`, `src/db/changes-store.js`, `src/db/migrations.js`, `src/index/index-writes.js`.
Version control: `src/vcs/git.js`, `src/vcs/parse-git-changes.js`, `src/app/vcs.js` (the Details window, follow list,
`fileVersions` `rev` mode).
App: `src/app/session-changes.js`, `src/app/session-changes-model.js`, `src/preload.js`.
Renderer: `src/renderer/session/session-sidebar.js`, `src/renderer/lib/session-changes-rows.js`,
`src/renderer/lib/sidebar-groups.js`, `src/renderer/lib/file-tree.js`, `src/renderer/session-changes.html`, `src/renderer/session-changes.js`,
`src/renderer/diff-render.js`, `src/renderer/style.css`.
Tests, by name: `test/change-events.test.js`, `test/git-command-events.test.js`, `test/changes-record.test.js`,
`test/claude-change-events.test.js`, `test/codex-change-events.test.js`, `test/pi-change-events.test.js`,
`test/vcs-session-changes-args.test.js`, `test/session-changes-model.test.js`, `test/session-changes-git.test.js`,
`test/session-changes-ipc.test.js`, `test/session-changes-follow.test.js`, `test/session-changes-rows.test.js`,
`test/session-changes-window.test.js`, `test/session-changes-details-page.test.js`, and the parity and migration pins
(`test/backend-parity.test.js`, `test/db-migrations.test.js`). Fixtures: `test/fixtures/change-events/`.
