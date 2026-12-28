// Session cache — FAÇADE (#199 step 4).
//
// This file used to be 1381 lines mixing four jobs. It is now a thin façade over the modules the jobs
// were split into, re-exporting the SAME names with function identity preserved so main.js and the tests
// need not change a single require. Nothing here has behaviour of its own except `init`, which fans the
// shared context out to every sub-module.
//
//   index-writes.js            — the ONE backend-neutral write sink + buildSearchEntry + claudeStoreScope
//                                 + the cross-sweep scan-state + the renderer-push helpers (the LEAF).
//   backends/claude/store-indexer.js — Claude's folder-driven store walk (refreshFolder + the worker's
//                                 apply/prepare + cold-scan; the reconcile sweep now runs off-thread).
//   backend-scan.js            — the generic Axis-B store scan replay (applyBackendReply + the roster main
//                                 posts to the worker; the scan itself runs off-thread since #199/#208).
//   projects-view.js           — the sidebar/admin view builders + the auto-hide predicate.
//
// `init` must keep tolerating a PARTIAL ctx (tests init with subsets — every ctx.db.* read is guarded at
// its call site), and the `db: {…}` literal check in test/main-ctx-db-wiring.test.js now scans the
// sub-modules too, so a missing db function is still caught statically.

const backends = require('../backends');
const indexWrites = require('./index-writes');
const storeIndexer = require('../backends/claude/store-indexer');
const backendScan = require('../backends/scan');
const projectsView = require('./projects-view');
const worktreeDirs = require('./worktree-dirs');
// For the one question `refreshWorktreeDirs` asks about a register row. A pure leaf — no database, no
// Electron — and the same module `projects-view.js` builds its `visible` map from, so the two cannot
// start disagreeing about which projects are on screen.
const registry = require('../projects/project-registry');

// Claude's readers come off its descriptor, shared with the scan worker via the same module.
const claude = backends.get('claude');

/**
 * Call init(ctx) once with the shared context object. Fans the ctx out to every sub-module; each picks
 * the fields it needs and tolerates the rest being absent.
 */
function init(ctx) {
  // index-writes first (the leaf every other module's writes funnel through), then the rest.
  indexWrites.init(ctx);
  storeIndexer.init(ctx);
  backendScan.init(ctx);
  projectsView.init(ctx);
  worktreeDirs.init(ctx);
  _getProjectStates = (ctx && ctx.db && ctx.db.getProjectStates) || null;
}

// The register, for the one caller below. Kept here rather than in `worktree-dirs.js` so that module
// stays a leaf with no database in it — it is handed paths and answers about the filesystem.
let _getProjectStates = null;

/**
 * Re-collect the worktrees the VISIBLE projects have on disk (#594).
 *
 * Called from main's post-reconcile upkeep, which is what gives it the sweep's cadence; the floor inside
 * `worktree-dirs.js` is what keeps that cadence from being the cost.
 *
 * `registry.isVisible`, not `state.registered`: a worktree is only ever drawn under a project that is on
 * screen — `buildProjectsFromCache` gates every one of these rows on the same answer — so walking a
 * hidden project's directories is work whose result is dropped on the floor. The one answer to "is this
 * project shown", asked here as it is asked there.
 */
function refreshWorktreeDirs(opts) {
  let paths = [];
  try {
    const states = _getProjectStates ? _getProjectStates() : new Map();
    for (const [projectPath, state] of states) {
      if (registry.isVisible(state)) paths.push(projectPath);
    }
  } catch { paths = []; }
  return worktreeDirs.refresh(paths, opts);
}

module.exports = {
  init,
  // --- Claude store (store-indexer.js) ---
  readSessionFile: claude.readSessionFile,
  readFolderFromFilesystem: storeIndexer.readFolderFromFilesystem,
  refreshFolder: storeIndexer.refreshFolder,
  resolveRowFilePath: storeIndexer.resolveRowFilePath,
  flushPendingReindex: storeIndexer.flushPendingReindex,
  populateCacheViaWorker: storeIndexer.populateCacheViaWorker,
  scanInFlight: storeIndexer.scanInFlight,
  rereadFolder: storeIndexer.rereadFolder,
  terminateScanWorker: storeIndexer.terminateScanWorker,
  // --- neutral write sink + shared scan-state (index-writes.js) ---
  // Exposed so the IPC handlers that delete a folder's rows (remove-project, delete-project-sessions,
  // delete-worktree) can scope the delete exactly like the scanner does — a project folder key is shared
  // across backends, so an unscoped delete takes another backend's rows with it.
  claudeStoreScope: indexWrites.claudeStoreScope,
  getStoreProjectPaths: indexWrites.getStoreProjectPaths,
  notifyRendererProjectsChanged: indexWrites.notifyRendererProjectsChanged,
  // #590: when that push last went out. `app/index-sweep.js` asks, to tell a get-projects the app's own
  // push provoked from one somebody asked for.
  lastProjectsPushAt: indexWrites.lastProjectsPushAt,
  sendStatus: indexWrites.sendStatus,
  // --- projects view (projects-view.js) ---
  buildProjectsFromCache: projectsView.buildProjectsFromCache,
  buildProjectsAdmin: projectsView.buildProjectsAdmin,
  shouldAutoHide: projectsView.shouldAutoHide,
  contextFiguresOf: projectsView.contextFiguresOf,
  // --- worktrees on disk (worktree-dirs.js) ---
  refreshWorktreeDirs,
};
