---
paths:
  - "src/db/**"
  - "src/index/**"
  - "src/workers/**"
  - "src/perf.js"
---

# Persistence & indexing

## Layout

`src/db/db.js` is a **façade** (#217, down from 1997 lines) over modules named after what they hold —
same exports, so `require('../db/db')` is unchanged and no caller outside `src/db/` cares.

- `connection.js` (DATA_DIR + the one handle), `schema.js`, `migrations.js`
- stores: `meta-store` (what the **user** decided), `session-store` (what the **scanner** derived),
  `search-store` (FTS5), `tags-store`, `tasks-store`, `settings-store`, `stats-store`,
  `timeline-store` (what HAPPENED to a session, over time — #396; its shape and both retention limits
  are in `timeline-record.js`, outside it for the same reason `stats-queries.js` is outside `db.js`),
  `worktree-store` (a directory seen to be a git worktree outside the layout, and its repository — #757;
  an OBSERVED fact, kept apart from `meta-store` because the user decided nothing there; beside it in its own
  table `app_worktree`, the checkouts the APP created for a task — #805, a row there is the owner marker, and the
  app removes no worktree without one),
  `maintenance-store` (the turns the app itself sent to an idle session — #827, spec 45; read back so one is not drawn as the user's.
  Beside them the session's own idle override in `session_meta.idleOverride`, a USER choice read back on resume; its pure
  shape is `idle-override-record.js`),
  and in `meta-store` the context window a CLI reported (`session_meta.reportedWindow`, #931, shape in `reported-window-record.js`):
  it comes from a hook and no scan can bring it back
- `legacy-handoffs.js` — the handoff library's old table, and only the two calls that empty it (#468).
  Its statements are prepared INSIDE its functions, unlike every store beside it: after the first
  successful export there is no table to prepare against, and a fresh database never had one
- `project-refs.js` — a project's footprint moved atomically across the stores that key on its path —
  read them off `renameProjectRefsTx` rather than counting them here; #468 took one away
- `compact.js` — the merge + reclaim statements (#430). **The order is the point**: `optimize` frees
  pages into the freelist without shrinking the file, the vacuum is what gives them back. Measured on a
  102 MB install: 85% of the file was unmerged FTS segments, and the pair took it to 17.5 MB. WHEN this
  runs is a question about the app, so the policy is `src/app/db-upkeep.js`, not here.
- helpers predating the split: `sqlite-busy-retry.js` (wraps every write; **not** usable inside an
  open transaction — that is why `project-refs.js` takes the stores' raw statements),
  `search-query-util.js` (the MATCH cap shared with the search worker, #79), `stats-queries.js`
  (the Stats SQL, Electron-free so it can be tested)
- `saved-variable-order.js` (#676) — the one rule for renumbering the saved variables' manual order from a
  possibly stale list, kept out of `settings-store.js` for the same reason: no test loads a module that
  opens the database (below), so a rule a store applies and a test must reach is a pure file beside it

`src/index/session-cache.js` is a **façade** (#199) over `index-writes.js`, `projects-view.js` and `worktree-dirs.js`
(its own `require` lines are the list). The two worker clients, `index-worker-client.js` and `search-worker-client.js`, are
required by `src/main.js` directly; `folder-index-state.js` is reached through `index-worker-client.js` and the Claude
store indexer; and
`context-window.js` is the per-pass context-window resolver the sidebar build and the Flow tab share. **List the directory
rather than trusting this paragraph** — the same reason `.claude/rules/main-process.md` gives for `src/app/`. The workers
themselves are `src/workers/`.

**`src/workers/flow-worker.js` is not an index worker** (#826, spec 46). It is one short-lived worker per Flow request,
started and terminated by `src/app/session-flow.js` (terminating it IS the cancel), and it loads the backend registry and
nothing else: no database, no Electron, no log. Its rules are `.claude/rules/backends.md` ("The session flow is a hook
PAIR") and spec 46, not this file.

`worktree-dirs.js` is the odd one and says so in its own header: it reads the FILESYSTEM, not the
database, and it is the third source a sidebar row can come from (#594) — the worktrees a **visible**
project holds on disk, so one with no sessions still has a row and somewhere to start a session.
"Visible", not "listed", and the distinction is the one this repo keeps making elsewhere: a hidden or
auto-hidden project's worktrees are dropped one function later, so walking them is work thrown away.
It carries a floor of its own because it is the shape #521 and #590 each paid for once.

**Two seams, not one, and each has a rule.** The WRITE side is `refreshWorktreeDirs` on the façade, which
main's post-reconcile upkeep drives — and **its return value is a push condition**, not a status: it says
whether the ANSWER moved, and main pushes `projects-changed` on that as well as on the sweep's own
`changed`, because the sweep notifies only when the INDEX moved and a new checkout moves no index at all.
A caller that drops the result re-creates a row that is correct in the payload and never rendered.
The READ side is `list()`, called synchronously by `projects-view.js` while it builds a payload somebody
is waiting for — which is why the module keeps no filesystem call on that path.

Two placements that look like oversights and are not: the register read lives on the **façade**
(`_getProjectStates`), so the module stays a leaf with no database in it; and `projects-view.js` requires
it as a **sibling, deliberately not through ctx**, because every test hands that file a partial ctx and a
missing entry there would make the third source silently vanish instead of failing.

## `migrations.length` IS the schema version

One array, one file, **append only** — never insert, reorder or edit a shipped entry; retire one as
a no-op `() => {}` in place. Not a bug: a corrupted user database.
`test/db-migrations.test.js` pins every shipped entry by fingerprint (appending is free).
A test that reaches its migration as `migrations[migrations.length - 1]` breaks the day the next one is
appended: find the entry by its content (a table or column it names), never by position.

Schema changes live here, **not in `db.js`**: the CREATE TABLEs and CREATE INDEXes in `schema.js`,
the migrations in `migrations.js`.

## `schema.js` is a BASELINE, not the final shape

`applySchema` then `runMigrations` runs on *every* database including a brand-new one (version 0 →
all of them run), so both paths converge. A column **or index** a migration adds does **not** have to
be repeated in `schema.js` — the codebase does it both ways
(`idx_session_cache_parent`/`_backend` live only in the migration,
`idx_session_cache_projectPath` is in both), and either is correct.

## A store is required BELOW `runMigrations(db)`

It prepares its statements at load, so requiring it at the top dies on a **fresh** database with
`no such table:` while every existing install is fine. `test/db-store-load-order.test.js` guards it.

## No test loads `db.js` — a green suite says NOTHING here

db.js opens the app's own database the moment it is required (`DATA_DIR`, above), so no test requires it. Since #843
better-sqlite3 is 13.x, an N-API module that plain Node loads as well, but that changes nothing here. Verify with
`scripts/db-probe.js` under `ELECTRON_RUN_AS_NODE=1` (the runtime the app uses), against a **copy** of a real DB **and** an empty one — several of the bugs
found during #217 were visible only on the fresh one.

An **appended migration** is verified with `scripts/db-migrate-probe.js` (same invocation, same
copy-of-a-real-DB rule): it must show the database moving exactly one version, the register seed
still taking effect, and an already-current database firing nothing. Every migration swallows its own
throw, so "it ran" is not "it did something" — that probe is the only thing that can tell the two
apart, and it sat broken from #193 to #224 because nothing pointed at it.

## Provenance & scoped deletes

`session_cache.backendId` is the authoritative provenance. Any folder-wide delete must be
**backend-scoped** (a project bucket is keyed on cwd and therefore shared) —
`test/scoped-folder-deletes.test.js` guards it.

## Bump a parser and its sessions re-read themselves

`PARSER_SCHEMA_VERSION` + `session_cache.parserVersion`. A parser change moves no file's mtime, so
without this a metrics schema change lands in an empty table and stays there. **Do not add a metrics
field, or change what an existing one means, without bumping** — #622 changed no column and still had to
bump Claude's reader, or stored rows kept the stale `lastModelSpec`.

**Bump EVERY parser that writes the field, in the same change as the column** (#620 added the last-turn
columns and bumped Claude, Codex and Pi together). A parser that is missed leaves its finished sessions
without the field for good. Bumping before the column exists is the other mistake: it re-reads every session
for a value nothing stores, and the storage step then has to force a second full re-read.

## The search index: three tables, one transaction (#959)

`search_fts` keeps no text of its own, and nothing but `src/db/search-store.js` keeps it in step with `search_content` and
`search_map`. Two rules for every write there, each paid for by a damaged index:

- **One transaction around the whole write**, retried as a whole. Three statements of their own leave the tables apart when
  the process ends between them.
- **A row is taken out of the index only if it is in it.** `search_fts_docsize` has one row per indexed row; ask it. During a
  repair rows with text and without an index entry are normal.

`src/db/search-index-repair.js` finds and removes what is out of step, `src/app/search-repair.js` decides when: before the
upkeep pass of each launch (a check of a few milliseconds), soon after start when a quit cut a rebuild short, and once per
launch after a query failed with `SQLITE_CORRUPT_VTAB`. While rows are missing a search answer says it is partial. A rebuild runs on main in slices of about 30 ms; do not move it into a worker, which would hold the
write lock all the while. Do not run FTS5's `integrity-check` on a schedule: 2 s on the main thread for a 62 MB index.
**A second index set holds the sessions by turn (#951)**, in `src/db/search-turn-store.js` (reports, deletes, lookups; the query is
`createTurnSearch` in `search-query-util.js`). Nothing writes or searches it yet; whether it is filled and the check at each launch are
`src/app/search-fill.js`, behind its switch. The two rules above hold there, and three more:

- **Nothing but that file writes its four tables, and a row is replaced under a new id, never rewritten.** A large write leaves the
  new rows out of the index and the old ones in it; the filler does both in slices. So text without a `search_turn` row is normal.
- **`through`, `position` and `at` have no column type.** They are a number or a string and are compared as given.
- **`body` stays the first column of `search_turn_fts`.** The title first makes the index a quarter larger.

Its merge runs in steps in the repair's pass; `optimize` would hold main for the whole index. A pass that only has to index what a
write left waiting is `run({ merge: false })`.

**A failed search is `null` / `{ ok: false }`, never an empty list.** `test/search-index-repair.test.js` runs the real store
on a database in memory by replacing `./connection` before it loads.

## The session-changes tables: derived rows and user-state rows (#870, spec 47)

`src/db/changes-store.js` (required below `runMigrations`, like every store) holds two kinds of row, and a delete has to know which.

- **Derived, written by the scan:** `session_change_file`, `session_change_event`, `session_change_meta`. A parsed row that
  carries `changes` replaces the session's rows whole in one transaction (`replaceSessionChanges`, called from
  `applyIndexResults`); a row without `changes` leaves them alone. A full parse of a reporting backend always emits `changes`,
  empty included. These go with the cache row: a backend-scoped folder wipe and the "source gone" delete drop them, and the
  reparse writes them again.
- **User state, written by the app:** `session_change_entry` (the timeline: start, Clear and `/clear` entries, with the SHAs and
  the per-file counts at that moment) and `session_meta.changesView` (the range and view picked per session). A rescan, a
  folder wipe and the "source gone" delete do **not** touch them. Only a deliberate delete does (`deleteChangesStateForSession`,
  called from the session delete in `src/main.js` and the project removal paths and the "clean up missing" action
  (`dropRowsWithoutTranscript`) in `src/projects/projects.js`; grep it rather
  than trusting this list; `test/scoped-folder-deletes.test.js`). Losing one with
  the session, or in a database restore, loses the review point for good (spec 47, known gaps).
- **The pure shapes and caps are `src/db/changes-record.js`**, outside the store because no test loads a module that opens the
  database. A row over a cap carries `truncated`; do not widen a cap without reading what a snapshot's difference does with it.
- **Parsers that emit `changes` are bumped together** (Claude, Codex, Pi; the push-tip SHA was a second bump). A change to what
  counts as an edit or a commit is another bump across all three, and it skews a stored review's counts once, as spec 47 says.

## `projects-view.js` asks descriptor hooks once per ROW

`openedWithCommand` and `contextWindow` run for every session of every sidebar payload, so their per-call
cost is multiplied by the session count. The first `contextWindow` spread `process.env` per call: 299 ms
against 10 ms for 2 000 rows. Anything a hook needs from settings or the environment is read once per
BUILD and handed in (`backendEnv` resolved per backend, launch options memoised per project owner); that layering
lives in `src/index/context-window.js` (`createContextWindowResolver`), one instance per pass, shared with the Flow tab;
a hook that reads files caches them. Time a new per-row hook over a few thousand fake rows before trusting it.

## Which database

`npm start` (dev) → `~/.switchboard-dev/switchboard.db`. Installed app → `~/.switchboard/switchboard.db`.
Sandbox → `$SWITCHBOARD_DATA_DIR`. Looking at the wrong one "verifies" against a store that has not
moved in weeks — `no such column: parserVersion` is what that looks like. Details:
`docs/ai/running-and-data.md`.
