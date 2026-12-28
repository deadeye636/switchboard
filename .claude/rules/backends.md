---
paths:
  - "src/backends/**"
  - "src/session/**"
---

# Backends

The app runs **several coding CLIs** (Claude, Codex, Hermes, Pi, agy — all five ready), not just Claude,
and drives three of them over a pipe as well (`claude-native`, `codex-native`, `pi-native` — eight descriptor folders in all).
One folder per backend — `index.js` (registry) + `claude/` (a **thin adapter**, and the one backend whose
readers the core still imports directly instead of going through the descriptor) + a folder per Axis-B
binary + the shared modules beside them (`file-store.js`, `resource-expand.js`, `capabilities.js`,
`cli-probe.js`, … — list the directory rather than trusting an enumeration here).

**Read first:** `docs/specs/09-multi-llm.md` (the contract + why each decision is what it is) and
`docs/backend-formats.md` (what each backend actually writes — taken from real installs, because the
published docs were wrong in three places).

## THE DESIGN RULE: the core is neutral, the backend declares what it can do

A capability that varies per backend (lineage/provenance, cost, usage, fork, compaction, live-id
adoption, …) is NOT a `switch (backendId)` in the core and NOT a Claude implementation with the
others bolted on. It is a **descriptor hook** each backend implements to declare *whether* it
supports the thing and *how* it reads it from its own format; the core calls the hook and treats a
missing/`null` answer as "this backend doesn't do that."

Build the neutral seam FIRST, then fill it in per backend — **never ship the Claude path and call
the rest a follow-up**, because that is exactly how a feature ends up hard-wired and an "island"
(#193 shipped Claude+Hermes only and had to be redone). If you cannot verify a backend's signal
against its real format, the hook returns `null` for it *on purpose* and that is documented — an
honest gap, not a fake read. `test/backend-parity.test.js` is where you assert every backend answers
the hook (even if to decline).

Everything derives from the descriptor: spawn routing, scanning, the watcher, the launch menu, the
generated settings page and Configure dialog, the sidebar badge, search, stats, resume — plus session
**lineage** (`resolveLineage`, #193/#223), the **transcript path** for a row (`transcriptPathFor`,
#211), per-project **config/meta** (`projectMeta`, #211 — Claude's `~/.claude.json`), where a backend
keeps its **plans + memory/instruction files** (`plansDir(scope)` / `memorySources(scope)`, #227 —
both scoped since #450, because a project can point its CLI at a plans directory of its own), how one
of its plan files is **referred to** in its sessions and what it would take to **point it at a project's
plans directory** (`planRef` / `planDirSetup`, #449/#450), where it keeps **handoff packets inside a
project** (`handoffDirs({ projectPath })`, #468 — Claude's handoff skills write into `.claude/handoffs`,
and a core that spelled that would have learned one backend's layout), whether it has
**subagents** (`supportsSubagents`, #230 — Claude implements the whole seam; agy implements it without the
live drive since #739: its parser keys a subagent conversation under its root, `listSubagents` answers
`null`, and the row id is its own `agy-sub:<root>:<conversation>`, never Claude's `sub:` space; Hermes writes delegated child
sessions its descriptor could describe and deliberately does not, because a child belongs to its parent's
turn and the seam's fourth part — the DRIVE — exists only for Claude's store, #553), where its CLI
**publishes what changed**
(`changelogSource`, #528 — `npm run backends:changelog-check` asks every backend rather than holding a
list of pages, and a CLI without a public changelog declares `null`), what a session **opened with** when that is
still all it has said (`openedWithCommand`, #229 — a `/clear` re-keys onto a session whose transcript is
one line of the CLI's own command markup, and the row it replaces would be titled after the command that
ended its predecessor; the renderer names such a row after the session it continues and holds no grammar
of its own), which **context window** a stored row's last turn ran against (`contextWindow`, #620 — Codex
reports it, Pi reads its own catalog, Claude resolves `[1m]` from a `/model` spec, the stored launch model,
`ANTHROPIC_MODEL` and its settings files against a MEASURED table, where the larger window among the specs
naming a model wins and rank decides only whether a family alias counts (#621); since #931 what the CLI reported at the end of a turn
(`readContextReport`, kept by `src/app/context-report.js`, handed back as `row.reportedWindow`) comes before that inference; the core must ask with the user's
per-backend variables and stored launch options, or a 1M session reads as 200k and raises a false handoff
badge; Hermes and agy decline and therefore show no health badge — Spec 28), whether it still **owes a turn** it has
not announced (`readTurnQueue`, #495 — a `Stop` that arrives with a prompt still queued is a `Stop`
the core must not believe; Claude reads it out of its own transcript, Pi is told by its binding extension
and remembers it (#530), and a backend that cannot tell answers `null`, which is **not** the same as
"nothing is queued"), which of its resources ANOTHER backend may take over and which it takes itself
(`sharedResources` — the `source` rows that may leave it plus a `commandDialect` and an `agentDialect` as
DATA, because the target reads those files in its own process — against `acceptsSharedResources` +
`trustsProjectResources` + the optional per-launch `declinesSharedResource`, #632/#639; its MCP servers are
not listing rows but config entries, so a source that offers them implements `listSharedMcpServers` in its
own folder and answers neutral rows, #633; an agent's TOOLS
meet in the neutral words of `src/backends/tool-vocabulary.js`, the source mapping its names onto them and
the target declaring its own, so neither folder spells the other's tools; `src/app/resource-sources.js` is the one resolver, asked by the spawn and by the settings preview,
spec 31), what of its files reaches a session's context, when and up to which size (`contextFiles`, async or null, #964, spec 57 — the load
rules and every limit stay in the backend's folder, the core only adds up), and its CLI home variable (`cliHomeEnv`, #241).

## Hermes reads a store that soft-deletes (#864)

Hermes 0.23 (schema 33) keeps rewound rows (`active = 0`), archives compacted ones (`active = 0, compacted = 1`) and
types scaffolding by `display_kind`. `src/backends/hermes/reader.js` (`rowFilters`) filters on whichever of those
columns the store has, found by `PRAGMA table_info`, never by a version number. **Two filters, deliberately**: content
reads (first prompt, user count, `readMessages` for the viewer) drop soft-deleted and scaffolding rows, and the turns (`turns`: the
digest and `searchTurns`, #951) keep compaction-archived rows (`active = 0, compacted = 1`, real history, as in Hermes' own search),
each message once: a compaction inserts the archived head again as live rows;
busy/idle and the last-activity stamp drop soft-deleted rows and the `model_switch` / `personality_switch` markers
(no turn follows them), keeping the other kinds because a hidden prompt, a notification, a result card or an
`auto_continue` starts a turn; a `failed_turn` notice has no `finish_reason` and `lastMessage` reports it as a finished
turn. The first prompt has its own query (the turns include archived history). A new Hermes query over `messages` goes through `rowFilters`; `ended_at` is written by 0.23 but
stays null on a session left open and is NOT cleared by `-r`, so it reads as "nothing happened since" and never as
live. `docs/backend-formats.md` has the columns and the measured facts.

**Live sessions on 0.23 (#864 part 2).** Ingest and pairing name the terminal surfaces by `created_source IN
('cli', 'tui')` when the column exists — never by `source`, which flips to `local` after the first turn — and leave out
empty launch stubs (no messages, no admission) and delegated children. Pairing offers only open, parentless rows
and compares directories through `pathKey`. Busy/idle is the turn ledger (`session_admissions`, the lease as
corroboration; any queued or started row is an active turn, minus what a later STARTED turn's end supersedes) when the
table exists and the message-row inference otherwise.
`followLiveSession` re-keys a tab onto the child of a branch (`fork`) or a compression continuation (`adopted`; the
compression step copies Hermes' own `_CHAIN_STEP_SQL`); the old row stays listed. A CLI `/new` (#869) is followed
(`clear`) only through the tab's own per-terminal breadcrumb: the spawn gets the terminal's tag in `buildLaunch`
(`terminalTag`), Hermes' `buildLaunch` sets `TERM_SESSION_ID` from it (`hermes/terminal-identity.js`, Windows only — a tty names the
breadcrumb elsewhere), and `followLiveSession(ref, { sinceMs, terminalTag })` reads that file and follows only where the
store agrees. Never by time or directory: the new row names neither. A `/branch` made
before the first pairing tick pairs the tab with the child (its parent was born in the tab's window). The daemon every
client of a home shares is protected by the `sharedDescendants` declaration: in argv mode (where `pty.pid` is the CLI's
launcher) the quit's escalation ends that process, not its tree; through a shell the tree kill stays. Reasoning: spec 09 and the Hermes section of `docs/backend-formats.md`.

**Hermes 1.0 and later states its own state** through OSC 7501 (`programStatus: { app }`, #936, spec 05). From the first report on, that
is the session's busy, idle and waiting, and the ledger above is not asked; a 0.23 that reports nothing stays with it.

## A directory is listed; `expandResource` reads it (#440)

`listResources` names a customization directory as ONE row. What is inside it comes from
`expandResource({ path, source, scope })`, and the walk itself is shared —
`src/backends/resource-expand.js` holds three modes (`skillTree`, `flatFiles`, `dirs`) and each backend
declares which rule each of its directories follows, keyed by the `source` its listing entry carries.

**The rules may be a FUNCTION, not only a map** (#463). Plugin skills are one directory per installed
plugin, so the source carries the plugin's name and no static key can spell it; the backend resolves the
rule instead. That keeps a plugin layout inside the backend's own folder — the walk is still the shared
one. **Two backends do this now** — Claude (#463) and Codex (#536) — and the second one is the reminder
that the resolver has to keep answering the STATIC sources too: a resolver that forgot its map would leave
every ordinary directory unexpandable, and `reachable()` gates read, write and delete on that same answer
(`expandResource.knowsSource`), so nothing else would notice.

A listing entry may also carry `originLabel`, for a directory whose path does not say what a reader should
call it (a plugin is cached under the MARKETPLACE's name, not its own), and `fromPlugin: true`, for a directory a
plugin installed and keeps — the Skills page offers no Delete there, because the plugin's next update would bring
it back (#803 O5). Claude and Codex mark their plugin skill directories; a backend that marks nothing has none. **And a name that becomes a path
segment is checked before it is joined**: Codex builds its cache path out of an install key from
`config.toml`, and a key spelled `../../..@marketplace` put an arbitrary directory into the listing — which
IS the allow-list every other guard consults. A segment out of a config file is user input.

**Do not put the walk back into `listResources`.** hermes and pi used to enumerate inline, so every
settings-panel open paid for a recursive scan — hermes capped at 500, pi uncapped and unguarded, where
one unreadable subdirectory threw and took the whole listing with it.

**Containment is checked against `realpath`, not against how a path was spelled.** A skills directory is
where symlinks live; `path.relative` alone passes a link that points at a private key.
`app/backend-resources.js` re-derives the listing per call and refuses anything not under a listed
directory — that re-derivation is also what makes a changed store override fail closed.

The real-path half is `app/path-containment.js` since #474, so this file and the plan/handoff directories
give one answer rather than two that drift. What stays here is the CHEAP half and the one difference: the
lexical pre-check that catches `..` before the filesystem is touched, and the rule that a resource has to
EXIST to be handed over. The shared check answers about the nearest existing ancestor instead, because its
other callers name files that are not there yet — do not "simplify" that difference away.

**A path this app HANDS BACK is spelled in the namespace it was ASKED about (#544).** The listing is the
allow-list, and it is spelled the way the project was opened; a path derived from `realpathSync` is spelled
the way the disk holds it. On a project reached through a junction or a symlink those are two strings for
one file, and `createResource` used to validate against the real one and answer with it — so the renderer
opened what it had just created and was told the path is not a discovered resource. Validate against the
real path, write through it, and answer under the directory that was named. `expandResource` already works
this way: it joins onto the listed directory, which is why nothing else in the chain had this bug.

**And a compare that reaches a SCOPE is a containment question too (#545).** `claude/plugins.js` decides
whether a locally installed plugin belongs to the project in front of the user; that answer becomes the
listing entry's `scope`, and it went through a resolved-string compare that was blind to links and
lowercased unconditionally. It asks `app/path-containment.js` (`samePath`) now — the same import direction
`codex/plugins.js` already takes, and the same one CLAUDE.md rule 11 makes mandatory for `safe-write.js`.

**A project's IDENTITY is the same question, and three more compares were answering it by string (#563).**
`session/derive-project-path.js` (`normPath` / `samePath` / `isDescendant`), `projects/projects.js`
(`samePathKey`) and `backends/rewrite-cwd.js` (`samePath`) all go through `app/path-containment.js` now.
They are the same failure as #545 in the place it costs most: a project reached through a junction, a
symlink or a `subst` drive is spelled two ways, so it grouped as two projects, and `rewrite-cwd` skipped
exactly the transcript lines the remap was called to move — leaving the phantom project at the old path
that #171 built that file to prevent.

Two things about doing it, both of which the issue said to check rather than assume:

- **Grouping needs a KEY, not a predicate**, so `path-containment.js` answers that too: `pathKey(p)` is the
  canonical real path, `''` for a blank one. Do not write a second canonical form beside it — two copies of
  the canonical form is how #245 started.
- **`\` and `/` fold only where the HOST folds them now**, and a test fixture that assumed otherwise is how
  this nearly shipped red. The old key rewrote every `\` into `/` on every platform; the real path leaves
  that to `path`, which folds them on Windows and not on POSIX — correctly, because a backslash is an
  ordinary character in a POSIX filename. So a fixture that spells one directory both ways is a **Windows**
  fixture. On POSIX use a trailing separator, which folds everywhere. The suite runs on Linux CI and this
  repo develops on Windows, so a green local run proves nothing about the separator.
- **`pathKey` is MEMOISED and the guards are not, deliberately.** Resolving a path through the filesystem
  costs ~92 µs against ~0.7 µs for the string compare it replaces. Measured on one sidebar rebuild
  (`projects-view.buildProjectsFromCache`, 2 000 session rows over 200 real directories): 16 ms as it
  stands, 311 ms with the memo taken out, and ~28 ms for a rebuild that starts with nothing remembered —
  which is what a 15-second scan actually pays. `claudeLine` asks the same question on every line of a
  transcript that can reach hundreds of megabytes. `isInside` / `isAtOrInside` / `samePath`
  keep asking the disk every time: they decide whether the app may read, write or delete somewhere, and a
  remembered answer there is a weaker guard, while a remembered answer about which BUCKET a row belongs in
  costs a regrouping at worst. Do not "unify" the two by giving the guards the memo.

**And a WRITE to the register asks it too (#566).** Answering the compare correctly is only half of it:
`project_meta` is keyed on the path STRING and `setProjectState` upserts on it, so an act written at the
caller's spelling opens a SECOND row rather than changing the one the sidebar reads. The caller rarely
holds the registered spelling — `buildProjectsFromCache` hands out the one that HAS SESSIONS, the settings
window carries that through its URL, and Remove Project sends it back. Removal therefore reported success,
tombstoned a project that was not on the list, and left the listed one alone. `registeredPathFor` in
`projects/projects.js` is the one way to address a register row: the registered spelling first, then the
exact one, then any row for the same directory, and the caller's own path when there is no row at all —
because a removal of a config-only project still has to leave its tombstone somewhere. Every act that
takes a path from OUTSIDE the register goes through it — `ensureProjectAdded`, `hideProject`,
`removeProject`, `unhideProject`, and `syncRegistry`'s bring-back, which picks its row out of the keying
pass it already makes. The two that do not are the two whose path came out of the register in the first
place: the tombstone sweep iterates `getProjectTombstones()`, and `remapProject` writes at the path
`renameProjectRefs` has just filed the row under. **A new caller that hands `setProjectState` a path from
anywhere else is the same bug again**, and it fails the way this one did: silently, reporting success.
The ANSWER goes back out in that spelling too: `addProject` returns `registeredPathFor`'s path, asked after
the registration (#675), because the Add Project dialog then writes the name and the tags and opens the
settings, each keyed on the path string it gets back — a re-add under another spelling would otherwise
write them to a key the sidebar never reads.

**And two of them live outside this file**, which is how they were missed when #566 was written — an
enumeration that only looked where the fix was. The settings **import** writes a register row per project
in the imported file — **and it does not ask what the path is**, so an export made before a worktree
stopped being registered can put one back on the list (`importProjects`, `src/app/settings-transfer.js`;
`src/app/settings.js` only calls it). Little follows from the registration itself: visibility, the
auto-hide sweep and the settings cascade all ignore a worktree's own. **But it writes `hidden` too, at
the raw path, and that flag is no longer ignored** — since #599 a worktree is the one shape that carries
`hidden` without `registered`, and `unlistedProjects` and the project manager's eye both read it. An
import can therefore hide or un-hide a worktree as a side effect of restoring a project. It is a note
rather than a guard, and it is written down so the next reader
does not have to rediscover it — and the **worktree removal** un-registers a directory the renderer named. Neither
path had ever seen the register. `registeredPathFor` is exported for them, and main.js wraps the
`setProjectState` it hands `app/settings.js` rather than that module requiring this one — `projects.js`
already requires `app/settings`, so the direct import would be a cycle. Grep for `setProjectState` across
`src/` rather than trusting this list; that is the check that would have found these two.

**And the READ side asks the same question, which #566 never enumerated (#579).** A read that resolves a
row differently from the write is the same bug facing the other way, and three readers still decided by the
raw string. The precedence therefore lives in `projects/register-lookup.js` — a pure leaf over
`app/path-containment`, so `index/index-writes.js` can hold it too — and `registeredPathFor` is its path
half rather than its own copy. The three:

- **`unlistedProjects`**, and this one was MEASURED wrong: a tombstone under one spelling, an admin row
  under another, and it offered the removed project straight back, while its own docstring claimed it could
  not contradict the register. The admin row's spelling comes out of `deriveProjectPath` — the CLI's raw
  cwd — so the divergence needs nothing exotic. It keys the register ONCE and looks each row up.
  Two things about that function moved after #579 and are easy to miss when reading it: it skips a row
  carrying `hidden` **before** it reaches the register lookup at all (#599 — a worktree is the one shape
  that can carry the flag unregistered), and the parent it asks about is `worktreeRootOf`, the project,
  not the immediate parent (#586) — while still asking `registry.isVisible` about it rather than
  `registered` (#591, decided).
- **`isRemovedProject`**, which runs per session in the scan loop and therefore may not do what
  `registeredPathFor` does. Three tiers, and the ordering IS the fix: the primary-key lookup it always was
  (a registered row for the caller's own path settles it, at the old cost), then `getProjectTombstones` —
  short, two columns, usually empty — keyed through the memoised `pathKey`, and only then the whole
  register, for the handful of directories that really carry a tombstone. **Nothing is memoised across
  calls**: `index-worker-client.js` re-asks on main precisely because the worker's snapshot may be stale.
- **`pruneProjectIfGone`**, the one act here that destroys data, and the one #566 could not have found:
  `deleteProjectRefs` is an exact-match DELETE and this writer never goes through `setProjectState`. It
  addresses the register's row AND the caller's own, because the footprint it drops is wider than the
  register — the tags and the `project:<path>` settings blob are keyed on the string it was called with.

A test fake that stands in for a spelling-folding read has to fold too, or the test passes for the wrong
reason: `test/projects.test.js`'s `getCachedByProjectPath` did not, while `session-store.js` does.

## Both project acts refuse while we are running a session in it (#574, #578)

`deleteProjectSessions` is the one project action that takes files off disk — `removeProject` touches
none and says so. So it was the first that must not race: a CLI **this app started** is appending to the
very transcripts the delete removes, and there is nothing to undo afterwards.

**`removeProject` refuses too, since #578.** Its cost is a row rather than a file, which is why it came
second, but it is not the annoyance it was filed as: only a session that STARTED after the tombstone
brings a project back (#575), so the session that is running never does, and the removal quietly takes
the project the user is working in off the list for as long as that terminal is open.

- **Live means `ctx.activeSessions` holds a non-exited session for that path.** Not "wrote recently", not
  "has rows in the cache". A transcript on disk says a session existed; only the map says one is alive with
  a process behind it. `liveSessionsIn(projectPath)` counts them, because the refusal names the number and
  "a session" reads wrong for three.
- **`liveSessionsIn` is the ONE asker.** `applyAutoHide` folded the same map itself, with the same rule and
  the same key, and the two agreed — which is where two readings of one question sit until they do not. It
  asks through the function now, and a third reading is a bug however carefully it is written;
  `test/projects.test.js` counts `ctx.activeSessions` in `projects.js` and expects one.
- **Asked canonically and about the path alone** — the same `samePathKey`, so a terminal opened under the
  other spelling of the directory still counts (#245), and never a question about which backend the session
  belongs to.
- **A refused act stops the WHOLE action**, in the renderer, and that is the larger half of both fixes.
  `projects-admin.js` runs the delete, the removal and the per-backend config deletes as one sequence, and
  each step used to fall through to the next — the removal's comment said `// always`. A failed delete left
  the history in place and the project gone; a refused removal would drop config entries out of the
  backends' own files for a project that is still listed. Neither is one of the two things the dialog
  offers, and the removal also clears the cached rows the delete reads to find the transcripts, so the user
  cannot even ask again. The on-the-list toggle is the third: it threw the answer away entirely.
  `test/project-refusal-stops-action.test.js` pins all three shapes. **A fourth existed and is not in
  that file:** the sidebar's `hideWorktree` opened a confirmation dialog, called `hideProject`, and threw
  the answer away — and `hideProject` refused a path that was not on the list, which every worktree is. So
  the dialog was a confirmation followed by nothing at all. Fixed in `sidebar-events.js` (it reads the
  result and says so), unguarded: a fifth of this family goes in that test, or this line grows again.
  **Both halves of that sentence have since changed and the reason is gone, so do not read it as current
  behaviour:** `hideProject` now takes a worktree BEFORE it reaches that refusal (`projects.js`, the
  `parseWorktreePath` branch), writing `hidden` through `registeredPathFor` — a worktree is the one shape
  that may carry `hidden` without `registered`, because discovery can never register one. `unhideProject`
  has the mirror and clears `autoHidden` with it. What is left of the original defect is only the
  renderer's obligation to READ the answer.
- **And a delete that removed NOTHING is that same failure through the success path (#580).** A
  `deleteSessions` that threw was logged and skipped; one answering `{removed: 0}` was skipped in silence.
  Either way `deleted` and `refused` came back empty together, so the renderer fired no toast at all and
  went on to `removeProject`. `refused` carries `{backendId, label, kind, reason}` now: `unsupported` is
  the answer that was known before the dialog opened and does NOT stop the act, `failed` and `empty` are
  the delete not doing what it was asked and do. A backend with no rows in the project is neither — there
  was nothing to keep, and calling that a refusal would block the removal of a project it was never in.

**Hiding is the way out, and both refusals name it.** `hideProject` writes a flag, takes nothing off the
list and touches no file, so a running session is no reason to refuse it — it has **no** live-session
guard and must not grow one, or the refusals point at a door that is also shut. A refusal that leaves the
user with no move is a bug report waiting to be filed. And neither offers to do it anyway: two acts that
answer the same question the same way is the point of #578, and an "anyway" on one of them is how they
start to differ again.

## A store sighting reports a START, not only a recency (#575)

The scan tells the register what it found in a backend's store, and that report is what the tombstone is
compared against. It used to be one time — the newest recency, `newestAt: row.lastEntryAt || row.modified`
— and a CLI live in the project at the moment of removal appends within seconds, so the recency moved past
the tombstone and the project came back on the next flush. "Remove" was a no-op for exactly the project
the user was working in.

A `storeProjects` entry is `{ projectPath, newestAt, startedAt }` now, `noteStoreProject` keeps the two
maxima **apart** (the newest start and the newest write need not be the same session), and
`shouldRegister` takes `sessionStartedAt`. The recency is still reported and still means what it meant —
it just decides nothing.

Three things to keep in mind when you touch a reporter:

- **The START is the reader's, and a reader that cannot say answers `null`.** That is the descriptor rule
  in this file applied to a timestamp: agy's `.db` carries none, so its parser sets `startedAt: null` on
  purpose. **Never substitute the recency**, in the loop, in the replay, or in the register. For agy it
  would be the worst possible substitution — its `lastEntryAt` IS the file mtime — and the register refuses
  the bring-back instead, which the user can always undo by adding the project or launching a session in
  it (`source: 'user'` registers in both modes). The reasoning lives in `project-registry.js` and in
  spec 10; do not re-decide it in a new reporter.
- **The cold scan's removed-folder read is the same HEADS read (#879).** `src/workers/scan-projects.js` posts
  `{ removed: true, storeProject: { newestAt, startedAt } }` with no rows for a removed project, and
  `applyScannedFolder` reports it; a full parse of a folder whose rows are thrown away was the cost. A stamped
  removed folder with nothing newer is not opened at all.
- **Claude's REMOVED-folder branch reads HEADS, and still parses nothing.** It never parsed — a removed
  project's rows were purged and re-reading them would put them back — so it had only the folder index
  mtime, a recency it was reporting as a start. `sessionReader.readSessionStartedAt` reads the first chunk
  of each transcript and stops at the first timestamped entry, memoised per file because a start never
  changes. A **failed** read is deliberately not memoised: a header-only file is a session about to exist,
  and remembering "no start" for it would make that permanent.
- **A new reporter must feed both.** Grep for `noteStoreProject` rather than trusting an enumeration —
  there are reply replays in `src/backends/scan.js` and `src/backends/claude/store-indexer.js`, plus the
  cold-scan branch in the latter, and a caller that passes only a recency silently makes removal permanent
  for its backend.

## Writing one back is a SECOND declaration (#441)

Reading a resource asks whether the path is reachable. WRITING one asks two more questions, and both
are the backend's:

- **`resourceEditing: { extensions: [...] }`** — which of its files the app may save at all. This is
  what makes "nothing executable" mechanical rather than a promise: pi keeps skills as markdown but
  extensions as `.ts`, hermes hooks are arbitrary files, and a list in the core naming which is which
  would be backend knowledge in the one place this file forbids it. **A backend that declares nothing is
  read-only** — the honest default, rather than a guess about what is safe to overwrite.
- **`resourceScaffolds: [{ kind, layout, sources, template }]`** — what it can CREATE and where. `sources`
  is the same key `expandResource` reads, which is what ties a scaffold to a directory the listing
  already names: a new directory in the listing cannot silently become a create target, and a kind
  cannot be created in a directory that holds a different one. An empty array is an answer.
  A scaffold may add **`dirFor({ scope, projectPath })` → `{ path, source } | null`** (#708): the folder the
  FIRST file of its kind goes into when the listing names none, built with the same joins the listing makes,
  from the store-override-resolved home. The core (`missingDirFor` in `src/app/backend-resources.js`) still
  checks the source, the expander, absence and project containment; spec 24 has the rest.

Three rules around them that are not the backend's:

- **Every guard is re-derived per call** — the listing, the containment check, the format check. Nothing
  is cached in the renderer, so a store override that changed since the list was drawn fails closed.
- **The bytes go through `src/app/safe-write.js`**, never `fs.writeFileSync`: the baseline compare that
  refuses to overwrite a change the editor has not seen, the atomic rename, and the file's own line
  endings and BOM. `src/app/format-validate.js` decides whether the text still parses — by extension,
  because TOML is TOML for every backend.

  **This is not only about the resource editor.** A backend that writes a CLI's config for a feature of
  its own is under the same rule, and both places that did it kept their own temp-file-and-rename for
  months (#542): `claude/config.js` (`~/.claude.json`), `codex/trust.js` (`config.toml`) and
  `pi/trust.js` (`trust.json`) are the writers, and each one is a read-modify-write of the WHOLE file —
  which is what makes the baseline the property that matters. A refusal there is not a failure: re-derive
  against the text that IS on disk and write again, bounded (three attempts is what all three take).
- **Deleting is narrower than writing.** The path must be one the EXPANSION named, of a kind with a
  lifecycle. A settings file is a listed FILE and never an expansion entry, so it is unreachable by
  construction rather than by a deny-list. Which kinds those are is the core's vocabulary, and the
  payload stamps each row with the answer so the renderer never names one.

## The capability matrix is DECLARED, not derived (#439)

`src/backends/capabilities.js` holds the catalog of "what can this backend do"; each descriptor answers
every row with `yes` / `limited` / `no`, and a `limited` answer carries a note saying which half is
missing. **Do not replace that with `typeof descriptor.hook === 'function'`** — nearly every hook exists
on every backend, several of them precisely in order to decline (agy's `cliHomeEnv` returns null, agy's
`resolveLineage` returns null), so presence says a backend answered the question, not what it answered.

Derivation stays as a *check*: `test/backend-capabilities.test.js` refuses a `yes` whose declaring field
is absent, and pins every backend's every answer by name.

**Wiring a hook is half the change — the row is the other half.** The guard is one-directional by design,
so a row that says `no` while its hook now answers is silent: Codex' `lineage` stayed `no` after #229 gave
it a real `resolveLineage`, and only a reading of the descriptor caught it. Change the row in the commit
that changes the hook.

**A new row means every backend answers it, declining included.** A row nobody answered renders as a
visible gap rather than as a no — that is deliberate, not a bug to paper over.

## A TEMPLATE inherits by hand, and the list goes stale silently

`profileToDescriptor` (`src/backends/index.js`) builds an Axis-A template's descriptor by copying
capability after capability off the backend whose binary it borrows — around two dozen lines, each added
the day somebody noticed it was missing. **A capability you add to a base descriptor does not reach a
template unless you add it there too**, and nothing derives or checks that.

It has gone wrong at least four times, each as its own issue and each found by a user rather than a test:
`resolveLineage` (#193 — a forked template session lost its lineage), `transcriptPathFor` and
`projectMeta` (#211 — remap left its sessions behind), `rewriteProjectPath`/`deleteSessions` (the manager
treated every template like Hermes), and the live-binding family (#603 — a template announced no turn at
all, and could not even be flagged for it, because the flag asks the capability the same question).

**The symptom is silence, not an error**, which is why it survives review: the template launches, runs
and writes its transcript exactly as expected, and only the missing behaviour is absent.

**Since #605 the two shapes are COMPARED**, so the decision is no longer made by memory.
`test/template-descriptor-shape.test.js` subtracts a template's keys from every base's and fails on
anything left over, naming the key. So when you add a hook to a descriptor there are exactly two
outcomes: forward it in `profileToDescriptor`, or add it to `NOT_INHERITED` in that test **with the
reason a template must not have it**. A reason, not a category — the test refuses a label — and a stale
entry fails too, so the list cannot quietly become a place to silence a finding.

That measurement found twenty more, in seven families, and the pattern in them is worth carrying: **the
expensive ones are a DECLARATION forwarded without the hook it promises.** `transcriptAccess: 'export'`
reached a template while `readMessages` did not, and the transcript path checks for both — so a template
on agy fell through to the file branch and had its `.db` read as JSONL, which is the failure the comment
at that branch exists to prevent. `supportsSubagents` without `listSubagents` is the same shape, and so
was `readTurnQueue` without `noteTurnQueue`. Grep a new flag for the hook that answers it.

Some hooks deliberately do NOT travel, and the reason is always the CONSUMER rather than the capability:
`projectMeta` would make a template a second "meta backend" and double Claude's Info column (#211);
`handoffDirs` and `planRef`/`planDirSetup` are read by consumers that filter `!b.isProfile` already, so
the base answers for both. `listResources` is the one that splits: the session-scoped consumer
(`app/skills.js`, keyed on the SESSION's backend) needs it, and the settings screen must not print the
base's inventory twice — so the hook is forwarded and `backends-panel.js` skips the disclosure for a
profile. When a hook is right for one consumer and wrong for another, put the refusal at the surface,
not on the descriptor.

**And FORWARDING IS HALF THE QUESTION — the other half is who asks.** A consumer that walks the whole
list gets a template and its base as two answers to one question, because they are one binary over one
store and one config file. That is #211's doubled Info column reproduced one hook along, and it shipped
twice in the #605 work before a review caught it: the live-owner poll collected every foreign session once
per template (wrong count in the close warning, and one CLI spawn per template per poll, against that
module's own "one interval for every backend, not one per backend"), and the trust list grew a duplicate
chip per template in the Projects manager.

`oneAskerPerCli` (`src/backends/index.js`) is the one answer, and it is a DEDUPE rather than an
`isProfile` filter on purpose: a base can be switched off while a template on it stays on (#162), and
then the template is the only entry that can still answer for that CLI. Its callers are named in
`test/backends.test.js` with the reason each is on the list, so a surface that stops asking fails by name.
**The test to apply when you forward a hook**: does any consumer of it take a LIST? Then it goes through
`oneAskerPerCli` in the same commit. **A driver (`transcriptsOf`) stands in for its owner the same way
(#655)**: pi-native forwarded Pi's `projectTrust` and the manager drew two chips for one trust file until
the dedupe learned that relation too.

**A backend whose CLI asks its own trust question of nobody declares `trustBeforeStart` (#655).** The spawn
path then asks `projectTrust.get(<the directory the child starts in>)` before `buildLaunch` and refuses
anything but `true` — a declaration without a `projectTrust` to ask included — with an
`untrusted: { backendId, backendLabel, trustLabel, projectPath }` payload, where `trustLabel` names the CLI
whose trust file it is (`cliOwnerOf`: a driver's owner, a template's base's owner); the renderer puts
the one trust confirm (`confirmProjectTrustGrant` in `src/renderer/dialogs/dialogs.js`, shared with the
Projects manager) to a user who launched it and starts again on a yes. A declaration, never an id. pi-native
declares it; a CLI shown in a terminal asks for itself and does not.

## A backend can DRIVE another backend's binary without owning its rows (#568)

`pi-native` runs Pi over its RPC mode (`transport: 'rpc'`) and declares `transcriptsOf: 'pi'`. It declares
no discovery, no parser and none of the live-record hooks — two backends over one store cannot both own a
row, and the scan's delete-diff is per `backendId`, so a row stamped with the driver's id would outlive its
transcript. The row stays the owner's; the owner's parser records HOW it was driven (`row.transport`, from a
marker the driver's per-spawn extension writes), and `backends.openerFor(row)` is the one answer to which
backend OPENS it — the sidebar payload and the spawn path's cache fallback both ask it. A driver that is
switched off hands the row back to the owner. `test/backend-parity.test.js` pins that shape, spec 30 has
the reasoning. `claude-native` is the second such driver (`transcriptsOf: 'claude'`, #653), and spec 32 says
what it shares with pi-native and what it deliberately does not; `codex-native` (#734, spec 49) is the third.

**The user may pick the view per session, and it goes through the SAME function (#670).**
`openerFor(row, storedChoice, launchable)` takes the stored choice (`session_meta.opener`) as its second
argument and honours it before the marker, without the transport match: the owner, or a built-in driver with
`transcriptsOf === owner` that is in `launchable`. Anything else falls through to the marker routing and the
stored value is kept. `launchable` is `backends.launchableIds()` — ready AND enabled AND `available !== false`
— resolved ONCE per build by the caller, because the payload asks per row; left out, `openerFor` falls back to
the enable switches alone, which is what it asked before. `isOpenerFor(owner, candidate)` is the spawn path's
validation of an explicit choice (`sessionOptions.openerChoice`, a key of its own — never the generic
`backendId`, which a fork and the launch-options resolver set). **Templates are never owner or driver**: a
template's owner is its own id and it does not inherit `transcriptsOf`, so no choice is ever offered or
honoured on a template row. Do not "fix" that. Do not add a second reading of the choice beside the function
either — the payload, the spawn's stored-choice branch and the cache fallback all ask it.

**Two more answers the registry owns for such a pair (#658), and neither is spelled twice.** `rowOwnerOf(id)`
turns the id a launch RECORDED into the row's owner — Claude's provenance stamp reads the launch overlay,
which names the driver, and stamping that would put the row outside Claude's own reconcile. It is not
`recordOwnerOf`, which answers who keeps the record for the fork and resume guards and returns a driver
that declares `liveRefFor`. And `storesRead()` answers which stores are scanned and watched: the owner's
switch OR any launchable driver's (#653 E12), so a session the driver writes reaches the sidebar with the
owner off. Claude's indexer (`claudeEnabled`), the other stores' roster (`axisBRoster`) and the store
watcher all ask it. **What that costs, stated:** the WHOLE store is read then, not only what the driver
wrote — so with the owner off, sessions run outside the app appear too, under the owner's id, and opening
one is refused as disabled (`openerFor` hands the driver only a row that carries its `transport`, or one the
user explicitly put there — #670). The
older line "a disabled backend's store is not re-scanned" holds for a store nobody drives. A driver's marker is its owner's format and lives in the owner's folder — Pi's is a
`custom` entry the driver writes, Claude's is the `entrypoint` Claude Code writes itself from
`CLAUDE_CODE_ENTRYPOINT` (`claude/transport-marker.js`).

`usageReaders()` is the same relation for the subscription's usage reading (#885): the owner that declares `usage.fetch` is asked while it or a launchable driver is on, once, under the owner's id and label; a driver declares no `usage` of its own and a template never borrows the reading. `collectUsage` and `getUsageWindows` both ask it. `backends-list` stamps `usage.read` from it, and the settings pane's rows and the tray's backend choice filter on that, not on `enabled`.

**A driver's shared launch fields live under its owner (#761).** The settings screen shows an owner and its drivers as one
CLI, and `src/shared/backend-modes.js` is the one answer for it: `cliGroups` for the grouping, `sharedIdsOfGroup` for
which fields are stored once (the same id, type, default and choices in the owner and in every driver; computed, never
listed), `launchLayer` for what a launch reads, `targetAfterModeChange` for where the default target goes, `pickerModeOf` for which mode the New Session row starts. A driver
declares `modeLabel` (the word on the mode badge and switch), and `test/backend-parity.test.js` requires it of every descriptor
with `transcriptsOf`. The readers that build a launch's options all go through `launchLayer`: `storedDefaultsFor`
in `src/renderer/dialogs/dialogs.js`, `spawnOptionsFor` in `src/app/terminal/spawn.js`, the context-window resolver
in `src/index/context-window.js` and `getSkillDetail` in `src/app/skills.js`. Do not read `backendDefaults[backend.id]`
for a launch anywhere else; a driver would miss the values stored under its owner. A field you give a driver that its
owner declares differently (other choices, other default) stops being shared on its own, which is how Claude's
`permissionMode` stays per mode. `src/app/approval-memory.js` reads a field only Pi (GUI) has and stays on its own id.
`backendEnabled` is still one flag per id. Spec 26 has the reasoning.

A descriptor with `transport` spawns on a pipe (`src/app/agent-rpc.js`), and its `rpc` half is where the
protocol lives: it turns the CLI's lines into the app's own ops and the app's requests into lines. The
core names no event of it. Its per-spawn extension is a hook pair on the descriptor
(`providesRuntimeExtension` + `buildRuntimeExtension` / `releaseRuntimeExtension`), called from `spawn.js`
the way the binding and the templates are, so a spawn-applied option (`approvalGate`) can name it in
`appliedBy`. It declares no `pageKeyTarget`, no `newlineKeySequence` and no `altScreenWheel` — there is no
xterm to read them, and the terminal-key tests check the absence.

**A runtime-driven backend keeps its translator and nothing the core already has (#664).** The pipe's line
reader, the open-question registry and the busy/owed tracking are `src/app/agent-rpc.js`'s, once. What two
translators need that is not either protocol — `textOf`, `argsFromText`, the `/` list's one-line
description, the shared notice sentences, the fields an approval carries — is `src/backends/rpc-shared.js`.
`test/runtime-backends.test.js` holds it: an `rpc` key or a decoder member that agent-rpc.js does not read
fails by name, as does an op nobody handles, a helper defined again in a backend folder, and an approval
missing a field the card reads. A new optional hook is therefore read in agent-rpc.js FIRST, then declared.
Spec 32 records what was merged and what stays apart on purpose.

**What the `rpc` half declares, because runtimes differ (#657).** The core used to assume Pi's shape in each
of the places below; each is a declaration of the half now, and a second runtime-driven backend states its
answers instead of the core learning its format:

- `responseOf(msg)` → `{ id, payload } | null` — REQUIRED (`start` refuses a half without it). Which line
  answers a request of the core's, and under which id; `payload` is what the caller gets, with
  `success: false` + `error` for a refusal. Everything else goes to the decoder.
- `stateCommand` + `sessionIdFromState` — optional, a pair. A runtime that can be ASKED which session it
  is on is asked at start and after every settled run; one that cannot announces a move with an
  `{ op: 'identity', sessionId }` op instead. Both paths re-key through the one shared re-key.
- `sendAcknowledged: false` — a runtime that answers no turn line. The write is the send, and the write
  of a turn to an idle session is its busy edge, because nothing in such a stream says a turn began.
  A turn line written while one runs (anything but a steer) is counted as OWED until a turn starts, and
  the turn-hold asks `agentRpc.turnQueueOf` before the row's `readTurnQueue` (#660): Claude Code keeps a
  `priority: 'later'` line in memory and writes its `enqueue` only as the turn before it ends (measured),
  so the transcript cannot hold the idle between the two turns.
- `messagesCommand` + `entriesFromMessages`, or `entriesFromTranscript({ sessionId, cwd, forkFrom })` with an
  optional `entryKey(entry)` — where an attach gets the conversation so far: asked of the runtime, or
  read from the transcript the backend knows how to find. The file can be behind the pipe or ahead of it,
  so the core adds the recently sent entries the file lacks and stamps each `append` op with its key, and
  the view skips an op for an entry its snapshot already holds (the sequence contract in
  `attachFromTranscript`). **An `entryKey` must be unique for the life of a conversation**: the view skips
  an op by its key, so a key used twice hides the second entry. `forkFrom` is the session a fork was
  started from: Claude writes a fork's file only with its first turn (measured), so until then
  claude-native reads the parent's, which holds the same lines under the same uuids.
- `imageInput: { types, maxBytes }` — the images a turn may carry (#662). `sendCommand` then receives
  `images: [{ mimeType, data }]` beside the text and puts them into its own protocol's shape. The core refuses
  anything outside the declaration before it writes, and `backends-list` carries it to the conversation view,
  which refuses it before it attaches. A half that declares nothing takes no images. All three runtime-driven
  backends declare it, with the one `IMAGE_INPUT` in `src/backends/rpc-shared.js` (#656): claude-native
  sends image content blocks, pi-native Pi's `images` field, codex-native `data:` URLs.
- `createInstance(spawn)` — optional (#734, spec 49). A half that keeps state per session — a runtime that hands out
  turn and request ids, so a stop has to name the turn that runs — answers an object per start, and the core lays it
  over the half (`instanceOf` in `agent-rpc.js`): the instance's members win, every other key still reads the half.
  That object is the session's `rpc`, so its `createDecoder` and its commands share whatever state it closes over.
  `spawn` is `{ cwd, env, options, appliedOptions, forkFrom, init, link }`: `init` is what `buildLaunch` put on the
  launch for it, passed through spawn.js untouched; `link` is `{ write, request }`, the core's own, which answers "not
  running" until the session runs. The answer must be a PLAIN object (own members, copied once; a getter is read once):
  a class instance keeps its methods where the copy does not reach, so it is refused, as is a non-object, before the
  child runs. Capability keys the view reads off the declared half (`imageInput`, `shellLines`, …) stay the half's and
  are not overridden by an instance. codex-native and pi-native declare one (pi-native keeps the reports of its two internal MCP
  commands there, #910); claude-native none.
- `bootstrap(link)` — optional (#734, spec 49), a Promise: the handshake of a runtime that takes nothing before it. Every
  request of the core waits for it, its line built only then; the handshake's own go through `link`, which does not wait.
  It answers `{ sessionId, notices, context }` (each optional) or `{ error }`, a sentence for the user. A refusal, a throw (worded
  by the core, never shown) or the startup bound puts up an error notice and ends the child through the ordinary `kill`.
- `loadEntries(link, { cwd })` — optional (#734), a Promise of the conversation so far, for a runtime that answers it in
  several requests. It wins over `messagesCommand` and `entriesFromTranscript` and is merged like a transcript read, so
  declare `entryKey` beside it. A throw refuses the attach; a partial answer must throw, not return.
- A request the RUNTIME makes that the half does not support is answered through `link.write`, from the decoder.
- `gracefulStopMs` — a runtime that still writes on the way out: stdin closes first, the tree is killed
  after that long, and nothing more is written to it meanwhile. Pi declares none (#653 E14: a wait only
  where the CLI needs one). Its session manager writes each entry synchronously once the session has an
  assistant reply, and keeps the entries before that in memory without flushing them on exit — so a wait
  would save nothing, and a pi-native attach reads `get_messages`, not the file.
- Not a declaration, but part of the same contract: an attach also answers `notices`, what the spawn path said
  through the process's `notice` ("resumed on <model>", "started a new one instead"), because the attach's reset
  clears every notice the view holds (#654). They are kept only until the first turn starts, so a later attach does
  not draw the start under turns it no longer belongs to (#754).
- `contextCommand` + `contextFromResponse` — optional, a pair (#691). The session line's context fill and
  model, answered as `{ percent, tokens, window, model }`; asked at the start and after every settled run. A runtime that
  announces its fill instead sends it as a `context` op, with no pair (#734). `window` is the model's full window, never the
  size the runtime compacts at; that goes into `compactAtTokens` where the runtime names it (#957, spec 28). An answer
  may add `baseline: true` (nothing has been sent yet) and `breakdown: { categories: [{ label, tokens, kind, slot }],
  lists: [{ id, label, rows: [{ name, tokens, title?, deferred? }] }] }` (#758); `kind` is `used`, `buffer`, `free` or
  `deferred`, and `slot` a fixed colour place or null. A list with the id `memory` also feeds the session line's tooltip.
  claude-native answers both, pi-native neither. `serversSettled(response)` is optional, beside `serversCommand` (#758):
  true once the servers have settled, false while one is connecting, null with nothing to wait for or no answer. The core
  asks the fill once more when they have settled, or anyway after about a minute; it does not look while a turn runs, and
  a turn that ends after they settled has already asked, so then it asks nothing more.
  claude-native asks `get_context_usage`, pi-native reads its `get_session_stats`. A runtime whose fill answer
  names no model but whose state does declares `modelFromState(response)` (#692): the core reads it from the
  `stateCommand` answer it asks anyway and puts it into the context (pi-native: `get_state`'s `model.name`, else
  its `id`). `contextDuringTurn: true`
  asks it inside a turn too, once per burst of finished entries (#697) — only for a runtime MEASURED to answer
  mid-turn; claude-native declares it, pi-native does not.
- `modelsCommand` + `modelsFromResponse` + `setModelCommand` — optional, together (#865): the running session's model, picked
  from the line; `modelFromSwitch` names it where the fill does not. `setTuningCommand` beside `tuningCommand` +
  `tuningFromResponse` (#872), or beside `tuningNow()` for a runtime that announces its settings (#909, codex-native), is its
  effort and fast mode.
- `modeCycle` + `setModeCommand(id, mode)` + `modeInfo(mode)` — optional, together (#696). The session's
  permission mode, switched from the view: `agentRpc.cycleMode` walks `modeCycle` from the mode last named and
  SKIPS a mode the runtime refuses, so what the session can enter is the runtime's answer. The decoder names the
  current mode as a `mode` op (`modeInfo`'s `{ id, label, symbol, tone }`), which the core keeps for a later
  attach. The switch is the session's; nothing writes the backend's stored option. pi-native declares none.
  **The mode before the runtime names one** (#730) is two more optional answers: `launchMode(options)` — the
  mode `buildLaunch` put on the command line for those options, or `null` (an instance may answer what its handshake
  learned: codex-native, since it is asked after the bootstrap) — and `configuredModeCommand` +
  `configuredModeFromResponse` (a pair), asked only when the launch named none. Each answers a mode id; the
  core draws it through `modeInfo` and drops it once a mode is known otherwise — named by the runtime or
  switched by the user. A backend answers `null` where its answer would be a guess, and the line then stays
  empty. Where the answer depends on the model, the backend declares `startModeFor(id, context)` (#753): the
  core asks it with the first `contextFromResponse` answer and draws what it returns, or nothing for `null`.
  claude-native turns `auto` into `auto` or `default` by the model's family, because a model can refuse it.
  **Modes the app owns** (#731): `modeLocal: true` means a switch sends nothing to the runtime and sets the mode
  in the core alone (pi-native's gate, whose answers are the app's); `setModeCommand` is then not needed.
  `modesOffered(options)` says whether a launch has modes at all (pi-native: only with the gate on). After a
  local switch the core answers any open approval the new mode lets through.
- `approvalAutoAnswer(ask, memory)` + `approvalRecord(ask, answer)` + `approvalRulesOption` — optional (#731).
  For a backend whose approvals are the app's rather than the CLI's. Before drawing an approval card the core
  asks `approvalAutoAnswer` with `{ mode, sessionKeys, projectRules }` and, on an answer, writes it and draws
  nothing; after the user answers a card it asks `approvalRecord`, which may return `{ session: key }` and/or
  `{ project: rule }`. `src/app/approval-memory.js` keeps both — a session's keys under its id, a project's rules
  as lines of the option `approvalRulesOption` names — and reads them for the next question. What a key or a
  rule MEANS is the backend's alone; the core stores strings. claude-native declares none: Claude's own rules
  decide there, and its "in this project" is a rule Claude writes itself (#674).
- `stopTaskCommand(id, taskId)` — optional (#691). Stops ONE background task and leaves the turn alone; a
  half without it offers no Stop in the Background list. The running list itself is a `tasks` op the decoder
  sends (`{ id, kind: 'shell'|'agent'|'task', description, detail, toolUseId, subagentId, startedAt }` — `subagentId` is
  the `agentId` of the subagent row an agent task is, or `null`; #695) — what runs beside the turn, which for
  claude-native includes a foreground agent while the turn waits for it (#768) — and a `subagent` op
  (`{ agentId, live }`, #769) is a subagent's exact start or end, which the core delivers as a binding's
  `subagent-start` / `subagent-stop` and closes on exit; a decoder sends one only for edges its runtime states
  for every agent, a stopped one included — and a finished
  task is a neutral `task-notice` entry — the renderer reads neither CLI's markup. The decoder may declare
  `taskOutputFile(taskId)`: the file its runtime named for that task, which the core reads by task id so the
  view never names a path. A `task-notice` entry may carry the same file as `_task.outputFile` — live and read
  back from a transcript (#725). The core takes it off before the entry leaves main, stats it, and stamps
  `_task.hasOutput`: true only for a local absolute `.output` file that is not empty (a network path is
  refused before any stat). The core strips it on an `append` op and on an attach from the transcript — those
  are the two places a notice arrives today; a backend that starts sending one through `entriesFromMessages`
  or a `reset` adds the same split there first. The view offers Output on that
  field alone, and `taskOutput` reads the file the notice named by task id, so a card read back after a
  restart still opens its output.
- **A tool result may carry a neutral `document` element (#755).** A backend that knows a result is the file a
  `Read` named stamps `{ type: 'document', path, kind, name, pages, range? }` first in that result's content
  array, built only through `src/backends/document-ref.js` (`documentElement` answers `null` without a usable
  path or a preview kind, so there is no element for an image with no file behind it). It never changes the input
  line, so `entryKey` does not move. **A `document` element that arrives with a path is foreign and is dropped**;
  Claude's own `document` block (the base64 PDF) has no path and passes through. The call is the only source of
  the path, so a decoder keeps a call-id map beside its tool kinds. The core notes the element's path in the
  session's registry at the same op sites as the task output (an `append`, a `reset`, both attaches) and
  `src/app/documents.js` opens only a path its session's backend reported. Two contract additions come with it:
  the core passes its session's working directory to `createDecoder({ cwd })` and to
  `entriesFromMessages(res, { cwd })`, because Pi names a file relative to it and its normaliser sees one message
  at a time; a half that does not need it ignores it. Codex (GUI) stamps only a picture Codex generated and saved (`imageGeneration`, #932). A backend that does not stamp (Hermes, agy) keeps
  its images inline. Spec 33 has the rest.
- `answerCommand(id, answer, ask)` gets the question it answers, for a runtime that wants part of its own
  request back.
- `assistantTextOf(entry)` — optional (spec 39). The text of an assistant entry, finished or still streaming (a partial has the same shape), in the backend's own shape,
  `null` for anything else (a user line, a tool result, an assistant line holding only tool calls). The core hands it to
  a session's observer (`agentRpc.observe`, the review runner's way of following a session without a view); one turn
  yields several assistant entries and the observer keeps the last text. Every runtime-driven backend declares it.
  Beside it, the decoder may put an `outcome` on a `busy: false` op — `'stopped'` for a turn a Stop ended, `'failed'`
  for one that ended in an error, absent otherwise — and the core hands it to the observer's `onBusy(false, outcome)`.
  A plan the user (or the review runner) declined interrupts the turn too and is neither.
- `asksUserOf(entry)` — optional (spec 45). Whether an entry is a question to the user or a plan approval (Claude: a line holding an `AskUserQuestion` or `ExitPlanMode` call, which follows the text line). A maintenance turn holding one is taken over: the core draws its reply text, live (an `unfold` op) and on read-back. The turn's prompt stays folded.
- The decoder may declare `noteSent(line)`: the core hands it every line it wrote, in the backend's own
  format, for an answer that means something only against what was asked. Claude ends a turn it was told to
  stop with the same `error_during_execution` result a failed turn gets (measured), so claude-native's
  decoder draws that result as "Stopped." only when a Stop went out before it. It also keeps the turn lines
  written, because Claude never plays a local command back (#718): the decoder draws such a line itself.
- `appCommandOp(text)` — optional (#719). A line the APP answers instead of writing it as a turn: the op the
  core handles for it, or `null`. `sendTurn` asks it first, draws the line as the user's entry and hands the
  op to `handleOp` — no turn, no busy edge, never held. claude-native names `servers` for a bare `/mcp`, and
  the core answers that op through `serversCommand` + `serverList` (a pair, like the figures): the backend's
  rows in words — `{ name, scope, group, groupOrder, state, tone, needsSignIn, settling, tools, toolList, error,
  actions }`, `tone` one of `ok` / `waiting` / `failed`, `settling` true while a row is in a state that changes by itself (the view asks again then, #910) — handed to the view as a `servers` op, which opens
  them as a manager (#728); nothing is appended to the conversation. `actions` is `[{ id, label, confirm? }]`
  in the backend's own words, decided from the server's state and kind; the core runs one through
  `serverActionCommand(id, name, action, extra)` + `serverActionResult(response)` → `{ ok, error, authUrl }`
  (a pair, both or neither) and refuses an action that builds no request. `tools` is the view's own page and
  sends nothing. A server's config never leaves the backend. A backend that already holds the answer declares `serversNow()` on its
  instance (codex-native: the thread's `mcpServer/startupStatus/updated` states; asking would read the config and start a copy of
  every stdio server) and the core answers from it without a request, in place of `serversCommand` (either one, beside `serverList`). pi-native
  names `servers` for a bare `/mcp` too and answers through an internal list command of its runtime extension (#910).
  `mcpReloadCommand(id, { rows, previous, manual })` + `mcpReloadResult(response)` → `{ ok, error, added, removed, failed?, restart?, declined?, kept?, reloaded? }` (a pair, both or neither;
  `failed` rows are not held, `restart` names rows left as the session runs them (kept as held, told once, #910 T10), `declined` rows the session will not take at all (not held, told once, #917), `kept` dropped names whose running server is not the list's (not announced as dropped), `reloaded: false` says nothing was reloaded;
  spec 50, #910) is the live reload of the servers: `rows` are neutral (the core leaves the launch-given ones out), `null` is a
  reload of the runtime's own configuration; the builder is pure (the core calls it twice, probe and real), and the error text
  goes through `safeError` in `rpc-shared.js`. The descriptor's `mcpReload()` answer says what the core may do with it.
- `restorePointOf(entry)` + `restoreFilesCommand(id, { point, dryRun })` + `restoreFilesResult(response)` →
  `{ ok, files, insertions, deletions, skipped } | { ok: false, error, detail }` + `restoreContext({ sessionId, cwd, forkFrom, point })` →
  `{ found, forkAt, forkFrom, forkBlocked, edits: [{ path, at }] }` — optional, all four or none (#924, spec 55). The files a session edited, back to
  before one of its prompts, by the CLI's own means. The core stamps `restorePoint` on such a prompt; the undo is the app's. `forkAt` is
  the last message a fork that ends before the prompt keeps, handed to `buildLaunch` and `entriesFromTranscript`; `forkFrom` the session to
  copy when it is not this one. `files` goes out as the CLI answered it: the core refuses a list it cannot read whole. claude-native only.
- A `!` shell line, two ways (#643, #786). A runtime with a shell command of its own declares `shellCommand` +
  `shellResult` (+ `shellAbortCommand`): the decoder raises a `shell` op and the runtime runs the line and books
  its output (pi-native). One without declares `shellLineResult(line)` instead, and its `appCommandOp` answers
  `shell` for a composer line: the core runs the line itself (`src/app/agent-shell.js`, in the project's terminal
  shell), stops it on Stop and on exit, and hands the finished line to the next turn as `sendCommand`'s
  `shellLines` (`[{ command, stdout, stderr, exitCode, cancelled, truncated, failed }]`). `carriesShellLines(text)`
  may hold them back for a line that must not carry them. A finished line no prompt took goes out as a turn of its
  own once the session is idle: `sendCommand` then gets an empty `text` beside `shellLines` (#788). The format the
  model reads is the backend's; claude-native puts the terminal interface's own markup in front of the prompt
  (spec 32, "Shell lines"). Either way `backends-list` says `shellLines: true`, and the composer shows its shell
  mode only there.

**A CLI's own hook payload on the binding route is translated by its backend** (`readBindSignal`, #937): it answers the binding's neutral shape or
null. `buildLiveBinding` may answer a promise (Claude asks its CLI's version first, because an unknown hook name blocks an older one).

**The per-spawn hooks that exist, and the order they were added in.** `supportsLiveRebinding` +
`buildLiveBinding` / `releaseLiveBinding` (the terminal backends' busy/idle binding); `providesPromptTemplates`
+ `buildPromptTemplates` / `releasePromptTemplates` (#569 — the app's `/handoff` and `/plan` as Pi prompt
templates, spec 29); `providesRuntimeExtension` + `buildRuntimeExtension` / `releaseRuntimeExtension` (#568,
pi-native's marker and approval gate); `providesSessionResources` + `buildSessionResources` /
`releaseSessionResources` (#632/#634/#639, everything a session is GIVEN). All four predate the rule below,
and `spawn.js` calls each in a fixed order (resources before templates, so a source's name wins).

**A new per-spawn feature is a SECTION, not a hook pair (#632).** Everything a Pi session is GIVEN goes
into the resources extension (`src/backends/pi/resources-extension.js`), built through
`providesSessionResources` + `buildSessionResources` / `releaseSessionResources`. It sits beside the
extensions that make the app's own seams work (the live binding in terminal Pi, the runtime extension
above in `pi-native`) and the #569 template directory, and it is not one of those. The resources extension
composes sections: the `subagent` tool (#634) and the commands taken over from another backend
(`command-bridge.js`), each exporting its imports and its source text, and the composer merges them into
one `pi-resources-<tag>.ts`. MCP (#633) and hooks (#635) are further sections of that file
(`mcp-section.js`, `hooks-section.js`). Another
hook pair would be another file per spawn, another release on exit and another place to forget the quit
re-check after the await, which the spawn path already carries once.

**Per-spawn MCP injection is a QUARTET (spec 34).** `providesMcpInjection` (the flag) +
`buildMcpInjection({ dir, tag, cwd, servers, options, log })` → `{ args, env, cleanup } | null` +
`releaseMcpInjection(cleanup, log)` + `acceptsMcpTransports: ['http' | 'stdio', ...]` (a declaration, so the
core drops a row the CLI cannot take instead of writing a config it will reject). `src/app/mcp-inject.js`
composes it and names no backend. Every backend answers the flag, declining included
(`providesMcpInjection: false` with a comment naming why, and none of the other three), and the `mcpInject`
capability row says the same; `test/backend-parity.test.js` pins the shape. A template forwards the whole
quartet in `profileToDescriptor`: the declaration without the hook it promises would be a half. agy (a plugin bundle on disk) and Codex
(launch `-c` overrides, no file, token via an env var) are the consumers, and since #808 Pi and pi-native (a per-spawn
`-e` extension that registers http rows with Pi's own MCP client, `src/backends/pi/mcp-inject.js`; Pi's stdio rows stay
with its resources extension, so its `externalMcpTakes` names both transports and `acceptsMcpTransports` only `http`), and since #789 T10 so is the piped `claude-native`,
which reuses terminal Claude's `--mcp-config` file — the gate `providesMcpInjection === true` no longer excludes a transport
backend, and its injected tools are gated by its own `--permission-prompt-tool stdio` approval path. The registration carries tool GROUPS: besides `diff` there is a read-only `discovery`
group (list a project's sessions and handoffs across backends, read a bounded transcript view), offered on
agy, Codex, Claude, claude-native, Pi and pi-native through the `discoveryTools` option (spec 35, spec 37; Pi since #808),
and a `review` group on Claude, claude-native, Codex, agy, Pi and pi-native through `reviewTools` (spec 39, the last
four since #808; see the `reviewProfile` paragraph below), and a `tasks` group on the same callers through `taskTools`
(spec 41, #804; see the `taskProfile` paragraph), and a `browser` group on the same callers through `browserTools` (spec 52, #952), an `ssh` group through `sshTools` (spec 53, #954), a `context` group through `contextTools` (spec 56, #963; not agy, whose fill is unknown), and a `docs` group through `docsTools` (spec 59, #973). How a call to it reads in the
session flow is `src/backends/flow-app-tools.js`, asked by each flow reader before its own wording. The Claude family
declares no `diffTool`: its diffs stay on `--ide`. A backend whose running TERMINAL session can be handed a message from
outside answers `messageRunningSession({ sessionId, text, env, wanted })` → `{ ok, reason? }` (#912, only Codex: `codex queue`); the
core uses it for a late diff decision, a template forwards it, a pipe-driven backend has the app's own queue instead. A group opens only for a toggle the backend DECLARES in its
`configFields` — a stored value it never offers opens nothing (spec 37, O9).

**A first prompt on the command line is ONE hook, `initialPromptArgs(text)` (#888):** an array of strings appended last
on a fresh terminal launch, or `null`, answered by every backend (`test/backend-parity.test.js`). The core asks it in
`src/app/terminal/spawn.js` after the spawn mode is decided and declines on a resume, a fork, a pipe, cmd.exe and past
16 000 characters, and on what PowerShell 5.1, fish or nushell would alter and a quoted line past 30 000 characters; the
renderer then offers the text instead of typing it (spec 25, "How the first message reaches a new session").
Codex `-- <prompt>`, Pi `-- <message>`, Claude `-- <prompt>` and agy `-i` (declining a text that starts with `-`) answer,
each measured; Hermes declines (only its `chat` subcommand takes a prompt). The core appends the prompt after everything
else it adds, Claude's `--ide` included, or the flag is read as prompt. A template inherits it, and `scripts/managed-flags.js` asks it, so a flag it uses is audited.

**A prune is a flag and ONE hook, not a quartet (spec 36).** `providesMcpPrune` + `buildMcpPrune({ injectedNames, options, env, cwd, log })` → `{ args, env } | null`, composed by `src/app/mcp-prune.js`. There is no release half (launch arguments and environment only), so it is not a `HOOK_PAIRS` row; `test/backend-parity.test.js` pins the flag-and-hook shape separately. Every backend answers the flag, declining included, and the `mcpPrune` capability row says the same; a template forwards both in `profileToDescriptor`.

**A review target is ONE hook, `reviewProfile()` (spec 39):** `{ options } | null`, answered by every backend (`null` to
decline, with a comment naming why). The options are the read-only profile a review session starts with, in the backend's
own option keys (claude-native `permissionMode: 'plan'` and `promptSuggestionsOff: true`, pi-native `approvalGate: true`,
codex-native `approvalMode: 'never'`, `sandbox: 'read-only'`, `approvalsReviewer: 'user'`). `src/backends/review-targets.js`
(`reviewTargets`) is the one place that decides what is offered: a profile, a `transport`, an `rpc.assistantTextOf`, not a
template, launchable. The `review` capability row says the same; `test/backend-parity.test.js` and
`test/review-profile.test.js` pin both. A template does not inherit it (`NOT_INHERITED`).

**Idle maintenance is one hook and an `rpc` part (spec 45, #827).** `idleMaintenance()` answers `{ cacheClass, maxRefreshMs, warm, compact, callsCold } | null`, every backend answering, with the capability row beside it and the bound a measured number pinned in `test/backend-parity.test.js`; a template does not inherit it. A backend whose runtime keeps its own cache warm answers `warm: false` with `warmBy: 'runtime'` and a `warmNote` (#861, pi-native on Pi 1.5.1+): the schedule sends no refresh and shows the note; the answer may depend on the installed CLI, so tests pass the hook an explicit `{ exe }`. The `rpc` half declares `maintenanceCommand({ id, action, instructions })` → `{ line, endsBy: 'idle'|'answer', key, text, confirmedBy? } | null`, which words the action — `confirmedBy` names the op that proves an action whose end does not say whether it ran (claude-native's compaction: `compacted`, sent at `compact_boundary`; without it the schedule records "Compaction skipped") — and `usageOf(msg)` → `{ input, read, write } | null`, the figures of one model call. A runtime that acknowledges its turns may declare `answerStartsTurn(res)` → `true | false | null` (a turn is coming, none is, not said), and `promptTextOf(entry)` is how a maintenance turn with no key at send time is known when read back. The schedule is `src/app/idle-maintenance.js`; the gate and the quiet turn are `src/app/agent-rpc.js`'s.

**A task target is the same shape, `taskProfile()` (spec 41, #804):** `{ options } | null`, every backend answering,
the options a WRITING task starts with (claude-native `permissionMode: 'default'` with `permissionModeSent: true`, so
`--permission-mode default` is SENT — the stored default sends nothing, and an unconfigured Claude would start in auto
mode (#776) — plus `promptSuggestionsOff`; pi-native `approvalGate: true`; codex-native `approvalMode: 'untrusted'`,
`sandbox: 'danger-full-access'`, `approvalsReviewer: 'user'`, checked against the values Codex answers, spec 49).
`taskTargets` in `src/backends/review-targets.js` applies the review's rule to it; the `task` capability row says the
same, `test/task-profile.test.js` and `test/backend-parity.test.js` pin both, and a template does not inherit it.

**The Plugins manager asks two hooks, `listPlugins` and `listApps` (#803, spec 40)**, answered by every backend —
a function or `null` (`test/backend-parity.test.js`). `listPlugins({ projectPath })` → `{ ok, plugins: [{ name, scope,
state, path, brings }] }` is for a backend that can say what is installed AND whether it is on, read from its own
settings in its own folder (Claude `installed_plugins.json` + `enabledPlugins`, Codex `config.toml`); `state` is
`enabled` / `disabled`, `brings` neutral words (`skills`, `commands`, `agents`, `hooks`, `mcp-servers`) for parts the
backend has measured. A backend that declines is shown by `src/app/plugins-inventory.js` from its `listResources` rows of
kind `plugin` / `package` / `extension`, read one level through its own `expandResource`, with the state "not reported" —
never a guess. `listApps` is optional and nobody answers it yet. A driver forwards its owner's answers; a template does
not inherit them (`NOT_INHERITED`), because the consumer asks one entry per CLI.

**What a backend takes of a project's external servers is `externalMcpTakes` (spec 36, slice D):** `{ transports, cwd } | null`, answered by every backend (`null` = no channel; `cwd: false` = an entry with a `cwd` is not given at all, declined rather than stripped) and forwarded by a template; it also covers Pi and pi-native, which take servers through the resources extension without the quartet, and `test/external-mcp-takes.test.js` pins each answer against the real emitter.

**A select may declare where its choices come from** (`choicesFrom: 'sharedResourceSources'`, #632). A
backend's own folder cannot list other backends (reflex 5), so the core fills the choices at the
`backends-list` projection (`resource-sources.projectFields`) and every form reads the same list. A new
token there is core vocabulary. Add it to that module, never as a backend id in a descriptor.

## The session flow is a hook PAIR, and its reader runs in a worker (#826, spec 46)

`sessionFlow(row)` + `readSessionFlow(sources, opts)`, answered by every backend (`() => null` to decline: Hermes and agy;
`test/backend-parity.test.js` pins the pair and the `sessionFlow` capability row). The two halves live in different processes,
and that split is the rule:

- **`sessionFlow(row)` runs in main, on demand** (only when a Flow tab opens, never from the scan, the watcher or a list
  projection), so it does **no filesystem work**: it joins the transcript path through `transcriptPathFor` and answers the
  capabilities, the limitations and the `sources` a worker needs (`singleFileFlowAnswer` in `src/backends/flow-hook.js`). A
  backend whose answer would need a stat or a readdir makes the hook async instead. `flow-hook.js` requires nothing.
- **`readSessionFlow` is the reader, required LAZILY inside the hook** and run in `src/workers/flow-worker.js`: no Electron,
  no database, no synchronous fs, and the registry must not load a reader (`test/flow-snapshot.test.js`). It answers one
  neutral `FlowSnapshot` (`src/shared/flow-snapshot.js`), bounded by the shared primitives in `src/backends/flow-lines.js`.
- **The capability and limitation data is a module of its own per backend** (`<backend>/flow-capabilities.js`), read by both
  halves, so the descriptor and the reader cannot disagree.
- **What is shared, and what stays in the folder.** The matcher (`src/backends/flow-patterns.js`) and the destructive-command
  list (`src/backends/flow-command-patterns.js`) are shared: `rm` and `git` are command-line language, not a transcript format.
  How a backend FINDS a command, and every flag it derives from its own format (a hook block, a guardian verdict, a gate
  refusal), stays in `<backend>/flow-flags.js` (reflex 5).
- **A driver and a template forward the pair** (`profileToDescriptor`; claude-native and pi-native resolve through their
  owner's reader). A profile reaches the worker by its BASE backend's id, because the worker's registry holds the built-ins only.

## What a session changed: `reportsChanges` and a neutral accumulator (#870, spec 47)

A descriptor declares `reportsChanges` (`true`, or `false` with a comment naming why; the capability row `sessionChanges` says
`yes`, `limited` or `no`, and a `limited` answer says which half is missing). `test/backend-parity.test.js` pins every backend; a
driver and a template forward their owner's / base's answer. The core never calls a hook per transcript line: it reads
`row.changes`, which a parser fills or leaves absent.

- **`src/backends/change-events.js` is the shared accumulator** (requires nothing): edits per path, commits, pushes, a bounded
  pending-call map so a call counts only when its result arrives without an error, and the caps with `truncated`.
- **`src/backends/git-command-events.js` is git's own language**, shared for the same reason as `flow-command-patterns.js`: it finds
  `git commit` / `git push` in a command string (through `splitSegments`) and reads the SHA, subject and push outcome from the
  output. A Codex `bash -lc` payload goes in as the script itself, not the joined argv.
- **`<backend>/change-events.js` is the only place that knows the backend's tool names and result shape** (Claude, Codex, Pi).
  Hermes and agy decline. A shape nobody measured is not guessed (`docs/backend-formats.md`, "File edits, commits and pushes").
- **`position` is the one ordering key:** a byte offset of the transcript line for file backends, the message id for a store
  backend. It is comparable only inside one session id. The Claude loops take it from the buffer, not from a per-line
  `Buffer.byteLength`.
- **A parser that starts or changes what it emits is bumped with the other reporting parsers** (`.claude/rules/db.md`).

## A session's name: `customTitle` or `aiTitle`

A parser puts a title into `customTitle` only if it may compete with the name given in the app: Claude's `/rename`, Pi's `/name`. The scan
weighs the two (`src/db/session-name.js`, #961). A generated one goes into `aiTitle`, which never becomes the name. Two titles go into the
summary on purpose and claim no name: a Codex thread name, although the user gave it, and Hermes' `title`.

## The session's text per turn: `reportsTurns` and `row.searchTurns` (#951)

A descriptor declares `reportsTurns` (`true`, or `false` with a comment naming why; pinned in `test/backend-parity.test.js`, a
driver forwards its owner's answer and a template its base's). A reporting parser (all five) puts
`searchTurns: { from, base, through, turns }` on **every** row: **replace every turn numbered `from` or higher with these**. `from: 0,
base: 0` is a full report and always applies. Any other applies only if `base` is the stored `through`; if not, a report was missed and
a full read is due. So a row with nothing new carries an EMPTY report (`turns: []`), never no field. It is the only text the search has of a
session (`.claude/rules/db.md`, "A scan's writes"): what a parser leaves out of it nobody finds.

- **`keepOldSearchText(text)`** says what to keep of the search text an older version stored, for a session whose transcript is gone; every backend
  answers it (`''` where tool output cannot be told apart).
- **`src/backends/turn-text.js` is the shared accumulator** and knows no format. The parser feeds it each complete line through the
  `messageOf` of its own `turn-digest.js`, required on first use because the digest requires the parser. Do not read the format a second time.
- **A digest says how many turns open before its first message** (`digestOf` / `digestOfTail` there): `opened`, counted from the session's start or from the turn at
  `since`, or `null` when no prompt was read. `readSession` numbers its turns by it and answers `n: null` for `null`; never put a guess there (spec 35).
- **It keeps the open turn and what closed since the last report, nothing older.** So `forceChanges` reads the file in full once
  turns were reported. A row the store never takes (removed project, two files of one id) would cost that on every scan:
  `createFullReadGate` lets it happen once and then passes `turnsAsDelta`. Keep both in a new scan loop, and ask the gate only for a
  file that is read: asked before the unchanged-file skip, two files of one id are read in full on every scan.
- **Call `report()` only for a row that is handed on**, it counts as sent.
- **A change to `messageOf` or to the turn rule bumps the parser** (`.claude/rules/db.md`, "Bump a parser").
- **A long report is stored in pieces** (`splitReport`); `to` names a piece's last turn, and `through` is empty until the last one.
- **A Claude row names its transcript in `source`** (not stored), the others in `filePath`: that is whose text the index holds.
- **Where the past can change (Pi, Hermes, agy) `diffTurns` compares** the turns with a hash per turn sent before. `through` is then a
  hash over all turns (a string), not a place: a rewind or an answer rewritten in place can leave the place as it was. Such a report
  may have no turns and still take some away; "nothing new" is `through === base`, never `turns.length === 0`.
- **A store without byte offsets goes through `readStoreTurns`**: it reads from the open turn on, if count, last id and size of the
  lines before it are unchanged. A read that failed answers a gap by itself (`base: 'unread'`), never an empty session.
- **A db store's memo and gate** are `_dbReadState` and `dbFullReadGate` in `src/backends/parse.js`, bounded like the files' own.

## A session whose folder is gone: `resumeCwd` (#862)

A CLI that asks its own question about it (Pi 1.5.2: Continue, Fork or Cancel) cannot be answered by a terminal that is not looking or a pipe. The descriptor
declares `resumeCwd: { read(file), continueIn({ file, storedCwd, cwd }) }`; `app/terminal/missing-cwd.js` decides "gone" (network paths of unknown shares are never touched) and runs the
continue, the spawn path refuses with `cwdGone` and the renderer asks. A fork is the backend's ordinary `supportsFork` path. A backend that declares nothing is not asked; a template forwards it. Spec 30 has the measurements.

## A session of another account: `resumeAccount` (#927)

The same shape for a CLI that stops at "this session belongs to another account" (Claude: a terminal dialog that fires
no hook and no OSC 9, so the tab only says Running; over a pipe the same stop is rolling out). The descriptor declares
`resumeAccount: { async check({ file }) → { foreign } | null, launchEnv }`. `app/terminal/spawn.js` asks it on a resume
and on a fork, bounded by `ACCOUNT_CHECK_MS`, with the environment the app and the backend give the CLI (so a
`CLAUDE_CONFIG_DIR` there names the login compared), and treats a throw, a timeout or `null` as "launch as before". A
foreign launch is refused with `accountMismatch` (`fork` says which kind) and the renderer asks: a resume through
`showAccountMismatchChoice` (Continue retries with `accountChoice: 'continue'`, Fork forks with `accountChoice:
'fork'`), a fork through `confirmForeignFork` in `launchNewSession`. Only a launch with the matching answer carries
`launchEnv`: the owner's decision is that the switch is sent on an explicit choice per launch, never as a default and
never silently (#927 E4), and that holds for a fork too, although the copy is what the CLI itself would offer. The
check reads on the launch path, so it is async-only and bounded. Left unasked: a login the check cannot read (an API
key, a timeout, a template's own `CLAUDE_CONFIG_DIR`), where the CLI's own dialog still waits and the tab says Running.
Claude's reading and the measurements are in `src/backends/claude/session-owner.js` and `docs/backend-formats.md`;
claude-native and a template forward the hook.

## A question the CLI asks at start that nothing reports: `startupPrompt` (#935)

When the app cannot answer a start question for the user (Claude's "Adding a new directory" for an untrusted
`--add-dir`: no variable or flag answers it, and trusting the folder on the user's behalf was ruled out), it says the
session waits. The descriptor declares `async startupPrompt({ options, env, cwd }) → { promptKind, folders } | null`;
`app/terminal/spawn.js` asks it for a TERMINAL launch only, with the launch's own options, folder and FINAL
environment (a frozen copy taken after the user's and a template's layers, so a Claude home they name is the one read),
never awaits it on the spawn path, and once the session exists delivers `{ kind: 'waiting', prompt_kind }` through
`ctx.deliverBindSignal`, the path a binding's `waiting` edge takes. So the attention rules hold as they are: a focused
tab gets the caption across its terminal (#615), a tab the user is not looking at gets "Needs you" in the inbox, and
looking at it settles the flag. Claude answers it from the trust rule of `describeProjectTrust` (`claude/startup-prompt.js`);
claude-native declares nothing, because `-p` starts with the folder. A template forwards the hook. A wrong "waiting"
on a running session is worse than a missed one, so the hook fails toward silence: it answers nothing off Windows (only
measured there, and the rule has no parents elsewhere) and nothing for a network path, which the rule's synchronous
real-path walk would otherwise touch on the main thread (#780).

## What an isolated home is given: `prepareIsolatedHome` (#938)

Called by the spawn path before every launch with the global settings; `null` on every backend but the Claude family. It
works only with the store override set, stays synchronous (sessions restored at once share one store), and takes back only
what its state file says it added. A setting of that kind is an `integrations` field with `isolatedOnly: true`, not a
`configFields` option: the store is one for all sessions, so a per-project or per-session value would contradict itself.
Claude's levels and what each writes: `docs/demo-env.md`; the measurements behind them: `docs/backend-formats.md`.

## "Is something else already running this session?" is THREE hooks (#172, #607)

`liveOwnersCached()` reads a cache and **never spawns**; `refreshLiveOwners()` is the one that costs a
child process. The split is what lets the spawn path ask on the click for free — only Claude declares
them (`claude agents --json`, ~0.4 s), and a backend that cannot answer declares neither and keeps
today's behaviour. `app/live-owners.js` polls, filters out sessions **this app** is running (ours is not
"elsewhere") and broadcasts; the sidebar marks the row, the spawn path asks before opening a tab.

**The third is `liveOwnerStopTarget(owner)` (#607): WHICH process may be ended to free this session.** It
answers a pid or `null`; the core does the killing (`sessionShutdown.stopForeignPid`, the same
`taskkill /T` the quit uses), so no part of how a process dies lives in a backend folder and no part of
which process may die lives in the core. A backend that does not declare it offers no button, which is
every backend but Claude today.

Three things about it that were paid for:

- **It is the REPORTED pid and nothing else.** That pid is the leaf of a chain — `claude daemon run`
  spawns a `--bg-pty-host`, which spawns the process holding the session — and walking up it to take the
  daemon is the obvious next thought. Measured: killing the leaf took the host and the daemon with it (a
  `--origin transient` daemon belongs to one agent and exits when it has none), the session left
  `claude agents --json` at once, and the other background agents were untouched. Walking parents would
  in another shape have found a daemon hosting sessions nobody asked about.
- **`stopTargetFor` in `app/live-owners.js` is the ONE asker**, and the poller and the spawn guard both
  go through it. They stamp `canStop` onto the same owner from two different modules, and the dialog they
  both open would otherwise offer different buttons depending on which route caught the conflict — which
  is exactly the defect #606 had just finished fixing one field along.
  **It also asks whether the process still EXISTS** (`process.kill(pid, 0)`, one syscall), because a pid
  out of that list can be a minute and a half old — a 45 s poll over a 60 s cache — and a button offering
  to end a process that exited yesterday describes nothing. That is not a guarantee and is not treated as
  one: `stopOwner` asks the question again at the press, and there it deliberately asks only whether the
  backend can NAME a process (`requireAlive: false`), because "names nobody" and "names one that has
  since exited" are a refusal and a success and a helper collapsing both to `null` reports the first for
  the second.
- **The renderer names a SESSION, never a pid.** `live-owners:stop` looks the owner up in main's own
  published snapshot and asks the descriptor for the pid. A window that could name one would make the
  IPC surface "kill anything you like".

Three things that were paid for once each:

- **The cache TTL must be LONGER than the poll interval.** At 15 s against a 45 s poll the guard was
  unreachable for two thirds of every interval — measured, with a real resume spawning anyway. Both
  constants carry a note pointing at the other.
- **The list is not a verdict.** A background agent listed as `blocked` resumed perfectly well. It says a
  process is *associated* with the session, so the app asks (fork / resume anyway / cancel) instead of
  refusing — a confident refusal of a session that was free is the worse failure.
- **The two entry shapes differ**: a background agent reports `state`, an interactive one has a pid and
  reports `status`. Normalise in the backend folder, never at the reader.
- **A kind says which keys an entry ALWAYS carries, not which it can only carry (#606).** A background
  entry turned up with a pid, a `status` AND a `state` — an agent this app had launched and left running,
  hosted under a `claude daemon run` process. So nothing reads the kind to decide whether to look for a
  pid, and the pid is named wherever there is one: the main process was withholding it while the
  renderer's own dialog showed it, which is two answers about one owner. Measured: killing that pid took
  the daemon chain behind it with it and freed the session, and left the other agents alone.

## Don't hardcode a backend id outside its own folder

`src/main.js` / `src/app/**` / `src/watch/**` / `src/index/session-cache.js` / `src/renderer/**`
contain no backend id **in a branch or a composed path**, and must not gain one. They do `require` Claude's
readers directly (`session-cache.js`, `main.js`, both workers) — the documented exception named above, not
a violation. The core reads no backend's format and hardcodes no `~/.claude`
path; `test/backend-path-neutrality.test.js` is the guard for the last one (a hardcoded store PATH is
a backend id the id-hunt cannot see). `test/backend-integrations.test.js` guards the renderer — **only**
the renderer, from a hand-listed file map; nothing hunts ids in the main process, so there the rule is
prose and the reviewer is you.
The same migration ran through `src/projects/projects.js` under #211, which is CLOSED — what is left
there is the absence of a GUARD, not open work. Treat an id you find there as a defect to remove.

The one place this paragraph is knowingly not true today is the pre-#161 legacy default — see the
exception under the two honest answers below before you "fix" a `|| 'claude'` in main-process code.

**Reaching for a backend id nobody named? There are exactly two honest answers** (#212/#225), and
the code must say which:

1. it is **reading a record from before the multi-LLM era** — a template with no `backendId`
   predates #161, when a template was always Claude. Bind it to a named `LEGACY_TEMPLATE_BASE` /
   `LEGACY_SESSION_BACKEND`.
2. it resolves to a backend that **can actually launch** — and the two processes answer that with
   different functions, so name the one that exists where you are standing.
   In the **renderer**: `firstLaunchableBackendId()`, a window global defined in
   `src/renderer/backends/backend-registry.js`. It answers `''` when nothing is launchable, and `''`
   must not be turned back into an id.
   In the **main process**: `backends.getDefaultLaunchTarget()` (`src/backends/index.js`) — the stored
   choice, then Claude if it is launchable, then whatever else is; `null` when nothing is, and `null`
   must not be turned back into an id either. `firstLaunchableBackendId` is **not** reachable here
   (`grep -rn firstLaunchable src/ --exclude-dir=renderer` finds nothing), so a rule or a comment that
   sends main-process code to it is sending it nowhere.

`|| 'claude'` as a **live launch target** is neither: Claude is disablable (#162), so it hands back a
backend that cannot spawn.

**The one exception, written down so nobody has to either break this rule or "fix" correct code to
obey it.** Answer 1 — a NULL `backendId` on a row written before #161 was a Claude session — is spelled
as the bare literal `|| 'claude'` in main-process code today: `src/main.js`, `src/app/terminal/spawn.js`,
`src/index/index-worker-client.js`, `src/index/projects-view.js` (`grep -rn "|| 'claude'" src/` is the
list; a count written here would be stale by the next split). Every one of them is answer 1 and is
correct. The NAMED constant exists beside several of them already — `LEGACY_SESSION_BACKEND` is defined in
`src/app/terminal/spawn.js`, `src/index/projects-view.js`, `src/index/index-writes.js`,
`src/session/session-transitions.js` and the renderer's backend registry (`grep -rn
"LEGACY_SESSION_BACKEND =" src/` is the list), with `LEGACY_TEMPLATE_BASE` for a template's base — and
the bare literals still stand next to it in the first two and elsewhere. Two things follow, and they pull
in opposite directions on purpose:

- **Do not go replacing them as a drive-by.** Renaming them is a decision of its own; it is not a side
  effect of touching the line above one, and a diff that does it while doing something else is the shape
  this repo has already paid for.
- **Do not read their existence as permission.** A NEW one binds the named constant and says in a
  comment which of the two answers it is — because nothing in the main process will tell you if you get
  it wrong.

## A file-mode backend composes `src/backends/file-store.js`

It does not copy the walk. Discovery, `watchTargets`, the birth-time `matchLiveSession` and the
suffix `liveRefFor` are the same code for every backend that keeps one transcript per session;
declare `root` (lazy), `matches`, `parseSession` and `refSuffix` and take the rest. `findOnPath`
lives there too (PATHEXT — the npm CLIs are `.cmd` shims).

**`readFileTail` is there for the same reason** (#495), and it is the synchronous one — for a worker or a scan; `readFileTailAsync` below is the one for a launch path. Two backends read a fact out of the END of a
transcript that grows to tens of megabytes — Codex' rate limits and Claude's prompt queue — and both
are asked while the user is waiting. One implementation, because reading the whole file for a question
about its last few kilobytes is exactly the shape this repo has watched get fixed in one backend and
kept in its twin. It reports whether the view is `partial`, and **that answer is load-bearing**: a
caller whose question cannot be answered from a fragment has to notice and read the file.

**`readFileTailAsync` is the one for anything asked while a launch waits** (#754). Same window, same
`partial` answer, same `MAX_TAIL_BYTES` cap (a caller cannot ask for more), on `fs.promises`. Use it wherever
the question is put on the main thread's path rather than in a worker: `readFileTail` blocks the event loop for
the read, which is fine in a scan and not in a spawn. A hook that reads a transcript uses the async form only.

**`resumeLaunchOptions(row, {projectPath, env, launchOptions})` (#754)** answers `{ options: { <key>: value }, label, notice? }`
or `null`: the launch option a resume of this session should carry. A patch, so the option key stays in the
backend (`model` today, a model and its `provider` for Pi) and the core names none; it is applied as a unit, and a
`null` value clears that key. The core (`src/app/terminal/resume-options.js`) asks it once, from the spawn path
of a resume that is not a fork, awaits it with a short timeout, and treats a throw, a timeout or `null` as "launch
as before" — so the hook is **async-only**: its one read is a bounded `readFileTailAsync` tail, the cached row
answers only where the tail names nothing, and no synchronous fs call (settings reads included — a hook may read settings asynchronously) may sit on its path (the
parity guard sees only the hook's own body, so check the helpers it calls by hand). Answer only a value that is
safe as an argv element, and decline (`null`) where the transcript's value is not one the CLI takes back
(a template's remapped alias, a model the account cannot use). A template does not inherit the hook. The
spawn path says `notice` once, through the session's own notice path, only for an answer that was applied. The
BACKEND words it (English, short, naming the model as the user would recognise it) and sets it only when the launch
really changes against what would have happened without the hook, given `ctx.launchOptions`: Claude and Pi restore
the last model themselves, so they speak only when a sent model differs; Codex does not, so it speaks whenever the
answer differs from the sent model, an empty one included. The core composes no wording.

## A probe goes through `src/backends/cli-probe.js` (#532)

Running a CLI just to read what it prints — `agy models`, `pi --list-models`, `claude agents --json`,
`tasklist` — must close the child's stdin, or a CLI that reads standard input before answering waits
for an EOF that never comes and the probe burns its whole timeout.
**And what it says when it fails goes through `cliComplaint`** (#540): a spawn errno names the executable
it failed on, and a CLI's own stderr can be a stack trace full of absolute paths — both used to reach the
message a user reads. It hands back the CLI's first line, capped, or `null` when that line looks like a
path, and the caller words its own sentence. **The two call shapes need different
fixes and that is the trap**: `spawnSync`/`execFileSync` honour a `stdio` option and take `PROBE_STDIO`,
while `execFile` silently IGNORES one (Node passes `spawn` an allow-list without it) and has to be
wrapped — `closeStdin(execFile(...))`. `test/cli-probe.test.js` sweeps this directory for both forms, so
a new probe that skips them fails there rather than in a user's model picker.

**The module stays here (#541).** Shell discovery had the same open stdin pipe, and moving `cli-probe.js`
somewhere `src/app/**` could import it was the obvious answer. It was refused: the header's scope
sentence is what the sibling sweep rests on, and an app module importing from a backend folder is the
direction this file spends a section forbidding. `src/app/terminal/shell-profiles.js` closes its own
stdin instead, with a comment naming this module — spec 9's decision 11 is the record.

**And a probe that FAILED has not measured anything** (#546). Pi collapsed every failure of
`node --version` into `null` and read that as "no node on your PATH at all", so a call that ran out of
its 3 seconds under load — 12 of 60 while the suite ran — told a user with Node 22 installed to go and
install Node, and held that for five minutes. Two rules come out of it:

- **Absence is the claim that needs the evidence.** Only a spawn that could not find the binary
  (`ENOENT`) proves there is none; a timeout, a kill, a permission error, a non-zero exit, output that
  does not parse — all of those are "could not be answered", and the caller keeps today's behaviour
  rather than asserting a fact. Do NOT invert this into a match on `ETIMEDOUT`: that names the one
  failure someone happened to observe and asserts absence for every other one. `null` means no
  information here, the way it does in `claude/live-agents.js` and `readTurnQueue` (#530).
- **A cache is for an answer.** An unanswered probe is held for seconds, not minutes — long enough that
  the 15-second scan does not shell out on every pass (#155), short enough that one unlucky exec does
  not decide the next five minutes. Pi keeps both numbers side by side with the reason for each.

**A descriptor's `probe()` is asked on every `backends.list()`, which is on the scan path, switched on or
not** — so it stays a PATH walk. **And a stale answer is renewed off the caller's path (#722):** the walk
measured 45-95 ms per backend with 93 PATH entries, and every caller that came less often than the 15 s cache
lifetime paid the whole roster synchronously — the 45 s live-owners poll held the main thread for up to 1.35 s.
`availability()` in `src/backends/index.js` returns the last answer and renews it off the caller's path; only a
backend's first answer is taken synchronously. **The renewals are a queue, one `setImmediate` per backend,
each taken after the last has finished (#750).** A `setTimeout(..., 0)` per backend looked spread out and was
not: the roster goes stale together, and Node runs every expired timer in one timers phase before it polls
I/O, so the whole roster ran back to back (1.1-1.6 s) and Claude Code dropped its 1 s hook request to us.
And `findOnPath` answers from a short-lived listing of the PATH directories (`pathIndex` in `file-store.js`),
not from one stat per directory per PATHEXT extension — ~27 ms for every directory against 45-100 ms per
name. The spawn path drops that listing before `probe({ launch: true })` (`forgetPathListing`), so a CLI
installed a moment before the click is not refused for the listing's lifetime. Do not "simplify" either
back: not to a blocking refresh, not to timers, not to the stat walk. A caller that needs `isLaunchable` for
each row of a `list()` it already holds reads `status` and
`enabled` off those rows instead (`answeringBackends` in `src/app/live-owners.js`). A check that needs a child answers only `probe({ launch: true })`, which
the spawn path passes when a session is about to start, and may return a Promise there (the spawn path
awaits it and re-checks for a quit afterwards). claude-native reads `claude --version` that way (#660);
in `list()` it cost every Claude user a synchronous child on the main thread after each auto-update.

The siblings were swept: agy, Codex and Hermes `probe()` only resolve a path (no child, nothing to
collapse), and the two model probes got the same fix under #540. `src/vcs/git.js`'s provider probe still
has the shape — any failure of `git --version` becomes "git was not found on PATH", cached for the life
of the process — and it is outside this rule's directory.

## `configFields`: a default describes what the CLI does anyway — it is NEVER sent

It is what a control shows when nobody has said otherwise, not a value to put on the command line.
Only what someone actually chose reaches the argv. Every non-empty default used to be seeded into the
launch, so a plain Codex session carried `-a on-request -s workspace-write` although the user had
chosen neither, overruling their own `config.toml` in silence. **Write a default that matches what
that CLI already does** — it is a description of the CLI, not a wish.

A field's `description` is ONE short sentence; the reasons and edge cases go in `more` (plain text, no markup), shown behind
the "?" toggle. `test/settings-short-text.test.js` enforces it (spec 26). The app tool toggle texts live once, in
`src/backends/app-tool-texts.js`.

`test/backend-config-fields.test.js` also refuses a declared option that changes nothing (a control
that lies), unless it says why: `appliesAt: 'spawn'` (`app/terminal/spawn.js` applies it, not the
argv), `requires: '<other>'` (meaningless on its own), or `appliesAt: 'runtime'` (#731: the core reads it
while a runtime-driven session runs, through a key of the `rpc` half that `src/app/agent-rpc.js` reads — the
test checks both). A runtime-read option has no per-session value and says `perSession: false`, which keeps it
out of the Configure dialogs and the template editor. Its field type may be `lines` (a text area, one entry
per line, stored as the text).

**And the mirror of that: an option `buildLaunch` READS must be declared** (#562). Claude honoured
`appendSystemPrompt` for months with no field naming it — no settings page offered it, no scope stored
it, the Configure dialog could not set it, and its one caller (the schedule creator) left with #246. An
argv path nobody can reach states a capability the app does not have, so it goes, unless a caller that
is not the settings screen sets it — and then that caller is the declaration and is named where the
option is read. The guard is a subtraction, not a list: `declaredFlags` (the launch shapes, the
live-binding hook and the declared fields) taken off `managedFlags` (the same, plus an options object
that answers everything), with the core's `SENT_ELSEWHERE` as the one door. What is left is a flag
gated on a key `configFields` never named — `test/backend-launch-flags.test.js`, pinned against a stub
so the check can still fail now that no real backend trips it.

**And the flag has to EXIST — nobody's list can answer that** (#548). Hermes shipped a `checkpoints`
toggle emitting `--checkpoints`, which bare `hermes` does not take (it is a flag of its `chat`
subcommand), so every session launched with it on died at spawn. Nothing caught it because
`scripts/check-*-help.js` compared the CLI's help against a hand-typed `MANAGED` set: a flag can be
missing from the CLI **and** missing from that list at once, and the audit stays green. The set is
derived from the descriptor now — `scripts/managed-flags.js` runs `buildLaunch` at every launch shape,
with every option at a value that reaches the argv (and an options object that answers everything, so a
branch no `configFields` entry declares is still seen), plus every spawn-applied builder a descriptor declares (`buildLiveBinding`,
`buildPromptTemplates`, `buildSessionResources` — the script's header is the list). **Write the flag, and
the audit covers it; write a list, and it does not.** The one hand-written door left is a script's
`SENT_ELSEWHERE`, for a flag the CORE adds outside the descriptor (Claude's `--ide` after the MCP
bridge, Pi's `--list-models` probe) — each entry names where it is sent, and a test checks that file
really sends it. A flag a help line only MENTIONS is not advertised: the extraction reads definition
lines, because scraping every `--word` made four Claude flags "advertised" by other flags' prose.

**And a CLI can retire a VALUE while keeping the flag, which every check above walks straight past** (#617).
Codex dropped `untrusted` and `on-failure` from `--ask-for-approval`; the flag never moved, so
`npm run backends:help-check` stayed green while a session started on either value died at spawn with exit
code 2. Two halves, and both are the backend's:

- **`retiredChoices: { <dead>: <surviving> }` on the select field** says what a setting saved under the dead
  value becomes. The core rewrites the stored value — `app/settings.js`, once at startup over the global
  blob, every project blob AND every template's own options in `profiles.json`, and again at the settings
  BLOBS' write door so an Apply from a stale form cannot put it back. The template editor has no such door:
  its own select offers only live values, but `profiles.save` validates a shape and not a vocabulary, so a
  caller that is not that editor can still store a dead one — and it is the next start that corrects it.
  Never a fallback at launch: a substitution
  the settings screen does not show is a control that lies about what it sends. The MAPPING is a judgement
  and is argued where it is declared — `on-request` is the strictest policy Codex still has and `untrusted`
  was stricter, so the rewrite loosens what the user asked for, and it is taken because the alternative is a
  session that cannot start.
- **The audit compares the choices against the CLI's own declaration** (`auditChoices` in
  `scripts/managed-flags.js`, wired into all five help checks). Which flag and value each choice produces is
  DERIVED by running `buildLaunch`, like the flag set beside it. Only a machine-readable enum is read — clap's
  two spellings and commander's `(choices: …)`; a description SENTENCE is not parsed, because a list scraped
  out of prose either invents a dead value or hides a real one. A field whose CLI only writes prose goes in
  that script's `CHOICES_NOT_ENUMERATED` with its reason, and a stale entry fails.

**Options cascade PER OPTION**, and every level stores only what it marked as set:
`backend default → global → project → template`. Without that marker, "not set" cannot be told from
"deliberately empty / off", and an option whose default is ON could never be switched off. The
Configure dialog sits on top as a per-session override; its markers start ticked, so opening it and
pressing Start changes nothing.

## Adding or changing one → run `npm test`, then check the siblings

`test/backend-parity.test.js` asserts the properties every backend must share (an availability probe;
an honest `supportsFork`; all three identity hooks if it names its own sessions; a versioned
incremental parser). It exists because the same defect got fixed in one backend four separate times
while its siblings quietly kept it — **fix a backend, check its siblings**.

## `src/projects/**` and `src/servers/**`

Migrated to dedicated path-scoped rule `.claude/rules/projects-and-servers.md`.

## `src/vcs/**`

Migrated to dedicated path-scoped rule `.claude/rules/vcs.md`.

## Session data sources

`~/.claude/projects/**/*.jsonl` via `src/session/derive-project-path.js`,
`src/workers/scan-projects.js`, `src/index/session-cache.js`,
`src/session/session-transitions.js`, and Claude's own readers in `src/backends/claude/`
(`session-reader.js`, `store-indexer.js`).

Store roots are overridable per backend (`SWITCHBOARD_STORE_<BACKEND>`), and where the CLI *writes*
is a separate thing (`cliHomeEnv`) — see `docs/ai/running-and-data.md`.
