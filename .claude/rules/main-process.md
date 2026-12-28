---
paths:
  - "src/main.js"
  - "src/preload.js"
  - "src/app/**"
  - "src/watch/**"
---

# Main process, ctx, IPC

## `src/main.js` is a composition root

a couple of thousand lines, down from 5011 — the split is done (#213), #227 moved nine more handlers out. What is
left: the requires, `DATA_DIR` (before anything requires db.js), the module wiring (count the `.init(`
calls rather than trusting a number written here — this one said "thirteen" through at least one
module being added), and the **small IPC handlers** that stayed on purpose (thin, no shared state;
moving them buys churn).
`GRANDFATHERED` in `test/main-no-new-ipc.test.js` is the list — count it there rather than here.

`src/app/` holds `lifecycle.js` (boot, ordered teardown), `external-links.js` (a link in any window the app shows opens in the browser, never in the window; a new window calls `keepLinksOutside`; #950, #955, #956), `windows.js` (its settings-window seed carries `addon`
and, since #803, a `cat` that is passed on only when it is in `SETTINGS_SEED_CATS` — the renderer's list of the
Plugins group's views plus `instructions`, `idle-maintenance` and `backends` (the welcome tour's gear, #873), compared
both ways by `test/settings-plugins.test.js`),
`notifications.js`, `hooks.js`, `variables.js`, `settings.js`, `quit-guard.js`,
`skills.js` (what a running session can be asked to run — #462; a BACKEND skill is asked for through
the descriptor's `listResources`/`expandResource`, a SWITCHBOARD skill belongs to nobody's CLI and is
always handed over as text. Since #803 it also answers the Plugins manager's neutral inventory — one row
per skill FILE, no backend id to the renderer, every owner of a file kept in main — and one skill's detail.
Since #803 T5 it is also the skill editor's door: `read-skill` / `save-skill` take an inventory ID, never a path, and
a registered project or none. The app's own skill is admitted by EQUALITY with `switchboardSkillFiles` (what the
expander named, real path inside `skillsDir`; a network path, a filesystem root, the home directory or above, and a
backend's own directory are refused) and written through `safe-write.js`; a backend's skill goes through
`backend-resources.js` for the first owner whose `resourceEditing` takes it. `editable` on a row is the same
predicate. The Agent Files tab (removed, #823) was not this door. `delete-skill` (E16) deletes a CLI's skill through `deleteResource` where the door
admits Edit and the listing does not mark the folder `fromPlugin` (`deletable` on a row, `fromPlugin` on an owner);
the app's own skills and a plugin's are never deleted here. Since #803 T12a it also
creates one: `get-skill-places` answers opaque place ids for the skills directories a backend's `skill` scaffold
claims, and `create-skill` writes there through `backend-resources.createResource`, never to a path the window names),
`skill-delivery.js` (what one skill is to one target backend — #803, spec 40 F2: `text`, `native`, `shared`,
`declined` or `none` with a sentence; it asks `resource-sources.resolve` for the target's configured source and
matches the skill file by containment, so the detail page and the launch cannot disagree. Pure, no IPC, names
no backend),
`plugins-inventory.js` (the installed plugins, packages and extensions and the reported apps the Plugins manager
lists — #803; a descriptor that states on/off answers `listPlugins`, one that does not is shown from its
`listResources` plugin rows with the state "not reported"; `listApps` is optional and nobody answers it yet. One
asker per CLI, no backend id in an answer. `open-plugin` takes a row's id and opens its folder through
`backend-resources.js`'s `openResource`, so it reaches only what that backend's listing reaches),
`resource-inventory.js` (the agents, commands and rules the Plugins manager lists — #823, spec 44; one row per file from
each descriptor's `listResources`/`expandResource`, one asker per CLI, `RESOURCE_VIEWS` is the one kind-to-view table, a CLI
with nothing for a view lands in `declines`; no path and no backend id field leave it, the owner CLI is an opaque `cli.key`.
It is also the doors for those rows: `read-resource-item` / `save-resource-item` / `delete-resource-item` / `create-resource-item`
take an inventory id, re-list on every call and delegate to `backend-resources.js`; a hook is read-only, a plugin's file never deleted; `match-resource-content` answers which items of those views and of Skills hold a text, reading the listed files bounded and memoised, and returns ids only — #823 T4),
`instruction-files.js` (the files that steer a CLI, one scope at a time — #823 T5, spec 44; the scan helpers `plans-memory.js` used (`memoryBackends`, `visibleProjectPaths`, `storeFoldersFor`, `scanMdFiles`, `claim`, `collectSource`) live here, and `plans-memory.js` still asks `memoryBackends` and `visibleProjectPaths` for the plans list. The Agent Files tab that shared them is gone (#823 T12). `get-instruction-inventory(scope)` — `'global'` or a registered project's path — lists listing kinds `memory`, `settings`, `memory-store`, `output-style`, `resource` first and then `memorySources` for what they add, one row per real path, every CLI that names it in `clis`, a file a command, agent or rule row owns left out. `read-instruction` / `save-instruction` take an inventory id and re-list on every call (equality, never a path); the save is `safe-write.js` with the editor's baseline and `format-validate.js`. No create, no delete for instruction files. Work files of a registered project (`<project>/.work-files/**`, T10) have their own three id doors: `get-instruction-work-files`, `read-instruction-work-file` and `delete-instruction-work-file` (Delete is the only write; the old path-based `read-work-file` / `delete-work-file` went with the tab, #823 T12; `plans-memory.js` keeps only `walkWorkFiles` and `WORK_FILES_CAP`, which these doors use). `locate-instruction` answers which listed file a real path is, for the sidebar's Edit button; `match-instruction-content` is T4's matcher over the scope's files; `get-session-instructions(projectPath, backendId)` is the session sidebar's list, the owner CLI's global and project files with the path for the read-only preview),
`project-check.js` (the measuring half of the project check — #964, spec 57; `measure-project(path)` for a registered project adds up what each CLI
loads (each descriptor's `contextFiles`, one asker per CLI; the load rules and limits stay in the backend's folder), lists references that lead nowhere
and passages that stand twice. Read-only, no session, no model; every walk and list is bounded and the long loops yield),
`check-run.js` + `check-prompts.js` (the judging half — #964, spec 57: one session per run, started by the page on a `checkProfile()` backend; its findings come through the `check` tool group,
the last run is one settings row `projectCheck:<owner>`, applying switches the mode and answers only the questions an accepted finding already answered),
`check-changes.js` + `line-diff.js` (what applying changed and the way back — copies before and after under `check-changes` in the data folder, one folder per run; no git, Electron-free, knows nothing of the run),
`forge-issues.js` (a project's GitHub or GitLab issues, read-only, #816, spec 42: nothing stored, no token; the timer is `forge-issues-follow.js`),
`forge-issues-follow.js` (keeps an open, visible issues list fresh — #882, spec 42; a factory `forge-issues.js` builds with every `init`. A sidebar `follow`s with its project, query and tier (`focused` 5 min, `visible` 15 min; the fastest live follower of a project and query wins), ONE unref'd timer per project and query reads once through the ordinary cached path (not forced: an answer under 30 s old or a read in flight serves it; a tick costs one `gh`, or one `glab` with the user name cached) and sends `forge-issues-updated` { projectPath, query } to each following window, which asks the list again from main's cache. A window's own `background` re-read is declined while the user is away. A failed read doubles the interval up to 30 min; any real read, the Reload buttons' included, restarts the clock (`noteRead`). `ctx.isUserAway` (presence) pauses it: the timer looks again every minute and starts no CLI. A destroyed window or a main-frame navigation drops its followers; `stop()` is in the teardown before `closeDb`. No CLI work while nobody follows. Clock and timers arrive through ctx for the suite),
`session-flow.js` (the Flow tab's read — #826, spec 46; a session id in, a `FlowSnapshot` out. One short-lived `src/workers/flow-worker.js` per request with `resourceLimits` and a 30 s timeout, a generation per window and session so a second call from the same window supersedes the first and a stale reply is dropped, `terminateAll()` in the teardown before `closeDb()`. A crash, timeout or out-of-memory answers a snapshot with `complete: false` and a limitation. `status` is one stat plus an optional 4 KB head hash (and, for a source with the role `subagents-dir`, one readdir and a stat per listed file) and answers `unchanged | grew | rewritten`. No `*Sync` call, no `sources` or path in any answer),
`flow-export.js` (the Flow tab's export — #826, spec 46 T17; `flow-export {sessionId, format}` re-reads the snapshot through `session-flow.js`, validates it, asks the native save dialog and writes through `safe-write.js`; a `FORMATS` table is where SVG/PDF/Mermaid join (JSON, SVG, PDF and Mermaid are in; PDF is the one `binary` entry: it builds after the save dialog, one at a time, and writes through `safeWrite.writeBinaryFile`). The answer is `{ ok, canceled, error, name }`, never a path; the JSON holds the neutral snapshot only, no `sources`, no fingerprint),
`flow-svg.js` (the SVG form of the Flow export — #826, spec 46 T18; a pure snapshot-to-string renderer called only by `flow-export.js`, no IPC, no DOM, no fs. It lays the snapshot out fully expanded with `src/shared/flow-layout.js`, words it with `src/shared/flow-text.js`, escapes every text and emits no script, handler, `href` or `foreignObject`),
`flow-pages.js` + `flow-pdf.js` (the PDF form of the Flow export — #826, spec 46 T19; `flow-pages.js` is pure: it cuts the expanded rows into A4 page slices that never split a card, repeats a header with the lane legend on every page, continues the rails across a cut and draws a spawn or return bar only on a page that holds both ends and its gap row, and wraps the page SVGs in one static HTML document. `flow-pdf.js` writes that HTML into a fresh temp directory (plain `fs`, flag `wx`; removed on every path and by `destroyPending`), prints it in a hidden `sandbox` window with `javascript: false` and no preload through `webContents.printToPDF`, and destroys the window on success, failure, a 60 s timeout and quit (`destroyPending` from the teardown). Electron arrives through a window factory),
`flow-mermaid.js` (the Mermaid form of the Flow export — #826, spec 46 T20; pure, called only by `flow-export.js`: `flowchart TD`, runs of equivalent calls as one node, one `subgraph` per lane nested by parent, spawn and dashed return edges, every label a quoted string with markup characters as numeric entities, no directive. Over `MAX_EDGES` it folds to one node per lane and turn, then cuts, each with a `%%` comment),
`process-usage.js` (what a session costs the machine — #834, spec 43; its process tree from `session.pty.pid` with CPU and memory, ONE sample for every session — `@vscode/windows-process-tree` from `process.pid` on Windows, an optional native module required lazily, one `ps` call elsewhere — shared by every request within `REUSE_MS` or while it is out. Nothing runs on its own: the sidebar's Processes group asks while it is open and in view. Names no backend),
`session-changes.js` + `session-changes-model.js` (what a session changed since the last review — #870, spec 47; a session id
in, never a path. The module gathers the lineage (D1: a `/clear` child continues its parent's timeline, a fork starts its
own), the derived rows of the scan, the timeline entries and the version-control facts, all through provider hooks with
`provider.bin`, a timeout, an output cap and a closed stdin; one read in flight per session and request, and a bounded
number of calls per refresh (`SPAWN_BOUND`: only the commits an answer shows are looked up). A recorded SHA is resolved and
accepted only when the full SHA starts with it; a transcript path on a foreign share is answered "outside" lexically
(`network-path.js`) and every other one is checked with `path-containment.js` before any use; a diff is asked by a
content-derived row id from a recent answer, and an unknown id is refused. What is kept per session is capped, and
`forget(sessionId)` drops it. An open group FOLLOWS (`session-changes-follow` answers `{ ok }`, `-unfollow` is fire-and-forget; `session-changes-open` answers a file row's contained path by row id; main sends
`session-changes-updated` { sessionId } to the windows that follow when the poller's status for the session's checkout
moved (`vcs.js` `onStatus`; an unchanged status sends nothing) or a scan wrote `changes` in its lineage
(`writeRows` in `index-writes.js` -> `noteScanWrite`); the window asks again. No timer; a destroyed window, a navigation and the last
unfollow end it, call `forget` and release the folder. Following also makes main follow the session's folder with the poller
itself (`ctx.followFolder`, key `changes:<sessionId>`, a main-side subscriber of `vcs.js`'s follow union beside the windows'
Repository lists), so the renderer never calls `vcsFollow` for it). The model is pure: ranges, All and Split, snapshot differences and the states of the spec.
`summary` reads the database only (the header figure). The Details window (`session-changes-open-details`) is one per session,
built in `vcs.js` beside the changes and diff windows (`openDetailsWindow`, focus-if-exists and told where to land through
`session-changes-details-at`, destroyed by `destroyAllVcsWindows`); its URL carries a session id, never a path. A large diff
opens in the CodeMirror diff window by row id (`session-changes-open-diff-window`), which asks the two sides through
`session-changes-versions` -> `vcs.js` `fileVersions` with a `rev`: a SHA main resolved itself, the working copy or a later SHA
as the new side. The range and view of a session (`session-changes-view-set`) are shared by the sidebar group and Details: `setView` tells every window that follows the session except the sender, which reads again on its own right after the write),
`stats.js` (the Stats page's answer — #877, spec 48; `stats-get` takes the filter the renderer built (or none: the remembered one), sanitises it (unknown range, a backend that cannot launch, a project that left the list, a capped model string), resolves the range on the local clock that arrives through ctx, folds the project filter to the owner plus its worktrees (after `known-worktree.refresh`, which is not guaranteed to have run) and the backend filter to the CLI, its templates and a driver (`rowOwnerOf`), runs `db.getStatsPayload` and folds the raw rows back onto the owning CLI and project. Label, colour, icon, cache accounting and "settled" are descriptor answers: a cost is settled only when `costSettled(status)` AND an actual figure; the hit rate is `cache-accounting.js`'s pairs summed across backends. The sanitised filter is echoed and remembered under the internal key `statsFilter`; `stats-facets` is the lazy dropdown read, `stats-set-rhythm` folds or opens the Rhythm block by editing only the stored filter (no payload). One `log.debug` line per call carries the elapsed ms (budget 250 ms for an unfiltered all-time payload). Names no backend, DB-free),
`usage-windows.js` (the usage windows of the Stats page — #883, spec 48 V11; pure, no Electron, db or IPC. `windowsOf` takes the buckets flagged `bar` with `resetsAt` and `windowMinutes` from a reading whose backend reports windows; `projectWindow` projects the percent to the reset (linear from the elapsed fraction, from the recent slope once 30 minutes of samples lie in the current window, `reached`, `too-early` under 5 %, `expired`); `createSampler` keeps the samples in memory only, fed by `collectUsage` once per poll, bounded per window. `stats.js` answers them as `stats-usage-windows` with this machine's figures for windows of a day or longer, template sessions excluded),
`stats-export.js` (the Stats page's export — #877, spec 48 V10; `stats-export {format, table, filter, view}` re-runs the page's query through `stats.getExportData` with the full row set (never rows from the renderer), asks the native save dialog (`dialog-dirs.js` kind `statsExport`) and writes bytes through `safeWrite.writeBinaryFile` (a CSV carries a UTF-8 BOM and CRLF, which `writeTextFile` cannot write). Answer `{ ok, canceled, error, name }`, never a path; rows are built field by field, display names only (no `openPath`, no `projectPath`). Electron-free, db-free, names no backend),
`spell-suggest-windows.js` (corrections from the Windows spell checker for `spell-check.js`, #818: one PowerShell started on demand; its script file is ours and per start, so reflex 11 does not apply to it),
`spell-check.js` (the spell check of a text field, #815: the switch and the languages from the settings blob, and the
menu on a marked word; since #839 also the plain text field menu, `editable-edit-menu`, opened only when a window asks
for its latest unmarked right click — the composer does; spec 32 has what was measured),
`convention-dirs.js` (**the** answer to "where does this project keep its handoffs and its plans" —
CLAUDE.md reflex 12; the handoff prompts, the plan prompt and a saved variable's insert template all
ask it, and a second reading of `eff.handoffDir` is how two of them start naming different directories.
The SURFACES beside those prompts ask it as well — the handoff save since #623, and since #630
`planDirFor` in `plans-memory.js`, which is where the plan-convention preview gets its default before
`planConventionApply` writes what the preview computed — so a prompt and the button beside it cannot name
different directories for the same project.
It also settles escaping, so a `../packets` setting falls back to the default instead of sending an
agent outside the tree, and the containment is STRICT: a setting naming the project root falls back
too, because neither feature means "the whole project is the directory". The LEXICAL rule moved to
`src/shared/convention-dir-name.js` since #630, so the welcome tour can answer the same question with no
project and no filesystem while somebody types into the setting. It is asked here on the **no-project
path only** — `if (!projectPath) return unusableConventionDirName(name) ? fallback : name` — and
**never as a pre-check in front of `isInside`**, which was the first version: `../<the project's own
name>/.plans` climbs out lexically and lands back in on disk, so a lexical veto silently refuses a setting
that works. An absolute name is not judged there at all, because whether it points inside is a question
about a project that module does not have.
Electron-free and DB-free:
`conventionDirs(projectPath, effectiveSettings)` is callable from `node --test` with a plain object),
`vscode-tasks.js` (a project's `.vscode/tasks.json` as plain rows for the launch popover's Custom commands flyout — #616; read-only, `tasks[]` only (no `launch.json`), parsed with `jsonc-parser` and answering `[]` on any parse error, a file over 512 KB or one whose real path leaves the project. A typed task (`npm`, …) and a task using a variable outside the substituted set (`${workspaceFolder}`, `${workspaceFolderBasename}`, `${userHome}`, `${pathSeparator}`, `${cwd}`, `${env:NAME}`) is a disabled row with a reason; an enabled row carries the launcher fields the in-app launcher path spawns. `"hide": true` tasks are left out; a line break in a command, an argument, the cwd or an env value disables the row, because the launcher path types the line into a shell. The project path comes from the renderer, so main.js hands in `isForeignNetworkFile` and a foreign share is refused before any stat. Never writes the file),
`file-access.js` (can this file be WRITTEN — #281; one handler rather than a flag on each of the four
readers that feed the viewer, three of which return a bare string. A missing file counts as writable
and so does anything the check cannot answer: a false read-only locks an editable file out of its
editor, which is the worse failure),
`live-owners.js` (is something OUTSIDE Switchboard running this session — #172; the two-hook split and
the three things it cost are in `.claude/rules/backends.md`),
`live-sessions.js` (what main knows about a running session that the INDEX has never seen — #461;
Hermes in its degraded mode writes no record, and reloading the window used to leave a live PTY with
nothing on screen. Deliberately NOT folded into the projects payload — synthesised rows would reach
search, stats and every counter that expects an indexed one. Its payload also carries **`liveBound`**
(#305), and that field is meaningless alone: `supportsLiveRebinding` says a backend CAN report,
`liveBound` says the argument that makes it report reached THIS spawn. Everything that stops it is
swallowed on purpose — no hook URL, a backend that declines, a throw — so `false` means "cannot report"
for one backend and "was supposed to and did not" for another. **`liveBindingMissing` beside it IS that
pairing**, answered here because both facts live in this process: true only for a backend that CAN report
on a spawn that did not get what makes it report — never for a plain terminal, which was never meant to
have one, and never for a spawn that got it. It exists because a consumer who has to remember the
second question is one who will forget it, and because the only consumer is the renderer, which may name
no backend at all (reflex 5). It fails toward SILENCE — no backend id, no registry, an unknown id, a
throw all answer false — since a mark that appears because a lookup failed accuses a session that is
working),
`store-record-notice.js` (which live sessions their backend has no record of, so no busy/idle can be
shown — decided in `src/watch/adopt.js`),
`settings-transfer.js`, `backend-models.js` + `backend-resources.js` (backend-owned model and
resource discovery — the core asks the descriptor, each backend owns how it shells out and fails; since #925
`backend-models.js` also answers `backend-option-notes`, the descriptor's `optionNotes` about a value typed into a
field that declares `notesOnValue`, drawn by `src/renderer/lib/model-choices.js` and never a reason to refuse a save),
`plans-memory.js` (the Plans tab — #227, and #450 put the plan convention here too; the Agent Files tab and its
`get-memories` / `read-memory` / `save-memory` / `read-work-file` / `delete-work-file` handlers are gone, #823 T12. What is left
besides plans is the work-file walk the project Instructions page reuses. At start `init` deletes the rows an older version
indexed under the FTS types `memory` and `work-file`; nothing indexes them any more and no schema changed),
`handoffs.js` (where a handoff packet lives — #468; the directories it is read from and written to, the file format, and the one-time export of the rows it used to be),
`file-watch.js` (keeping an open document live while something else rewrites it — #452; the watch
moved out of main.js because it only ever told the main window and kept no refcount),
`vcs.js` (the VCS poller + its standalone windows — #277), `detach.js` (detached session
windows — #2, and since #316 which window renders which session), `presence.js` (is the USER at the
machine — #386; one global fact, because every renderer has its own `windowFocused` and none can see
the others. Since #673 "at the machine" means input ANYWHERE: main polls `powerMonitor.getSystemIdleTime()`
every `SYSTEM_IDLE_POLL_MS`, and the windows' own reports (`shell/presence-report.js`, loaded by every page, checked by `test/presence-reporting.test.js`) stay the fast path. A gap counts as an absence only where an OS reading vouches for it, and a
`resume` only stops a pre-sleep reading from vouching. The reader and the resume subscription arrive through
ctx, and the poll starts in `lifecycle.js` after `ready`, not at wiring — `powerMonitor` cannot be read
before it. `isUserAway()` (#882) answers whether the last sign of life is older than the away threshold; unknown is not away), `renderer-stalls.js` (a window's own thread held for long — #707; `[loop-lag]` sees main only, so
`src/renderer/shell/stall-report.js` observes the window's long tasks and this module validates and logs
them with the renderer breadcrumbs that started inside; the renderer never writes the log itself),
`timeline.js` (what happened to a session — #396; the one writer of the record, so a
session has one history however its windows come and go), `turn-hold.js` (a "the agent finished" that
is about to be wrong — #495; a CLI announces the end and the start of a turn through two events and
nothing orders them, so a `Stop` arriving while a prompt is still queued is held rather than delivered.
Reads no transcript: the `readTurnQueue` descriptor hook answers whether a turn is still owed, and a
backend that declines gets the behaviour that shipped before it. A session driven over a pipe whose runtime
answers no turn line is asked first through `agentRpc.turnQueueOf`, which counts the turn lines the core
wrote while a turn ran — #660), `session-shutdown.js` (stopping every CLI
process and CHECKING that it stopped — #424), `db-upkeep.js` (when the database is compacted and how
much of it — #430; the SQL is `src/db/compact.js`, what needs to know about the app is here),
`search-repair.js` (when the search index is checked, repaired and rebuilt — #959; a factory over the pure
`src/db/search-index-repair.js`, run by the upkeep timer before its pass and once per launch after a corrupt query. Slices with a
pause, stopped by a quit, picked up by the next launch; `isIndexing()` marks a search answer as partial. Since #951 it also indexes what a write too large to do it itself left waiting (`noteWaiting`, called by the store's listener), without a merge. No IPC, db-free, Electron-free),
`search-fill.js` (whether the sessions' index by turn is filled, and its check at each launch — #951, spec 54. At an upgrade it writes the state as not filled and
only then empties the old index of its sessions. Filled needs the cold scan (`onScanApplied`), a full reconcile posted after it (`fullReconcilePosted`) and an
empty queue of the filler; a cancelled scan completes nothing, and a folder it could not write holds the state until a reconcile has, and so does a session that is owed a full read (`turnsMissing`). Before the old index goes, a session whose transcript is gone gets an entry from what that index held (`carryOver`). It also answers what `get-projects` waits for. No IPC, db-free, Electron-free),
`search-place.js` (from a hit of the sidebar's search to its place in the transcript — #960, spec 54. `placeOf`, asked at the click, answers neutral facts out of the index; the entry is picked in the renderer by `src/renderer/lib/search-hit.js`, because only the viewer knows what it drew. `markUnreadable` runs once per `search` answer and says which hits have no transcript to open; "gone" needs an ENOENT or ENOTDIR, and the file checks have 300 ms in all, one at a time per store; a store that left one unanswered is not asked again until it is back. Electron-free, db-free, names no backend),
`dev-reload.js` (a dev run following an edit under `src/` — `src/renderer/**` reloads the windows, the
rest of `src/` restarts the app through `app.relaunch()` + `app.quit()` so the teardown runs, #665; it
replaced `electron-reloader`, and the module header has the two measured defects that retired it),
`storage-flush.js` (after a re-key, ask Chromium once to commit the renderer's localStorage — #669; the
renamed restore set and pane layout were measured lost to a kill fourteen seconds after the re-key, because
Chromium commits localStorage on a delay of its own. Called right after both `session-forked` sends, never on
every write),
`vcs-ignore.js` (will this directory be committed — the two questions asked before the app suggests writing into one; shared by the plans convention and the handoff writer since #468),
`task-worktree.js` (the checkouts the app creates for a writing task — #805, spec 41; under the data folder, outside
every project, removed only when a row in `app_worktree` says the app made it. No IPC: the task runner is its caller),
`build-dirs.js` (generated output, fetched dependencies and the VCS stores, by NAME — what a walk does
not enter and a watch does not follow, #483. Its second export is the one that is not guessable:
**anything that stats a path ending in `.asar` holds that file open for the life of the process.**
`existsSync`, `statSync`, `lstatSync`, `realpathSync` and `openSync` all do it, including the call that
throws ENOENT; a plain `readdir` of the parent does not. Electron reads such a path as an archive root and
caches the `Archive` with its descriptor open, and there is no API to close it — so "read it and let go"
is not available and the only move is not to touch the file. That is what made every `npm run build:win`
fail while a dev instance of the same checkout ran: `electron-reloader` handed chokidar the whole
repository, it walked `dist/`, and `electron-builder` could no longer unlink `app.asar`. Its callers are
`dev-reload.js` (the reloader that replaced it at #665 — it watches `src/` only and skips a build
directory inside it by name), `plans-memory.js`, `path-completion.js` and `backends/resource-expand.js`. Deliberately NOT
`backends/file-store.js`: a store walk that quietly returns fewer transcripts feeds a reconcile that
purges history it only failed to read, #197),
`index-sweep.js` (WHEN the index-repair sweep a `get-projects` asks for actually runs — #590; `queueLater` is the same for a folder that has to be looked at again or a sweep lost with its worker, #951, at most one per floor; the
decision left main.js so it is testable, and it exists because the app was answering its own push. A
transcript append pushes `projects-changed`, the renderer refetches, and that refetch used to queue a
full reconcile that found nothing — `refreshFilePrepare` had already stamped the folder. A
`get-projects` inside the echo window of one of our own pushes is dropped, with a floor so the drift
safety net still runs; every caller that posts a reconcile DIRECTLY — the two watchers, the settings
enable/disable, `rebuild-cache` — is untouched, and that is what makes the floor affordable),
`path-containment.js` (is this path inside that one — #474; the REAL path of both sides, so a junction
cannot be spelled inside a project it is not in. One implementation for the plan directories, the handoff
directories, the folder picked after a refused write, the backend resources and the working-copy readers
in `vcs.js` (#476). What each caller keeps of its own is the CHEAP half: a lexical pre-check, and in
`backend-resources.js` the rule that a resource must already EXIST. **In `vcs.js` the question is asked about the
DIRECTORY, before the stat**: `lstat` sees only the final component — every directory above it was
already followed — and that reader answers a missing file with an empty side, so a check placed after the
stat never sees a path that escaped and had nothing at the end of it. The LEAF keeps its own sentence: a
link the user can see and fix must not be reported as "outside". **It answers EQUALITY too — `samePath`,
#545** — the same two rules for a caller whose question is "this one" rather than "inside it": Claude's
plugin records name the project an install belongs to, and that answer sets a listing entry's scope, so a
resolved-string compare dropped a linked project's plugins and called two Linux directories that differ
only in case one project. A path compare that reaches a scope is still a path compare. **And it answers as
a KEY — `pathKey`, #563** — because project grouping files thousands of rows into buckets and a predicate
cannot be a bucket: the three compares that decided a project's identity by string
(`session/derive-project-path.js`, `projects/projects.js`, `backends/rewrite-cwd.js`) needed the canonical
form itself. `pathKey` is the only memoised thing in the file, and the split is deliberate: the guards
above cost ~92 µs a call against ~0.7 µs for the string compare they replaced, which is affordable for a
decision about writing somewhere and is not affordable per session row — a sidebar rebuild measured 16 ms
with the memo and 311 ms without it. A stale key costs a regrouping; a stale guard costs an escape, so the
guards keep asking the disk), 
`approval-memory.js` (what the user already allowed for a runtime-driven session's approval questions — #731;
a session's allows by session id in the database, a project's rules as lines of the backend option the `rpc`
half names, written through `settings.persistSettingsBlob`. It stores strings only: what a rule means is the
backend's `approvalAutoAnswer`),
`agent-rpc.js` (a session DRIVEN over a runtime protocol instead of watched in a PTY — #568; the child on a
pipe, wrapped to answer what `session.pty` is asked so stop, quit, re-key and the exit handler run
unchanged; the backend's `rpc` half turns lines into the app's own ops and back, so this module names no
backend and reads no format. Its busy/idle goes through `hooks.deliverBindSignal`, the same delivery a
terminal's binding extension gets — a second copy of that path is how the two would start to disagree
about when a session is finished. A core caller can follow a session without a view through
`observe(sessionId, observer)` — the review and task runners do (spec 39, spec 41): busy edges with the turn's outcome,
finished entries with their assistant text, the text still streaming (coalesced like the view's), every ask before the
approval memory, the exit. An observer that says `answersFromMemory: false` (the task runner) keeps the approval memory
from answering its session's asks or remembering an answer, and `onAskSettled(id)` tells it a question left the open set),
`idle-maintenance.js` (the schedule that keeps a pipe-driven session's cache warm or compacts it while idle — #827, spec 45; keyed on the tag `agent-rpc.js` reports edges under, so a re-key does not move it; the session's override is also stored by session id through `ctx.loadOverride`/`saveOverride`, so a resume takes it back (spec 45, O2). Off by default, every idle period bounded by a limit and a ceiling, and `stop()` runs before the database closes. Electron-free, db-free, names no backend: the actions and the gate are `agent-rpc.js`'s, the bound is the descriptor's `idleMaintenance()`),
`context-report.js` (the context window a CLI reports in its hooks — #931, spec 28; asks the descriptor's `readContextReport`, keeps the last answer and its time per session in `session_meta`, and pushes only when the window changed. Electron-free, db-free, no IPC, names no backend),
`mcp-reload.js` (which running sessions owe their backend a live MCP reload and when it is applied — #910, spec 50; hears the same edges as `idle-maintenance.js` (`main.js` fans `onMaintenanceEdge` out to both), keyed on the handle's tag so a re-key does not move it. A per-session pending flag is applied at the next idle edge — `handle.settled()`: not busy, no open ask, nothing held; a composer draft does not count — and several changes coalesce into one reload and one `info` notice (names only, "after the turn" when held; "Restart the session to apply" for what the backend cannot take). The descriptor's `mcpReload()` answer decides: `auto: 'notice'` gives the notice and no reload request, `removes` says what a dropped or changed launch-given server can do, `when: 'idle'` holds even a manual reload to the idle edge. It keeps the rows the session has (`have`), so a diff is against what it holds. Entry points: `requestReload(sessionId, { reason })` (`'manual'` is the dialog's), `noteSettingsChanged(ownerPath)` (the settings trigger, T4); the rows come from `ctx.desiredRows` = `mcp-inject.js`'s `rowsForRunningSession`. A failure is one `warning` notice. No IPC, no timer; `stop()` runs in the teardown before the database closes. Electron-free, db-free, names no backend; no row content in a log line or a notice),
`agent-shell.js` (a `!` line run BY THE APP for a runtime-driven session whose protocol has no shell command —
#786, claude-native; the project's terminal shell as a login shell with no stdin, output kept up to a cap, the
tree killed on Stop and on the session's exit, no timeout. `agent-rpc.js` starts it and carries the finished line
into the next turn, or sends it as a turn of its own once the session is idle (#788); the format the model reads is the backend's),
`dialog-dirs.js` (where a native file dialog opens — #843; Electron 43 stopped letting the OS remember the last folder, so the project picker, the settings export/import and the Flow export (`flowExport`) and the Stats export (`statsExport`) remember theirs under the internal settings key `lastDialogDir`, per kind of dialog. A folder that is gone or spelled as a network path is not handed back, so a dialog never touches a share by itself. Electron-free, DB-free: the settings accessors arrive through `init`),
`documents.js` (opening a document an agent read — #755; a backend stamps a neutral `document` element into a `Read` result, `agent-rpc.js` keeps its path in a registry on the session's state, and `document-open` accepts only a registered path: absolute, local — a network path refused before any stat — its real path again network-free, sensitive-free and with a document extension, a regular file. No project containment root, because an agent may read from anywhere; `how` is `default`, `tab`, `click` or `folder`, `click` following `fileClickTarget` with the terminal's Ctrl/Cmd inversion and `folder` (#837) revealing the file through `shell.showItemInFolder`. `document-read` (#764) answers the text of a Markdown or HTML document for the card's viewer through the same `checkDocument`, up to `READ_MAX_BYTES`, and since #781 the bytes of a PDF whose result has no page images, up to `PDF_READ_MAX_BYTES`),
`resource-sources.js` (which of ANOTHER backend's skills, commands, agents and MCP servers a session takes over — #632, #639, #633,
"Resources from"; the one answer the spawn path and the settings preview both ask, so they cannot disagree —
except in how an MCP definition's `${VAR}` expands, against the session's environment at spawn and the app's in the preview.
It also fills the choices of a `configFields` select that declares `choicesFrom: 'sharedResourceSources'`,
at the `backends-list` projection, because a backend's own folder cannot name the other backends),
`mcp-inject.js` (the per-spawn MCP injection — #789, spec 34; turns "sources" into neutral server rows, drops
the transports a descriptor does not accept, asks its `buildMcpInjection` hook and answers `{ args, env,
names, externalNames, release }` or `null`. Before the emitter it also applies the descriptor's `externalMcpTakes` to
rows from a source marked `external` (a stdio row with a `cwd` the backend does not take is declined) and drops any
row whose url or command is empty, so `externalNames` holds only the project rows handed to the emitter — the
count the prune's D-P6 guard uses (spec 37, O5 and O8). Electron-free and db-free, names no backend. The spawn path calls it once, best-effort:
a failure is a warning and the session starts without the tool. Two sources: Switchboard's own HTTP endpoint,
registered on `src/servers/mcp-http.js`, and the project's `externalMcpServers` list (spec 36). `externalServersFor`
answers that list's enabled entries for one backend; the source injects from it and the prune counts it. `acceptedRows` is the one row filter the launch and a reload share, `rowsForRunningSession` the project's rows a running session should hold now (#910, no own server), `diffRows` the pure by-name added/dropped/changed diff, names only),
`session-notice.js` (the app's own word to a running session, one message that starts a turn there — #912, spec 34; through `agentRpc.queueAppTurn` for a session on a pipe, through the descriptor's `messageRunningSession` hook for a terminal, `null` where neither exists. Its one caller is the late decision of the agent-facing diff review. Never types into a terminal. Electron-free, db-free, no IPC, names no backend),
`mcp-prune.js` (the per-spawn MCP prune — #789, spec 36; asks a descriptor's `buildMcpPrune` when the project set `externalMcpPrune` and the backend declares `providesMcpPrune`, answers `{ args, env }` or `null`. No release half. Electron-free, db-free, names no backend; the spawn block runs after the injection and outside its gate. It is skipped with a warning when the project has servers for the backend and none of them reached the launch, D-P6),
`external-mcp.js` (the per-project `externalMcpServers` list — #789, spec 36; a pure validator plus a reader that takes
`getSetting`, so it is Electron-free and db-free. The key is dropped on settings import),
`session-view.js` (which view a session of an owner/driver pair opens in — #670; the write that is not a
spawn, taking a stored `session_meta.opener` back, which pushes `projects-changed` because only main can
re-derive the row's view through `openerFor`. Setting a view is always an open, stored by the spawn),
`discovery-reader.js` (the project-scoped reader behind the session-discovery tools — #507, spec 35; a factory over
plain dependencies, one per registration, handed to the MCP bridge as `entry.discovery`. It re-derives its
session and handoff listings on every call and answers only what is in them (since #923 it also searches: `ctx.searchSessions` gets the ids of that listing, and `null` from it is a failure, not "no hits"; since #951 `readSession` with `aroundTurn` answers from `ctx.turnIndex`, asked only after the listing held the session), so a session of another project and
one that does not exist give the same sentence. Since #918 T5 a call may name a `project`: the reader asks its optional `access` (`project-access.js` `forCaller`) `check('read', ref)` before it reads anything and then answers for the target's path with `self` false; without `access` any non-empty `project` is refused with the one refusal sentence. `listProjects` answers `{ id, name, self, access }`, no path. Electron-free, db-free, no IPC, names no backend),
`project-access.js` (what a session may reach in ANOTHER project — #918, spec 51; the pure core: `projectList` is the one project-list rule (registered, not hidden, folder present, not a worktree; auto-hidden included; a foreign network path counts as missing and is never stat-ed), `readGrants` reads a target's `mcpAccess` (malformed grants nothing), `handleOf` is the opaque `p-` id, an HMAC keyed with the per-install secret `handleSecret` keeps in the data folder (O15) and `resolve` finds one project by handle or exact name. Compares by `pathKey`, owners by `settingsOwnerPath`, never builds `project:<path>`. Since T3 also `createProjectAccess(ctx).forCaller({ sourceProjectPath, callerTag, getWindow })` -> `{ listProjects, check(kind, ref), release }` (and `shutdown()` for the teardown): the grant check reads the target's blob on every call, keeps Allow-for-session and Deny per registration in memory, asks through `ctx.askUser` (the in-app box of the asked window, T7b; one box at a time, five outstanding at most, calls on one registration/target/kind share an answer, 45 s timeout through `ctx.setTimer`, no usable window or quitting = refusal; a minimised or hidden window is asked and flashes, O16) and writes "Allow always" through `ctx.writeGrant`; every refusal is the one `REFUSAL` sentence and the cause goes to `info` without a path. No clock of its own. Since T4 also the grant store and its doors: `init(ctx)` (`getProjectBlob`, `persistProjectBlob` and `getGlobalSettings`, which `settings.js` answers so no key is built here, plus the four `projectList` members, `log`), `writeGrant` (the one writer of `mcpAccess`, read-merge-write of that one key through `persistSettingsBlob`, `{ ok }`), `mcpAccessAsk` (validated: only `ask` / `refuse`) and `registerIpc` for `mcp-access-get` / `-set` / `-projects`; every stored grant change calls `ctx.notifyAccessChanged()`, which `main.js` turns into `mcp-access-changed` to every window (the settings window gets no `projects-changed`). Since T7 `wire(ctx)` is the one call `main.js` makes: it runs `init`, makes the secret once (a throw = one `warn` with the error code and no path, `forCaller` then answers null and the doors keep working), builds the access module and answers `{ forCaller, shutdown }`; `electronParts({ log })` holds the ask's door to the window (T7b): `askUser` pushes `project-access-ask` { id, message, detail, buttons } to the asked window's web contents (taskbar flash only when it is not focused, stopped when the ask settles), the renderer draws it in `src/renderer/dialogs/project-access-ask.js` with the dialog kit and answers through `project-access-answer` (accepted once, from that web contents, with an index that names a button), the abort sends `project-access-ask-cancel` { id }, and a reload, crash or closing of the window rejects the ask (not answered, not remembered); `windowUsable` is false for none, a destroyed window, a gone renderer or one that is still loading. The spawn path builds one `forCaller` per registration with a discovery, review or tasks group (none for a spawned child), `mcp-inject.js` releases it with the registration, and `shutdown()` runs in the teardown with the other timers, before `closeDb`. Electron-free, db-free, names no backend),
`browser-view.js` (the built-in browser's pages — #952, spec 52: one native view per session, parked in a hidden `BaseWindow` until a pane shows it, the one navigation guard, the profile per project, the pane's IPC; Electron through ctx. `endAll()` runs when the main window closes and `shutdown()` in the teardown, or the hidden window holds the app open),
`browser-page.js` (one such page over the DevTools protocol: snapshot, click, type, wait, console, network, script; pure over a `send` function),
`browser-access.js` (the lists `browserAccess` of the global and a project's settings, their one writer and their IPC; `settings.js` re-attaches the stored ones on every write the renderer asks for),
`consent.js` (allow once / always / deny for an agent's action: one box at a time, 45 s, answers per session in memory, "always" through the caller's `write`; it draws through `project-access.js`'s door and knows no browser and no host; `every: true` asks about this one action and remembers nothing, #954),
`ssh-hosts.js` (the SSH hosts agents may use — #954, spec 53: the list, its rules on save and on read, the grants and the added folders; the one writer of `sshHosts`, `sshAccess`, `sshPath`, `sshAgent`, which `settings.js` re-attaches and an import drops. #40 needs the same list),
`ssh-exec.js` (runs the installed `ssh` / `scp` / `ssh-add`: the config per run, the known keys, cutting, ending the process tree; asks nobody and knows no session),
`ssh-service.js` (one object per registration over those two and `consent.js`: the questions, the jobs that answer after 45 s with an id, the local path check, the record without the command; and the settings pages' IPC. The question of a page's Test is drawn in the settings window, so `settings.html` loads `project-access-ask.js`),
`docs-reader.js` (the reader behind the `docs` MCP tools — #973, spec 59: one per registration, one `src/workers/docs-worker.js` per project root shared between them, ended when idle or released; refuses network projects and file names lexically; `check-docs-folders` checks a project's `docsFolders` before a save (#974, `docs-folders.js`); `get-docs-status` answers the project page how many files it covers, for a listed project; `stop()` runs in the teardown before the database closes. Electron-free, db-free),
`session-context.js` (what a session's own agent may ask about its context — #963, spec 56: the sidebar's figures, and a compaction of itself that is scheduled during the turn and runs after it; hears the same edges as `idle-maintenance.js`, keyed on the handle's tag, and a tag without a handle is a terminal session. The follow-up prompt goes through `agent-rpc.js`'s message queue only after a CONFIRMED compaction. `stop()` runs in the teardown before the database closes. Electron-free, db-free, no IPC, names no backend),
`file-restore.js` (a session's files back to before one of its prompts — #924, spec 55: the preview, the restore the CLI carries out through `agent-rpc.js`, and the undo, which is the app's own copies under `file-restores` in the data folder, one folder per restore; a restore and an undo are good only for the list that was confirmed, and a request the CLI never answered keeps its copies. Electron-free, db-free, names no backend),
`flow-app-events.js` (the browser's and the SSH hosts' recorded questions as steps of a flow snapshot, called by `session-flow.js`),
`review-runner.js` (one agent asks another backend for a read-only second opinion — #507 slice 2b, spec 39; a factory
per registration like the discovery reader. It opens the review session through `openTerminal` with the target's
read-only profile as session options, follows it with `agentRpc.observe` (no view), sends one turn, keeps the last
assistant text, refuses every ask, and stops the session through `terminal/stop-session.js`. The caller polls
`result(id)`; 10 minutes, 32 768 code points, one review per caller and three in the app. Since #918 T6 `start` may name a `project` (see `child-runner.js`). Every effect arrives through
`ctx`; it imports no backend folder and names no backend. Since #804 it is the review's POLICY over `child-runner.js`),
`task-actions.js` (what the user can do with a task's row — #804 T8, spec 41: `task-remove-worktree` takes a session id,
never a path; the worktree is the session's own folder and must be an `app_worktree` row, a live session in it is refused,
uncommitted changes answer `dirty` and only `force` removes them. The branch stays),
`child-runner.js` (the machinery a session uses to start another and follow it — #804, spec 41: the id table, the per-caller
and app-wide caps, the timers, the end of a turn, the stop path, the caller ending, once for reviews and tasks. A policy
supplies the sentences, the caps, the preamble, the launch options, the observer's own members, an optional `prepare` /
`discard` around the spawn and the result's projection. Since #918 T6 a start may name a `project`: with an optional `access` (`project-access.js` `forCaller`) it asks `check('start', ref)` after the cheap argument checks and before the caps are looked at or counted, then uses the target's path for `policy.prepare`, the spawn `cwd` and `storedModel`; without `access` a named project is refused with `REFUSAL`. A refused check leaves no record; caps, the depth marker, the link and the stop on the caller's end are unchanged),
`task-runner.js` (a WRITING task on another backend — #804, spec 41 T5 + T6: the task's policy over `child-runner.js`. A
worktree from `task-worktree.js` before the spawn, the caller project's trust granted to it (O16), `spawnKind: 'task'`
so the session is not silenced; its observer answers no question (the card and the attention are the core's), says
`answersFromMemory: false`, arms a 10-minute bound per open question and ends the task `failed` past it; `result`
projects `needs-input` while one is open. With a `project` on the start (#918 T6) the trust read (O16) and the worktree are the target's: `prepare` is handed the target path, so a target the backend does not trust answers `untrusted` and makes no worktree. 30 minutes, one per caller, three in the app. Wired in `src/main.js` as
`createTaskRunner` and built per registration by the spawn for the `tasks` tool group, `src/servers/task-tools.js`),
`path-completion.js` (what an `@` in a session's text input completes to — #643; the project's files, by
`readdir` for a named directory and by a bounded, cached, ASYNCHRONOUS walk for a bare name — a synchronous one
measured 498 ms on a home directory, on the main process. It asks `isAtOrInside` about the directory BEFORE it
reads it, never descends into a link, refuses an `.asar` segment before resolving, and skips what
`build-dirs.js` names; no IPC of its own — `agent-rpc.js`
answers `agent-paths` with it against the session's working directory),
`clipboard-insert.js` (what the system clipboard hands a `{clipboard}` insert — #491; the paste/drop
ladder of #307 on the side of the IPC where there is no DataTransfer, so a copied file, a snapshotted
bitmap and plain text are told apart once rather than per caller. It quotes and cleans nothing: the
shell family and the secret flag live in `variables.js`, which is where those decisions belong),
`network-path.js` (may the app touch this network path — #780; touching one is an SMB connection to
whoever named it, so the answer is LEXICAL and comes before any stat: a network path is allowed only on the
`\\host\share` of a project the register knows and has not removed. main.js asks it as
`isForeignNetworkFile`, of the path as handed in and as resolved, in the two panel readers, the panel
writer, `open-path` and `open-in-editor` (an OSC 8 link's target is not the text clicked), hands it to
`file-watch.js` through ctx and to the MCP bridge through `setPathGuard` — the bridge refuses every
network path until then. It fails closed where two names reach one place (`\\nas` and `\\nas.corp`, an IP
and a name). `documents.js` refuses network paths on its own and does not use it;
`test/network-path.test.js` checks the wiring by source),
`path-resolve.js` (where a command lives on PATH, without blocking the main process — #789 slice D, spec 36; one
async `readdir` per PATH directory shared by every name asked for, `missing` only with evidence and `unknown` with a
reason otherwise, a network or relative PATH entry never touched. It exists because `src/app/` may not import
`findOnPath` from `src/backends/file-store.js`; #790 reaches it through `external-mcp-check.js` for `uv`, `pipx` and the
catalog's servers, not as a second direct caller),
`external-mcp-check.js` (the static check of a project's external MCP server entries — #789 slice D, spec 36; entries in, neutral facts out: does the command resolve (`path-resolve.js`), is every `${VAR}` set, which enabled backends take the entry and why not. It reuses the launch's own rules (`references`/`expand`, `entryAppliesTo`, the descriptor's `externalMcpTakes`, the unset-variable skip of `externalServersSource`) and `test/external-mcp-check-agreement.test.js` runs the real launch path against it. No value ever leaves it, only names, states and reason codes; IPC `external-mcp-check`; #790 reuses `checkEntries`),
`mcp-registry.js` (the search in the official MCP Registry behind the Marketplace category (the global "MCP servers" until #803) — #790, spec 38; one `GET` to one fixed `https` host, only when the user presses Search, with a timeout, a streamed body-size cap and redirects refused. The term is the only variable part and is never logged. The reply is validated field by field against spec 38's "Registry facts", stripped of control characters and capped; a command is built by main only for a `pypi` package whose identifier passes the PyPI name rule and the catalog's token rule (`commandLine` in `src/shared/mcp-addon-catalog.js`), never taken from the registry. IPC `mcp-registry-search`),
`readable-error.js` (what a THROWN filesystem error may say to a user — #444; it names the path it
failed on, so the errno is translated and the rest of the message is dropped, with the raw text sent to
the log instead. A reason a module wrote itself is not an error and never goes through it),
`safe-write.js` + `format-validate.js` (how this app overwrites a file a CLI also owns — #441, below) and
`terminal/` (`session-identity.js` = whose exit a late exit is while its id is reopened, #854; `spawn.js` = open-terminal, plus `resume-launch-preview` (the options a plain resume would send, #760) among its IPC handlers; `io.js` = input/resize/redraw/flow control, plus the PTY
pure-logic and half a dozen more — list it).

**A plain terminal WRAPS nothing, and says what it is instead (#588).** It used to install a `claude`
shim 300 ms after the spawn — a shell function, a PowerShell function or a doskey macro — that printed
"use the + button" and refused. The text was never the problem; the wrapper was. `export -f` carried it
into every child process, so a script that shelled out to the CLI got the refusal; a custom launcher's
command is typed into that same shell at 600 ms and was refused by the app that typed it; `ENV` and
`BASH_ENV` were set to the wrapper TEXT while both name a file to source, so they defined nothing and
leaked two junk values into every child; and it had to be spelled per shell syntax, where "bash-like"
meant anything that was not pwsh or cmd — fish and nushell were handed bash. It also named a backend
binary in `src/app/**`, which is reflex 5.

What replaced it is one dim line in the session's own buffer, through the same path as the startup hint
and the resume notice, naming no backend. Two things about it are not obvious and are measured, not
chosen: it **waits for the shell to stop drawing** (a Git Bash login shell under ConPTY sends its
mode-set at 267 ms and its `ESC[2J` at 268 ms, so a notice written at open and a notice written on the
first byte were both wiped one millisecond later), and a **launcher terminal does not get it** — that
terminal was opened to run one command the user saved, and telling them it is unmonitored answers a
question they did not ask. A shell that prints nothing never shows it either; the silence notice covers
that case and says something more useful.
**The directory is the truth** — this enumeration has now silently missed modules twice, most recently
five at once including `convention-dirs.js`, which CLAUDE.md reflex 12 sends you here to find. It is
kept complete rather than cut down to the pointer, because the alternative was tried and the pointer is
what people skip: a reader who does not already know a module exists has no reason to list a directory.
So the price of the list is that **whoever adds a module to `src/app/` adds its line here** — and until
that has a guard, list `src/app/` yourself before assuming an area has no home yet.

## The post-reconcile upkeep is THREE steps, and the third decides whether anyone is told (#594)

`afterReconcile` in `src/main.js` is what the index worker calls after it applies a sweep, and it is the
one place main's own bookkeeping hangs off. It runs `syncRegistry`, `applyAutoHide` and — since #594 —
`sessionCache.refreshWorktreeDirs()`, which re-collects the worktrees the visible projects hold on disk.

**Its answer joins the push condition, and that is the part to keep.** The sweep notifies the renderer
only when the INDEX moved, and a new worktree checkout moves no index at all: it is a directory somebody
created, not a session anybody wrote. So the row was in the payload, correct, and never rendered until
something unrelated happened to change a row. `if (changed || worktreeDirsMoved)` is what fixes that, and
the collector reports whether its ANSWER moved rather than whether it ran — pushing on "a pass ran" would
rebuild the sidebar on every quiet pass instead.

What keeps this affordable is not this file: the collector carries a floor of its own (`src/index/worktree-dirs.js`,
`.claude/rules/db.md`), so how often `afterReconcile` fires decides nothing about the filesystem cost. A
fourth step added here inherits the same obligation — say whether it changed anything, or the push
condition silently stops covering it.

## Quitting WAITS, and both kill sites go through one module (#424)

`pty.kill()` is asynchronous. Firing it at every session and letting the process exit is not a teardown,
it is a hope — a CLI that had not wound down by then was orphaned in the background, with no window left
to reach it from. A single kill works; what was missing was the second half.

`app/session-shutdown.js` REMEMBERS every pid it asked to stop, waits for them, and tree-kills whatever
is still alive at the deadline. The remembering is load-bearing: the main window's `closed` handler
empties `activeSessions` immediately, so by the time `before-quit` runs there is no session list left to
check — but there is still a list of pids.

Three things in `lifecycle.js` that look like paranoia and are not, each a failure someone can trigger
from the keyboard:

- **`before-quit` cancels its own first pass** (`event.preventDefault()`), waits, then quits again.
  Without the `sessionsConfirmedStopped` flag the second ask cancels itself and the app never closes.
- **A repeat while that wait is in flight is HELD, not re-run** (`teardownStarted`). Running the body
  twice re-kills from an emptied list, starts a second wait on the same pids, and can let a late
  `flushSessionBackends` write after `will-quit` closed the DB — the #90 class of bug.
- **A system logoff is not held** (`session-end` → `systemShuttingDown`). Windows is not waiting for us;
  holding the quit there only risks being force-killed mid-wait, which re-creates the orphan.

**What the teardown CANNOT reach is deliberately NOT in the close dialog.** A CLI that put itself under a
daemon of its own is not one of our PTY children — `taskkill /T` walks the tree from `session.pty.pid` and a
detached daemon is not in it, so it survives a clean quit and keeps holding its session (measured: still
running the next day, which produced a resume conflict on the next launch). #608 once listed those
sessions in the dialog as a second "keeps running" group; the owner had it taken out again, because the
user can do nothing about them from there and a row nobody can act on is noise in a question about what
they are about to lose. The conflict is answered at the other end — the conflict dialog names the
process and offers to stop it. Do not put the group back.

`stopForeignPid` beside the rest is the one thing here that kills a process the app did not start
(#607) — same primitive, deliberately different bookkeeping: it never enters `pendingPids`, because a
foreign pid in the set the quit waits on would hold the teardown open for a process the app has no claim
to. `.claude/rules/backends.md` has which process it may be, and why it is the leaf and not the daemon.

And a hard deadline inside `awaitAllStopped`, because everything it waits on belongs to someone else: a
`taskkill` that never calls back would otherwise leave the promise pending forever. **An app that will
not close is worse than the leak this fixes** — so the answer is guaranteed to arrive, and whatever
survived is reported rather than swallowed.

**Every step of the teardown logs that it ran, including the ones that worked (#397).** The one observed
hang ended on `[detach] the app is going` — the same line a *successful* quit ended on, so the log could
not tell a finished teardown from a stuck one. `lifecycle.js`'s `step()` writes the breadcrumbs and the
last of them comes **after** `closeDb()`: a log that stops before it names the step that hung, and one
that reaches it says the handle belongs to something this file never opened. Keep that ordering, and do
not make the good path silent again to save lines — quitting happens once.

**A restart is a quit too: `app.relaunch()` then `app.quit()`, never `app.exit()` (#665).** `exit` emits
neither `before-quit` nor `will-quit`, so none of the above runs. `electron-reloader` restarted a dev run
that way, and with a terminal open the old main process never finished exiting — window gone, debug port
closed, threads alive — while Electron's relauncher waited for it to die before starting the new one.
Nothing came back until the old process was killed by hand. `app/dev-reload.js` replaced it and restarts
through the quit; any other restart this app grows goes the same way.

**And the other half of quitting: a write that lands AFTER `closeDb()` (#76).** The teardown above is
about processes; this is about continuations. `will-quit` runs synchronously, closes the database, and
anything still holding a `.then`, a `setImmediate` or a queued worker reply will run afterwards against
a connection that is gone. It has been hit twice in one afternoon at two different seams, both new that
day: the streamed cold-scan apply outlived the worker it belonged to (#567), and a full scan chained
behind a gated one spawned a fresh Worker as a microtask after the database had closed (#589). Both were
closed the same way — a flag the cancel path sets SYNCHRONOUSLY, checked by the continuation before it
does anything. A third seam was a timer: the VCS heartbeat in `src/app/vcs.js` had a `stop()` nothing called,
so a tick read the settings after `closeDb()` (#797). `before-quit` stops it now, and the same `stop()` sets the
flag that a `git status` still in flight finds when it returns.

So when you add an async seam anywhere near the index, the scan or a PTY: ask what happens if `will-quit`
runs between the two halves. "It cannot, because the worker is terminated first" is exactly the answer
that was wrong both times — a MessagePort delivers what was posted before `.terminate()`, and a microtask
queued before the cancel runs after it.

## Never `fs.writeFileSync` a file a CLI reads (#441)

`src/app/safe-write.js` is the one way. Three properties, and the reason each exists is a failure that
had already happened somewhere:

- **A baseline compare**, so a stale editor cannot overwrite what an agent wrote while it was open. It is
  CONTENT, not an mtime — `viewer-panel.js` argued that first and the argument holds: an mtime has a
  resolution and a clock behind it. Check-then-write, not a lock, and the module says so.
- **A temp file and a rename**, so a CLI reading its config mid-save never gets half of one. With a short
  retry, because Windows fails a rename-over-target while anything holds a handle — and never a fallback
  to a truncating write, which is the thing atomicity is for.
- **The file's own line endings and BOM**, because CodeMirror hands back LF with neither, and the first
  save would otherwise rewrite every line of a CRLF file.

`format-validate.js` decides whether the text still parses, by EXTENSION rather than by backend. Syntax
only, never schema: the CLIs change their own schemas whenever they like. It parses on this process, so
each parser has a ceiling (`CHECK_CEILING`, #610): above it the save goes ahead UNCHECKED with `tooLarge`,
never refused, and `writeTextFile` hands back its validator's `verdict` so a caller reports the check
without parsing the text a second time.

Every writer goes through it — `saveInstruction`, `savePlan`, `saveHandoff` (#468), `save-file-for-panel`, the
resource writer in `backend-resources.js`, the attention hook's settings writes, `planConventionApply`, and
the three backend config writers (`claude/config.js`, `codex/trust.js`, `pi/trust.js`).
Grep for `writeTextFile` rather than trusting this list. A new writer that does not use it is a second set
of guarantees for the same files — and the two that landed last were both a settings blob written by a
feature whose subject was something else, which is where this rule gets forgotten.

**Two exemptions are recorded, and CLAUDE.md reflex 11 has both.** The per-spawn files the app generates for
one launch (the live bindings, Pi's prompt templates and resources extension, pi-native's runtime extension)
are a class of their own: nobody else writes them, so there is nothing for a baseline to protect. The
other is one writer, and its header says why: `src/backends/rewrite-cwd.js` (#557). Every
file above is a small settings blob a human edits in a dialog, and `writeTextFile`'s two answers fit that
shape — refuse a racing write and hand the conflict back, and re-apply the file's majority EOL to the whole
document. Neither fits a session's transcript. Refusing is not an answer when the other party appends a
line per assistant turn and the file can go stale again on every attempt, so that write is **append-aware**
instead: only the bytes present at read time are rewritten, and everything appended past that offset is
copied over as bytes. And the EOL is kept **per line**, because normalising an append-only log written by
several versions of a CLI rewrites every line nobody touched. What it does NOT re-implement is the rename:
`renameWithRetry` is exported from `safe-write.js` under its own name for it, so the Windows
EPERM/EBUSY retry has one implementation rather than two that drift.

## A probe here closes its OWN stdin (#541)

Running a CLI just to read what it prints — shell discovery's `wsl.exe --list --quiet` — must end the
child's stdin. A probe never writes to the child, so the pipe Node hands it by default is only a way to
hang: a CLI that reads standard input before answering waits for an EOF that never comes, and the probe
burns its whole timeout instead of failing. **`execFile` silently IGNORES a `stdio` option** (Node hands
`spawn` an allow-list of options and `stdio` is not on it), so the pipe is ended by hand and the call is
**wrapped** — `closeProbeStdin(execFile(...))`, never a separate call on the next line, because only the
wrapper form is greppable. `spawnSync`/`execFileSync` honour a `stdio` option and take one instead.

**`src/backends/cli-probe.js` holds the same fix and does NOT move.** Its header says its scope is
`src/backends/**`, and importing it from here would be an `src/app/` module reaching into a backend
folder — the direction `.claude/rules/backends.md` forbids. So the app side keeps its own few lines
(`closeProbeStdin` in `src/app/terminal/shell-profiles.js`, which names the sibling in its comment), and
the duplication is the deliberate price of the import direction; spec 9's decision 11 is the record.
`test/shell-profiles-probe.test.js` sweeps `src/app/terminal/**` for both call shapes the way
`test/cli-probe.test.js` sweeps the backends. `pty.spawn` is exempt: a terminal with no standard input is
not a terminal.

Not swept, and deliberately: `src/app/vcs.js` and `src/main.js` run `git` with the same open pipe. `git
status`, `diff` and `worktree remove` do not read standard input, and nobody has watched one hang — a
sweep on suspicion would have touched half the file for nothing.

## A FRESH spawn does not arm the redraw nudge (#560)

`src/app/terminal/io.js` follows a resize with a `cols+1` / `cols` wiggle when the session carries
`firstResize: true`. `src/app/terminal/spawn.js` sets that flag on the **reattach** path and NOT on a
fresh spawn, and the asymmetry is the point rather than an oversight somebody forgot to tidy.

The nudge exists to make a TUI that has been drawing all along repaint into a terminal that was just
re-mounted. A CLI that started three milliseconds ago has drawn nothing to repaint. What the nudge does
there is hand it two more geometry changes inside its first 150 ms — the PTY spawns at 120x30,
`syncPtySize` pushes the real size, then the wiggle adds two more. Three geometry changes while the CLI
is drawing its first frame.

That is not free, because **Claude Code counts a fullscreen session as started only once it has drawn a
frame and survived** — and after two failed starts it moves that machine to its classic renderer,
silently, until the CLI is updated or the user runs `/tui fullscreen`. `.claude/rules/renderer.md` has
the consequence from the other end: the conversation leaves the alternate screen, and PageUp/PageDown
change meaning under the user (#558). This app was one of the things causing those failed starts.

`test/spawn-first-resize.test.js` pins it, as a SOURCE check — `node-pty` is required at module load, so
there is no seam a test can reach a fresh spawn through. It exists for the regression that will actually
happen: someone restores the symmetry between the two branches because it looks like a bug.

The other half of #560 — four CLIs plus a cold scan starving the first frame, measured at 10-13 s to the
alternate screen — was **#567**, closed since. Do not re-derive it here; `docs/specs/11-performance.md`
and the issue's closing comments carry the measurements, including that the 18.5 s figure was a first-ever
launch and a gated second launch costs a fraction of it (#589). The half that landed: the cold scan's database apply used to take the main
thread in one 0.8-2.2 s bite. The worker now streams a folder at a time and main writes it in steps, one per
event-loop turn, a large folder over several (`src/index/steps.js`, #951). What that block did not account for turned out to be first-launch cost; the folder
gate of #589 is what an ordinary launch pays instead. **The apply yields now, so a
`get-projects` taken mid-scan can see some folders, or part of one, rebuilt and others not** — a torn read, self-corrected
by the final `projects-changed`, and the deliberate price of not blocking main.

## The alternate-screen flag CARRIES a tail, and the reattach fails toward not injecting (#561)

`spawn.js` decides which screen buffer a CLI is on by searching the raw PTY chunks. ConPTY cuts its
reads wherever it likes, so an eight-byte sequence split across two of them matched neither half and the
transition was never seen — the flag then kept whatever it last said for the life of the session.
`scanAltScreen` therefore takes the previous chunk's tail (`session._altScreenCarry`, one byte less than
the longest sequence) and scans `carry + chunk`. Two properties are load-bearing and easy to undo: the
LAST match in the scan wins (the predecessor applied "on" then "off" unconditionally), and a match whose
final byte lies inside the carry is skipped, because it was already answered when that chunk arrived.

**It is still a substring search, not a parser.** A private-mode set spelled some other way, or bytes
arriving in an order this search does not expect, stays invisible. xterm runs the only real parser, and
#561's second option — have the renderer report the buffer type it has — is what would use it.

**The reattach injection stays, and it is now second-guessed.** It exists for the transition that has
scrolled out of the replay buffer, which trims from the front; where the buffer still carries a
transition, `altScreenFromReplay` reads it and a replay that ends in the NORMAL buffer suppresses the
injection. Forcing the alternate screen on a session that has left it is the worse failure of the two.
**And the scrolled-out case is MEASURED, so the line stays on evidence rather than on caution.** A live
Claude session on the alternate screen, reattached repeatedly while its output grew, replay captured each
time: the enter sequence sat at byte 1862 through 5 296 bytes, 77 671, 149 715 and 221 759 — then at
261 984, against a `MAX_BUFFER_SIZE` of 262 144, it was gone. The offset never moved until it vanished,
which is the front-trim doing exactly what `output-buffer.js` describes. Past that point the injection is
the only thing putting xterm where the CLI is. The first reading of this said the injection was
redundant, and it was taken on a 12 KB replay — a sample far too young to say anything about a 256 KB
buffer.

## What routes per session, and what stays in main (#2, #393, #395)

A session can live in a window of its own. `app/detach.js` owns the map and answers
`windowForSession(id)`. What follows the session:

| Routed to the window that renders the session | Why |
|---|---|
| `terminal-data` | the bytes belong to the terminal showing them |
| `mcp-open-diff` / `mcp-open-file` / `mcp-diff-expired` (to the window that shows it, #912) / `mcp-close-tab` / `mcp-close-all-diffs` (#393) | a review opens where the user is looking and is answered in the terminal underneath it |
| `timeline-signal` (#395) | that window's own timeline and status — **record-only by contract** |
| `agent-event` (#568) | a runtime-driven session's ops are its conversation — the same bytes-belong-to-the-view reason as `terminal-data` |

Everything else — `cli-busy-state`, `terminal-notification`, `attention-signal`, `session-forked`,
`process-exited` for the sidebar's copy, `agent-background` (#691, the sidebar's count of a session's
background tasks) — goes to the **main window**, because that is where the
sidebar, the attention inbox and the badges live. Route those too and the badges stop appearing for
exactly the session the user pushed onto the other monitor.

**The one-inbox rule has three layers, and only two are structural.** `timeline-signal`'s handler
(`recordAttentionSignal`) has no path to the attention sets, the chime or the notification, so what
arrives there *cannot* raise — that holds whoever calls it. `raisesAttention` (#390) gates the four
OS-facing surfaces on top. What is **convention** is the third: that the raising channels above are
addressed to `getMainWindow()` at their producers. Nothing enforces it. Parameterising one of those
sends is a change to this rule, not a refactor.

**Routing a review costs an obligation (#393).** A diff can now live in a window whose ordinary
lifecycle ends while the CLI's `tools/call` is still open, so each pending diff records the window its
view was **sent** to — deliberately not "the window that renders the session", because the view does not
follow a session that moves. `detach.js`'s `closed` handler calls `rejectPendingDiffsForWindow` **first**,
before the session handover the CLI would otherwise wait through; `did-start-navigation` does the same
for a reload; and `hasPendingDiffsForWindow` stops the auto-close from taking a window down under an
open review (grid mode reports no views, so nothing else would notice one).

The corollary bites in the renderer: **nothing may mount a session that is detached**, and there are
more mount paths than `openSession` (`attachRunningSession`, the grid's auto-open). Two xterms on one
PTY echo every keystroke twice and fight over the size — the failure is loud but its cause is not.

**A window owns a SET of sessions (#316).** The map is keyed by session, so several keys may point at
one window, and `move-session-to-window` moves one in any direction — main → detached, detached → main,
detached → detached. Four things follow, and `docs/specs/17-detached-windows.md` §2b is the long form:

- The order inside that handler is load-bearing: **release, re-register, adopt.** The giving window is
  told to let go first, or two renderers hold one PTY for an IPC round trip; the re-registration sits
  in the middle because `windowForSession` decides where the replay the target is about to ask for goes.
- `session-detached` / `session-reattached` are addressed to a **specific window**, not always main.
- `session-reattached` carries a `running` flag from `activeSessions`. The renderer must not answer
  that question itself — its `activePtyIds` is a poll that backs off to 30 s in an idle window, and
  adopting a dead session resumes its CLI.
- …and a `busy` flag beside it (#395). A session that is busy and *stays* busy sends no new edge, so a
  window taking one mid-turn would draw a visibly working session as idle until the turn happened to
  end. The renderer applies it through `setActivity`, never the record half: that file runs in the main
  window too, and the carried flag comes from the title-spinner latch the ready-guard exists to
  disbelieve (#252).
- **`reattach-session` no longer exists.** It was `move-session-to-window(id, 'main')` with a window
  destroy hard-coded, which is wrong for a window holding more than one session.
- **A move does NOT require a live process, and do not put that guard back (#332).** It was there, it
  predated #319, and by the time it was removed it stranded a dormant session in a window it shared —
  the only exit was closing the window, which handed back the live sessions too. The rule it protected
  ("a window change never resumes a CLI") belongs where the mount happens: the renderer gates on it in
  three places from the `running` flag above. Which window can *show* a dormant session is a renderer
  question too — `docs/specs/17-detached-windows.md` §2b has the three answers.

## Where an IPC handler goes

**No NEW handler in `main.js`** — the invariant is "no new ones", not "none".
`test/main-no-new-ipc.test.js` (#222) fails on one and names the module to use instead.

**This table and that test's `WHERE_IT_GOES` string are the same list, and the test's copy is the one an
agent reads** — it is the failure message. They have now drifted twice: by six rows when this warning was
first written, and by nine after it, so a handler in one of those areas met a red test that offered it no
home and became a `GRANDFATHERED` entry instead. Nothing checks that they agree. Add a row here, add the
line there, in the same commit.

| The handler is about | Home |
|---|---|
| Windows, the settings window, zoom, the close guard | `src/app/windows.js` |
| The settings blob, the cascade, export/import | `src/app/settings.js` |
| Notifications, the badge, the tray | `src/app/notifications.js` |
| Saved variables, secret materialization | `src/app/variables.js` |
| The Claude Code hook server | `src/app/hooks.js` |
| Opening a terminal | `src/app/terminal/spawn.js` |
| Terminal input/resize/redraw/flow control | `src/app/terminal/io.js` |
| Stopping a running session on purpose (the user's Stop, the review runner) | `src/app/terminal/stop-session.js` (the `stop-session` handler stays in `main.js` and calls it) |
| The Plans tab and the plan convention | `src/app/plans-memory.js` |
| Handoff packets — listing, saving, deleting | `src/app/handoffs.js` |
| Version-control status, the changes/diff windows | `src/app/vcs.js` (the seam it drives is `src/vcs/`) |
| Detached session windows, which window a session renders in, moving one between windows | `src/app/detach.js` |
| Whether the user is at the machine (focus + input, across every window) | `src/app/presence.js` |
| A window's own thread held for long (a renderer long task), written to the log | `src/app/renderer-stalls.js` |
| What happened to a session, and reading its history back | `src/app/timeline.js` |
| Which live sessions their backend has no record of, so no busy/idle can be shown | `src/app/store-record-notice.js` (decided in `src/watch/adopt.js`) |
| What main knows about a running session the index has never seen | `src/app/live-sessions.js` |
| Whether something OUTSIDE Switchboard is holding a session | `src/app/live-owners.js` |
| A backend's model discovery and notes on a typed option value / a backend's own files | `src/app/backend-models.js` / `src/app/backend-resources.js` |
| May this file be written; keeping an open document live | `src/app/file-access.js` / `src/app/file-watch.js` |
| Where a project keeps its handoffs and its plans | `src/app/convention-dirs.js` |
| What a running session can be asked to run, and the neutral skill inventory of the Plugins manager (#803) | `src/app/skills.js` |
| The installed plugins and reported apps the Plugins manager lists (#803) | `src/app/plugins-inventory.js` |
| The agents, commands and rules the Plugins manager lists (#823) | `src/app/resource-inventory.js` |
| The instruction, memory and settings files of one scope, their read/save doors, and a project's work files with read and delete (#823) | `src/app/instruction-files.js` |
| What a project's agent setup costs and where it is broken, measured without a model (#964) | `src/app/project-check.js` |
| The session that judges a project's agent setup, applies what the user accepted and takes it back (#964) | `src/app/check-run.js` |
| Images pasted or dropped into a terminal | `src/app/terminal/images.js` |
| A session driven over a runtime protocol instead of a terminal — its pipe, its conversation, its questions | `src/app/agent-rpc.js` |
| What a pipe-driven session does while it sits idle, and its running-session override | `src/app/idle-maintenance.js` |
| Which of another backend's skills, commands, agents and MCP servers a session takes over ("Resources from"), and the settings screen's preview of it | `src/app/resource-sources.js` |
| Which view (terminal or GUI) a session opens in, when that is not a spawn | `src/app/session-view.js` |
| Where in its transcript a hit of the sidebar's search is, and whether there is one to open (#960) | `src/app/search-place.js` |
| Opening a document an agent read — only a path its session's backend reported | `src/app/documents.js` |
| The spell check of a text field: its languages and its right-click menu | `src/app/spell-check.js` |
| A project's GitHub or GitLab issues, read through their CLIs | `src/app/forge-issues.js` |
| The static check of a project's external MCP server entries (command, variables, which backends take it) | `src/app/external-mcp-check.js` |
| The search in the official MCP Registry (one outbound GET, on the user's click) | `src/app/mcp-registry.js` |
| A session's flow (the Flow tab): the worker read, its cancel and its status (#826) | `src/app/session-flow.js` |
| The Stats page: its remembered filter, the range, the folds and the payload (#877), and its usage windows with this machine's figures (#883) | `src/app/stats.js` |
| The Stats page saved to a file (CSV of one table, JSON of all): full re-query, save dialog, safe-write (#877) | `src/app/stats-export.js` |
| A session's flow saved to a file (JSON, SVG, PDF, Mermaid): fresh read, save dialog, safe-write (#826) | `src/app/flow-export.js` |
| The CPU and memory of a session's process tree, sampled only when the sidebar asks (#834) | `src/app/process-usage.js` |
| What other projects' sessions may reach in a project (the grant `mcpAccess`, its settings door, the project picker and the answer to its in-app question, #918) | `src/app/project-access.js` (`mcp-access-get`, `mcp-access-set`, `mcp-access-projects`, `project-access-answer`; `settings.js` re-attaches the stored grant on every `project:` write) |
| What a session changed since the last review: the Changes group, Details, Clear, the timeline, a diff by row id (#870) | `src/app/session-changes.js` |
| A session's files back to before one of its prompts, and the undo (#924) | `src/app/file-restore.js` |
| A project's VS Code tasks, read-only, as plain rows for the launch popover (#616) | `src/app/vscode-tasks.js` |
| The built-in browser: its pages and the pane's place and controls / its address lists (#952) | `src/app/browser-view.js` / `src/app/browser-access.js` |
| The SSH hosts agents may use: the list, the test, the folders, the program (#954) | `src/app/ssh-service.js` |
| A task's row: remove the worktree it worked in, named by the session (#804, spec 41) | `src/app/task-actions.js` |
| **None of the above** | a **new** `src/app/<area>.js` — not `main.js` |

A module exports `init(ctx)` + `registerIpc(ipc)`; `main.js` requires it and calls both;
`src/preload.js` gets the `window.api.*` binding.

`src/watch/*` is deliberately absent from that table: those modules own watching, not IPC. A
watch-related handler goes in an `src/app/` module that calls into them.

The small decision modules beside `src/app/terminal/spawn.js` own no handler either:

- `afk-timeout.js` — what the `afkTimeoutSec` option sends to the CLI (`docs/settings-reference.md`).
- `conpty.js` — the Windows build number reported to xterm for the chosen `conptyBackend` (`docs/settings-reference.md`).
- `live-record-notice.js` — when to say that a backend has no record of a live session (spec 09).
- `missing-cwd.js` — a resume whose folder is gone (#862, spec 30).
- `osc-busy.js` — what an OSC 9;4 progress level does to the busy flag (#120).
- `program-status.js` — a CLI's own OSC 7501 reports as busy, idle, waiting and interrupted, for a backend that declares `programStatus`; the end of a turn waits 400 ms there (#936, spec 05).
- `resume-options.js` — the launch options a resume carries (#754, spec 09).

If a handler really belongs in `main.js`, add its name to the allow-list in that test **with the
reason**. Being a deliberate act is the entire point.

## The ctx object — three rules, each paid for

How every `src/app/*` and `src/watch/*` module gets what main.js owns.

- **A `const` goes straight through; a `let` ONLY as a getter.** `activeSessions`, `liveStoreRef`
  and the other Maps are passed by reference — same object, every writer sees every write.
  `mainWindow`, `appQuitting`, `closeConfirmed` are reassigned, so they arrive as `getMainWindow()`
  / `getAppQuitting()`. A captured `mainWindow` addresses a window that no longer exists after a
  reopen: the UI stops updating, with no error anywhere. A captured `appQuitting` lets a late flush
  hit a closed DB (#90).
- **Never top-level-`require('../db/db')`** — db.js resolves `DATA_DIR` at module load, before
  main.js sets it, and a dev build then silently writes to the installed app's database.
  `test/main-modules-no-db.test.js` enforces both halves.
- **Electron arrives through ctx too** (`dialog`, `safeStorage`, `app`, even `ipcMain` via
  `registerIpc(ipc)`) — not for purity, but because it is what makes the module loadable in
  `node --test`. That is the whole reason #213 was worth doing: the hook server's token check (#77),
  the secret resolver, the settings write path and the cascade (#149) had NO tests while they sat in
  Electron-bound main.js. Their guards could only grep
  main.js's source — and a grep cannot tell you the line does anything.
- **Where a `let` lives is decided by counting readers, not taste.** Still read in main.js → it
  stays there and the module takes a getter. Read nowhere else → it moves into the module.

## A caught error's own text never crosses IPC (#444, #457)

`catch (err) { return { ok: false, error: err.message } }` is one shape of it; `'failed: ' + err.message`
is the other, and the second hid longer because it has no field name in front of it to grep for. That
message names the file it failed on — always somewhere under the user's home — and the renderer puts it in
a dialog, or straight into the status bar. It also says nothing anyone can act on. **How many sites there
were is deliberately not written here**: `test/no-raw-fs-errors.test.js` walks `src/`, and it is the only
answer that stays true.

- **Translate through `src/app/readable-error.js`.** It maps the errno to a sentence and **drops** the
  rest of the message. Not trims, not scrubs: an unrecognised code means there is no way to tell what
  the message carries, so none of it is passed on.
- **The detail is moved, not lost** — pass the module's `log` and the raw text lands there. A failure
  the user cannot explain from the screen and nobody can look up afterwards is the worse trade.
- **A reason you WROTE is not an error.** `'path outside a plans directory'` is already for a reader
  and stays as it is. Only thrown things go through the translator.
- **`src/backends/**` words its own refusals** rather than importing the helper — a backend reaching
  into `src/app/` is the wrong direction. `err.code` in a sentence of the backend's own is enough.
  The one exception is `src/app/safe-write.js`, which CLAUDE.md rule 11 makes mandatory for any file a
  CLI also reads, so `src/backends/claude/config.js` imports it on purpose (#533). That rule is the
  stronger claim: a second copy of the baseline compare is worse than the import.
- **A handler that does NOT catch is the worst case, not the safe one.** Electron serialises a thrown
  Error across `invoke`, so the renderer's own `catch (err)` receives `err.message` verbatim. `main.js`
  installs `guardIpcHandlers` before it requires a single module, which covers every handler and every
  one added later — do not undo that by catching inside a handler and returning the raw text instead.
- **What the renderer receives is not what you threw.** Electron's main half sends `err.toString()` and
  its renderer half re-wraps that, so a toast reads
  `Error invoking remote method '<channel>': Error: <your sentence>`. The prefix carries the channel and
  nothing else — no path, no argument — so it does not undo any of this. It is why nothing may compare an
  error message for equality: assert on a substring, or you are asserting Electron's formatting.
- `test/no-raw-fs-errors.test.js` walks `src/` and fails on all three shapes: the field, the
  concatenation, and a field split across lines. An exemption needs a reason, and one that stops matching
  is reported as stale. Its first version had one pattern, and an adversarial review walked past it
  twice — one of those misses was live, painting a scandir error into the status bar.

## Preload is the only IPC surface

`src/preload.js`: the renderer talks to main exclusively through `window.api.*` defined here
(`ipcRenderer.invoke` for request/response, `.send`/`.on` for streams). Add a binding here when you
add an IPC handler.

## Watching

- `src/watch/projects.js` — fs.watch on Claude's store (folders + per-file refreshes).
- `src/watch/stores.js` — every OTHER backend's store. Scan-generalization is not
  watch-generalization, so this works on `watchTargets()`, not on discovery's per-session handles.
  **The sibling match accepts `-wal` and NOT `-shm`, and that is load-bearing (#521).** A `-shm` is a WAL
  database's shared-memory index, and its mtime moves when the database is merely OPENED — including by
  the reconcile this watcher's own flush posted. agy keeps one database per conversation, so matching
  `-shm` made the app answer its own reads: reconcile opens them, the open touches every `-shm`, the
  watcher calls that a change, and 612 ms later it reconciles again. It cost 5-8 % of a core permanently,
  with no agy process running at all — the main process was the only thing on the machine that never
  reached idle. A commit lands in `-wal`, which is the signal the sibling match exists for; `-shm` says
  "somebody looked".
  **A flush says which store it reconciles, at `debug`** — that one line named agy in a minute, after the
  three obvious suspects (the renderer, transcript writes, the VCS poller) had each been excluded by
  measurement. And a flush with nothing pending posts NOTHING: an empty scope is the unscoped request, a
  full sweep of every backend, so the flush with the least to do would otherwise cost the most.
- `src/watch/adopt.js` — identity adoption + busy/idle for the backends that name their own
  sessions. It owns `liveStoreRef`/`liveBusy` and **exports the Maps themselves**: main's PTY-exit
  handler drops a dead session's claim from them, so a copy would leave the claim standing forever
  and a relaunch would inherit a dead ref.
- `src/watch/record-claim.js` — which live session may claim a store record when several could (#527, spec 09).
- `src/watch/trigger-watcher.js` — file-based input injection for harness scripts. Its directory follows
  the DATA directory, not the home directory (#587): a trigger is an instruction to type into a session,
  so it belongs to the instance that owns those sessions. Composed from `os.homedir()` it made the
  installed app, a `npm start` run and an isolated demo run share one inbox, and whichever noticed a file
  first consumed it — the same failure class as the CLI-home paths above, one directory over. Resolved
  per call, because `main.js` sets `SWITCHBOARD_DATA_DIR` after this module can be required.

## Never compose a CLI-home path from `os.homedir()`

Where Switchboard **looks** is `SWITCHBOARD_STORE_<BACKEND>`. Where the CLI **writes** is a second
thing (#241): each backend declares its home variable through the `cliHomeEnv()` descriptor hook
(Claude `CLAUDE_CONFIG_DIR`, Codex `CODEX_HOME`, Hermes `HERMES_HOME`, Pi
`PI_CODING_AGENT_SESSION_DIR` and `PI_CODING_AGENT_DIR`; agy has none and declines). `app/terminal/spawn.js` merges the answer
into the session's env — below the user's and a template's, so an explicit variable of theirs still
wins, and a non-isolated launch carries nothing.

A path under Claude's home composed from `os.homedir()` is the bug this keeps re-creating: four of
them (the MCP IDE bridge's lock files, the attention hook's `settings.json`, the Projects admin's
`.claude.json` reader/**writer**, and the scheduler that #246 has since removed entirely) kept using
the real home from an instance that promises it touches nothing real.
**Resolve it from `SWITCHBOARD_STORE_CLAUDE`, per call** (these modules are required long before a
path is read). `test/store-isolation.test.js` is the guard; `backend-path-neutrality` does NOT cover
this — it sees that a file knows Claude's layout, not whether it resolves that layout against the
isolated home.

**It happened a fifth and sixth time, and the guard's SHAPE is why** (#424-era audit). The resource
readers added for Codex and Pi read the user's real `~/.codex` and `~/.agents/skills` from an isolated
instance — and `openResource` hands what it lists to `shell.openPath()`. The guard was a hand-written
list of six files, so a file added later was simply never opened by it, and it reported success about
code it had not seen. It **derives** its targets now: every file under `src/` that composes a CLI home
must consult that backend's override, and one that legitimately may not needs an entry with the reason.

Two things that audit is worth carrying:

- **Ask the enclosing BLOCK, not the file.** The old codex descriptor mentioned
  `SWITCHBOARD_STORE_CODEX` in its sessions-root helper while the home helper right above it ignored
  it. A file-level check called that compliant.
- **A module's DEFAULT counts too.** Claude's root is injected by main.js and was correct in the app —
  but the module's own default was the real home, so anything reading before that injection got the
  real one and looked isolated. That is what made the first pass of the audit itself misreport.

## The attention hook stays quiet for a session driven over a pipe (#659)

The hooks in the CLI's global settings fire in a piped child too, and that session already reports busy and
ready from its own stream (`agent-rpc.js` → `deliverBindSignal`). `hooks.js` therefore drops the attention
delivery for a session whose active entry carries `transport` and keeps the transcript refresh beside it.
Keyed on `sess.transport`, never on a backend id. Spec 05 has the reasoning.

## The attention hook is OFF in a dev build (#219)

`~/.claude/settings.json` is a shared, CLI-owned file, and `src/app/hooks.js` writes an HTTP entry
into it. A dev run is force-killed by `npm run stop:dev` (no `before-quit`), so a written hook would
be left behind on a dead port — and because the sentinel carries no instance marker, a dev
enable/quit also strips the **installed** app's live hook. So an **unpackaged** build makes the whole
write/strip path a no-op: enabling returns `{ devBlocked: true }` and writes nothing, disabling
strips nothing, attention falls back to the OSC-9 heuristic.

To work on the hook itself: `SWITCHBOARD_DEV_ATTENTION_HOOK=1 npm run start:debug`.
`test/hook-ingest.test.js` pins both states.

**And `{ devBlocked: true }` is now SHOWN, on both surfaces that can set the toggle (#146).** The handler
returned it from the day it was written, with a comment saying the renderer could note why the toggle did
not take effect — and for as long as that comment stood, nobody did: the settings screen discarded the
answer, so the switch read as on with no hook behind it, which is the one failure a hook-based feature
must not have silently. The welcome tour says it inline; the settings screen says it in a dialog, because
Save closes that panel and Apply rebuilds it 600 ms later, so anything written into its DOM is gone before
it can be read. A refused write (`{ ok: false, error }`) takes the same path.
