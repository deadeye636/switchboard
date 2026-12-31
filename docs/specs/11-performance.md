# 11 — Performance: keeping the main thread responsive

**Status:** steps 1–5 as-built — the persistent off-thread index worker is now the ONLY scan path, for
Claude AND for every Axis-B backend (the env flag and the inline parse were removed after a live-install
validation; the Axis-B store watcher followed in [#208]). Issues [#199] (umbrella), [#200] (precondition),
[#208] (Axis-B watcher off-thread).

## The problem

Intermittent short UI freezes during use — xterm input and the sidebar briefly stop responding. They
correlate with **high-output sessions** (a session whose transcript grows fast): live indexing ran
**synchronous SQLite + FTS writes on the main-process event loop**, and a per-`get-projects` reconcile
re-read changed files fully on the same thread.

Live `[perf]` logs pinned the dominant in-use stall to the **`get-projects` synchronous tail**:

```
[perf] get-projects 4964ms: reconcile=4916 backends=33 syncRegistry=5 autoHide=0 build=10
```

`reconcileCacheFromFilesystem` (throttled 5 s, run on every `get-projects`) tripped its per-folder
change-gate near-always while a session appended, entered `refreshFolder`, and there **full-read** every
changed file via `claude.readSessionFile` **and deleted the incremental memo** — so the pending debounced
`refreshFile` then re-read the same file fully too. Two readers fighting, cost growing with the session.

## Root cause, precisely

- **Double full read.** `refreshFile` (the watcher path) reads incrementally (`readSessionFileIncremental`
  + the `_fileReadState` memo, perf #74). The reconcile sweep did not — it full-read and wiped the memo.
- **Repair on the paint path.** `reconcile` + the Axis-B backend sweep + `syncRegistry` + `applyAutoHide`
  all ran inline inside the `get-projects` IPC handler, so the sidebar could not paint until the repair
  finished.
- **Precondition bug ([#200]).** `mergeDailyMetrics` keyed its cumulative bucket map on `(date, model)`
  without the hour, while `extractDailyMetrics` buckets per `(date, hour, model)` (the #159 hourly grid).
  On the incremental path this collapsed every hour of a day into the first-seen one — masked only because
  the reconcile's full reads re-wrote the rows every ~5 s. Removing those full reads (step 2) would make
  the corruption permanent, so #200 is a **hard precondition**.

## The plan (ranked)

| # | Step | Buys |
|---|------|------|
| 1 | **[#200]** — `mergeDailyMetrics` keys on `(date, hour, model)` + sums both cost columns; incremental-path test | Correct hourly stats; precondition for step 2 |
| 2 | Unify `refreshFolder` onto the incremental reader (shared `_fileReadState`, full read only on first-touch / rewrite / parser bump; `cancelReindex` for swept files); fix `getFolderIndexMtimeMs` subagent-dir blindness; `[perf]` counters inside reconcile | Kills the recurring stall + the double read |
| 3 | Take reconcile + backend sweep **off** the `get-projects` response path — handler becomes a pure cache read; repair runs on its own cadence and announces via the `projects-changed` push | Sidebar paint never waits on repair |
| 4 | Extract modules (`store-indexer.js`, generic Axis-B scan, a single `applyIndexResults` write sink, `src/index/projects-view.js`); `src/index/session-cache.js` stays a façade | The long-term structure; contains step 5 |
| 5 | Persistent index worker: fs walk + stat + parse off the main thread; **DB writes stay on main** (post-rows pattern, like the cold-scan worker) | Removes all parse stalls incl. first-touch |

**Rejected as over-engineering:** throttling FTS for live sessions (a crutch — hides the stall, does not
remove it); opening the DB inside a worker (single-writer WAL contention — the post-rows pattern needs no
second connection); persisting `_fileReadState` across restarts; one grand abstraction over all backends;
swapping `fs.watch` for chokidar.

## As-built (steps 1–3)

- **[#200]** — `mergeDailyMetrics` (`src/backends/claude/session-reader.js`) keys on `bucketKey(date, hour,
  model)` and sums the six counts plus both cost columns via `addCost` (null + null stays null — an absence
  is not a free day). Test: `readSessionFileIncremental` across an hour boundary in two chunks equals one
  full `readSessionFile`, bucket-for-bucket.
- **Step 2** — `refreshFolder` (`src/index/session-cache.js`) reads incrementally via the shared `_fileReadState`
  memo (`rememberFileReadState`), never deletes it, and `cancelReindex`es files it read so the pending
  `refreshFile` does not redo them. `getFolderIndexMtimeMs` (`src/index/folder-index-state.js`) now folds nested
  subagent `.jsonl` mtimes, so a subagent-only append trips the gate. This is the #194 incremental-scan
  parity fix finally applied to Claude's own store walk — the last one still full-reading changed files.
- **Step 3** — the `get-projects` handler (`src/main.js`) is a pure `buildProjectsFromCache` + `return`; the
  repair work moved into `queueIndexSweep()`, a coalesced `setImmediate` that runs after the response and
  pushes `projects-changed` when it moves the cache (the cold-start `needsPopulate → await` path is kept).

**Measured at the time:** `get-projects` dropped from 2–5 s stalls to ~50 ms (pure cache read);
`refreshFile` stayed incremental (`[perf] refreshFile … read=64 upsert=2 fts=10`). That log line no
longer prints — see "Observability" below for what does.

- **Step 4 (done — extraction + neutral write sink).** `src/index/session-cache.js` (1381 lines) split into a thin
  **façade** re-exporting the same names, over four modules: `src/backends/claude/store-indexer.js` (Claude's
  folder-shaped walk + `_fileReadState` + the Claude `prepare` = `stampClaudeProvenance`), `src/backends/scan.js`
  (generic Axis-B walk + `_axisBReadState`), `src/index/projects-view.js` (buildProjectsFromCache/Admin), and
  `src/index/index-writes.js` — the **backend-neutral** write sink `applyIndexResults({sessions, deleteIds,
  metricsMode})` (since #951 also in steps, `indexResultSteps`; the folder wipe it had is gone). Every write path (cold-scan, refreshFolder, refreshFile, refreshBackendSessions) now runs a
  per-backend `prepare()` then the one sink; the sink carries no backend id and scopes every delete through the
  row's own `backendId`. `metricsMode` keeps the #154 split (Claude `always`, Axis-B `if-nonempty`).
  Behaviour-identical (verified: `npm test` green, exports unchanged, no require cycle, dev-app scan identical).
  This is preparation — no perf change — that makes step 5 a lift: the worker parses off-thread and posts raw
  sessions; main runs `prepare()` + the sink. The one harmonized deviation: the cold-scan search entry is now
  built before `setName` like the other three paths (since #961 both ask the same rule, `src/db/session-name.js`, so the title in the
  search and the name in the list agree).
- **Step 5.1 (done — pure parse-loops, on-thread).** The Claude walk (`parseClaudeFolder`) and the generic
  Axis-B walk (`parseBackendSessions`) are now PURE snapshot-in / reply-out functions: they compute and return
  everything main must persist and persist none of it. Their return **is** the reply shape the step-5 worker
  will post — every side-effect the worker cannot do is a reply field main replays (`storeProjects` →
  `noteStoreProject` #167, `vanishedFolders` → scoped delete, `reReadFiles` → `cancelReindex`, `folderStamps`
  → `setFolderMeta`, `skippedIds` → `markPersisted` #155, `incomplete`/store-not-found guards). The delete-diff
  is snapshot-scoped (`cachedIds − seenIds`, never live-cache) so it cannot reverse-resurrect a row once
  off-thread. Behaviour-identical (no perf change — preparation), so 5.2 lifts the loops into the worker as-is.
  **5.2a** then moved the loops + their `_fileReadState`/`_axisBReadState` memos into **Electron-free leaf
  modules** (`src/backends/claude/folder-parse.js`, `src/backends/parse.js`) that both main and the worker can require
  (the `folder-reader` precedent from #188 — the worker must not drag `index-writes`/the registry), added the
  missing single-file watcher pure fn (`parseClaudeFile`), and returned the Claude stat counters in the reply
  (a by-reference `stats` object can't cross the thread). Still on-thread + behaviour-identical.
- **Step 5.2/5.3 + cleanup (done — the worker IS the scan path).** `src/workers/index-worker.js` (persistent)
  owns the fs walk, `stat`, parse (via the leaves), both incremental memos, and the `getFolderIndexMtimeMs`
  gate walk; it resolves backends by id from a posted **roster** (never `backends.list()` — settings aren't
  injected in a worker), derives `projectPath` itself (fs-only), and posts the per-backend reply the pure
  loops already return. `src/index/index-worker-client.js` (main) builds the request snapshot (DB reads), replays each
  reply through the one neutral sink, and holds the guards: an `appQuitting` check before any apply (no write
  to a closed DB), a **delete-epoch** guard on both the reconcile and file lanes (a reply can't
  reverse-resurrect a row deleted since its request), `postReconcile` coalescing (a get-projects burst → one
  in-flight + one trailing sweep), a re-check of `isRemovedProject` fresh at apply, and a debounced file-lane
  `projects-changed` push. **DB writes stay on main** (single writer, no `SQLITE_BUSY`); crash → respawn with
  an empty memo (self-healing, full == incremental per #194/#200); quit → terminate-then-close.
  - **Measured, live install:** the sweep's `gate=214 ms`/tick stat walk left the main thread — for a sweep main now
    only posts (`[index-worker] post reconcile … clone~33f/741rows postMs=0`), the compact staleness snapshot
    clones in **~0–1 ms** (fable's "measure the clone" corrective: it is not relocated, it is gone), and
    `get-projects` stays ~50–64 ms. Verified on-screen: session counts identical, xterm input responsive.
    `await window.api.indexWorkerStatus()` → `{alive, pending}` confirms the worker is live.
  - **The file lane kept the same walk on main until #997.** `refreshFilePrepare` stamped the folder of every changed transcript before it
    posted the read, and each stamp walked the whole folder. Now the worker walks it, before it reads the first file of a watcher flush
    (`handleFile`), and the reply carries what it found. Main stamps the folder with it after the row is written, in the same step
    (`stampReadFolder` in `src/backends/claude/store-indexer.js`). Measured in a folder of 1750 transcripts in 350 subfolders, two rounds,
    the median of 12 flushes each, the post of a flush on main and the work of the worker for it:

    | Changed files in a flush | 1 | 4 | 8 |
    |---|---|---|---|
    | Main, before | 73 / 76 ms | 260 / 214 ms | 425 / 542 ms |
    | Main, now | 0.5 / 0.6 ms | 1.6 / 1.7 ms | 3.2 / 3.5 ms |
    | Worker, now | 79 / 72 ms | 68 / 70 ms | 69 / 79 ms |

    What is left on main: a flush with a **deleted** transcript or one of a **removed** project posts no read, so main walks the folder
    itself, at most once for the whole flush (`walk`, made in `src/watch/projects.js` and dropped with the flush).
    - The stamp only moves forward one that somebody who read the whole folder has set for this project. A folder that is handed over or
      being written, one without a stamp, a newer stamp and an incomplete walk are left alone. The price is one more look of a sweep, which
      compares each file with its row and reads none that is unchanged. The same happens to a sweep between the post and the reply.
      A deletion asks the same before it stamps on main.
    - The refresh at the end of a turn (`immediate`) and the full read of a session (`readInFull`) ask for no walk and stamp nothing.
      The watcher posts the first one's change again a moment later; a sweep is owed to the second one's folder anyway.
  - **Cleanup:** once validated, the `SWITCHBOARD_INDEX_WORKER` flag and the runtime-dead inline parse
    (`reconcileCacheFromFilesystem`, `refreshFile`, `refreshAllBackendSessions`, the inline `queueIndexSweep`
    body) were removed — one path, no toggle; git history (`6605aef`, pre-worker) is the fallback.
- **Step 6 (done, #951): the writes in steps.** What was left on main was the apply itself, one folder or one whole sweep at a time. With
  whole sessions in the search index the largest folder of a real store (1,853 sessions, 13 MB of text) took 0.7 to 0.9 s in one write.
  The write paths are generators now (`indexResultSteps` and its callers), run one step per event-loop turn by `src/index/steps.js`, a step being at
  most 100,000 characters of turn text. The sweep's reply and a large folder of the cold scan come in several messages
  (`src/workers/reply-parts.js`), because unpacking one of 31 MB alone held main for more than 100 ms. The search is written before the cache row, and
  a folder is stamped after its last step. Measured on a full re-read of 2,725 sessions at 64 % machine load: 324 steps, median 5 ms, 95 % at
  57 and 30 ms, one over 100 ms; the version before had one block of 17.5 s on the same data. The numbers and what a quit in between leaves
  are in spec 54.

### Known gaps / follow-ups

- **RESOLVED by step 5** — the reconcile + parse + the recursive `getFolderIndexMtimeMs` gate walk
  (`gate=214 ms`/tick) no longer run on the main thread; they run in the persistent index worker (the file lane's own walk since #997, above). The
  `[perf] reconcile … gate=` line is gone from main (main logs `[index-worker] post … postMs~0` instead).
- **RESOLVED by [#208]** — the Axis-B store watcher no longer parses on main. `startBackendWatchers`'
  per-store-change flush now posts `indexWorker.postReconcile()` (the worker scans the whole ready+enabled
  `axisBRoster`, coalesced with the get-projects sweeps through the same gate) instead of the synchronous
  `refreshBackendSessions`, which was **deleted** — the worker is now the only Axis-B scan path too. The
  busy/idle spinner (`updateBackendLiveStates`) stays synchronous in the flush: it reads the live PTY set,
  not a transcript. Two things fell out of making the worker the sole path:
  - **A data-loss guard.** The worker's discovery-failure catch used to return an EMPTY reply
    (`incomplete: false`); on the only-scan-path it would let the reconcile delete-diff wipe a backend's
    entire cached history on one transient error (EMFILE/EACCES, a locked db). It now returns
    `unreadableBackendReply` (`incomplete: true`) — "could not read", not "empty" — so main keeps the rows,
    exactly as the old inline early-return did. Guarded by a test.
  - **Conditional `projects-changed`.** `afterReconcile(changed)` gates the push on whether the sweep moved
    the cache, restoring the old inline `if (upserted||deleted)` semantics — the watcher is the highest-
    frequency trigger, and a busy Codex/Hermes append the mtime/marker gate skips must not push at the
    600 ms watcher cadence.
- **REDUCED by [#282]** — a live session was driving multi-GB/day of disk **read** on main: measured
  ~34.5 MB/s with all backends live, dominated by the two SQLite backends. The [#208] flush above still
  swept the WHOLE roster every 600 ms, and `updateBackendLiveStates` re-OPENED each live backend's store per
  flush. Two levers:
  - **Scoped reconcile.** The flush now posts `postReconcile({backendIds})` for the backend(s) whose store
    actually changed (`src/watch/stores.js`); `scopedRoster` narrows the worker's roster to those
    (`claudeEnabled:false`, filtered to ready+enabled — `src/index/index-worker-client.js`). An agy append no
    longer drags Hermes' full-`messages` `GROUP BY` and the Codex/Pi store walks through the worker on every
    flush. The coalescing gate accumulates the scope union under sustained load and widens to a full sweep
    the moment any UNSCOPED caller (get-projects, the Claude watcher) arrives.
  - **Signature-gated `liveState`.** `updateBackendLiveStates` stays synchronous on main (it drives the
    spinner), but the SQLite backends (agy `.db`, Hermes `state.db`) now re-open only when a cheap signature
    — `mtime+size` of the db AND its `-wal` sibling, `src/backends/livestate-cache.js` — has moved. A flush
    from another backend, or a session that did not write, is served from a per-ref facts cache. The
    derivation still reruns with a fresh `now`, so the time-based staleness edge ([#166]) and the 30 s busy
    ticker are unchanged.
  - **Residual:** an UNCLAIMED (freshly spawned, or resumed but not yet paired) Axis-B session still walks
    the store / opens `state.db` on every flush until it pairs — throttling it was declined because it breaks
    the "keep asking until the locked DB answers" contract (`test/live-adopt.test.js`). Short-lived per
    session. The per-ref caches (`_factsCache`, `_liveStateCache`) are not evicted on session exit — bounded
    by live-session count, an evictable follow-up. Moving the remaining reads off-main was filed as [#283]
    and closed by **shrinking them instead** (`cec31ad`): after #282 the disk IO was already ~0, and an
    independent analysis showed a worker buys single-digit ms while re-opening the
    `updateBackendLiveStates`/re-key race surface (the #210/#90 class). The win was in the read, not the
    thread.
- **MITIGATED by [#209], then CLOSED by [#210]** — the live-session identity match. `updateBackendLiveStates`
  stays synchronous in the watcher flush (it drives the spinner), and through `claimLiveRecord` it calls
  `matchLiveSession` (`src/backends/file-store.js`) for a freshly spawned, not-yet-paired Axis-B session. That
  correlates by BIRTH time, so it used to `statSync` **every transcript in the store**, on the main thread,
  on every flush until the session paired.
  **Measured first, then fixed** (the issue was filed as "a header parse runs on main"; measurement showed
  the header parse is ~1 file — the `sinceMs` gate already skips pre-spawn files — and that the real cost was
  the stat-per-file):

  | transcripts | before | after (`birthHint`) |
  |---|---|---|
  | 500 | 35 ms | 17 ms |
  | 2000 | 106 ms | 27 ms |
  | 5000 | 243 ms | 44 ms |

  The fix is an optional `birthHint(filename) -> ms | null` on `createFileStore`: Codex and Pi encode the
  session start time in the transcript name, so a record the NAME already dates before the spawn is rejected
  **without a syscall**. It is only ever a REJECT — survivors are still stat'd, so the precise birth and the
  oldest-wins tiebreak are unchanged — and it is applied with a deliberate **24 h margin**, because these
  filenames carry no timezone (Codex writes `rollout-2026-07-01T10-00-00-<id>`) and a hint that wrongly said
  "old" would stop a session pairing at all. A backend without the hook (agy: `<id>.db`, no timestamp) keeps
  the stat path. Hermes is db-mode and never had this walk.
  **Residual, and CLOSED by [#210]:** the `discoverSessions()` readdir walk itself. Re-measured on the
  tree of the day it was fixed, against a store shaped like a real one: 1.8 ms at 48 transcripts, 21.8 ms
  at 1020, 110.6 ms at 5020 — and `walkStore` ALONE costs what the whole match costs, so after #209 the
  readdir is the entire remaining bill. The re-measurement also broke this issue's own framing: it is not
  bounded to "1-2 flushes". `updateBackendLiveStates` runs on every 600 ms store-watcher flush and nothing
  there is gated on how long a session has been unpaired (only the 30 s ticker skips a session already
  reported as record-less). Codex writes its rollout with the first turn (#512), so a tab left at its
  prompt stays unpaired while a second, working session keeps the flush firing: ~100 ms per 600 ms, about
  17 % of a core, indefinitely.

  **The fix is the candidate list, NOT the worker.** `src/watch/stores.js` was handed the changed filename
  in its own `fs.watch` callback and threw it away, keeping only `schedule(backend.id)` — so the walk
  existed to find the file the watcher had just named. It now collects the paths per backend, the flush
  passes them to `updateBackendLiveStates`, and they reach `matchLiveSession({ …, candidates })`, which
  parses those and skips `discoverSessions()` entirely. Three answers, and the difference between the last
  two is the whole design: a Set means "these files moved", an EMPTY Set means "this store did not move,
  so there is nothing to pair with", and `undefined` means "no scope, walk the store" — which is how the
  30 s fallback ticker asks, and what heals a session if a watch event is ever lost.
  This is the shape [#283] was closed with (the win is in the read, not the thread): `claimLiveRecord`
  stays synchronous, so the `activeSessions` re-key + stale-reply race surface a worker would reopen never
  appears. **What it takes away:** a session already reported as record-less no longer gets a full walk per
  flush, so if the watch event that would name its record is lost, it pairs later than it did before. The
  same applies to a backend whose store root did not exist when the watchers armed — it has no watcher at
  all (`missingRoot`), so its sessions are told "nothing of yours moved" by another backend's flush where
  they used to get a walk. Both heal on the 30 s ticker, and the second also on the 60 s re-arm.
  **Ask for the candidates by POOL, never by the session's descriptor id**: the map is keyed by the backend
  the watcher watches, and it watches only Axis-B, so a template (Axis-A, forwarding its base's store
  hooks) looked up under its own id is told its store did not move — about its base's store, which just
  did. `recordPoolId` in `src/watch/adopt.js` is the same answer #527 already needed there.
- The sweep cadence is a coalesced `setImmediate` fired **after each `get-projects`**, plus the Axis-B
  watcher's post on a store change — not a wall-clock interval. Active changes are covered by the live
  watchers; the safety-net reconcile does not fire on its own if the sidebar is never re-fetched AND no
  store changes. A background interval is a one-line alternative if that gap matters. (Minor: the per-store
  `[scan] <backend>: N sessions in X ms` timing line went with `refreshBackendSessions` — the aggregate
  `[index-worker] post reconcile … postMs` covers the hot path; a lost trailing reconcile on a worker crash
  while the gate is held is re-covered by the next get-projects, not a timer.)

## Observability — the central perf surface

There is no separate perf file. `src/perf.js` (`startTimer` / `timed` / `timedAsync`) times a labelled span
and a call site logs a `[perf] <label> <ms>ms: …` line at **debug** only. The log level is a live global
setting (Sessions & CLI → Log level), so a running session can be profiled without a dev build. Query the
electron-log stream (installed: `%APPDATA%/switchboard/logs/main.log`; dev:
`~/.switchboard-dev/userData/logs/main.log` since #216).

**What is actually instrumented today is not what this section used to quote.** The `[perf] refreshFile …`
and `[perf] reconcile …` lines above were real once and are gone: `timed` and `timedAsync` have no call
site left in `src/` at all (`startTimer` does — `src/backends/claude/store-indexer.js`), the file-lane
entry point is `refreshFilePrepare` and logs nothing, and the reconcile moved into
`src/workers/index-worker.js` with the rest of the scan. Grep for the label before you go looking for it
in a log: quoting a line that no longer prints costs a reader an afternoon deciding whether the feature
or their logging is broken.

The signal that IS live for the index lanes is the worker post, from `src/index/index-worker-client.js`:

```
[index-worker] post reconcile reqId=… clone~12f/840rows postMs=3.1
```

`postMs` is the main-thread cost of handing the job over — which is the number step 4 exists to keep
small, since everything after it happens off-thread. Use it to verify a change before/after in a live
high-output session; do not scatter raw `Date.now()` deltas, and if you need a span that is not there,
add it through `src/perf.js` rather than beside it.

### A stalled main thread

A span only reports work somebody thought to wrap. A freeze of the whole app is the opposite case: the
windows stop, Claude Code's attention hook times out after a second because the hook server cannot
answer, and the log simply goes quiet. The one freeze measured so far had every process at 0% CPU, so the
main thread was waiting synchronously (a SQLite busy wait, a `spawnSync`, a sync file read), not computing.

`startLoopLagMonitor` in `src/perf.js`, started from `src/app/lifecycle.js` once boot is done, watches for
that. A timer due every 250 ms measures how late it ran, and at a second or more it logs at **info**:

```
[loop-lag] main event loop blocked ~2771ms; work started in that window: ipc:get-projects, index-apply:file
```

The lag says THAT the loop was blocked, never by what, because the blocking call has returned by the
time the timer runs. The list after it holds the breadcrumbs `noteWork` recorded since the previous
tick, and one of them held the loop. Only entry points leave one: every IPC call from a renderer
(`noteIpcCalls`, wired in `src/main.js` next to `guardIpcHandlers`), the attention hook server, the
application of an index-worker reply, a message on the MCP bridge, and a trigger file. `nothing noted`
means the stall came from somewhere else: a timer, a watcher callback or a child process's output.
The fix in that case is another breadcrumb at that entry point, not a guess.

**A window usually holds four or five of them, so the breadcrumb also measures (#707).** The renderer asks
for the project list, the live sessions and the active sessions together, and an index reply lands beside
them; read off the installed app, every stall named several, and the line could not say which one held the
loop. `noteWork` therefore hands back a `done()`, and work that ran at least 200 ms synchronously is logged
by name at info:

```
[slow-work] ipc:get-projects held the main thread 850ms
```

`done(detail)` adds how much work it was, in numbers only: `index:file-prepare` says how many changed files the flush had and how many
transcripts main walked for them (#997), which is none unless one was deleted or its project is removed.

Every IPC handler is measured this way (`noteIpcCalls`), and so is the application of an index-worker reply.
For an async handler only the part before its first `await` is measured, because that is the part that
holds the loop; a stall that no `[slow-work]` line explains points at a continuation after an `await`.

The first reading still showed stalls of one to two and a half seconds naming nothing, so the entry points
that had no breadcrumb got a measured one, through `measured(label, fn)`: the WAL checkpoint timer
(`db:wal-checkpoint`, synchronous disk work every minute), the two store watchers' flushes
(`watch:projects-flush`, `watch:stores-flush`), the backend busy re-check (`watch:busy-recheck`), the subagent
sweep (`subagent-sweep`), the foreign-owner poll (`live-owners:poll`), the VCS heartbeat (`vcs:heartbeat`), a
piped session's output (`agent-rpc:output`) and a terminal's output (`pty:output`). The last two fire per
chunk, so a repeat of the newest breadcrumb moves it instead of pushing the others out of the ring.

**The renderer has a half of its own, because `[loop-lag]` sees main only.** A window busy drawing — a whole
conversation, a morphdom pass — freezes while main stays on time. `src/renderer/shell/stall-report.js`
observes the window's `longtask` entries, and each of 500 ms or more is sent to `src/app/renderer-stalls.js`,
which validates it and logs:

```
[renderer-stall] main window blocked ~1240ms; work started in that task: show-session:conversation, conversation-reset:1130; open conversations: 6, entries in the shown one: 1130
```

The end of the line says how much conversation the window held (#998), in numbers only; a window with no
conversation open leaves it out, and one that shows something else leaves out the entries.

The breadcrumbs are `window.noteRendererWork(label)`: the view switch (`showSession`), the panes view's render
(`panes-render:in-place` or `panes-render:rebuild`, below), the draw of a whole
conversation (`reset`, with its entry count), a conversation op as it arrives (`conversation-op:<op>`), a
drawing of the turn being streamed (`conversation-partial`), a
sidebar render (`sidebar-render`) and a terminal write (`terminal-write`). A report names those that started
inside the task or up to 50 ms before it, because xterm parses a write in a task of its own right after the
call. A report naming none came from somewhere not yet instrumented. `(hidden)` after the window says the
window was not visible when the task was reported; the first reading found stalls of up to five seconds in a
hidden window, with nothing noted, before these breadcrumbs existed.

**A tab switch in the panes view moves nothing (#998).** Every render built the pane tree anew and moved the
container of every open session into it, hidden tabs included, so a switch cost more with every conversation
open: 110 to 123 ms with one, 737 to 817 ms with ten, at 2000 entries each. `render()` now asks first whether
every pane already holds what it should, and then only updates classes, strips and bars
(`panes-render:in-place`). The same switch now blocks for less than 50 ms with one to six conversations open and for
56 ms at most with ten; 2 to 4 ms of it are script. `panes-render:rebuild` in a stall line means something was really
moved: a session mounted, a split, a resize, a review. [Spec 16](16-panes-mode.md) §5 has the criterion.

**What arrived in a hidden conversation is drawn in slices (#998).** It was drawn in one go when the conversation was
shown: 324 to 728 ms for 800 entries. `showDeferred` in `src/renderer/session/conversation-view.js` now draws the end at
once, up to 50 entries or 40 ms, and the rest from there upwards in slices of 15 ms; a reader who had scrolled up gets
the entries below their place first. The longest block for 800 entries is 69 ms. A notice, a shell
line or a jump to an entry in the meantime draws the rest at once. `conversation-deferred:<left>` in a
stall line is such a slice.

**The conversation view sets the pace of a streamed turn (#1000).** The main process sends the turn's newest
state every 60 ms, and the view used to draw every one of them, so they queued up as soon as a drawing took
longer than that: the window was busy with nothing else, and the text on screen fell behind. Now a state that
arrives during the pause after a drawing only replaces the one waiting, so the view is never more than one
drawing behind. The pause is four times what the last drawing took, the forced layout included, and at least 60 and
at most 400 ms (`drawPartial` in `src/renderer/session/conversation-view.js`). The end of the turn, an entry
and a reset do not wait. The main process cannot set this pace, because it does not know how long a drawing takes.

**And only the end of that turn is drawn again** (`src/renderer/session/streamed-entry.js`). A finished Markdown
block keeps its DOM nodes, so a selection in it, the sideways scroll of a code block and an opened thinking block
survive the next state. The last two blocks stay open, and what is settled ends at a blank line, because text added at
the end can still change a block before the last one. The text is read from the start again when it does not go
on from the last one, when it holds a link definition (any block may refer to it), and when it holds raw HTML, which
can swallow what follows it and is drawn as one piece with the rest. A tag that is still being typed counts as raw
HTML until its `>` arrives. The result has to be the DOM `renderJsonlEntry` builds for the
same text; `test/streamed-entry.test.js` compares the two at every growth step. One long list, table or code block is one
block and is drawn again whole while it grows. The output of a `!` line has a path of its own and is not part of this.

Measured with 2000 entries above the reply and a new state every 60 ms, two rounds each: 19 to 33 % of the main thread at
10, 20 and 40 KB, and the last state on screen after 32 to 99 ms. Before, 67 to 98 % at 10 KB and 100 % at 40 KB, where
the last state came 9 s late.

## A spawned CLI's first frame is a performance surface this app can break (#560, #567)

Every measurement above is about the app staying responsive. This one is about what the app costs the
CLI it just started, which had no section here until a session restore was found degrading Claude Code
behind the user's back.

Claude Code counts a fullscreen session as started only once it has **drawn a frame and then survived**
— roughly ten seconds, or a deliberate exit. Two failures and it puts that machine on the classic
renderer and leaves it there until the CLI is updated or the user runs `/tui fullscreen`. There is no
dialog. The user finds out because their conversation is suddenly in xterm's scrollback and PageUp means
something else, which is how #558 came to be reported.

Three things on our side of that fence:

- **The redraw nudge on a fresh spawn (#560, fixed).** `src/app/terminal/io.js` follows a resize with a
  `cols+1` / `cols` wiggle for sessions flagged `firstResize`. That flag exists for **reattach**, where a
  TUI that has been drawing all along has to repaint into a terminal that was just re-mounted. A fresh
  spawn was arming it too, and there it repaints nothing — it only adds two more geometry changes to the
  PTY's first 150 ms, on top of the spawn at 120x30 and `syncPtySize` pushing the real size. Three
  geometry changes under a first frame. `src/app/terminal/spawn.js` no longer arms it on that path;
  `test/spawn-first-resize.test.js` pins which branch may, as a source check, because `node-pty` is
  required at module load and there is no seam to reach a fresh spawn through. The regression it guards
  against is somebody restoring the symmetry between the branches because it reads as an oversight.
- **The restore itself (#567, part fixed and then closed as measured out).** Four Claude sessions spawned within three
  seconds while a cold project scan ran, measured at 10-13 s to the alternate screen. The issue carries
  the evidence and is not re-derived here.

  What was measured since, and it moved the blame: the scan WORKER is not the contended resource. Over
  a 1013-transcript store it never blocked the parent's event loop (max 26 ms, zero ticks over 50 ms),
  the reads were disk-cheap warm (1.11 GiB in 534 ms, so the scan is ~95 % parse), and a child process
  spawned at the restore's own cadence took the same time to its first output during the scan as
  outside it. What DID block was the main-thread database apply, in one uninterruptible stretch of
  0.8-2.2 s per scan.

  So the cold scan now STREAMS: the worker posts a folder as it finishes it and main applies exactly
  one per `setImmediate`. Longest single block dropped from a median around 2 s to ~320 ms, with one
  run at 1.3 s; scan wall clock was equal or shorter in every run, because the writes overlap the parse
  instead of following it. **Deliberately not a throttle**: nothing demonstrated CPU or disk
  contention, and a throttle aimed at an uncontended resource is a fix that changes nothing.

  **It is a part, not the whole — and the rest was not I/O.** 1-2 s does not explain 10-13 s, and the
  candidate left standing was the physical read on a genuinely cold page cache. That has since been
  measured, and it is not the cause.

  **The page cache costs ~1.3 s.** Five runs, each against a fresh `SWITCHBOARD_DATA_DIR` so every run
  did the identical full scan of 1089 sessions across 13 projects: warm 18 472 / 18 767 ms, cache
  emptied 19 428 / 20 174 ms, warm control afterwards 18 254 ms. 1.2 GiB off an NVMe is 0.6-1.2 s, which
  is the whole delta — nothing is left for I/O to hide in, which agrees with the scan being ~95 % parse.

  **And no reboot is needed to measure it**, which is what had made this look unanswerable: RAMMap
  empties the standby list on a running system (`-Es`, then `-Et`, elevated). It is also the better
  measurement — a reboot puts the run into the noisiest minutes of the day, and under Fast Startup a
  reboot is not fully cold to begin with.

  **The 17 960 ms this rested on was never a cold run.** It is reproduced as a *warm* number: a full
  scan of that store costs ~18.5 s whatever the cache holds. The 8 600-10 800 ms beside it were runs
  with less work to do, not with a warmer cache — the database state decides how many sessions get
  parsed. Measured while setting the above up: two consecutive runs of one build gave 43 009 ms and
  7 101 ms, and the difference was 1004 against 378 sessions scanned. **Any timing here starts from an
  empty data directory or it compares two different amounts of work** — and because that also defeats
  the #589 gate, such a run describes a first-ever launch, not what a launch costs.

  **`claude --resume` does not scale with its transcript either.** One trusted working directory, an
  isolated `CLAUDE_CONFIG_DIR`, four transcripts cut from one file, three passes each, spawn until the
  CLI stopped drawing for two seconds: 0.1 MB → 3220 ms, 0.2 MB → 4238 ms, 14.3 MB → 4791 ms,
  42.4 MB → 3795 ms. No monotonic relationship, and the spread within one size (up to 1.8 s) is wider
  than any difference between sizes. 424 times the data costs nothing measurable.

  So the issue was closed with the gap unexplained rather than pending. What remains unmeasured, for
  whoever picks it up: CPU contention rather than disk (the scan saturates a core parsing while the
  starting CLI needs one for its own 3-5 s boot), and the VCS poller's first heartbeat starting a
  `git status` per sidebar project, three at a time.

  **What streaming costs, stated because it is a new flow.** The per-folder writes used to run in one
  synchronous loop, so a concurrent `get-projects` saw either all-old or all-new rows. Yielding between
  folders means a read taken mid-scan can now see some folders rebuilt and others still holding
  pre-scan rows, for as long as the scan runs. Nothing is persisted wrong — rows are updated in place, a large
  folder over several event-loop turns (#951), and a folder is stamped after its last step — and the final `projects-changed` push
  makes every reader take a consistent picture. It is a torn READ, and it is the price of not blocking
  the main thread for two seconds; if it ever becomes visible enough to matter, the fix is a
  scan-in-progress gate on `buildProjectsFromCache`, not a return to the big bite.

- **The scan itself does not re-read what has not changed (#589).** The lever the bullet above left
  unpulled — gating each folder the way the incremental reconcile does — has been pulled. `src/workers/scan-projects.js` now takes a per-folder
  `skipFolders` list (since #881; first a `skipStamps` map compared against `getFolderIndexMtimeMs`, see
  below) — the folders main cleared for the incremental reconcile in `src/workers/index-worker.js`. Measured on a
  synthetic store of 1015 transcripts across 35 folders (2.25 GiB, warm page cache, in-memory index):
  a second launch went from **21 903 ms to 85 ms**, and a launch with one folder's newest transcript
  moved took 737 ms. A first-ever launch is unchanged by design — there is nothing to skip.

  **The gate is OPT-IN, and only `app/lifecycle.js`'s cold start opts in.** Three callers must keep the
  unconditional pass and get it by doing nothing: the "Rebuild session cache" action, the
  FTS-recreated path, and a `get-projects` that finds the search index empty. The `claudeParserBumped`
  branch of `get-projects` and the global `claudeParserVersion` setting are retired (#880): a parser bump
  triggers nothing by itself, the per-folder parser-version check below makes the one gated cold scan
  cover it and resume per folder after an interrupted run, and there is no mark any more to be written
  after a failed or cancelled scan. `get-projects` with a populated cache and index answers from the cache
  at once; with an empty cache it joins the scan in flight (or starts the full one if it raced
  `whenReady`), and the scan refreshes the sidebar through `projects-changed`. The FTS one is not
  caution: migration v6 drops the FTS tables and leaves `cache_meta` stamped, so a gate it did not
  bypass would skip every folder and leave search **permanently empty** behind a full sidebar, with
  nothing visibly broken. `lifecycle.js` reads `searchFtsRecreated()` before it starts the scan and asks
  for the full pass; `populateCacheViaWorker` also chains a real full scan behind a gated one that is
  already in flight, because concurrent callers otherwise share the gated promise.

  **And that chaining has to be cancellable, which is the #76 hazard at a new seam.** A chained scan is
  queued as a microtask, while `terminateScanWorker` settles the gated one from inside `will-quit` — so
  the chained pass would spawn a Worker whose folder applies write to a database `closeDb()` has already
  closed. `cancelActiveScan` (`src/backends/claude/store-indexer.js`) is set synchronously by the cancel
  path and checked by the continuation before it does anything (`a97ec4b7`).

  **`parserVersion` is part of the decision, per folder.** A parser bump moves no file's mtime, and
  #152's per-row gate sits *behind* the folder gate — so a stamp comparison alone cannot see one. Main
  clears a folder for skipping only when it is stamped, has at least one cached row in Claude's scope,
  and every one of those rows was written by the current parser.

  **A live session no longer defeats the gate (#881).** The first gate compared the folder's newest
  `.jsonl` mtime with the stamp, and a running CLI moves that file every few seconds, so every cold start
  re-parsed the whole project folder around it. A cleared folder (stamped, at least one row, every Claude
  row at the current parser version) is now left out of the cold scan whatever its mtime and handed to the
  incremental reconcile, which reuses a row whose file mtime, file size (#969) and parser version match and reads only the
  changed files. The cold scan writes nothing for a skipped folder, its stamp included, so the reconcile's
  own gate still trips on a folder that moved and the stamp advances only by whoever really read the files.
  `app/lifecycle.js` queues the reconcile itself (`queueIndexSweep`) as soon as the cold scan has settled,
  so the hand-over does not wait for a renderer `get-projects`; after the scan, because a folder the scan
  reads in full is stamped by then and the worker does not read it twice, and through `index-sweep.js`,
  which skips the quit (#76) and counts as the first sweep. A stale-version row, no stamp or no rows still
  forces the full read; its rows are updated in place. Accepted cost: such a folder no longer gets the cold scan's
  folder-wide drift repair (below); a deleted transcript is still pruned by the reconcile.

  **A handed-over folder is not stamped by the watcher until a reconcile has covered it.** The watcher
  starts before the cold scan, and its lane stamps a folder with its newest mtime although only
  one file was parsed — so a live append would push the stamp past a file that changed offline, and the
  reconcile's gate would then skip the folder for good. `store-indexer.js` keeps the skipped folders in a
  set (`handedOver`); the watcher lane still parses and applies its one file but leaves the stamp
  alone, and `applyReconcileReply` releases a folder only if the request was posted after the hand-over, examined the
  folder and wrote it cleanly. Since #951 a folder the cold scan reads is handed over as well, and that reconcile compares
  every file with its row instead of trusting the stamp (spec 54, "What keeps a folder from looking read").

  **Removed and pathless folders (#879).** Neither holds rows, so the rows-and-version rule above can never
  clear them, and before this they were fully parsed on every cold start (a removed project's folder is
  parsed in the worker, then thrown away on main). Main sends each stamped one to the worker as `skipStamps`
  and the worker keeps the stamp compare for exactly these two kinds: nothing in the folder newer than the
  stamp and the same total size (#984) -> not opened; a transcript that changed -> read, so a session started after the removal still
  reaches the #575 bring-back. A removed folder that is read is read for its transcript HEADS only
  (`newestSessionStart`, memoised, a failed read not memoised): the worker posts `{removed, storeProject:
  {newestAt, startedAt}}` with no rows, `applyScannedFolder` calls `noteStoreProject` and stamps the folder,
  and nothing is written for the project (user-state rows stay). `newestAt` is the folder's recency and
  `startedAt` the head's start; the one is never substituted for the other. A project that is no longer
  removed is stamped with no rows, so the rows rule reads it in full. A pathless folder is stamped by the
  reconcile (`parseClaudeFolder`'s no-projectPath branch, run right after the cold scan); the cold scan posts
  nothing for it and does not need to. A stamped pathless folder that still holds a Claude row below the
  current parser version is not put behind the stamp compare but read in full, so those rows do not keep
  their old version for good. Neither kind is in `handedOver`: there is no row for the reconcile to reuse.

  **A session that starts in a removed project while the app runs is reported before the folder is
  stamped.** The cold scan trusts a removed folder's stamp, and the sighting map is in memory only, so the
  watcher lane's removed branch (`refreshFilePrepare`) must not stamp without reporting: it reads the new
  transcript's head start (`sessionStartedAt`, never the recency), calls `noteStoreProject`, and only then
  stamps. A start newer than any reported this run makes it return `{ sighted: true }`, and `postFile` runs
  the post-reconcile upkeep (`afterReconcile(false)` -> `syncRegistry`), which is what acts on the feed:
  past the tombstone it registers the project, re-indexes its folders and pushes `projects-changed`. A
  later append of the same session reports the same start and asks for nothing. A folder whose mtime walk was incomplete (`getFolderIndexState().complete === false`: a failed stat
  on a nested transcript, an unreadable subdirectory) counts as changed in the cold scan and is not reported
  `examined` by the reconcile, so it is neither skipped nor released from the hand-over.

  **What the gate takes away, and it is not nothing.** A skipped folder's `projectPath` is
  the stored one rather than a freshly derived one, which the unconditional pass repairs
  (rebuild, FTS recreate). (Search text without a cached session is on its own path since #951: the check of each launch, spec 54.) Since #880 a parser bump no longer runs that pass. (A transcript deleted in a cleared
  folder is pruned by the reconcile, so it is not on this list any more.)
  The fourth case was a hazard rather than a cost and is closed: a reply lost to a worker respawn or a quit left the folder stamped with
  a row that was never written — repaired for free by the old unconditional scan, and lost for ever
  under a gate. Until #997 the request's own stamp did that, because it was written *before* the post. A neighbour's still can: its walk
  may hold the lost file as it is now. `index-worker-client.js` takes the stamp back to 0 on `respawn` and `terminate` and hands the folder
  over, so the next gate trips on it.

The general shape is worth keeping even after both are closed: **a cost this app pays on the main thread
is not the only cost it imposes.** A CLI drawing its first frame is a real-time consumer of the PTY, and
work the app does in that window is charged to it, not to us.

## The app answering its own push (#590)

The same shape as #521 and found the same way — by reading a log at rest rather than under a
reproduction. `[index-worker] post reconcile … clone~35f/1177rows` fired **28 times in 93 seconds** in
an ordinary dev instance with two sessions writing, 1467 times in 36 minutes. The file lane beside it
was right (`clone~1f/1rows`); the reconcile lane shipped the whole cache to communicate a one-row
change.

**The cause is a loop the app closes on itself**, and the three routes the issue proposed all missed
it:

```
transcript append → postFile → applyFileReply → onFileApplied → notifyRendererProjectsChanged
                  → the renderer's loadProjects() → get-projects → the sweep → postReconcile
```

Every file apply buys a full reconcile through the sidebar's own refetch. And the reconcile it buys
finds **nothing**: the folder was stamped with the row (`stampReadFolder`; until #997 before the parse was posted), so the gate
walk trips on zero folders. 1177 rows gathered and cloned for a sweep with no work in it.

Why the issue's three routes were not built. **Coalescing already exists** —
`index-worker-client.js` keeps one reconcile in flight and one trailing, with the scope unioned; a
time-window coalesce on top would be a second mechanism for the same job. **Scoping the snapshot has no
input to scope on**: the gate walk runs in the worker, so main does not know which folder tripped, and
the unscoped callers carry no folder either. It would also make things worse rather than smaller — the
delete-diff is computed on main against the retained snapshot, so a tripped folder outside a scoped
snapshot gets an empty cached map, is fully re-read, and its delete-diff does not run at all, leaving a
ghost row. **A delta needs a copy on the far side**, and the worker holds none; `rootCacheReset` clears
the derive-project-path root memo, not a row cache.

So the fix is not to shrink the payload, it is not to ask. `src/app/index-sweep.js` owns the decision:
a `get-projects` that arrived within 1.5 s of one of this app's own `projects-changed` pushes is an
echo and is dropped, with a 30 s floor under it so the drift safety net still runs — an echo arriving
with no sweep in that long runs, and one that arrives sooner is remembered and run by a timer when the
floor elapses. Nothing is dropped outright; a sweep that was owed is only delayed.

**What is deliberately not throttled**: every caller that posts a reconcile *directly* —
`watch/projects.js` (a folder appeared or vanished), `watch/stores.js` (an Axis-B store moved),
`app/settings.js` (a backend was enabled or disabled) and `rebuild-cache` (force). That is what makes
the floor affordable: every change the app can actually observe already has its own path, and this
sweep is the net under the drift nobody observed.

**Measured.** One unforced post costs 1.48 ms on main at 35 folders / 1177 rows — `buildSnapshot`'s
`getAllCached` plus a `resolveRowFilePath` per row, then the structured clone (1.20 ms of the 1.48). A
replay of the loop's cadence on a virtual clock (a push every second, the renderer's refetch 350 ms
later, 36 minutes) posts **60 reconciles a minute before and 2 after**, with a longest gap between
sweeps of exactly the 30 s floor — about 70 000 row copies a minute down to about 2 400.

**What it takes away.** A repair sweep can now be up to 30 s late. Nothing a user *sees* is delayed —
`get-projects` answers from the cache and never waited on this — but a row that drifted is corrected up
to half a minute later than it was. The alternative was correcting it 46 times a minute and finding
nothing 45 of those times.
