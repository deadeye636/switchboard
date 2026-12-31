// Claude's folder-driven store indexer, split out of session-cache.js (#199 step 4).
//
// This owns the ~/.claude/projects walk. Since #199 the reconcile safety-net sweep and the watcher's
// single-file parse run OFF-thread in the persistent index worker; what remains here is the SYNCHRONOUS
// per-folder refresh (`refreshFolder`, still used by projects.js register/bring-back + remap), the
// worker's main-side pre-work + reply replay (`refreshFilePrepare`, `applyClaudeFolderReply`,
// `applyClaudeFileReply`), the debounced-reindex primitives, the cold-scan worker, and the Claude
// `prepare` (stampClaudeProvenance). Every write goes through the neutral sink in index-writes.js — the
// only backend-shaped step here is stampClaudeProvenance, which runs on main BEFORE the sink.
//
// CYCLE GUARD (#199 step-4 footnote): this file sits under backends/claude/ and requires the registry
// (`../index`) at load to reach Claude's format readers through its descriptor. NOTHING under backends/
// may require THIS module back, or the registry would still be mid-seeding when `backends.get('claude')`
// runs here and blow up. backends/claude/index.js (the descriptor) must never require store-indexer.

const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');
const { getFolderIndexState } = require('../../index/folder-index-state');
const { deriveProjectPath } = require('../../session/derive-project-path');
// #199 step 5.2a (F1/F2): the PURE Claude parse-loops + their shared incremental memo live in the
// Electron-free leaf folder-parse.js. store-indexer re-imports them so there is ONE implementation the
// step-5 worker and main both run — no drift. The DB-touching orchestration stays HERE, on main.
const { parseClaudeFolder, _fileReadState, sessionStartedAt } = require('./folder-parse');
const backends = require('../index');
// Claude's format readers are reached THROUGH its descriptor (#188), not by importing the format
// modules directly. The registry is fully seeded by the time this module is first required (the façade
// requires index-writes — hence backends — before it requires us), so `get('claude')` is safe at load.
const claude = backends.get('claude');
const CLAUDE_PARSER_VERSION = claude.PARSER_SCHEMA_VERSION;
const sessionBackends = require('../../session/session-backends');
const { startTimer } = require('../../perf');
const { runNow, indexSteps } = require('../../index/steps');
const {
  applyIndexResults,
  indexResultSteps,
  setFolderRechecker,
  claudeStoreScope,
  isRemovedProject,
  markPersisted,
  noteStoreProject,
  getStoreProjectPaths,
  newestSessionAt,
  newestStartedAt,
  notifyRendererProjectsChanged,
  sendStatus,
} = require('../../index/index-writes');

let PROJECTS_DIR, log;
let getFolderMeta, setFolderMeta, getAllFolderMeta, getCachedByFolder, deleteCachedFolder, getMeta, forgetParserVersion, getTurnSession;
let onScanApplied = () => {};
let onFolderWaiting = () => {};   // main hook (#951): a folder waits for a sweep, and a quiet app would not ask for one

function init(ctx) {
  PROJECTS_DIR = ctx.PROJECTS_DIR;
  log = ctx.log;
  getFolderMeta = ctx.db.getFolderMeta;
  setFolderMeta = ctx.db.setFolderMeta;
  getAllFolderMeta = ctx.db.getAllFolderMeta;
  getCachedByFolder = ctx.db.getCachedByFolder;
  deleteCachedFolder = ctx.db.deleteCachedFolder;
  getMeta = ctx.db.getMeta;
  forgetParserVersion = ctx.db.forgetParserVersion;
  getTurnSession = ctx.db.getTurnSession;
  setFolderRechecker(lookAgain);
  if (typeof ctx.onScanApplied === 'function') onScanApplied = ctx.onScanApplied;
  if (typeof ctx.onFolderWaiting === 'function') onFolderWaiting = ctx.onFolderWaiting;
}

/**
 * Is Claude switched on? (#162)
 *
 * Claude's store is walked by a path of its own (PROJECTS_DIR), not by the generic Axis-B store scan, and
 * that path never consulted the enable gate — so "disabling Claude" left it happily indexing. Every other
 * backend stops being scanned when it is switched off; Claude does now too.
 *
 * Fails OPEN. If the registry cannot answer (a unit test with no backends.init, a settings read that
 * throws), scanning is the safe direction: a missed scan is a stale sidebar, while a wrongly-skipped one
 * would look like the user's sessions had vanished.
 *
 * And "switched on" means its STORE is read (#658): Claude's own switch, or that of a backend driving its
 * binary — with Claude off and such a driver on, a session the driver writes would otherwise never reach
 * the sidebar. `storeIsRead` in the registry is the one answer, shared with the other stores' scan.
 */
function claudeEnabled() {
  try { return backends.storeIsRead('claude') !== false; } catch { return true; }
}

// The launch-time overlay (session-backends.json) is the ONLY way to tell an Axis-A profile session
// from a plain Claude one — they share the binary, the root and the format (§5.7). Root-derivation
// only distinguishes Axis-B. So: for a session discovered under Claude's root, the overlay wins;
// with no overlay entry it is plain `claude`.
//
// backendId is left UNDEFINED (not 'claude') when there is no overlay entry: db.js COALESCEs a NULL
// against the stored value, so a row that already carries a profile id is never downgraded when the
// overlay's FIFO has since evicted its entry. The row is authoritative once written.
function overlayFor(sessionId, parentSessionId) {
  try {
    const own = sessionBackends.get(sessionId);
    if (own) return own;
    // A subagent transcript has no overlay entry of its own — it belongs to its parent's backend.
    if (parentSessionId) return sessionBackends.get(parentSessionId);
  } catch { /* no overlay available (e.g. unit test without electron userData) */ }
  return null;
}

/** Stamp a Claude-root session row with its authoritative backendId before it is written (§5.7). */
// This is the Claude `prepare` (#199 step 4) — the one backend-shaped step, run on main BEFORE the
// neutral sink. It stamps provenance (overlay) + the parser version, and NOTHING else: customTitle ->
// setName is COMMON (Axis-B promotes it too, §5.7) so it lives in the sink, not here.
function stampClaudeProvenance(s) {
  const ov = overlayFor(s.sessionId, s.parentSessionId);
  if (ov && ov.backendId) {
    // The overlay records the backend that LAUNCHED the session, and a backend that only drives Claude's
    // binary is not the row's owner (#658): stamped with its id, the row would drop out of Claude's own
    // reconcile and be opened by the driver even while it is switched off. So the owner is stamped, and the
    // row's `transport` says how it was driven. A profile keeps its own id, as before.
    s.backendId = backends.rowOwnerOf(ov.backendId);
    if (ov.profileId) s.profileId = ov.profileId;
  }
  // Which parser produced this row (#152). The skip gate compares it to the parser we have now.
  s.parserVersion = CLAUDE_PARSER_VERSION;
  return s;
}

/** The absolute session file behind a cached row: stored path (non-Claude) or the Claude reconstruction. */
function resolveRowFilePath(row) {
  if (row && row.filePath) return row.filePath;
  return claude.resolveJsonlPath(PROJECTS_DIR, row);
}

/** Read one folder from filesystem by scanning .jsonl files directly */
function readFolderFromFilesystem(folder) {
  const { projectPath, sessions } = claude.readFolderSessions(PROJECTS_DIR, folder);
  return { projectPath, sessions };
}

// Resolve a folder's projectPath cheaply: reuse the last-derived path while its
// directory still exists, else derive from the JSONL heads (I/O). Shared by the
// folder- and file-level refresh paths.
function folderProjectPath(folder, folderPath) {
  const knownMeta = getFolderMeta ? getFolderMeta(folder) : null;
  if (knownMeta && knownMeta.projectPath && fs.existsSync(knownMeta.projectPath)) return knownMeta.projectPath;
  return deriveProjectPath(folderPath);
}

// The Claude parse-loop `parseClaudeFolder` moved to the Electron-free leaf ./folder-parse.js (#199 step
// 5.2a / F1) — see its doc comment there for the reply shape. store-indexer imports it above; the DB-
// touching orchestration (snapshot gather + reply replay) stays HERE, on main.

// opts.indexMtimeMs, opts.indexSize — pre-computed getFolderIndexState result. The reconcile
// sweep already scans every folder once for its change gate; passing that value
// in avoids a second readdir+stat pass per refreshed folder. Stamping the
// pre-refresh value is the safe direction: a file that changes mid-refresh just
// triggers one extra sweep next pass.
//
// Phased (#199 step-4, fable #4) into snapshot -> parse-loop -> sink; step 5.1a extracts the parse-loop as
// the PURE `parseClaudeFolder` (snapshot-in, reply-out) and this function is now: main GATHERS the
// snapshot (the DB-reading gates it must not leave in the loop), CALLS the pure loop, then REPLAYS every
// side-effect from the reply — prepare() + the neutral sink, plus noteStoreProject / cancelReindex /
// setFolderMeta / the vanished asymmetric delete / the snapshot-scoped delete-diff. Behaviour-identical.
function refreshFolder(folder, opts = {}) {
  // Claude answers to the enable gate like every other backend now (#162). "Disable is not delete"
  // (§5.8) still holds: the cached rows stay, so the sessions remain visible and searchable — they are
  // simply not re-read, and nothing new appears.
  if (!claudeEnabled()) return;   // undefined is falsy — the "changed?" contract below treats it as no-change

  // Optional perf accumulator handed in by the reconcile sweep (#199 step 2).
  const stats = opts.stats || null;

  const folderPath = path.join(PROJECTS_DIR, folder);
  // Scope EVERY folder-wide read/delete below to Claude's store: an Axis-B backend (Codex) can hold
  // rows under the same folder key, and its sessions live outside ~/.claude/projects. An unscoped sweep
  // here would delete them.
  const scope = claudeStoreScope();

  // --- snapshot (main gathers the DB-derived facts the pure loop must not read) ---
  const exists = fs.existsSync(folderPath);
  // Reuse the previously-derived projectPath when its directory still exists (folderProjectPath), then the
  // #167 removed gate. Both are DB reads (getFolderMeta / getProjectMeta), so they run HERE, not in the
  // loop; the derived projectPath + removed flag are fed in.
  let projectPath = null, removed = false;
  const cachedMap = new Map();          // DB sessionId -> { modified, fileSize, filePath, parserVersion }
  const cachedByFilePath = new Map();   // filePath -> { dbId, entry } (reverse map for the per-file loop)
  if (exists) {
    projectPath = folderProjectPath(folder, folderPath);
    if (projectPath) {
      removed = isRemovedProject(projectPath);
      if (!removed) {
        // Get what's currently cached for this folder. cachedMap enables mtime comparison even for
        // subagents whose DB sessionId differs from the on-disk filename; this IS the snapshot the
        // delete-diff is confined to (fable finding 2 — never a fresh liveCache read at apply time).
        for (const row of getCachedByFolder(folder, scope)) {
          const entry = {
            modified: row.modified,
            fileSize: row.fileSize,
            filePath: resolveRowFilePath(row),
            parserVersion: row.parserVersion,   // #152 — the skip gate needs it, not just the mtime
          };
          cachedMap.set(row.sessionId, entry);
          cachedByFilePath.set(entry.filePath, { dbId: row.sessionId, entry });
        }
      }
    }
  }

  // --- pure parse-loop (this is what moves to the worker in step 5.2) ---
  const reply = parseClaudeFolder({
    folder, folderPath, exists, projectPath, removed, cachedMap, cachedByFilePath,
    indexMtimeMs: opts.indexMtimeMs, indexSize: opts.indexSize,
  });

  // --- replay every side-effect from the reply (shared by the inline path here and, in 5.2b, the
  //     worker-reply path, which posts the SAME reply shape) ---
  const state = {};
  try { return applyClaudeFolderReply(folder, reply, { scope, cachedMap, stats, state }); } catch (err) {
    lookAgain(folder, projectPath);
    throw err;
  } finally { endApplying(folder, state); }
}

// Replay a `parseClaudeFolder` reply — the DB / timer / scan-state side-effects main owns after the pure
// loop runs. Extracted (#199 step 5.2b) so there is ONE replay: the inline `refreshFolder` (index-worker
// flag OFF) and the persistent index worker's reconcile reply handler (flag ON) both call it, the reply
// being byte-identical to what `parseClaudeFolder` returns whether it ran on-thread or in the worker.
//
//   cachedMap — THIS request's cached snapshot; the delete-diff is `cachedMap.keys() −
//              seenIds`, never a fresh liveCache read (fable finding 2). Off-thread main retains the
//              snapshot it posted and passes it back in here.
//   stats    — optional sweep accumulator (folds in the F3 perf counters).
//   skip     — the delete-epoch guard (worker path only): was this row's session DELETED, or its project removed, since
//              the request was posted? Such a row is not written, so a late reply can't reverse-resurrect a
//              just-deleted row (#76/#90 at the new seam). Undefined on the inline path (nothing races it).
//
// In steps (#951, `src/index/steps.js`). A large folder comes in several replies: every one but the last carries `more` and only
// rows, and `state` is one object for all of them. Whatever a quit cuts off is read again: the folder is stamped at the very end.
//   state    — { unsettled }: a row of this folder has to be looked at again, so the folder is not stamped as read (`lookAgain`).
const applyClaudeFolderReply = (folder, reply, opts) => runNow(claudeFolderSteps(folder, reply, opts));

function* claudeFolderSteps(folder, reply, { scope, cachedMap, stats, skip, budget, state = {} } = {}) {
  beginApplying(folder, state);
  if (reply.more) {
    const part = yield* indexResultSteps({ sessions: reply.sessions.map(stampClaudeProvenance), metricsMode: 'always', skip, budget });
    if (part.unsettled) state.unsettled = true;
    return true;
  }

  // Fold the Claude parse counters RETURNED in the reply into the sweep accumulator (#199 step 5.2a / F3).
  // The loop no longer mutates a by-reference `stats` object (that can't cross a thread) — it returns them,
  // and main adds them here; index-worker-client logs the accumulated sweep total at debug
  // (`[index-worker] reconcile applied … full=/incr=/bytes=`).
  if (stats && reply.stats) {
    stats.filesFull += reply.stats.filesFull;
    stats.filesIncremental += reply.stats.filesIncremental;
    stats.bytes += reply.stats.bytes;
  }

  // Vanished-folder scoped wipe: the cached-folder delete WITHOUT the matching search delete (A-4).
  for (const f of reply.vanishedFolders) deleteCachedFolder(f, scope);

  // Store scan-state for removed projects (#167 tombstone/bring-back). The START rides along and is what
  // the tombstone is judged on (#575); the recency is only the sighting.
  for (const sp of reply.storeProjects) noteStoreProject(sp.projectPath, sp.newestAt, sp.startedAt);

  // Cancel the pending debounced refreshFile for each file this sweep re-read (#199 — the double-read).
  for (const fp of reply.reReadFiles) cancelReindex(fp);

  // Snapshot-scoped delete-diff: rows in THIS request's cached snapshot that were not seen this pass.
  // Confining it to cachedMap (never a fresh liveCache read) is what keeps an off-thread pass from
  // deleting a row a racing file-event created after the snapshot (fable finding 2).
  const seen = new Set(reply.seenIds);
  let deleteIds = cachedMap ? [...cachedMap.keys()].filter(id => !seen.has(id)) : [];
  // A session whose copy in another folder has taken it over since the snapshot is not this folder's to delete (#951).
  if (deleteIds.length) {
    const here = new Set(getCachedByFolder(folder, scope).map(row => row.sessionId));
    deleteIds = deleteIds.filter(id => here.has(id));
  }

  // Per-backend PREPARE (Claude): stamp provenance + parser version on each RAW row, then the one neutral
  // sink does the common writes (search, upsert, metrics 'always', name). Called only when there is work.
  const prepared = reply.sessions.map(stampClaudeProvenance);
  if (prepared.length || deleteIds.length) {
    const result = yield* indexResultSteps({ sessions: prepared, deleteIds, metricsMode: 'always', skip, budget });
    if (result.unsettled) state.unsettled = true;
  }

  // #155 skip-path markPersisted (empty for Claude's loop today; replayed for shape + forward-compat).
  for (const id of reply.skippedIds) markPersisted(id);

  // Stamp every visited folder (incl. removed / no-projectPath) or the gate re-trips every tick.
  for (const st of reply.folderStamps) setFolderMeta(st.folder, st.projectPath, ...(state.unsettled ? [0] : [st.indexMtimeMs, st.indexSize]));
  if (state.unsettled) lookAgain(folder);
  endApplying(folder, state);

  return reply.changed || deleteIds.length > 0;
}

// Debounced per-file re-index (perf #1 + #4 + review item B). Re-reading and re-indexing a transcript on
// *every* append is the dominant cost in the hot path. A storm of appends is coalesced into ONE
// read+index per quiet window, capped by a max-wait so a continuously-appending session still refreshes
// at least every REINDEX_MAX_WAIT_MS.
const _reindexTimers = new Map(); // key(filePath) -> { timer, firstAt, fn }
const REINDEX_DEBOUNCE_MS = 800;
const REINDEX_MAX_WAIT_MS = 3000;
function scheduleReindex(key, fn) {
  const now = Date.now();
  let e = _reindexTimers.get(key);
  if (!e) { e = { firstAt: now, timer: null, fn }; _reindexTimers.set(key, e); }
  else e.fn = fn;
  const waited = now - e.firstAt;
  const delay = Math.min(REINDEX_DEBOUNCE_MS, Math.max(0, REINDEX_MAX_WAIT_MS - waited));
  if (e.timer) clearTimeout(e.timer);
  e.timer = setTimeout(() => { _reindexTimers.delete(key); try { e.fn(); } catch {} }, delay);
  if (typeof e.timer.unref === 'function') e.timer.unref();
}
function cancelReindex(key) {
  const e = _reindexTimers.get(key);
  if (e && e.timer) clearTimeout(e.timer);
  _reindexTimers.delete(key);
}
// Run every pending re-index now — call before the process exits so the last
// edits inside a debounce window aren't lost (perf review item H).
function flushPendingReindex() {
  for (const [key, e] of [..._reindexTimers]) {
    if (e.timer) clearTimeout(e.timer);
    _reindexTimers.delete(key);
    try { e.fn(); } catch {}
  }
}

// Per-file incremental read state (perf #74) + rememberFileReadState moved to the Electron-free leaf
// ./folder-parse.js (#199 step 5.2a / F1); imported at the top so the debounced hot path (via
// parseClaudeFile), the reconcile sweep (via parseClaudeFolder) and the vanished-file delete below all
// share the ONE `_fileReadState` Map. Worker-owned once step 5.2b lands.

// The write half of a single-file refresh — the #60 rename straddle around the neutral sink. It is the
// main-side pre-work + apply for the index worker's `file` lane (the worker parses off-thread and posts the
// session back; this reads the DB and replays the write). The parse itself is `parseClaudeFile` in the leaf.
//
// Captures the effective name BEFORE the write so it can tell the renderer when a rename (Claude /rename →
// JSONL custom-title, promoted via setName inside the sink) actually changed it; without the notify the
// deferred reindex writes the new name to the DB but the sidebar keeps the old one until an unrelated
// refresh (#60). The before/after MUST straddle the sink call — the sink is what runs setName now.
const applyClaudeFileReply = (session) => runNow(claudeFileSteps(session));

function* claudeFileSteps(session, { skip } = {}) {
  const s = session;
  const prevName = (getMeta(s.sessionId) || {}).name || null;
  // Claude prepare + the one neutral sink (metrics 'always'; single-session search + upsert + setName).
  const result = yield* indexResultSteps({ sessions: [stampClaudeProvenance(s)], metricsMode: 'always', skip });
  const newName = (getMeta(s.sessionId) || {}).name || null;
  if (newName !== prevName) notifyRendererProjectsChanged();
  return result;
}

// Main-side pre-work for the worker `file` lane (#199 step 5.2b / F2). The watcher hot path's DB half —
// the enable gate, the removed short-circuit, the vanished-file delete — that
// must not lag or cross the thread. A file that is to be read stamps nothing here: the worker walks the folder before it reads, and
// `stampReadFolder` runs once the row is written (#997). It is everything a single-file refresh does EXCEPT the parse (which
// parseClaudeFile runs in the worker) and the write (applyClaudeFileReply runs on the reply). This is the
// only single-file path now; index-worker-client.postFile calls it before posting the parse off-thread.
// Returns:
//   null                                            — fully handled here (disabled / no project / removed /
//                                                     not a session file); nothing to parse off-thread.
//   { deletedId }                                   — the file vanished; its row was deleted on main. Main
//                                                     notes the id for the delete-epoch guard.
//   { filePath, folder, projectPath, parentSessionId } — post this to the worker to parse + apply.
//
// `walk` is an empty object the caller makes per folder and flush and drops with it (#997): the walk of the folder is made at most once
// for all the files of a flush, and only when one of them needs it: a deleted one, or one of a removed project. An older walk claims less
// than a new one, so at worst a sweep looks at the folder once too often. Whether the folder MAY be stamped is asked for every file: the
// one before may have handed it over.
function refreshFilePrepare(folder, relFilename, walk = {}) {
  if (!claudeEnabled()) return null;
  const folderPath = path.join(PROJECTS_DIR, folder);
  const rel = relFilename.split(/[\\/]/).filter(Boolean);
  const inner = rel.slice(1);
  if (inner.length === 0) return null;
  const parentSessionId = inner.length >= 2 ? inner[0] : null;
  const filePath = path.join(PROJECTS_DIR, ...rel);

  const projectPath = folderProjectPath(folder, folderPath);
  if (!projectPath) return null;
  if (isRemovedProject(projectPath)) {
    cancelReindex(filePath);
    // Record the sighting BEFORE the stamp (#879). The cold scan trusts a removed folder's stamp and does not
    // open it again, and the sighting map is in memory only: a session that starts in a removed project while
    // the app runs and is only stamped here would never reach the #575 bring-back, not even after a restart.
    // The START comes from the transcript's head, never from the recency; a head that cannot say gives null.
    const sighting = noteRemovedSighting(projectPath, filePath, folderPath, walk);
    // No start found in an existing transcript: leave the stamp alone, so the next cold start reads the
    // folder's heads again instead of trusting a stamp that hides this session (L3).
    if (sighting.stamp) stampFolderUnlessHandedOver(folder, projectPath, folderPath, walk);
    // `sighted` asks the caller for the registry sync: it is what acts on a sighting (see postFile).
    return sighting.isNew ? { sighted: true } : null;
  }
  if (!fs.existsSync(filePath)) {
    cancelReindex(filePath);
    _fileReadState.delete(filePath);
    // Another copy of this transcript owns the session, or it was moved and its new place was seen first (#951): nothing is gone.
    const ownedElsewhere = (id) => {
      const source = id && typeof getTurnSession === 'function' ? (getTurnSession(id) || {}).source : null;
      return !!source && source !== filePath && fs.existsSync(source);
    };
    const base = path.basename(filePath, '.jsonl');
    let sessionId = base;
    if (parentSessionId) {
      const m = base.match(/^agent-(.+)$/);
      try { sessionId = claude.subagentSessionId(parentSessionId, m ? m[1] : base); } catch { sessionId = null; }
    }
    if (ownedElsewhere(sessionId)) sessionId = null;
    if (sessionId) applyIndexResults({ deleteIds: [sessionId] });
    // Only where the whole folder has been read: a stamp taken back at the last quit stands for a file this one says nothing about.
    if (readStampOf(folder, projectPath)) stampFolderUnlessHandedOver(folder, projectPath, folderPath, walk);
    return { deletedId: sessionId || null };
  }
  return { filePath, folder, projectPath, parentSessionId };
}

// A transcript the watcher saw in a REMOVED project: report it to the register feed. A NEW session start for
// that project (a start later than any this run has reported) is the only thing that can bring a project
// back; a live session that merely appends reports the same start and asks for nothing. `newestAt` is the folder's recency (as the reconcile's removed branch reports it), `startedAt` the
// head's start and null when the head cannot say — the one is never substituted for the other (#575).
//
// Returns { stamp, isNew }. `stamp` says whether the folder may be stamped afterwards: a file that is gone
// has nothing to report, but a transcript that exists and whose head names no timestamp yet (a brand-new
// session) must NOT be stamped over, or the next cold start would trust the stamp and that session could
// never bring the project back (L3). `isNew`: a start later than any reported this run.
function noteRemovedSighting(projectPath, filePath, folderPath, walk) {
  let exists = false;
  try { exists = fs.statSync(filePath).isFile(); } catch { /* gone: the delete branch is the next one */ }
  if (!exists) return { stamp: true, isNew: false };
  const startedAt = sessionStartedAt(filePath);
  const newestMs = folderStateOnce(walk, folderPath).mtimeMs;
  const prev = getStoreProjectPaths().get(projectPath) || null;
  noteStoreProject(projectPath, newestMs ? new Date(newestMs).toISOString() : null, startedAt);
  return {
    stamp: !!startedAt,
    isNew: !!startedAt && (!prev || !prev.startedAt || startedAt > prev.startedAt),
  };
}

// Folders the cold scan skipped and handed to the reconcile (#881), until a reconcile reply covering them has
// been applied. The stamp of such a folder says "the files were read as of this" for the files the cold scan
// last read, and the folder may hold files that changed OFFLINE after that. A watcher append stamps the
// folder with the newest mtime incl. every file, while the one-file parse reads only the live file — so the
// stamp would jump past the offline change and the reconcile's gate would skip the folder for good. While a
// folder is handed over, the watcher lane therefore leaves its stamp alone (it still parses and applies its one
// file; the reconcile reuses that row, its mtime and size match). Cost of a folder staying pending: a few extra
// cheap reconcile trips, never a lost change.
//
// Three more come in here since #951, for the same reason, a live append of a NEIGHBOUR would stamp over what is missing:
//   - a folder the cold scan is reading or has read. Its rows are of the moment it was read, and a session that grew since then was
//     written by the watcher lane first;
//   - a folder something could not be written to, or whose reply was lost;
//   - a folder that has to be looked at again (`lookAgain`): a report that did not fit, a copy that has to wait.
// It is released by a reconcile that was POSTED AFTER it came in, examined it and wrote it cleanly. The mark says which came first. And
// that reconcile compares every file in it with its row instead of trusting the stamp (`recheck` in workers/index-worker.js), so
// whatever an earlier run lost behind a stamp is found by the first sweep of the next one. That reads no unchanged file.
const handedOver = new Map();   // folder -> mark
let handOverMarks = 0;
function handOver(folder) { handedOver.set(folder, ++handOverMarks); }

const owedStamps = new Map();   // folder -> projectPath: a stamp the database refused to take back

/** Have the next reconcile look at this folder, whatever happens in it until then. */
function lookAgain(folder, projectPath) {
  handOver(folder);
  try {
    const meta = getFolderMeta ? getFolderMeta(folder) : null;
    setFolderMeta(folder, (meta && meta.projectPath) || projectPath || null, 0);
    owedStamps.delete(folder);
  } catch { owedStamps.set(folder, projectPath || null); }   // busy or closing: tried again before the next sweep and at the quit
  if (!populatePromise) onFolderWaiting();   // a sweep follows every scan
}
function settleOwedStamps() { for (const [folder, projectPath] of [...owedStamps]) lookAgain(folder, projectPath); }

// Nor may a folder be stamped while its rows are being written in steps (#951): cut short then, it would look read, and the rows
// still missing would never be written. Counted, because the scan and a reconcile can be at the same folder.
const applying = new Map();   // folder -> how many are at it
function beginApplying(folder, state) {
  if (state.applying) return;
  state.applying = true;
  applying.set(folder, (applying.get(folder) || 0) + 1);
}
function endApplying(folder, state) {
  if (!state.applying) return;
  state.applying = false;
  const left = applying.get(folder) - 1;
  if (left > 0) applying.set(folder, left); else applying.delete(folder);
}
const folderStateOnce = (walk, folderPath) => (walk.state ||= getFolderIndexState(folderPath));
function stampFolderUnlessHandedOver(folder, projectPath, folderPath, walk) {
  if (handedOver.has(folder) || applying.has(folder)) return;
  const state = folderStateOnce(walk, folderPath);
  setFolderMeta(folder, projectPath, state.mtimeMs, state.size);
}

/** The folder's stamp, if somebody who read the whole folder has set it for this project. */
function readStampOf(folder, projectPath) {
  const meta = getFolderMeta ? getFolderMeta(folder) : null;
  return meta && meta.indexMtimeMs && meta.projectPath === projectPath ? meta.indexMtimeMs : 0;
}

/**
 * The stamp of the file lane (#997): a changed file was read and its row is written, `state` is the folder as the worker found it before
 * the read. It moves a stamp FORWARD and does nothing else. One file cannot vouch for the others, so where nobody has read the whole folder
 * for this project (no stamp, one that was taken back, another project since a remap) there is none, and a newer one stays. An incomplete
 * walk stamps nothing either. Whatever is not stamped here costs one more look of a sweep, which reads no unchanged file.
 */
function stampReadFolder(folder, projectPath, state) {
  if (!state || !state.complete || handedOver.has(folder) || applying.has(folder)) return;
  const read = readStampOf(folder, projectPath);
  if (!read || read > state.mtimeMs) return;
  setFolderMeta(folder, projectPath, state.mtimeMs, state.size);
}
// A copy at post time: the reconcile worker examines every folder it is sent, the ones that tripped (a reply)
// and the ones whose gate proved them current (no reply), so the whole posted set is released on apply.
function handedOverSnapshot() { return [...handedOver.keys()]; }
const handOverMark = () => handOverMarks;
function releaseHandedOver(folders, mark = Infinity) { for (const f of folders || []) if (handedOver.get(f) <= mark) handedOver.delete(f); }

// The reconcile safety-net sweep (folder gate walk + per-folder refresh) moved OFF the main thread into the
// persistent index worker (#199 — workers/index-worker.js runClaudeReconcile + the shared
// applyClaudeFolderReply). Main no longer walks the store inline; index-worker-client.postReconcile drives
// it. The per-folder `refreshFolder` above stays for the SYNCHRONOUS project-management refreshes
// (projects.js register/bring-back + remap), which need a folder re-read to have happened before they
// return — something the async worker sweep does not provide.

// --- Worker-based cache population (Claude cold scan) ---
// Returns a Promise that resolves when the in-flight scan finishes. Concurrent callers share the same
// Promise so the first get-projects after a migration can await it instead of seeing an empty list.
let populatePromise = null;
let populateIsIncremental = false;   // #589: is the in-flight scan the gated one? (escalation, below)
// Did the scan that just settled settle because it was CANCELLED? #589's escalation chains a full pass
// behind a gated one, and `terminateScanWorker` settles the gated scan from inside `will-quit` — so
// without this the chained `.then` would spawn a fresh scan Worker as a microtask after `closeDb()` had
// already run, and its folder applies would write to a closed database. The #76 hazard at a new seam.
let populateCancelled = false;
let activeScanWorker = null; // handle to the in-flight scan Worker, terminated on quit (issue #76)
// Drop whatever the streamed apply still has queued and resolve the shared promise. Set for the life of
// one scan; `terminateScanWorker` calls it, because since #567 the apply outlives the worker by however
// many folders are still queued — and a queued folder must NEVER be written after the DB is closed.
let cancelActiveScan = null;

// Sessions deleted while a scan runs: it may have read them before, and must not bring them back.
const deletedDuringScan = new Set();
function noteDeleted(sessionId) { if (populatePromise) deletedDuringScan.add(sessionId); }

// Apply ONE scanned folder, in steps (#951). A large one comes in several messages: every one but the last carries `more` and only
// rows, the last one the ids of all of them (`ids`). `state` is one object per folder. Returns the session count.
function* scannedFolderSteps({ folder, projectPath, sessions, indexMtimeMs, indexSize, removed, storeProject, more, ids }, { scope, state }) {
  // A removed folder the worker read for its HEADS only (#879): no rows came with it, none are written.
  // `isRemovedProject` is asked again on main because the worker's removed set is a snapshot: a project
  // un-removed since then must not be stamped as read (its rows were never read), so it is left unstamped
  // for the reconcile gate to trip on.
  if (removed && storeProject) {
    if (!isRemovedProject(projectPath)) return 0;
    handedOver.delete(folder);   // it holds no rows a reconcile could look at
    noteStoreProject(projectPath, storeProject.newestAt, storeProject.startedAt);
    setFolderMeta(folder, projectPath, indexMtimeMs, indexSize);
    return 0;
  }
  // A REMOVED project is not indexed — and this is a WRITE path like any other (#167). Without this a
  // "Rebuild session cache" (or any cold start that takes the worker path) would put a removed
  // project's sessions back into the cache, the search index and the stats as an invisible zombie.
  const isRemoved = () => !!projectPath && isRemovedProject(projectPath);
  if (isRemoved()) {
    // Only a removed folder the worker did not know to be removed reaches here with parsed rows (it was
    // never stamped, so its path was not in the worker's removed set): the rows give a real START (#575).
    // A known one arrives as heads only, above.
    noteStoreProject(projectPath, newestSessionAt(sessions), newestStartedAt(sessions));
    if (!more) { endApplying(folder, state); handedOver.delete(folder); setFolderMeta(folder, projectPath, indexMtimeMs, indexSize); }
    return 0;
  }
  // Stamped below, and still the reconcile's to confirm: the rows are of the moment the worker read them (#951).
  handOver(folder);
  beginApplying(folder, state);
  // What this folder holds in the cache and the scan did not find goes, once all its rows are written. The others are updated in
  // place: the search compares its text and rewrites only what differs, and a row keeps what no scan can rebuild.
  let deleteIds = [];
  if (!more) {
    const found = new Set(ids || sessions.map((s) => s.sessionId));
    deleteIds = getCachedByFolder(folder, scope).map((row) => row.sessionId).filter((id) => !found.has(id));
  }
  const { written, unsettled } = yield* indexResultSteps({
    sessions: sessions.map(stampClaudeProvenance), deleteIds, metricsMode: 'always', skip: (s) => deletedDuringScan.has(s.sessionId) || isRemoved(),
  });
  if (unsettled) state.unsettled = true;
  if (more) return written.length;
  endApplying(folder, state);
  if (state.unsettled) lookAgain(folder, projectPath);
  else setFolderMeta(folder, projectPath, indexMtimeMs, indexSize);
  return written.length;
}

/**
 * Which folders may the cold scan SKIP (#589), and why each condition is there.
 *
 * The scan re-read the whole store on every launch — measured at 1.11 GiB and 9-20 s against a
 * 1013-transcript store, of which ~95 % was parse of rows already in the cache and still correct. The
 * reconcile has had a gate for this since #199; the cold scan computed `getFolderIndexMtimeMs` only to
 * STAMP it, never to ask.
 *
 * A skipped folder is NOT compared against its stamp any more (#881). The cold scan used to skip only a
 * folder whose newest `.jsonl` had not moved past the stamp, and a live session moves exactly that file
 * every few seconds, so one running CLI made every cold start re-parse its whole project folder. A cleared
 * folder is now left out of the cold scan whatever its mtime and handed to the incremental reconcile
 * (index-worker `runClaudeReconcile` -> `parseClaudeFolder`), which reuses a row whose mtime, size and parser
 * version match and reads only the files that changed. Two things make that hand-over safe:
 *
 *   - the cold scan writes NOTHING for a skipped folder, the stamp included, so the reconcile's own gate
 *     (`matchesStamp`) still trips for a folder that moved, and the stamp is advanced only by
 *     whoever actually read the files. Until a reconcile has looked at the folder it also sits in
 *     `handedOver`, which keeps the watcher lane (`refreshFilePrepare`, `stampReadFolder`) from stamping it past a file that
 *     changed offline;
 *   - the reconcile is queued by `app/lifecycle.js` (`queueIndexSweep`) right after the scan settles, so the
 *     hand-over does not wait for a renderer `get-projects`; `index-sweep.js` always runs the first sweep.
 *
 * What it costs: a cleared folder no longer gets the cold scan's folder-wide drift repair. A deleted
 * transcript is still pruned by the reconcile; projectPath re-derivation stays on the rebuild / FTS-recreate pass,
 * exactly as for an unchanged folder before.
 *
 * A folder is cleared for skipping only when all three hold, and none of them is belt-and-braces:
 *
 *   1. It carries a stamp. No stamp means main has never recorded indexing it.
 *   2. It has at least one cached row in Claude's scope. A folder that is stamped but has no rows is the
 *      shape `refreshFilePrepare` left behind when its parse reply was lost (a worker respawn, a quit):
 *      the stamp was written BEFORE the post until #997. A
 *      database that already carries one from before must still be repairable, and reading an
 *      empty folder costs a readdir.
 *   3. Every one of those rows was written by the CURRENT parser. A parser bump moves no file's mtime, so
 *      a stamp comparison alone cannot see one — #152's per-row gate sits BEHIND the folder gate and
 *      never runs when the folder is skipped. Asking per folder is what repairs a bump.
 *
 * The scope is Claude's: a project folder key is shared with Axis-B backends, whose rows live elsewhere
 * and carry their own parser versions.
 *
 * Two kinds of folder the rule above can never clear, because they hold no rows (#879): a stamped REMOVED
 * project's folder and a stamped PATHLESS one (the reconcile stamps those with a null projectPath, so the
 * cold scan need not). They go to the worker as `skipStamps` and keep the stamp compare: nothing newer
 * than the stamp and the same total size -> not opened. A transcript that changed -> read, and a removed folder is then read for its HEADS
 * only (the worker posts the store-project sighting, `applyScannedFolder` stamps it, no row is written).
 * These are not handed over to the reconcile and not in `handedOver`: there is no row for it to reuse.
 */
function coldScanGate({ incremental }) {
  const gate = { skipFolders: [], skipStamps: {}, removedPaths: [] };
  if (typeof getAllFolderMeta !== 'function') return gate;
  let metaMap;
  try { metaMap = getAllFolderMeta() || new Map(); } catch { return gate; }
  const scope = claudeStoreScope();
  for (const [folder, meta] of metaMap) {
    const projectPath = meta && meta.projectPath;
    const removed = !!projectPath && isRemovedProject(projectPath);
    // Every removed project's path goes to the worker, stamped or not, even on the full pass: a removed
    // folder is only ever read for its heads (#879), because nothing of it is written.
    if (removed) gate.removedPaths.push(projectPath);
    if (!incremental) continue;
    const stamp = meta && meta.indexMtimeMs;
    if (!stamp) continue;
    // #879: a stamped REMOVED folder and a stamped PATHLESS one hold no rows, so the rule below can never
    // clear them. They keep the stamp compare, in the worker: unchanged since the stamp -> not opened; a
    // transcript that changed since -> read (heads only for a removed one), so a session started after the
    // removal still reaches the #575 bring-back. A project that is no longer removed is neither kind and
    // falls through to the rows rule: stamped, no rows -> read in full.
    const stamped = { indexMtimeMs: stamp, indexSize: meta.indexSize };
    if (removed) { gate.skipStamps[folder] = stamped; continue; }
    if (typeof getCachedByFolder !== 'function') continue;
    let rows;
    try { rows = getCachedByFolder(folder, scope) || []; } catch { continue; }
    if (!projectPath) {
      // Pathless: normally no rows, so the stamp compare. But rows that still carry an old parser version
      // would keep it for good behind a stamp compare — then the folder is read in full (#879).
      if (rows.some(r => r.parserVersion !== CLAUDE_PARSER_VERSION)) continue;
      gate.skipStamps[folder] = stamped;
      continue;
    }
    if (!rows.length) continue;
    if (rows.some(r => r.parserVersion !== CLAUDE_PARSER_VERSION)) continue;
    gate.skipFolders.push(folder);
  }
  return gate;
}

/**
 * The cold scan.
 *
 * `incremental` (#589) is OPT-IN, and that direction is the safeguard: every existing caller keeps the
 * unconditional full pass it has always had, and only the cold start on `app.whenReady` asks for the
 * gate. The two that MUST stay full are `rebuild-cache` and the `searchFtsRecreated` path — migration
 * v6 drops the FTS tables but leaves `cache_meta` stamped, so a gate they did not bypass would skip
 * every folder and leave search permanently empty behind a full sidebar.
 *
 * A parser bump is NOT one of them (#880): the gate already re-reads every folder holding a row below
 * the current parser version (`coldScanGate`) and resumes per folder, so one gated pass covers a
 * bump. The global `claudeParserVersion` setting is retired; nothing chains a second pass for it.
 *
 * ESCALATION. Concurrent callers share one in-flight scan, so a full request arriving while the gated
 * cold-start scan is running would otherwise be handed the gated promise and silently get no full pass.
 * A full request chains a real full scan behind the gated one instead (`rebuild-cache` does); a full
 * request while a FULL scan is in flight still shares it, and an incremental request always shares
 * whatever is running. A caller that only wants to WAIT for the cold start uses `scanInFlight`.
 */
function populateCacheViaWorker({ incremental = false } = {}) {
  if (populatePromise) {
    if (incremental || !populateIsIncremental) return populatePromise;
    // …unless the scan we waited on was cancelled, which only `terminateScanWorker` does, and only from
    // `will-quit`. Starting a Worker there would land its writes after `closeDb()`.
    return populatePromise.then(() => (populateCancelled ? undefined : populateCacheViaWorker({ incremental: false })));
  }
  populateIsIncremental = !!incremental;
  populateCancelled = false;
  const { skipFolders, skipStamps, removedPaths } = coldScanGate({ incremental });
  for (const f of skipFolders) handOver(f);   // the watcher lane may not stamp them until a reconcile has (#881)
  sendStatus('Scanning projects…', 'active');

  // TIME IT (#153). `info`, not `debug`: packaged builds default to info, and a number nobody can see
  // cannot be compared against anything. It is one line per cold start, not per event.
  const elapsed = startTimer();

  deletedDuringScan.clear();
  populatePromise = new Promise((resolve) => {
    let settled = false;
    const states = new Map(); // folder -> { unsettled, failed, applying }, for one that comes in several messages
    const settle = () => {
      if (settled) return;
      settled = true;
      for (const [folder, state] of states) endApplying(folder, state);   // cut short: it stays handed over
      deletedDuringScan.clear();
      populatePromise = null;
      populateIsIncremental = false;
      activeScanWorker = null;
      cancelActiveScan = null;
      resolve();
    };

  const worker = new Worker(path.join(__dirname, '..', '..', 'workers', 'scan-projects.js'), {
    workerData: { projectsDir: PROJECTS_DIR, skipFolders, skipStamps, removedPaths },
  });
  activeScanWorker = worker;

  // The STREAMED apply (#567). The worker posts one folder as it finishes it, and we write at most one
  // folder per event-loop turn, a large one over several (#951, `scannedFolderSteps`). The old shape gathered
  // all of them into a single terminal message and
  // ran every folder's DB writes back-to-back — ONE uninterrupted main-thread block of 821, 957, 1447
  // and 2172 ms across four runs against a 1011-session, 13-project store. Nothing else on main runs
  // during it: no PTY chunk reaches the renderer, no `open-terminal` is served, no timer fires, so a
  // restore spawning its CLIs into a cold scan waits out every millisecond of it. Streamed, the same
  // store's longest block was 275, 315, 331 and 1335 ms, and the scan's own wall clock did not grow —
  // the writes now overlap the parse instead of being appended to it.
  //
  // The worker only scans Claude's root, so its deletes must stay inside Claude's store — an unscoped
  // one would drop the Codex rows that share this folder key (multi-LLM T-4.2).
  const scope = claudeStoreScope();
  let waiting = 0;          // messages whose folder is not written yet
  let streamEnded = false;
  let folderCount = 0;
  const failed = [];   // [{ folder, projectPath }]
  let sessionCount = 0;
  let skippedCount = 0;   // #589: folders the gate cleared — reported, or the win is invisible
  let announcedIndexing = false;

  const finish = () => {
    // The same guard every step is asked for. `terminateScanWorker` can settle this scan while the worker's
    // terminal message is already posted — a MessagePort delivers what was sent before `.terminate()` —
    // and without this the quit path would log a "complete" scan and push `projects-changed` after the
    // cancel, with only the partial count that was actually written. `settle` is idempotent, so nothing
    // was ever written twice; the report was the part that lied.
    if (settled) return;
    const elapsedMs = Math.round(elapsed());
    const perSession = sessionCount ? Math.round(elapsedMs / sessionCount) : 0;
    // The skipped count is the whole point of #589 and belongs on the line that is already `info`: a warm
    // launch now reports `0 sessions across 0 projects`, which without the second half reads as a scan
    // that found nothing rather than one that had nothing to do.
    const unchanged = skippedCount ? `, ${skippedCount} unchanged` : '';
    log.info(
      `[scan] cold scan: ${sessionCount} sessions across ${folderCount} projects${unchanged} in ${elapsedMs} ms`
      + (sessionCount ? ` (${perSession} ms/session)` : '')
    );

    sendStatus(`Indexed ${sessionCount} sessions across ${folderCount} projects${unchanged}`, 'done');
    // Clear status after a few seconds
    setTimeout(() => sendStatus(''), 5000);
    onScanApplied(failed);   // here and for a root that cannot be listed (#951); a cancel or a crash completes nothing
    notifyRendererProjectsChanged();
    settle();
  };

  // The quit path. `populateCancelled` is what stops #589's escalation from chaining a fresh scan behind
  // this one — that chain runs as a microtask, so it would land after `closeDb()`.
  cancelActiveScan = () => { populateCancelled = true; settle(); };

  const enqueue = (item) => {
    waiting++;
    if (!states.has(item.folder)) states.set(item.folder, {});
    const state = states.get(item.folder);
    const steps = (function* () {
      if (state.failed) return;
      const count = yield* scannedFolderSteps(item, { scope, state });
      sessionCount += count;
    })();
    indexSteps.add('scan', steps, {
      label: 'scan-apply',
      stopped: () => settled,
      done: ({ error }) => {
        if (settled) return;
        waiting--;
        // A folder that fails to apply must not take the rest of the scan with it, and is not stamped as read by a later message.
        if (error) {
          // `console.error` like the two sibling failure paths below, not `log.warn`: this module's ctx is
          // wired with an info/debug/silly log in more than one test, and a reporter that throws inside a
          // catch is worse than the failure it reports.
          state.failed = true;
          endApplying(item.folder, state);
          lookAgain(item.folder, item.projectPath);
          failed.push({ folder: item.folder, projectPath: item.projectPath });
          console.error(`[scan] cold scan: folder ${item.folder} could not be indexed:`, error.message || error);
        }
        if (!item.more) { folderCount++; states.delete(item.folder); }
        if (!waiting && streamEnded) finish();
      },
    });
  };

  worker.on('message', (msg) => {
    // Progress updates from worker
    if (msg.type === 'progress') {
      sendStatus(msg.text, 'active');
      return;
    }

    if (msg.type === 'folder') {
      // The line used to read `Indexing ${n} projects…`, where n was the folders that yielded a result.
      // Streamed, main cannot know that number until the stream ends — and the worker cannot either
      // without deriving every folder's project path in a first pass, which is the expensive half of the
      // scan. The count is dropped rather than replaced by the folder TOTAL, which is a different and
      // larger number (folders with no derivable project are skipped) and would disagree with the
      // `Indexed … across M projects` line that follows it.
      if (!announcedIndexing) { announcedIndexing = true; sendStatus('Indexing projects…', 'active'); }
      enqueue(msg.result);
      return;
    }

    if (!msg.ok) {
      console.error('Worker scan error:', msg.status);
      // `msg.status` and not `msg.error`: the worker words this for a reader, because `sendStatus` paints
      // it into the status bar. The name says which of the two it is (#457).
      sendStatus('Scan failed: ' + msg.status, 'error');
      // No Claude store, or one that is away: there is nothing to wait for (#951). `sendStatus` has logged it.
      if (msg.rootUnreadable && !settled) onScanApplied([]);
      settle();
      return;
    }

    // The stream is complete. Anything still queued is applied first — `finish` runs after the last of it.
    streamEnded = true;
    skippedCount = msg.skipped || 0;
    if (!waiting) finish();
  });

  worker.on('error', (err) => {
    console.error('Worker error:', err);
    // `sendStatus` paints this into the status bar, so it must not be the thrown text: an uncaught
    // worker exception names the file it died on (#457). The line above keeps the detail.
    sendStatus(`Scan failed (${err && err.code ? err.code : 'the scanner stopped unexpectedly'})`, 'error');
    settle();
  });

  // If the worker exits abnormally (SIGSEGV, OOM, uncaught exception) without sending a message, neither
  // the 'message' nor 'error' handler will fire. Resolve here so awaiters aren't stuck forever. An exit
  // that FOLLOWS a complete stream is the normal one and must not settle early — the queue may still be
  // draining, and `finish` owns the resolve.
  worker.on('exit', (code) => {
    if (streamEnded) return;
    if (!settled && code !== 0) {
      sendStatus('Scan worker exited unexpectedly', 'error');
    }
    settle();
  });
  });

  // Return the in-flight promise so first callers can await/chain on scan completion.
  return populatePromise;
}

/**
 * Have the next reconcile read this folder again, every file of it, whatever a failed write left behind (#951). Handed over like a
 * folder the scan skipped, or a live append would stamp it as current first. A sweep posted before this read the folder as it was
 * then: `rereadSince` is how the client knows not to take its answer for the new read.
 */
let rereads = 0;
const rereadAt = new Map();   // folder -> which reread
function rereadFolder(folder, projectPath) {
  handOver(folder);
  rereadAt.set(folder, ++rereads);
  forgetParserVersion(getCachedByFolder(folder, claudeStoreScope()).map((row) => row.sessionId));
  setFolderMeta(folder, projectPath || null, 0);
}

const rereadMark = () => rereads;
const rereadSince = (folder, mark) => (rereadAt.get(folder) || 0) > mark;

// The scan in flight, or null. `get-projects` waits on it instead of requesting another (#880).
function scanInFlight() {
  return populatePromise;
}

// Terminate an in-flight project-scan worker (called from will-quit before closeDb, so a late worker
// message can't write to a closed DB) (issue #76).
function terminateScanWorker() {
  if (activeScanWorker) {
    try { activeScanWorker.terminate(); } catch {}
    activeScanWorker = null;
  }
  // Since #567 the apply is a queue that drains after the worker has posted — terminating the thread no
  // longer stops the writes. Drop what is queued and resolve, or a `setImmediate` scheduled before quit
  // would write into a closed DB (the #76 hazard, at the new seam).
  if (cancelActiveScan) { const cancel = cancelActiveScan; cancelActiveScan = null; cancel(); }
}

module.exports = {
  init,
  stampClaudeProvenance,
  resolveRowFilePath,
  readFolderFromFilesystem,
  folderProjectPath,
  refreshFolder,
  scheduleReindex,
  cancelReindex,
  flushPendingReindex,
  populateCacheViaWorker,
  rereadFolder,
  rereadMark,
  rereadSince,
  scanInFlight,
  terminateScanWorker,
  // #199: the reply-replay entry points — the index worker's reply handler and the synchronous
  // refreshFolder both call these, so there is ONE apply implementation, no drift.
  applyClaudeFolderReply,
  claudeFolderSteps,
  applyClaudeFileReply,
  claudeFileSteps,
  endApplying,
  lookAgain,
  settleOwedStamps,
  noteDeleted,
  refreshFilePrepare,
  stampReadFolder,
  handedOverSnapshot,
  handOverMark,
  releaseHandedOver,
  isRemovedProject,
  claudeEnabled,
  // exposed for the façade's readSessionFile re-export convenience
  claude,
  // test seam: what the cold start would send the scan worker (#879)
  _coldScanGate: coldScanGate,
};
