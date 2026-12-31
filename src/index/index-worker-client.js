// The MAIN-side client for the persistent index worker (#199 step 5.2b).
//
// This is the other half of workers/index-worker.js: it owns the worker's LIFECYCLE (spawn once, respawn
// on crash, terminate on quit) and does everything the worker must not — the DB reads that build the
// request snapshot, and the DB writes that replay each reply through the one neutral sink. Main is the sole
// writer; the worker is the sole parser.
//
// This is the ONE runtime path (#199): the env flag that used to gate it (and the inline parse loops it
// duplicated) were removed once the worker was validated in a live install. The reconcile / file / rebuild
// paths post a request here instead of parsing on the UI thread.
//
// The reply-apply is the SAME code a synchronous refresh runs: store-indexer.claudeFolderSteps /
// claudeFileSteps and backend-scan.backendReplySteps, here with a pause between the batches (#951). The reply the worker
// posts is what the pure parse-loop returns on-thread, a large one in parts, so there is one replay, no drift.

'use strict';

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { indexSteps, createBudget } = require('./steps');

const storeIndexer = require('../backends/claude/store-indexer');
const backendScan = require('../backends/scan');
const indexWrites = require('./index-writes');

let PROJECTS_DIR, log;
let getAllCached, getAllFolderMeta, getFolderIndexMtimeMs;
let isAppQuitting = () => false;
let afterReconcile = () => {};   // main hook: syncRegistry + applyAutoHide + notify, run after an apply
let fullReconcilePosted = () => null;   // main hook (#951): asked per unscoped sweep; its answer is called with the Claude folders of that sweep once it is applied
let onReconcileLost = () => {};  // main hook (#951): a sweep went down with the worker, and a quiet app would not ask for another
let onFileApplied = () => {};    // main hook: the rename/notify already runs in applyClaudeFileReply

function init(ctx) {
  PROJECTS_DIR = ctx.PROJECTS_DIR;
  log = ctx.log || console;
  getAllCached = ctx.db.getAllCached;
  getAllFolderMeta = ctx.db.getAllFolderMeta;
  getFolderIndexMtimeMs = require('./folder-index-state').getFolderIndexMtimeMs;
  if (typeof ctx.isAppQuitting === 'function') isAppQuitting = ctx.isAppQuitting;
  if (typeof ctx.afterReconcile === 'function') afterReconcile = ctx.afterReconcile;
  if (typeof ctx.fullReconcilePosted === 'function') fullReconcilePosted = ctx.fullReconcilePosted;
  if (typeof ctx.onReconcileLost === 'function') onReconcileLost = ctx.onReconcileLost;
  if (typeof ctx.onFileApplied === 'function') onFileApplied = ctx.onFileApplied;
}

// --- worker lifecycle ------------------------------------------------------------------------------

let worker = null;
let reqSeq = 0;
const pending = new Map();   // reqId -> { resolve, ctx } — awaits a reply, carrying the retained snapshot

// The delete-epoch guard (both lanes). A row deleted on main AFTER a request was posted must not be
// reverse-resurrected by that request's (older) reply. Each delete is stamped with the current sequence;
// a reply for a request posted at seq S drops any session whose delete-seq >= S.
// The replies are written in steps (#951), so this is asked per row, right before it is written, not once per reply.
const deletedAt = new Map();   // sessionId -> seq at delete time
function noteDeleted(sessionId) {
  if (!sessionId) return;
  deletedAt.set(sessionId, reqSeq);
  storeIndexer.noteDeleted(sessionId);
  indexWrites.forgetSession(sessionId);
}
const deletedSince = (postedSeq) => (row) => deletedAt.get(row.sessionId) >= postedSeq;
// A session can be deleted with ONE transcript while the reply is about another that lives: a move whose new place was read before the old
// one was missed (#951). Its row is dropped all the same, but the folder must not look read.
const stillThere = (file) => !!file && fs.existsSync(file);
// Bound the delete ledger: once no request older than a delete is still outstanding, that delete can never
// resurrect anything, so forget it.
function pruneDeleted() {
  if (!pending.size) { deletedAt.clear(); return; }
  let minSeq = Infinity;
  for (const p of pending.values()) if (p.postedSeq < minSeq) minSeq = p.postedSeq;
  for (const [id, seq] of deletedAt) if (seq < minSeq) deletedAt.delete(id);
}

// --- postReconcile COALESCING (#199 step 5.3, fix 1) -----------------------------------------------
// A burst of get-projects fired 6+ back-to-back reconcile posts. Mirror the inline queueIndexSweep's
// `indexSweepQueued` guard: while a (non-force) reconcile is OUTSTANDING (posted, reply not yet applied) a
// new postReconcile only ARMS a trailing flag instead of posting again, so a burst yields at most ONE
// in-flight reconcile + ONE trailing. When the in-flight reply settles the trailing sweep re-holds the gate,
// so the last genuinely-needed sweep still runs. `force` (rebuild — awaited, rare) bypasses the gate.
let reconcileInFlight = false;   // a gate-holding non-force reconcile is posted, its reply not yet applied
let reconcileTrailing = false;   // a further sweep was requested while the gate was held — run one after
// #282 lever 2: the SCOPE of the trailing sweep. null = none armed; a Set = the union of Axis-B ids
// requested while the gate was held (a scoped store-change flush); the 'full' sentinel = a full sweep is
// owed (an unscoped caller — get-projects, the Claude watcher — arrived, so the trailing must cover
// everything). Accumulating the union keeps scoping effective under sustained single-backend load instead
// of degrading every burst to a full sweep.
let trailingBackendIds = null;

// Fold a further reconcile request into the trailing sweep while the gate is held. An unscoped request
// widens the owed trailing to a full sweep; scoped requests union their ids.
function accumulateTrailingScope(backendIds) {
  reconcileTrailing = true;
  if (!backendIds) { trailingBackendIds = 'full'; return; }
  if (trailingBackendIds === 'full') return;
  if (!trailingBackendIds) trailingBackendIds = new Set();
  for (const id of backendIds) trailingBackendIds.add(id);
}

// The gate-holding request settled (applied or errored). Re-hold the gate with the trailing sweep if one was
// armed (reconcileInFlight stays true across the re-post — the gate is continuously held), else release it.
// Called from every NORMAL settle path so the gate can never wedge shut.
function afterGateSettled() {
  if (reconcileTrailing && !isAppQuitting()) {
    reconcileTrailing = false;
    const scope = trailingBackendIds;
    trailingBackendIds = null;
    const ids = (scope && scope !== 'full') ? [...scope] : null;
    doPostReconcile({ force: false, gate: true, backendIds: ids });
  } else {
    reconcileInFlight = false;
  }
}
// Worker gone (crash/quit): clear the gate WITHOUT firing a trailing — a late reply must not spawn a fresh
// worker mid-teardown, and the reconcile safety-net + the next get-projects re-trigger a sweep anyway.
function clearReconcileGate() { reconcileInFlight = false; reconcileTrailing = false; trailingBackendIds = null; }

// --- per-file liveness push COALESCING (#199 step 5.3, fix 4) --------------------------------------
// The flag-OFF path fires ONE `projects-changed` per watcher flush; the worker file lane used to push per
// apply (`onFileApplied`), a storm on a busy multi-agent session. Collapse a burst of file replies into one
// trailing push — a trailing debounce capped by a max-wait, the same shape as the watcher's flush — without
// dropping the eventual convergence (the last file always leaves a pending push).
let _filePushTimer = null;
let _filePushFirstAt = 0;
const FILE_PUSH_DEBOUNCE_MS = 300;
const FILE_PUSH_MAX_WAIT_MS = 1000;
function coalesceFilePush() {
  const now = Date.now();
  if (!_filePushTimer) _filePushFirstAt = now;
  const delay = Math.min(FILE_PUSH_DEBOUNCE_MS, Math.max(0, FILE_PUSH_MAX_WAIT_MS - (now - _filePushFirstAt)));
  if (_filePushTimer) clearTimeout(_filePushTimer);
  _filePushTimer = setTimeout(flushFilePush, delay);
  if (typeof _filePushTimer.unref === 'function') _filePushTimer.unref();
}
function flushFilePush() {
  if (_filePushTimer) { clearTimeout(_filePushTimer); _filePushTimer = null; }
  if (isAppQuitting()) return;
  try { onFileApplied(); } catch {}
}

function ensureWorker() {
  if (worker) return worker;
  // `'..'` because this file sits in src/index/ while the worker is in src/workers/. A Worker spawn is
  // not a require: no test spawns it, the packaged-files graph walk cannot see it, and getting it wrong
  // surfaces as cold-start indexing that quietly finds nothing.
  worker = new Worker(path.join(__dirname, '..', 'workers', 'index-worker.js'));
  worker.on('message', onReply);
  worker.on('error', (err) => {
    log.warn(`[index-worker] crashed: ${err?.message || err} — respawning (empty memo, self-healing)`);
    respawn();
  });
  worker.on('exit', (code) => {
    // Whatever the code: `terminate` and `respawn` take this listener off, so nobody asked for it. The next request starts another.
    if (!isAppQuitting()) {
      log.warn(`[index-worker] exited ${code} — respawning`);
      respawn();
    }
  });
  return worker;
}

// A file request whose reply never came leaves a change nobody has read, and the folder may be STAMPED over it (#589).
//
// The request itself stamps nothing before its row is written (#997). But a neighbour's reply and a deleted neighbour do, each with a walk
// that can already hold this file as it is now, and so would the next append after the loss. The gated cold scan would not repair it either:
// the folder is stamped, its other rows are current, and nothing would ever open it again. And a quiet app has to be asked for the sweep.
//
// The same when the reply came and could not be written, or was not written in time (#951): its request stays pending until it is.
//
// So take the stamp back on the way out, and hand the folder over (`lookAgain`). Zero is what an unindexed folder looks like, so the next gate —
// the cold scan's and the reconcile's alike — trips and re-reads the folder in full. The cost of being
// wrong here is one folder re-read; the cost of not doing it is a transcript nothing can find.
function unstampLostFileRequests() {
  const done = new Set();
  for (const [, p] of pending) {
    if (p.kind !== 'file' || done.has(p.folder)) continue;
    done.add(p.folder);
    storeIndexer.lookAgain(p.folder, p.projectPath);
  }
  storeIndexer.settleOwedStamps();
}

// A file that gave no session: most are of a session about to exist, whose next line brings another request. But it can also be a known one
// that could not be read. So the folder is looked at again, a few times per file, not for every line of a file that never becomes a session:
// then it is stamped like any other. Answers whether the folder is looked at again.
const EMPTY_READS = 3;
const emptyReads = new Map();   // file -> how often in a row
function lookAgainAfterEmpty(p) {
  const times = (emptyReads.get(p.file) || 0) + 1;
  emptyReads.set(p.file, times);
  if (times > EMPTY_READS) return false;
  storeIndexer.lookAgain(p.folder, p.projectPath);
  return true;
}

// Crash → drop the handle and let the next request spawn a fresh one. The in-flight requests are settled so
// no caller hangs; for a lost reconcile another one is asked for (#951), at most one per floor of `index-sweep.js`, so a worker that
// crashes every time makes no loop; a lost file event is caught by the reconcile safety net. The new worker starts with an EMPTY
// memo — one round of full re-reads, then incremental again (#194/#200: full == incremental in result, only slower once).
function respawn() {
  const dead = worker;
  worker = null;
  if (dead) { try { dead.removeAllListeners(); dead.terminate(); } catch {} }
  unstampLostFileRequests();
  const sweepLost = [...pending.values()].some((p) => p.kind !== 'file');
  for (const [, p] of pending) { forgetFolders(p); try { p.resolve(); } catch {} }
  pending.clear();
  clearReconcileGate();   // the gate-holding request is lost with the worker — don't wedge future sweeps
  if (sweepLost) onReconcileLost();
}

function terminate() {
  const dead = worker;
  worker = null;
  if (dead) { try { dead.removeAllListeners(); dead.terminate(); } catch {} }
  // Before the clear, and it is safe here: will-quit terminates the workers and only THEN closes the DB
  // (see app/lifecycle.js — that order is #76's), so this write lands on an open database.
  unstampLostFileRequests();
  pending.clear();
  clearReconcileGate();
  if (_filePushTimer) { clearTimeout(_filePushTimer); _filePushTimer = null; }
}

// --- request snapshot (the DB reads the worker must not do) ----------------------------------------

// The Axis-B backend ids — everything the Claude scope EXCLUDES. Rows whose backendId is one of these are
// an Axis-B store's own; every other row (incl. NULL→'claude' and Axis-A profiles) is in the Claude scope.
function axisBIdSet() {
  const scope = indexWrites.claudeStoreScope();   // { except: [axis-B ids] }
  return new Set((scope && scope.except) || []);
}

// Build the compact snapshot main posts + RETAINS. The retained copy (cachedMap per folder, cached rows per
// backend) is what the reply-apply diffs against — never a fresh liveCache read at apply time (fable
// finding 2). Returns { post, retained }.
function buildSnapshot(roster) {
  const rows = (typeof getAllCached === 'function' && getAllCached()) || [];
  const axisB = axisBIdSet();
  // #282 lever 2: a store-change reconcile scoped to an Axis-B backend sets claudeEnabled:false, and the
  // worker then skips Claude entirely (workers/index-worker.js honours it). So don't gather or CLONE the
  // whole Claude snapshot (~800 rows) into a post the worker ignores — the row-shaping below is the biggest
  // part of the per-flush clone. applyReconcileReply reads retained.claude only for folders in msg.claude,
  // which is empty on a scoped reply, so an empty retained map is correct.
  const wantClaude = roster.claudeEnabled !== false;

  // Claude scope: grouped by folder, filePath RESOLVED exactly as refreshFolder's snapshot does.
  const claudeByFolder = {};              // folder -> [{sessionId, modified, fileSize, filePath, parserVersion}]
  const retainedClaude = new Map();       // folder -> Map(sessionId -> {modified, filePath, parserVersion})
  // Axis-B: the per-backend cached rows, kept whole (applyBackendReply needs row.filePath/sessionId).
  const backendRows = {};                 // backendId -> [row]
  const retainedBackends = new Map();     // backendId -> [row]

  for (const row of rows) {
    const backendId = row.backendId || 'claude';
    if (axisB.has(backendId)) {
      (backendRows[backendId] = backendRows[backendId] || []).push(row);
      continue;
    }
    if (!wantClaude) continue;   // scoped reconcile: Claude is not swept, so its rows are neither gathered nor cloned
    // Claude-scope row.
    const filePath = storeIndexer.resolveRowFilePath(row);
    const entry = { sessionId: row.sessionId, modified: row.modified, fileSize: row.fileSize, filePath, parserVersion: row.parserVersion };
    (claudeByFolder[row.folder] = claudeByFolder[row.folder] || []).push(entry);
    let m = retainedClaude.get(row.folder);
    if (!m) { m = new Map(); retainedClaude.set(row.folder, m); }
    m.set(row.sessionId, { modified: row.modified, filePath, parserVersion: row.parserVersion });
  }
  for (const id of roster.axisB) retainedBackends.set(id, backendRows[id] || []);

  const backendsSnap = {};
  for (const id of roster.axisB) backendsSnap[id] = backendRows[id] || [];

  return {
    post: { claudeByFolder, backends: backendsSnap },
    retained: { claude: retainedClaude, backends: retainedBackends },
  };
}

// folderMeta (indexMtimeMs, indexSize + projectPath per folder) + the removed-projectPath set the worker short-
// circuits Claude removed folders on. Both DB reads → done here, posted to the worker.
function buildFolderContext() {
  const metaMap = (typeof getAllFolderMeta === 'function' && getAllFolderMeta()) || new Map();
  const folderMeta = {};
  const removedSet = [];
  for (const [folder, meta] of metaMap) {
    folderMeta[folder] = { indexMtimeMs: meta.indexMtimeMs, indexSize: meta.indexSize, projectPath: meta.projectPath };
    if (meta.projectPath && storeIndexer.isRemovedProject(meta.projectPath)) removedSet.push(meta.projectPath);
  }
  return { folderMeta, removedSet };
}

function roster() {
  return { claudeEnabled: storeIndexer.claudeEnabled(), axisB: backendScan.axisBRoster() };
}

// #282 lever 2: a roster scoped to the backend(s) whose store just changed. Claude is NOT swept — its own
// watcher (projects.js) covers it — and only the requested ids that are actually in the ready+enabled
// roster survive, so a just-disabled backend drops out. An empty axisB is a harmless no-op reply (the
// worker returns nothing for it and applyReconcileReply touches no cached row).
function scopedRoster(backendIds) {
  const inRoster = new Set(backendScan.axisBRoster());
  return { claudeEnabled: false, axisB: (backendIds || []).filter(id => inRoster.has(id)) };
}

// --- posting ---------------------------------------------------------------------------------------

// Instrument the postMessage so 5.3 can A/B the clone+IPC cost against the removed 214 ms gate walk. Cheap
// counts always (folder/row totals), and the wall time of the synchronous structured-clone that
// postMessage does before it returns. NOT the flip — 5.3 measures and decides.
let _testTransport = null;   // test seam: when set, requests go here instead of a spawned Worker
function instrumentedPost(msg, sizeHint) {
  const t = Date.now();
  if (_testTransport) _testTransport(msg);
  else ensureWorker().postMessage(msg);
  const ms = Date.now() - t;
  log.debug(`[index-worker] post ${msg.type} reqId=${msg.reqId} clone~${sizeHint.folders}f/${sizeHint.rows}rows postMs=${ms}`);
}

// The periodic reconcile sweep. Returns a Promise that resolves once the reply has been applied. Non-force
// sweeps are COALESCED through the gate (fix 1): a burst posts at most one in-flight + one trailing.
// `backendIds` (#282 lever 2): when set, this reconcile is SCOPED to those Axis-B backends (a store-change
// flush knows exactly which store moved). Omitted → a full sweep (get-projects, the Claude watcher, the
// safety net). Under the coalescing gate a scoped burst accumulates its union; an unscoped caller widens
// the owed trailing to full.
function postReconcile({ force = false, backendIds = null } = {}) {
  if (isAppQuitting()) return Promise.resolve(false);
  if (!force) {
    if (reconcileInFlight) { accumulateTrailingScope(backendIds); return Promise.resolve(false); }
    reconcileInFlight = true;
    return doPostReconcile({ force: false, gate: true, backendIds });
  }
  return doPostReconcile({ force: true, gate: false });
}

// Actually build the snapshot + post the request. `gate` marks the one reconcile that holds the coalescing
// gate, so its settle re-holds/releases it (afterGateSettled). Force posts never hold the gate. A scoped
// `backendIds` (non-force only) narrows the roster to those backends; everything else sweeps the full roster.
function doPostReconcile({ force = false, gate = false, backendIds = null } = {}) {
  // Before the snapshot: it can mark a folder for this very sweep to read.
  const onApplied = force || !backendIds ? fullReconcilePosted() : null;
  storeIndexer.settleOwedStamps();
  const rereadMark = storeIndexer.rereadMark();
  const handOverMark = storeIndexer.handOverMark();
  const missing = force || !backendIds ? indexWrites.missingSnapshot() : null;
  const r = (!force && backendIds) ? scopedRoster(backendIds) : roster();
  const { post: snapshot, retained } = buildSnapshot(r);
  const { folderMeta, removedSet } = buildFolderContext();
  const reqId = ++reqSeq;
  const postedSeq = reqSeq;

  const sizeHint = {
    folders: Object.keys(snapshot.claudeByFolder).length,
    rows: Object.values(snapshot.claudeByFolder).reduce((n, a) => n + a.length, 0)
      + Object.values(snapshot.backends).reduce((n, a) => n + a.length, 0),
  };

  return new Promise((resolve) => {
    // `handedOver`: the folders the cold scan left to the reconcile (#881). A request that sweeps Claude
    // examines every folder, so applying its reply releases them (see storeIndexer.handedOverSnapshot).
    const handedOver = r.claudeEnabled !== false ? storeIndexer.handedOverSnapshot() : [];
    pending.set(reqId, { resolve, postedSeq, retained, kind: force ? 'rebuild' : 'reconcile', gate, handedOver, handOverMark, missing, onApplied, rereadMark });
    instrumentedPost({
      type: force ? 'rebuild' : 'reconcile',
      reqId, roster: r, roots: { claude: PROJECTS_DIR },
      folderMeta, removedSet, snapshot, force, recheck: handedOver,
    }, sizeHint);
  });
}

// The Claude single-file lane (watcher hot path). The DB pre-work that must not lag or cross the thread —
// the removed short-circuit, the vanished-file delete — runs on main via
// storeIndexer.refreshFilePrepare; then the parse is posted. F2: parseClaudeFile runs in the worker; the
// #60 rename straddle + sink and the folder stamp run on the reply. Returns a Promise that resolves once applied (or immediately
// when the event was fully handled by the pre-work — nothing to parse).
//
// `walk`: an object per folder and flush, see refreshFilePrepare. The worker walks the folder once for all requests of it (#997).
// An `immediate` request asks for no walk and stamps nothing: it is there to be fast, and the watcher posts the same change a moment later.
function postFile(folder, relFilename, { immediate = false, walk = {} } = {}) {
  if (isAppQuitting()) return Promise.resolve();
  let prep;
  try { prep = storeIndexer.refreshFilePrepare(folder, relFilename, walk); } catch (err) {
    // The database refused it (#951). Nothing else tells of this change, and a neighbour's append would stamp the folder over it.
    log.warn(`[index-worker] a changed file could not be prepared: ${err?.code || err?.message || err}`);
    storeIndexer.lookAgain(folder);
    return Promise.resolve();
  }
  if (!prep) return Promise.resolve();
  // A new session started in a REMOVED project (#879): refreshFilePrepare reported it to the sighting feed,
  // and `syncRegistry` is what acts on that feed (bring-back past the tombstone, then the folder re-index and
  // the projects-changed push of its own). It otherwise runs only after a reconcile reply, and the removed
  // branch posts no parse, so ask for the upkeep here — once per new start, not per append.
  if (prep.sighted) {
    try { afterReconcile(false); } catch (err) { log.warn(`[index-worker] afterReconcile failed: ${err?.message || err}`); }
    return Promise.resolve();
  }
  if (!prep.filePath) {   // the file is gone
    emptyReads.delete(path.join(PROJECTS_DIR, relFilename));
    noteDeleted(prep.deletedId);
    return Promise.resolve();
  }

  const reqId = ++reqSeq;
  const postedSeq = reqSeq;
  walk.id ||= reqId;   // the flush is named after its first request
  return new Promise((resolve) => {
    // `folder`/`projectPath` ride along for the folder stamp, and so that a reply lost with the worker has the folder looked at again
    // (unstampLostFileRequests).
    pending.set(reqId, { resolve, postedSeq, kind: 'file', folder, projectPath: prep.projectPath, file: prep.filePath });
    instrumentedPost({
      type: immediate ? 'immediate' : 'file',
      reqId, folder, path: prep.filePath, projectPath: prep.projectPath, parentSessionId: prep.parentSessionId,
      walk: immediate ? null : { id: walk.id, dir: path.join(PROJECTS_DIR, folder) },
    }, { folders: 1, rows: 1 });
  });
}

/**
 * These sessions' reports did not fit what the search index holds (#951): read each again in full. Their cache rows carry no parser
 * version, so any later scan would do it as well; this is so that a session somebody is working in is found now and not at the next
 * launch. How often one is asked for is `index-writes.js`'s to bound. No walk and so no stamp: whoever missed the report has the folder
 * looked at again, and that sweep stamps it.
 */
function readInFull(rows) {
  if (isAppQuitting()) return;
  const axisB = axisBIdSet();
  const stores = new Set();
  for (const s of rows) {
    if (axisB.has(s.backendId)) { stores.add(s.backendId); continue; }
    const folderPath = path.join(PROJECTS_DIR, s.folder);
    const projectPath = storeIndexer.folderProjectPath(s.folder, folderPath);
    const reqId = ++reqSeq;
    pending.set(reqId, { resolve() {}, postedSeq: reqSeq, kind: 'file', folder: s.folder, projectPath, file: s.source });
    instrumentedPost({
      type: 'file', reqId, folder: s.folder, path: s.source, projectPath, parentSessionId: s.parentSessionId || null, forceChanges: true,
    }, { folders: 1, rows: 1 });
  }
  // A store without a single-file lane is swept again; the sweep reads a row without a parser version in full.
  if (stores.size) postReconcile({ backendIds: [...stores] });
}

function postRootCacheReset() {
  if (!worker) return;   // nothing to reset — a fresh worker has an empty cache anyway
  ensureWorker().postMessage({ type: 'rootCacheReset' });
}

// --- reply handling --------------------------------------------------------------------------------

function onReply(msg) {
  const p = msg && msg.reqId != null ? pending.get(msg.reqId) : null;
  if (!p) {
    if (msg && msg.type === 'error') log.warn(`[index-worker] request ${msg.reqId} failed: ${msg.error}`);
    return;
  }

  // The appQuitting guard: a late reply must NOT write to a closed DB (#76/#90 at the new seam). Asked before every step, the first
  // included. Terminate-then-close alone can't cover an already-posted reply. What is left of it is read again by the next launch.
  const last = !msg.part;
  indexSteps.add('replies', replySteps(msg, p), {
    label: `index-apply:${msg.kind || 'error'}`,
    // A request the worker's crash has settled: its rows are of a read the new worker knows nothing about.
    stopped: () => isAppQuitting() || pending.get(msg.reqId) !== p,
    now: true,
    done: ({ error, stopped }) => {
      if (stopped) {
        // A file's request stays pending: the teardown takes back a stamp a neighbour set, the row was never written.
        if (isAppQuitting()) { p.resolve(); if (p.gate) clearReconcileGate(); }
        return;
      }
      if (error) {
        log.warn(`[index-worker] apply ${msg.kind} failed: ${error.message || error}`);
        if (p.kind === 'file') storeIndexer.lookAgain(p.folder, p.projectPath);
      }
      if (!last) return;
      pending.delete(msg.reqId);
      forgetFolders(p);
      pruneDeleted();
      p.resolve(msg.kind === 'reconcile' || msg.kind === 'rebuild' ? true : undefined);
      if (p.gate) afterGateSettled();
    },
  });
}

function* replySteps(msg, p) {
  if (msg.type === 'error') {
    log.warn(`[index-worker] request ${msg.reqId} failed: ${msg.error}`);
    if (p.kind === 'file') lookAgainAfterEmpty(p);
    return;
  }
  if (msg.kind === 'file') yield* fileReplySteps(msg, p);
  else if (msg.kind === 'reconcile' || msg.kind === 'rebuild') yield* reconcileReplySteps(msg, p);
}

// A store that could not be read keeps its rows and is asked again by every sweep: said once per launch and store.
const unreadStores = new Set();
function noteUnreadStore(backendId, why) {
  if (unreadStores.has(backendId)) return;
  unreadStores.add(backendId);
  log.info(`[scan] ${backendId}: ${why}`);
}

// What one sweep has written so far, over all its replies.
function sweepState(p) {
  return p.sweep ||= {
    // Did this sweep actually MOVE the cache? The projects-changed push is gated on it (afterReconcile),
    // preserving the old inline `if (upserted||deleted)` semantics — the Axis-B store watcher now fires this
    // path on every store change (#208), and a busy Codex/Hermes session that only appends to already-indexed
    // sessions (mtime/marker gate skips them) must not spam a 600 ms projects-changed cadence. claudeFolderSteps
    // returns whether it changed anything; backendReplySteps reports it via stats.upserted/deleted.
    changed: false,
    failed: false,
    folders: new Map(),    // folder -> { unsettled, failed }
    backends: new Map(),   // backendId -> { written, failed }
    written: [],           // the Claude folders that were written to the end
    stats: { filesFull: 0, filesIncremental: 0, bytes: 0 },
  };
}
const stateOf = (map, key) => { if (!map.has(key)) map.set(key, {}); return map.get(key); };
// However the replies of this sweep ended.
function forgetFolders(p) { if (p.sweep) for (const [folder, state] of p.sweep.folders) storeIndexer.endApplying(folder, state); }

// In steps (#951): a large sweep comes in several replies, and each is written in batches with a pause between them. A folder or a store
// that cannot be written does not take the others with it: it is not stamped as read, so the next sweep reads it again.
function* reconcileReplySteps(msg, p) {
  const wasDeleted = deletedSince(p.postedSeq);
  const scope = indexWrites.claudeStoreScope();
  const sweep = sweepState(p);
  const budget = createBudget();
  const failed = (what, state, err) => {
    state.failed = true;
    sweep.failed = true;
    log.warn(`[index-worker] ${what} could not be written: ${err?.message || err}`);
  };

  for (const { folder, reply, projectPath } of msg.claude || []) {
    const state = stateOf(sweep.folders, folder);
    if (state.failed) continue;
    if (storeIndexer.rereadSince(folder, p.rereadMark)) continue;   // read before its write failed (#951); the next sweep reads it whole
    const cachedMap = (p.retained && p.retained.claude.get(folder)) || new Map();
    // Removed-race (fix 3): a project removed AFTER the snapshot is NOT in the worker's posted removedSet, so
    // the worker parsed + indexed it. The delete-epoch guard covers deletes, not removes — so
    // re-check isRemovedProject FRESH on main and drop this folder's parsed rows, mirroring refreshFolder's
    // removed short-circuit (the already-cached rows are left alone; #167 "remove ≠ delete").
    const pp = projectPath || replyProjectPath(reply, folder);
    const skip = (row) => {
      if (wasDeleted(row)) { if (stillThere(row.source)) state.unsettled = true; return true; }
      return !!pp && storeIndexer.isRemovedProject(pp);
    };
    try {
      if (yield* storeIndexer.claudeFolderSteps(folder, reply, { scope, cachedMap, stats: sweep.stats, skip, budget, state })) sweep.changed = true;
      if (!reply.more) sweep.written.push(folder);
    } catch (err) {
      failed('a project folder', state, err);
      storeIndexer.lookAgain(folder, pp);   // its stamp may be a neighbour's by now
    }
  }

  for (const { backendId, reply, storeMissing } of msg.backends || []) {
    if (storeMissing) {   // the store-not-found guard — keep the cached rows, reconcile nothing
      noteUnreadStore(backendId, 'store not found, keeping its cached rows');
      continue;
    }
    const state = stateOf(sweep.backends, backendId);
    if (state.failed) continue;
    const cached = (p.retained && p.retained.backends.get(backendId)) || [];
    if (reply.incomplete && !cached.length) noteUnreadStore(backendId, 'store not fully readable');   // with rows, `backendReplySteps` says it
    const stats = {};
    try {
      yield* backendScan.backendReplySteps(backendId, reply, { cached, stats, skip: wasDeleted, budget, state });
    } catch (err) { failed(`the ${backendId} store`, state, err); }
    if (stats.upserted || stats.deleted) sweep.changed = true;
  }
  if (msg.part) return;

  // Release a handed-over folder only if the worker really LOOKED at it (`examined`: listed, and the gate saw
  // a real mtime): it either tripped (a reply above) or was proven current. A store root it could not read
  // or a folder it could not stat was not looked at, and keeps its guard. So does one that was handed over again since this
  // sweep was posted: it could not be written just now, or something in it has to be looked at again (#951).
  const examined = new Set(msg.examined || []);
  storeIndexer.releaseHandedOver((p.handedOver || []).filter(f => examined.has(f) && !storeIndexer.rereadSince(f, p.rereadMark)), p.handOverMark);
  if (sweep.folders.size) {
    const { stats } = sweep;
    log.debug(`[index-worker] reconcile applied: ${sweep.folders.size} folders tripped, full=${stats.filesFull} incr=${stats.filesIncremental} bytes=${stats.bytes}`);
  }

  // syncRegistry + applyAutoHide + the projects-changed push — main's post-sweep upkeep (runs on main). The
  // push is CONDITIONAL on `changed` (afterReconcile gates it); syncRegistry/applyAutoHide run regardless.
  try { afterReconcile(sweep.changed); } catch (err) { log.warn(`[index-worker] afterReconcile failed: ${err?.message || err}`); }
  // A sweep that could not write everything completes nothing; the next one tries again.
  if (sweep.failed) return;
  indexWrites.settleMissing(p.missing);
  if (p.onApplied) p.onApplied(sweep.written);
}

function* fileReplySteps(msg, p) {
  const stamp = () => storeIndexer.stampReadFolder(p.folder, p.projectPath, msg.folderState);
  if (!msg.session) { if (!lookAgainAfterEmpty(p)) stamp(); return; }   // not yet a valid session — reconcile catches genuine losses
  emptyReads.delete(p.file);
  // skipped when deleted since the request — do not resurrect it
  const wasDeleted = deletedSince(p.postedSeq);
  const { written, unsettled } = yield* storeIndexer.claudeFileSteps(msg.session, { skip: wasDeleted });
  if (written.length) coalesceFilePush();   // fix 4: one trailing push per burst, matching the inline flush cadence. Before the stamp, which can fail
  const there = stillThere(p.file);
  if (unsettled || (wasDeleted(msg.session) && there)) storeIndexer.lookAgain(p.folder, p.projectPath);
  else if (there) stamp();   // after the row, in the same step. A file that is gone has its own event, and that one stamps.
}

// The projectPath a folder reply resolved to — from its folderStamp (set for every visited folder) with a
// session-row fallback. Used by the removed-race re-check (fix 3).
function replyProjectPath(reply, folder) {
  if (reply && Array.isArray(reply.folderStamps)) {
    for (const st of reply.folderStamps) if (st && st.folder === folder && st.projectPath) return st.projectPath;
  }
  if (reply && reply.sessions && reply.sessions[0]) return reply.sessions[0].projectPath || null;
  return null;
}

module.exports = {
  init,
  ensureWorker,
  terminate,
  postReconcile,
  postFile,
  readInFull,
  postRootCacheReset,
  noteDeleted,
  // Renderer-reachable status for verifying the off-thread path is live (#199 — DevTools:
  // `await window.api.indexWorkerStatus()`). `alive` = the worker thread is spawned.
  status: () => ({ alive: worker !== null, pending: pending.size }),
  // exposed for tests: a transport seam (drive without spawning a real Worker) + the reply handler, so the
  // appQuitting + delete-epoch guards can be exercised deterministically in `node --test`.
  buildSnapshot,
  _pendingSize: () => pending.size,
  _setTransport: (fn) => { _testTransport = fn; },
  _deliverReply: onReply,
  // fix 4: drive the file-lane push coalescer deterministically in `node --test`.
  _coalesceFilePush: () => coalesceFilePush(),
  _flushFilePush: () => flushFilePush(),
};
