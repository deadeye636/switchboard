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
// The reply-apply is the SAME code a synchronous refresh runs: store-indexer.applyClaudeFolderReply /
// applyClaudeFileReply and backend-scan.applyBackendReply — the reply the worker posts is byte-identical to
// what the pure parse-loop returns on-thread, so there is one replay, no drift.

'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const { noteWork } = require('../perf');

const storeIndexer = require('../backends/claude/store-indexer');
const backendScan = require('../backends/scan');
const indexWrites = require('./index-writes');

let PROJECTS_DIR, log;
let getAllCached, getAllFolderMeta, setFolderMeta, getFolderIndexMtimeMs;
let isAppQuitting = () => false;
let afterReconcile = () => {};   // main hook: syncRegistry + applyAutoHide + notify, run after an apply
let fullReconcilePosted = () => null;   // main hook (#951): asked per unscoped sweep; its answer is called with the Claude folders of that sweep once it is applied
let onFileApplied = () => {};    // main hook: the rename/notify already runs in applyClaudeFileReply

function init(ctx) {
  PROJECTS_DIR = ctx.PROJECTS_DIR;
  log = ctx.log || console;
  getAllCached = ctx.db.getAllCached;
  getAllFolderMeta = ctx.db.getAllFolderMeta;
  setFolderMeta = ctx.db.setFolderMeta;
  getFolderIndexMtimeMs = require('./folder-index-state').getFolderIndexMtimeMs;
  if (typeof ctx.isAppQuitting === 'function') isAppQuitting = ctx.isAppQuitting;
  if (typeof ctx.afterReconcile === 'function') afterReconcile = ctx.afterReconcile;
  if (typeof ctx.fullReconcilePosted === 'function') fullReconcilePosted = ctx.fullReconcilePosted;
  if (typeof ctx.onFileApplied === 'function') onFileApplied = ctx.onFileApplied;
}

// --- worker lifecycle ------------------------------------------------------------------------------

let worker = null;
let reqSeq = 0;
const pending = new Map();   // reqId -> { resolve, ctx } — awaits a reply, carrying the retained snapshot

// The delete-epoch guard (both lanes). A row deleted on main AFTER a request was posted must not be
// reverse-resurrected by that request's (older) reply. Each delete is stamped with the current sequence;
// a reply for a request posted at seq S drops any session whose delete-seq >= S.
const deletedAt = new Map();   // sessionId -> seq at delete time
function noteDeleted(sessionId) {
  if (sessionId) deletedAt.set(sessionId, reqSeq);
}
function dropIdsSince(postedSeq) {
  const out = new Set();
  for (const [id, seq] of deletedAt) if (seq >= postedSeq) out.add(id);
  return out;
}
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
    if (code !== 0 && !isAppQuitting()) {
      log.warn(`[index-worker] exited ${code} — respawning`);
      respawn();
    }
  });
  return worker;
}

// A file request whose reply never came leaves the folder STAMPED but not written (#589).
//
// `refreshFilePrepare` stamps the folder as indexed-as-of-now BEFORE posting the parse, so the reconcile
// cannot jump in with a full refresh underneath the in-flight read. If the reply is then lost — a worker
// respawn, a quit — the row was never written and the stamp says it was. Until #589 the next launch
// repaired that for free, because the cold scan re-read every folder unconditionally. Gated, it would not:
// the folder is stamped, its other rows are current, and nothing would ever open it again.
//
// So roll the stamp back on the way out. Zero is what an unindexed folder looks like, so the next gate —
// the cold scan's and the reconcile's alike — trips and re-reads the folder in full. The cost of being
// wrong here is one folder re-read; the cost of not doing it is a transcript nothing can find.
function unstampLostFileRequests() {
  if (typeof setFolderMeta !== 'function') return;
  const done = new Set();
  for (const [, p] of pending) {
    if (p.kind !== 'file' || !p.folder || done.has(p.folder)) continue;
    done.add(p.folder);
    try { setFolderMeta(p.folder, p.projectPath || null, 0); } catch { /* the DB may already be closing */ }
  }
}

// Crash → drop the handle and let the next request spawn a fresh one. The in-flight requests are settled so
// no caller hangs; a lost reconcile is caught by the next sweep, a lost file event by the reconcile safety
// net. The new worker starts with an EMPTY memo — one round of full re-reads, then incremental again (#194/
// #200: full == incremental in result, only slower once).
function respawn() {
  const dead = worker;
  worker = null;
  if (dead) { try { dead.removeAllListeners(); dead.terminate(); } catch {} }
  unstampLostFileRequests();
  for (const [, p] of pending) { try { p.resolve(); } catch {} }
  pending.clear();
  clearReconcileGate();   // the gate-holding request is lost with the worker — don't wedge future sweeps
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
  const claudeByFolder = {};              // folder -> [{sessionId, modified, filePath, parserVersion}]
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
    const entry = { sessionId: row.sessionId, modified: row.modified, filePath, parserVersion: row.parserVersion };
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

// folderMeta (indexMtimeMs + projectPath per folder) + the removed-projectPath set the worker short-
// circuits Claude removed folders on. Both DB reads → done here, posted to the worker.
function buildFolderContext() {
  const metaMap = (typeof getAllFolderMeta === 'function' && getAllFolderMeta()) || new Map();
  const folderMeta = {};
  const removedSet = [];
  for (const [folder, meta] of metaMap) {
    folderMeta[folder] = { indexMtimeMs: meta.indexMtimeMs, projectPath: meta.projectPath };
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
  const rereadMark = storeIndexer.rereadMark();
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
    pending.set(reqId, { resolve, postedSeq, retained, kind: force ? 'rebuild' : 'reconcile', gate, handedOver, onApplied, rereadMark });
    instrumentedPost({
      type: force ? 'rebuild' : 'reconcile',
      reqId, roster: r, roots: { claude: PROJECTS_DIR },
      folderMeta, removedSet, snapshot, force,
    }, sizeHint);
  });
}

// The Claude single-file lane (watcher hot path). The DB pre-work that must not lag or cross the thread —
// the removed short-circuit, the vanished-file delete, the up-front folder stamp — runs on main via
// storeIndexer.refreshFilePrepare; then the parse is posted. F2: parseClaudeFile runs in the worker; the
// #60 rename straddle + sink run on the reply. Returns a Promise that resolves once applied (or immediately
// when the event was fully handled by the pre-work — nothing to parse).
function postFile(folder, relFilename, { immediate = false } = {}) {
  if (isAppQuitting()) return Promise.resolve();
  const prep = storeIndexer.refreshFilePrepare(folder, relFilename);
  if (!prep) return Promise.resolve();
  // A new session started in a REMOVED project (#879): refreshFilePrepare reported it to the sighting feed,
  // and `syncRegistry` is what acts on that feed (bring-back past the tombstone, then the folder re-index and
  // the projects-changed push of its own). It otherwise runs only after a reconcile reply, and the removed
  // branch posts no parse, so ask for the upkeep here — once per new start, not per append.
  if (prep.sighted) {
    try { afterReconcile(false); } catch (err) { log.warn(`[index-worker] afterReconcile failed: ${err?.message || err}`); }
    return Promise.resolve();
  }
  if (prep.deletedId) { noteDeleted(prep.deletedId); return Promise.resolve(); }

  const reqId = ++reqSeq;
  const postedSeq = reqSeq;
  return new Promise((resolve) => {
    // `folder`/`projectPath` ride along so a reply lost with the worker can have its up-front folder stamp
    // rolled back (unstampLostFileRequests).
    pending.set(reqId, { resolve, postedSeq, kind: 'file', folder, projectPath: prep.projectPath });
    instrumentedPost({
      type: immediate ? 'immediate' : 'file',
      reqId, folder, path: prep.filePath, projectPath: prep.projectPath, parentSessionId: prep.parentSessionId,
    }, { folders: 1, rows: 1 });
  });
}

function postRootCacheReset() {
  if (!worker) return;   // nothing to reset — a fresh worker has an empty cache anyway
  ensureWorker().postMessage({ type: 'rootCacheReset' });
}

// --- reply handling --------------------------------------------------------------------------------

function onReply(msg) {
  const p = msg && msg.reqId != null ? pending.get(msg.reqId) : null;
  if (msg && msg.type === 'error') {
    if (p) { pending.delete(msg.reqId); pruneDeleted(); p.resolve(); if (p.gate) afterGateSettled(); }
    log.warn(`[index-worker] request ${msg.reqId} failed: ${msg.error}`);
    return;
  }
  if (!p) return;
  pending.delete(msg.reqId);

  // The appQuitting guard: a late reply must NOT write to a closed DB (#76/#90 at the new seam). Checked
  // BEFORE any apply. Terminate-then-close alone can't cover an already-posted reply.
  if (isAppQuitting()) { pruneDeleted(); p.resolve(); if (p.gate) clearReconcileGate(); return; }

  const applied = noteWork(`index-apply:${msg.kind}`);
  try {
    if (msg.kind === 'file') applyFileReply(msg, p);
    else if (msg.kind === 'reconcile' || msg.kind === 'rebuild') {
      applyReconcileReply(msg, p);
      if (p.onApplied) p.onApplied((msg.claude || []).map((c) => c.folder));
    }
  } catch (err) {
    log.warn(`[index-worker] apply ${msg.kind} failed: ${err?.message || err}`);
  } finally {
    applied();
    pruneDeleted();
    p.resolve(msg.kind === 'file' ? undefined : true);
    if (p.gate) afterGateSettled();
  }
}

// A store that could not be read keeps its rows and is asked again by every sweep: said once per launch and store.
const unreadStores = new Set();
function noteUnreadStore(backendId, why) {
  if (unreadStores.has(backendId)) return;
  unreadStores.add(backendId);
  log.info(`[scan] ${backendId}: ${why}`);
}

function applyReconcileReply(msg, p) {
  const dropIds = dropIdsSince(p.postedSeq);
  const scope = indexWrites.claudeStoreScope();
  const stats = { filesFull: 0, filesIncremental: 0, bytes: 0 };
  // Did this sweep actually MOVE the cache? The projects-changed push is gated on it (afterReconcile),
  // preserving the old inline `if (upserted||deleted)` semantics — the Axis-B store watcher now fires this
  // path on every store change (#208), and a busy Codex/Hermes session that only appends to already-indexed
  // sessions (mtime/marker gate skips them) must not spam a 600 ms projects-changed cadence. applyClaudeFolderReply
  // returns whether it changed anything; applyBackendReply reports it via stats.upserted/deleted.
  let changed = false;

  for (const { folder, reply } of msg.claude || []) {
    if (storeIndexer.rereadSince(folder, p.rereadMark)) continue;   // read before its write failed (#951); the next sweep reads it whole
    const cachedMap = (p.retained && p.retained.claude.get(folder)) || new Map();
    // Removed-race (fix 3): a project removed AFTER the snapshot is NOT in the worker's posted removedSet, so
    // the worker parsed + indexed it. dropIds (the delete-epoch guard) covers deletes, not removes — so
    // re-check isRemovedProject FRESH on main and drop this folder's parsed rows, mirroring refreshFolder's
    // removed short-circuit (the already-cached rows are left alone; #167 "remove ≠ delete").
    let folderDrop = dropIds;
    const pp = replyProjectPath(reply, folder);
    if (pp && storeIndexer.isRemovedProject(pp)) {
      folderDrop = new Set(dropIds);
      for (const s of reply.sessions || []) if (s && s.sessionId) folderDrop.add(s.sessionId);
    }
    if (storeIndexer.applyClaudeFolderReply(folder, reply, { scope, cachedMap, stats, dropIds: folderDrop })) changed = true;
  }

  // Release a handed-over folder only if the worker really LOOKED at it (`examined`: listed, and the gate saw
  // a real mtime): it either tripped (a reply above) or was proven current. A store root it could not read
  // or a folder it could not stat was not looked at, and keeps its guard.
  const examined = new Set(msg.examined || []);
  storeIndexer.releaseHandedOver((p.handedOver || []).filter(f => examined.has(f) && !storeIndexer.rereadSince(f, p.rereadMark)));
  if (msg.claude && msg.claude.length) {
    log.debug(`[index-worker] reconcile applied: ${msg.claude.length} folders tripped, full=${stats.filesFull} incr=${stats.filesIncremental} bytes=${stats.bytes}`);
  }

  for (const { backendId, reply, storeMissing } of msg.backends || []) {
    if (storeMissing) {   // the store-not-found guard — keep the cached rows, reconcile nothing
      noteUnreadStore(backendId, 'store not found, keeping its cached rows');
      continue;
    }
    const cached = (p.retained && p.retained.backends.get(backendId)) || [];
    if (reply.incomplete && !cached.length) noteUnreadStore(backendId, 'store not fully readable');   // with rows, `applyBackendReply` says it
    const bStats = {};
    backendScan.applyBackendReply(backendId, reply, { cached, stats: bStats, dropIds });
    if (bStats.upserted || bStats.deleted) changed = true;
  }

  // syncRegistry + applyAutoHide + the projects-changed push — main's post-sweep upkeep (runs on main). The
  // push is CONDITIONAL on `changed` (afterReconcile gates it); syncRegistry/applyAutoHide run regardless.
  try { afterReconcile(changed); } catch (err) { log.warn(`[index-worker] afterReconcile failed: ${err?.message || err}`); }
}

function applyFileReply(msg, p) {
  if (!msg.session) return;   // not yet a valid session — reconcile catches genuine losses
  const dropIds = dropIdsSince(p.postedSeq);
  if (dropIds.has(msg.sessionId)) return;   // deleted since the request — do not resurrect it
  storeIndexer.applyClaudeFileReply(msg.session);
  coalesceFilePush();   // fix 4: one trailing push per burst, matching the inline flush cadence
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
