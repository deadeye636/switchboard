const { app, BaseWindow, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, powerMonitor, safeStorage, screen, session, shell, WebContentsView } = require('electron');
const { Worker } = require('worker_threads');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const log = require('electron-log');
// A caught error's own text names the file it failed on, and these handlers answer the renderer (#457).
const { readableError, guardIpcHandlers } = require('./app/readable-error');
// The one write core every save goes through (#441) — a preview tab's Save is not a lesser save.
const { writeTextFile: writeTextAtomic } = require('./app/safe-write');

// FIRST, before a single handler is registered anywhere — in this file or in any `src/app/` module that
// takes `ipcMain` from here. A handler registered before this line keeps the old behaviour, and the
// failure is invisible: it only shows up the day that one throws. The reasoning is in the helper.
guardIpcHandlers(ipcMain, log);
// Same placement, same reason: every IPC call leaves the breadcrumb a main-loop stall names (src/perf.js).
require('./perf').noteIpcCalls(ipcMain);
// getFolderIndexMtimeMs moved to session-cache.js
const { shouldNoticeMissingRecord, missingRecordMessage } = require('./app/terminal/live-record-notice');
const { startMcpServer, shutdownMcpServer, shutdownAll: shutdownAllMcp, resolvePendingDiff, hasPendingDiffsForWindow, rejectPendingDiffsForWindow, rekeyMcpServer, cleanStaleLockFiles, setPathGuard: setMcpPathGuard } = require('./servers/mcp-bridge');
const { isSuccessfulUsage, cachedUsageIsFresh, touchProbeAttempt, withMainProcessUsageCache } = require('./backends/usage-cache');
// Multi-LLM backend seam (Phase 1): the spawn/env/id-map paths ask a backend instead of
// assuming Claude. `claude` is the default backend and behaves byte-identically through it.
const backends = require('./backends');
const resourceSources = require('./app/resource-sources');
const sessionBackends = require('./session/session-backends');
const profiles = require('./backends/profiles');
const backendCapabilities = require('./backends/capabilities');
// Every spawn path goes through resolveSpawnEnv() below. User-owned unresolved $VAR refs are dropped AND
// said (#169); backend-owned default auth refs may be dropped quietly because those CLIs can use login
// stores instead.
const { resolveEnvRefs, missingRefsMessage } = require('./backends/env-refs');
// The PATH/PATHEXT walk lives with the file store, which is where every backend's availability probe
// already asks for it (#240). Not backend-specific — it names no backend and knows no store.
const { findOnPath } = require('./backends/file-store');
// Tier-3 custom launchers (T-3.10): the entry shape + cascade live in one module shared with the
// renderer; main only re-validates what the renderer hands it before spawning.
const { normalizeLauncher } = require('./shared/custom-launchers');
// "Is this path a worktree, and of which project" — one separator-agnostic answer for the delete handler
// here, the sidebar's nesting and the unlisted-projects notice (#582).
const { parseWorktreePath, worktreeRepoOf, settingsOwnerPath } = require('./shared/worktree-path');
const mcpInject = require('./app/mcp-inject');
// Log levels (#121). Raising this from the settings avoids needing a dev build to
// diagnose a live session. Three tiers, matching electron-log's own ladder:
//   info  — default. Transitions and lifecycle: busy edges, subagent spawn/complete.
//   debug — diagnostics: per-decision detail, still readable.
//   silly — firehose: one line per OSC event (the CLI retitles on every spinner
//           frame, so this is ~10 lines/s per busy session). Short sessions only.
const LOG_LEVELS = ['info', 'debug', 'silly'];
const DEFAULT_LOG_LEVEL = app.isPackaged ? 'info' : 'debug';
function applyLogLevel(level) {
  const resolved = LOG_LEVELS.includes(level) ? level : DEFAULT_LOG_LEVEL;
  log.transports.file.level = resolved;
  log.transports.console.level = resolved;
  return resolved;
}
applyLogLevel(DEFAULT_LOG_LEVEL);

// Keep a stray async error in the main process from killing the whole app with
// Electron's fatal dialog (#139). The trigger seen in the wild is a PTY write
// completing with EAGAIN on a saturated Windows conpty pipe — it throws later, in
// libuv's write-completion callback (WriteWrap.onWriteComplete), so no try/catch
// at the .write() call can catch it. It shows up in grid mode, where many
// terminals stream at once and stress the pipes; the write path itself is the
// same in tabs mode, so this guard changes no tab behaviour. Transient IO errors
// are logged and swallowed; anything else is logged at error level so real bugs
// stay visible instead of silently vanishing.
const TRANSIENT_IO_CODES = new Set(['EAGAIN', 'EPIPE', 'ECONNRESET', 'ERR_STREAM_WRITE_AFTER_END']);
process.on('uncaughtException', (err) => {
  if (err && TRANSIENT_IO_CODES.has(err.code)) {
    log.warn(`[main] swallowed transient IO error: ${err.code} — ${err.message}`);
    return;
  }
  log.error('[main] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  log.error('[main] unhandledRejection:', reason);
});

// Raise Chromium's per-renderer WebGL context budget (default 16). Every open
// terminal holds a GL context for as long as it lives — since #81 removed the
// per-tab suspend/restore, the renderer's LRU cap (12) was the only thing keeping
// us under the default. Overflow is not fatal (Chromium kills the oldest context
// and xterm falls back to its DOM renderer), but the swap shifts cell metrics, so
// it must not happen during normal use. Chromium's own guidance is to stay under
// the limit rather than raise it — a driver that runs out of GPU memory tends to
// crash instead of reporting the error — so keep this modest and well above the
// LRU cap, not unbounded. Must run before app ready.
const MAX_ACTIVE_WEBGL_CONTEXTS = 32;
app.commandLine.appendSwitch('max-active-webgl-contexts', String(MAX_ACTIVE_WEBGL_CONTEXTS));

// Dev builds default to a separate SQLite DB so they don't race on
// session_cache with a running installed app. Honors an explicit
// SWITCHBOARD_DATA_DIR env var if set (test sandboxes, agent runs). This MUST
// happen before db.js is required — db.js resolves DATA_DIR at module load.
if (!app.isPackaged && !process.env.SWITCHBOARD_DATA_DIR) {
  process.env.SWITCHBOARD_DATA_DIR = path.join(os.homedir(), '.switchboard-dev');
}

// …and its own userData, for the same reason (#216). Separating only the DB left the two sharing
// %APPDATA%/switchboard, which meant Chromium fought itself over one cache directory (a steady stream of
// "Unable to move the cache: Access is denied" in the log you read while diagnosing) — and, less cosmetically,
// a dev insert wrote its secret-ref temp files into the INSTALLED app's directory, since getSecretRefDir()
// hangs off userData. Everything under userData moves with this: the caches, secret-refs, window state, and
// electron-log's main.log (see docs/logging paths — a dev build's log lives under the dev userData).
// Must run before anything reads the path.
if (!app.isPackaged && !process.env.SWITCHBOARD_USER_DATA) {
  app.setPath('userData', path.join(os.homedir(), '.switchboard-dev', 'userData'));
} else if (process.env.SWITCHBOARD_USER_DATA) {
  app.setPath('userData', process.env.SWITCHBOARD_USER_DATA);
}

// The dev run follows an edit under `src/` (#665): a renderer file reloads the windows, anything else
// restarts the app through its own quit, so the teardown below runs and the relaunched process finds the
// lock and the debug port free. HERE, this early, on purpose: an edit that breaks a require further down
// still leaves the watch running, and the save that fixes it restarts the app. Why it is not
// `electron-reloader` any more (an `app.exit` that skipped the teardown and hung with a terminal open, and
// a main-process set frozen at this line) is in the module's header.
try {
  require('./app/dev-reload').start({ app, BrowserWindow, ipcMain, srcDir: __dirname, log, working: () => sessionsAtWork() });
} catch { /* a dev convenience never holds up the boot */ }

// Clean env for child processes — strip Electron internals that cause nested
// Electron apps (or node-pty inside them) to malfunction. ELECTRON_NO_ATTACH_CONSOLE is the one
// exception, and it is set rather than stripped a few lines below (#478).
const cleanPtyEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    (!k.startsWith('ELECTRON_') || k === 'ELECTRON_NO_ATTACH_CONSOLE') &&
    !k.startsWith('GOOGLE_API_KEY') &&
    k !== 'NODE_OPTIONS' &&
    k !== 'ORIGINAL_XDG_CURRENT_DESKTOP' &&
    k !== 'WT_SESSION' &&
    // Strip any inherited AFK vars so Switchboard's per-session setting is
    // authoritative — "empty" must really mean the CLI's own setting, not a leaked
    // shell value (#51). And since the mere PRESENCE of the timeout variable enables
    // auto-continue (#559), an inherited one would switch it on for every session
    // with nothing on screen to say so.
    k !== 'CLAUDE_AFK_TIMEOUT_MS' &&
    k !== 'CLAUDE_AFK_COUNTDOWN_MS' &&
    // A RUNNING Claude Code session exports these into everything it spawns, and they must not reach a
    // session WE spawn (#243). Measured, one variable at a time:
    //   CLAUDE_CODE_CHILD_SESSION  — with it inherited, the CLI writes NO TRANSCRIPT AT ALL. No row, no
    //     lineage, no /clear re-key, no search — and no error anywhere. Deleting only this one made the
    //     transcript appear within 5 s in an otherwise identical run.
    //   CLAUDE_CODE_SSE_PORT       — the parent's IDE bridge. We set our own when the MCP server starts,
    //     but with `mcpEmulation: false` we set none, so an inherited one would point the spawned CLI at
    //     the bridge of the session that launched Switchboard.
    //   CLAUDE_CODE_SESSION_ID / CLAUDECODE — the parent's identity; anything keying on it (a hook, a
    //     status line) would address the wrong session.
    // Everything else in the family is legitimate user configuration (CLAUDE_CODE_MAX_OUTPUT_TOKENS,
    // CLAUDE_CODE_USE_BEDROCK, CLAUDE_CONFIG_DIR, …) and must pass through untouched.
    //
    // This bites whenever Switchboard is started FROM a Claude session — `npm start` typed in an agent's
    // terminal, which is how every agent verification runs. Launched from the Start menu there is nothing
    // to inherit, which is why it stayed invisible for so long.
    k !== 'CLAUDE_CODE_CHILD_SESSION' &&
    k !== 'CLAUDE_CODE_SSE_PORT' &&
    k !== 'CLAUDE_CODE_SESSION_ID' &&
    k !== 'CLAUDECODE' &&
    // …and the parent's ENTRYPOINT, which the CLI writes verbatim into every transcript line (#660). It is
    // how a pipe-driven session is marked (`src/backends/claude/transport-marker.js`), and the CLI hands it
    // on to its tool children: a Switchboard started from inside such a session would otherwise mark every
    // terminal session it launches as driven over the pipe. A spawn that wants it sets it itself.
    k !== 'CLAUDE_CODE_ENTRYPOINT'
  )
);

// Why ELECTRON_NO_ATTACH_CONSOLE is the one ELECTRON_ variable that survives the strip above (#478):
// it is the switch that stops a GUI app from writing into the terminal that started it, and the value a
// user sets for it is a deliberate choice about their own terminals. Switchboard does not set it here —
// a plain terminal is the user's own shell, where an Electron app running in the FOREGROUND is meant to
// print. Backend sessions, which render a TUI and show no console output of their own, get it from
// `backendCoreEnv` in `src/backends/index.js`, and that is where the whole mechanism is written down.

// Shell profiles → shell-profiles.js
const { discoverShellProfiles, getShellProfiles, invalidateShellProfiles, resolveShell, isWindows, isWslShell, shellArgs, ptyShellArgs, quoteArgvForShell, absoluteSystemShell } = require('./app/terminal/shell-profiles');
// A window of cmd in that directory. Both names are absolute: with a working directory set, a bare one would run the
// project's own cmd.exe if it holds one.
function openCmdWindow(cwd) {
  const cmd = absoluteSystemShell('cmd.exe');
  execFile(cmd, ['/c', 'start', cmd], { cwd }, () => {});
}
const { encodeProjectPath } = require('./session/encode-project-path');



const {
  getMeta, getAllMeta, getReportedWindow, setReportedWindow, toggleStar, setName, setArchived, getOpener, setOpener, copyOpener,
  setSpawnedBy, getSpawnedBy, rekeySpawnLinks,
  toggleProjectFavorite, getFavoritedProjects, getProjectDisplayNames,
  getProjectMeta, setProjectAutoHidden, resetProjectAutoHide, getAutoHiddenProjects,
  setProjectState, getProjectStates, getProjectTombstones, getPlanRefAttributions,
  getKnownWorktrees, recordKnownWorktree, forgetKnownWorktree,
  getAppWorktrees, recordAppWorktree, forgetAppWorktree,
  renameProjectRefs, deleteProjectRefs,
  toggleBookmark, removeBookmark, listBookmarks,
  createTask, listTasks, getTask, updateTask, removeTask, openTaskCountsBySession, openTaskCountsByProject,
  readLegacyHandoffs, deleteLegacyHandoff, dropLegacyHandoffTable,
  getSessionTags, setSessionTags, listAllTags, getAllSessionTags,
  getProjectTags, setProjectTags, listAllProjectTags, getAllProjectTags,
  listTagDefs, createTagDef, renameTagDef, setTagDefColor, setTagDefFlags, deleteTagDef,
  isCachePopulated, getAllCached, getSessionScopeRows, getCachedByFolder, getFolderLineage, getCachedByParent, getCachedByProjectPath, getBackendsByProjectPath, getCachedFolder, getCachedSession, upsertCachedSessions,
  deleteCachedSession, deleteCachedFolder, setSessionLineage, replaceSessionMetrics, replaceSessionChanges, deleteChangesStateForSession,
  getSessionChanges, addChangeEntry, setChangeStartSha, listChangeEntries, getChangesView, setChangesView,
  getFolderMeta, getAllFolderMeta, setFolderMeta,
  upsertSearchEntries, deleteSearchType, searchByType, searchSessionsIn, searchFtsRecreated, searchIndexRepair,
  hasSearchSessions, emptySearchSessions,
  applyTurnReports, getTurnSession, getTurn, hasTurn, findTurnAt, updateTurnTitle, deleteTurnSession, deleteTurnFolder, hasTurnSessions, setLeftOverListener,
  cachedWithoutTurns, cachedWithoutEntry, carryOver, getOldSearchSession, deleteUncachedTurns, markTurnsStale, forgetParserVersion,
  getSetting, setSetting, deleteSetting, listSettings,
  listSavedVariables, listAllSavedVariables, getSavedVariable, saveSavedVariable, deleteSavedVariable, touchSavedVariable,
  reorderSavedVariables,
  getStatsPayload, getStatsFacets, getStatsFirstDate, getStatsProjectPaths, getUsageWindowFigures,
  recordTimelineEvent, getTimelineEvents, getTimelineEventsSince, deleteTimelineForSession, rekeyTimeline,
  freeSpace, optimizeSearchIndex, needsFullVacuum, incrementalVacuum, fullVacuum, autoVacuumMode,
  closeDb,
  DB_PATH,
  recordMaintenanceTurn, getMaintenanceTurns, getIdleOverride, setIdleOverride,
} = require('./db/db');
const { nameAfterRename } = require('./db/session-name');

// Re-apply the saved log level now that settings are readable (#121).
try { applyLogLevel(getSetting('global')?.logLevel); } catch { /* first run: defaults stand */ }


// --- Search query worker ---
// Routes 'search' IPC off the main thread so that a slow FTS5 phrase query
// (e.g. a 60-char pasted URL) never blocks the Electron event loop.
// better-sqlite3 is synchronous; on the main thread a slow query stalls ALL
// IPC (terminal data, OSC, sidebar) → visible UI freeze. The worker opens a
// read-only WAL connection which coexists safely with the main thread's writer.
//
// A dedicated worker is used instead of the existing scan-projects worker because
// that worker is used for cold-start indexing and may be occupied with a long
// sequential scan when the user types a query.
//
// Protocol logic (correlation IDs, pending map, drain, backoff, circuit-breaker)
// lives in search-worker-client.js so it can be unit-tested without Electron.
const { createSearchWorkerClient } = require('./index/search-worker-client');

// The index's own check and repair (#959). `appQuitting` is a `let` further down, so it is asked, never captured.
const searchRepair = require('./app/search-repair').createSearchRepair({ repair: searchIndexRepair, getAppQuitting: () => appQuitting, log });
setImmediate(() => searchRepair.resume());   // after this file has run: `appQuitting` is declared below
// A write too large to do its index work itself, from wherever it was made (#951).
setLeftOverListener((work) => searchRepair.noteWaiting(work));

// Whether the sessions' index by turn is filled (#951). `appQuitting` is asked late, as above.
const searchFill = require('./app/search-fill').createSearchFill({
  getSetting, setSetting,
  hasOldSessionRows: hasSearchSessions,
  // The plans lose their index entries with it and get them back from the filler.
  retireOldRows: () => { emptySearchSessions(); searchRepair.noteWaiting({ toIndex: 1 }, searchIndexRepair[0]); },
  sessionsToCheck: cachedWithoutTurns,
  sessionsWithoutEntry: cachedWithoutEntry,
  oldEntry: getOldSearchSession,
  titleOf: (row) => require('./index/index-writes').buildSearchEntry(row).title,
  carryOver,
  getBackend: (id) => backends.get(id),
  isRemovedProject: (p) => require('./index/index-writes').isRemovedProject(p),
  markForReread: forgetParserVersion,
  rereadFolder: (folder, projectPath) => sessionCache.rereadFolder(folder, projectPath),
  markTurnsStale,
  deleteUncached: deleteUncachedTurns,
  indexWaiting: () => searchRepair.run({ merge: false }),
  rowsWaiting: () => searchIndexRepair[1].inspect().notIndexed,   // the second set is the turns'
  sessionsMissing: () => require('./index/index-writes').turnsMissing(),
  getAppQuitting: () => appQuitting,
  log,
});

const searchClient = createSearchWorkerClient({
  onFailure: (code) => searchRepair.noteFailure(code),
  workerFactory: (dbPath) => new Worker(
    path.join(__dirname, 'workers', 'search-query.js'),
    { workerData: { dbPath } }
  ),
  searchByType,
  searchSessionsIn,
  log,
  dbPath: DB_PATH,
});

searchClient.startWorker();

/**
 * Send a search query to the worker and return a Promise<results[]>, or null when the search failed (#959).
 * Falls back to the synchronous searchByType on the main thread if the
 * worker is not yet ready (first-launch race or circuit-breaker open).
 */
const searchViaWorker = searchClient.searchViaWorker;

// SWITCHBOARD_STORE_CLAUDE isolates the Claude session scan at an alternate projects dir (demo/sandbox
// — scripts/demo-start.js), so a dev/demo run never scans the real ~/.claude/projects. Flows to the
// claude descriptor via setRoots([PROJECTS_DIR]) below and to the index worker (msg.roots).
const PROJECTS_DIR = process.env.SWITCHBOARD_STORE_CLAUDE || path.join(os.homedir(), '.claude', 'projects');
// The Plans/Memory/Work-Files tabs (and their ~/.claude paths) moved to src/app/plans-memory.js (#227),
// where WHERE a backend keeps plans + instruction files is a declared descriptor capability, not a
// hardcoded Claude path in the core. The dead get-stats handler + its stats-cache.json path went too.
// MAX_BUFFER_SIZE imported from output-buffer.js (single source of truth)

// --- Path validation for IPC file operations ---
// Sensitive paths that should never be read/written via the file panel IPC.
// The file panel intentionally opens arbitrary files (OSC8 hyperlinks from
// terminal output), so we block known-sensitive locations rather than
// allowlisting. The primary XSS→file-access chain is mitigated by CSP +
// DOMPurify; this is defense-in-depth.
const SENSITIVE_PATH_PATTERNS = [
  /[/\\]\.ssh[/\\]/i,
  /[/\\]\.gnupg[/\\]/i,
  /[/\\]\.aws[/\\]credentials/i,
  /[/\\]\.env$/i,
  /[/\\]\.env\.local$/i,
  /[/\\]\.netrc$/i,
  /[/\\]\.docker[/\\]config\.json$/i,
  /[/\\]\.kube[/\\]config$/i,
  // Claude's own OAuth token — the app's most sensitive local asset.
  /[/\\]\.credentials\.json$/i,
  /[/\\]\.claude[/\\]\.credentials/i,
  // Private keys / package + shell secrets that can live outside ~/.ssh.
  /[/\\]id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /[/\\]\.npmrc$/i,
  /[/\\]\.pypirc$/i,
  /[/\\]\.(?:bash|zsh)_history$/i,
];

function isSensitivePath(filePath) {
  const resolved = path.resolve(filePath);
  return SENSITIVE_PATH_PATTERNS.some(pattern => pattern.test(resolved));
}

// A network path no known project is on (#780): touching it is an SMB connection to whoever named it.
// Asked of the path as handed in AND as resolved, before anything stats it.
// A removed project's share stops counting. Also handed to the MCP bridge, whose paths come from the model.
const { isForeignNetworkPath, FOREIGN_NETWORK_REASON, FOREIGN_NETWORK_SAVE_REASON } = require('./app/network-path');
function knownProjectPaths() {
  const projects = [];
  try {
    for (const [projectPath, row] of getProjectStates()) if (!(row && row.removedAt)) projects.push(projectPath);
  } catch { /* no register yet: refuse every share */ }
  return projects;
}
function isForeignNetworkFile(filePath, resolved = path.resolve(String(filePath || ''))) {
  const projects = knownProjectPaths();
  return isForeignNetworkPath(filePath, projects) || isForeignNetworkPath(resolved, projects);
}
setMcpPathGuard((p) => isForeignNetworkFile(p));
// The reader behind the documentation tools (#973, spec 59); it asks the same network question.
const docsReader = require('./app/docs-reader');
// `skills` is required further down; the question is only asked once the app runs.
docsReader.init({ isForeignNetworkPath: (p) => isForeignNetworkFile(p), projectAllowed: (p) => skills.projectAllowed(p), docsSettings: (p) => settings.docsSettings(p), log });
docsReader.registerIpc(ipcMain);

// (getIndexedProjectRoots + isAllowedMemoryPath moved to src/app/plans-memory.js with the memory
// handlers — #227. The allowlist is now sourced from the register + each backend's declared home dirs.)

// Active PTY sessions
const activeSessions = new Map();
// What a RUNNING session was started with (#957): the settings may have changed since. Null when it is not running here.
function launchedOptionsOf(sessionId) {
  const s = activeSessions.get(sessionId);
  return s && !s.exited ? s._launchOptions || null : null;
}
let mainWindow = null;

// Subagent live-tail watchers (watchId → { filePath, parentSessionId, agentId })
const subagentWatchers = new Map();
let subagentWatcherSeq = 0;

// --- Windows: main + settings window, the menu, the close guard, UI zoom (#34) -> app/windows.js ---
// getSetting/setSetting go in through ctx because windows.js must not top-level-require db.js — that
// would resolve DATA_DIR before main.js has set it (see the SWITCHBOARD_DATA_DIR block at the top of this file).
const windows = require('./app/windows');
windows.init({
  getMainWindow: () => mainWindow,
  setMainWindow: (win) => { mainWindow = win; },
  getAppQuitting: () => appQuitting,
  getSetting,
  setSetting,
  log, // so a teardown that fails on the close path can say so, instead of looking like one that ran
  endBrowsers: () => browserService.endAll(), // #952: their hidden window would keep `window-all-closed` from firing

  activeSessions,
  subagentWatchers,
  stopSubagentSweep: () => sessionTransitions.stopSubagentSweep(),
});
windows.registerIpc(ipcMain);
const { createWindow, buildMenu, broadcastSettingsChanged } = windows;


// --- Detached session windows (#2) -> app/detach.js ---
// Owns `detachedWindows` and the routing decision for `terminal-data`. spawn.js asks it through ctx
// (`windowForSession`), windows.js takes its windows down with the main one.
const detach = require('./app/detach');
detach.init({
  getMainWindow: () => mainWindow,
  getAppQuitting: () => appQuitting,
  activeSessions,
  log,
  BrowserWindow,
  screen, // which display a detach opens on (#362)
  getSetting, // where its windows were, so they come back there (#371)
  setSetting,
  // Is the agent working right now, for the backends that derive it from their store rather than from
  // the PTY (#395)? Read at CALL time — liveBusy is declared far below, and this module is wired long
  // before it exists.
  isSessionBusy: (sessionId) => liveBusy.get(sessionId) === true,
  // A window dying takes any review it was showing with it, and the CLI is still waiting on the
  // answer (#393). Nothing else can answer for it, so the window's own teardown does.
  rejectPendingDiffsForWindow: (win) => rejectPendingDiffsForWindow(win, log),
  // …and asked BEFORE taking a window down on the app's own initiative, so a review is never destroyed
  // mid-decision rather than merely answered for afterwards.
  hasPendingDiffsForWindow: (win) => hasPendingDiffsForWindow(win),
});
detach.registerIpc(ipcMain);

// --- What happened to a session, kept where it survives a window (#396) -> app/timeline.js ---
// The record used to be built in each renderer and died with it. Main sees every one of these facts
// before any window does, so it writes them once and a session keeps ONE history however its windows
// come and go.
const timeline = require('./app/timeline');
timeline.init({
  recordTimelineEvent,
  getTimelineEvents,
  // Across every session, for the one overview that answers a whole absence (#402).
  getTimelineEventsSince,
  rekeyTimeline,
  getMainWindow: () => mainWindow,
  // Every window keeps its own read-through copy of the histories it draws, so every window hears about
  // a new event — which window draws which session changes while the app runs.
  getDetachedWindows: () => [...detach.detachedWindows.values()],
  // Was this session working, as far as the REST of main is concerned (#549)?
  //
  // The record keeps a busy latch of its own so it can write `response-ready` on an edge rather than per
  // report. That latch was also its only view of whether a turn had started, and a start it missed
  // swallowed the end that followed — while the renderer, whose own latch had seen the start, turned the
  // row blue. These are the two facts that row is drawn from, so consulting them is what stops the record
  // and the row from holding separate opinions. Asked only when the latch has none.
  //
  // Read at CALL time — liveBusy is declared far below, exactly as detach's isSessionBusy above.
  wasWorking: (sessionId) => {
    const session = activeSessions.get(sessionId);
    if (session && session._cliBusy) return true;
    return liveBusy.get(sessionId) === true;
  },
  log,
});
timeline.registerIpc(ipcMain);

// The seam all three status producers already share. Recording sits in FRONT of the window routing on
// purpose: `detach.sendTimelineSignal` answers "which window needs to hear this" and deliberately sends
// nothing when the session lives in the main window — so recording behind it would record every session
// except the ordinary ones.
const recordAndRouteTimelineSignal = (sessionId, signal) => {
  timeline.recordSignal(sessionId, signal);
  return detach.sendTimelineSignal(sessionId, signal);
};

// --- Is the user at the machine (#386) -> app/presence.js ---
// One global fact, so it cannot live in a renderer: each window knows only about itself. Every window
// reports focus and input here, and this is what tells them all when an ABSENCE ended. Since #673 the OS
// idle time is a source too, polled from the boot — input in another application is presence as well.
const presence = require('./app/presence');
presence.init({
  getMainWindow: () => mainWindow,
  getDetachedWindows: () => [...detach.detachedWindows.values()],
  getSetting,
  // Read lazily: `powerMonitor` answers only once the app is ready, and the poll starts after that.
  getSystemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
  // A resume says the time asleep was real (#673); presence subscribes while its poll runs.
  onSystemResume: (fn) => powerMonitor.on('resume', fn),
  offSystemResume: (fn) => powerMonitor.removeListener('resume', fn),
  // The status bar's Off ends when the user is back (#989). Required further down, read only when an absence ends.
  onReturned: (absence) => idleMaintenance.userReturned(absence),
  log,
});
presence.registerIpc(ipcMain);

// --- A window's own thread held for long (#707) -> app/renderer-stalls.js ---
// [loop-lag] sees main only; a renderer busy drawing freezes its window with main on time.
const rendererStalls = require('./app/renderer-stalls');
rendererStalls.init({ getMainWindow: () => mainWindow, log });
rendererStalls.registerIpc(ipcMain);

// --- Is something OUTSIDE Switchboard running this session? (#172) -> app/live-owners.js ---
// A background agent or a terminal elsewhere holds a session, and the CLI refuses to open it twice. Only
// the CLI knows, so this asks the backends that can answer, on a slow interval and only while a window is
// visible. The spawn guard reads the backend's cache; this is what keeps that cache warm and what marks
// the row in the sidebar.
const liveOwners = require('./app/live-owners');
liveOwners.init({
  backends,
  activeSessions,
  getMainWindow: () => mainWindow,
  getDetachedWindows: () => [...detach.detachedWindows.values()],
  getAppQuitting: () => appQuitting,
  log,
});
liveOwners.registerIpc(ipcMain);

// --- Which live sessions their backend has no record of (#151, #460) -> app/store-record-notice.js ---
// The fact that a tab can show no working/idle state, held for as long as it is true instead of sent as
// a message that fades. watch/adopt.js decides it; this publishes it to every window and answers the one
// a reload asks.
const storeRecordNotice = require('./app/store-record-notice');
storeRecordNotice.init({
  getMainWindow: () => mainWindow,
  getDetachedWindows: () => [...detach.detachedWindows.values()],
});
storeRecordNotice.registerIpc(ipcMain);

// --- What main knows about a running session (#461) -> app/live-sessions.js ---
// `get-active-sessions` answers with ids alone, and the renderer names a session out of the index — which
// has never seen one whose backend did not record it. This is the same set with enough on it to draw.
const liveSessions = require('./app/live-sessions');
liveSessions.init({ activeSessions, sessionBackends, backends });
liveSessions.registerIpc(ipcMain);

// --- Native notifications, dock/taskbar badge, and tray (Spec 01) -> app/notifications.js ---
const notifications = require('./app/notifications');
notifications.init({ getMainWindow: () => mainWindow, log });
notifications.registerIpc(ipcMain);
const focusMainWindow = notifications.focusMainWindow;

// --- Session cache helpers ---

const { deriveProjectPath } = require('./session/derive-project-path');

// Session cache → session-cache.js
const sessionCache = require('./index/session-cache');
sessionCache.init({
  PROJECTS_DIR,
  activeSessions,
  getMainWindow: () => mainWindow,
  log,
  // The window a running pipe-driven session's runtime reported for its model right now (#865); the badge reads it
  // before the stored row. Lazy: agentRpc is required further down.
  liveWindowOf: (sessionId) => agentRpc.liveWindowOf(sessionId),
  launchedOptionsOf,
  // Worktrees outside the layout, recognised before a payload is built (#757). The module is the one
  // `projects.init` below wires to the database; until then it answers nothing.
  refreshKnownWorktrees: (paths, states) => require('./projects/known-worktree').refresh(paths, states),
  // Who else is showing the Projects view (#382). Through ctx rather than a require, for the same
  // reason everything else here is: session-cache is loaded in `node --test`, and detach.js needs
  // Electron's BrowserWindow before it can answer.
  notifyViewWindows: (kind, channel, ...args) => detach.notifyViewWindows(kind, channel, ...args),
  // A scan wrote `changes` for these sessions (#870): an open Changes group asks again. Late-bound, the module is wired below.
  onSessionChangesWritten: (ids) => sessionChanges.noteScanWrite(ids),
  onScanApplied: (failed) => searchFill.noteScanApplied(failed),
  onFolderWaiting: () => indexSweep.queueLater(),
  // #951: a report that did not fit, and one that could not be made. The client is wired further down, so it is asked late.
  onTurnsMissed: (rows) => indexWorker.readInFull(rows),
  onTurnsUnread: (sessionId) => searchFill.noteUnread(sessionId),
  // NOTE: this db object is an explicit allow-list — a function session-cache.js reads via ctx.db.*
  // but that is missing here is `undefined` at runtime (see test/main-ctx-db-wiring.test.js).
  db: {
    deleteCachedFolder, getCachedByFolder, upsertCachedSessions, deleteCachedSession, replaceSessionMetrics, replaceSessionChanges, forgetParserVersion,
    applyTurnReports, markTurnsStale, getTurnSession, getCachedSession, deleteSearchSession: deleteTurnSession,
    setFolderMeta, getFolderMeta, getAllFolderMeta, getAllMeta, getAllCached, getSetting, getMeta, setName,
    getFavoritedProjects, getProjectDisplayNames, getAutoHiddenProjects,
    // The register (#167): what the sidebar is built FROM, and the one predicate the scan needs — is
    // this project removed, and therefore not to be indexed back in. That predicate resolves the row the
    // way a WRITE to the register does since #579, so it reads the tombstones and the register too.
    getProjectMeta, getProjectStates, getProjectTombstones,
  },
});
const { readSessionFile, readFolderFromFilesystem, refreshFolder,
        buildProjectsFromCache, buildProjectsAdmin, shouldAutoHide, notifyRendererProjectsChanged, sendStatus,
        populateCacheViaWorker, scanInFlight } = sessionCache;

// #199 — the off-thread index worker is the ONE runtime path. The SWITCHBOARD_INDEX_WORKER flag and the
// inline parse orchestration it used to gate were removed once the worker was validated in a live install
// (commit 6605aef is the pre-worker fallback in git history). The worker is spawned once and every
// reconcile / file / rebuild request is posted to it instead of parsing on the UI thread; the reply is
// applied on main through the one neutral sink. One parser (the worker), one writer (main).
const indexWorker = require('./index/index-worker-client');
indexWorker.init({
  PROJECTS_DIR,
  log,
  db: { getAllCached, getAllFolderMeta, setFolderMeta },
  isAppQuitting: () => appQuitting,
  // The post-sweep upkeep main owns — the same three steps that used to run after the inline sweep.
  // syncRegistry + applyAutoHide run every sweep (cheap, idempotent); the projects-changed push is gated on
  // `changed` so a sweep that moved nothing does not notify (#208 — the Axis-B watcher fires this on every
  // store change; a busy Codex/Hermes append that the gate skips must not push at the 600 ms watcher cadence).
  afterReconcile: (changed = true) => {
    try { projects.syncRegistry(); } catch (err) { log.warn('[registry] sync failed:', err?.message || err); }
    try { projects.applyAutoHide(); } catch (err) { log.warn('[auto-hide] failed:', err?.message || err); }
    // The worktrees the listed projects have on disk (#594) — the third row source, so a worktree with
    // no sessions still has a row and somewhere to start one. It rides the sweep rather than a
    // `get-projects` and carries a 30 s floor of its own, so how often this runs decides nothing.
    //
    // Its own `changed` joins the push condition, and that is not belt-and-braces: this sweep notifies
    // only when the INDEX moved, and a new checkout moves no index at all. Without it a fresh worktree
    // sat in the payload, correct and unrendered, until something unrelated happened to change a row.
    let worktreeDirsMoved = false;
    try {
      worktreeDirsMoved = !!sessionCache.refreshWorktreeDirs().changed;
    } catch (err) { log.warn('[worktree-dirs] refresh failed:', err?.message || err); }
    if (changed || worktreeDirsMoved) notifyRendererProjectsChanged();
  },
  fullReconcilePosted: () => searchFill.fullReconcilePosted(),
  onReconcileLost: () => indexSweep.queueLater(),
  // A per-file apply (watcher hot path) pushes projects-changed so the sidebar learns of a new/updated
  // session; it rides each file reply (coalesced in the client).
  onFileApplied: () => notifyRendererProjectsChanged(),
});

// Renderer-reachable status for verifying the off-thread path is live (#199). DevTools console:
//   await window.api.indexWorkerStatus()   ->  { alive: true, pending: <n> }
// `alive` is whether the worker thread is currently spawned; `pending` the in-flight request count.
ipcMain.handle('index-worker-status', () => indexWorker.status());

// A bumped Claude parser re-reads the sessions it changed on the WORKER thread, and the cold scan does it:
// `coldScanGate` (src/backends/claude/store-indexer.js) leaves a folder out of the skip list when any of
// its rows is below the current parser version, per folder, and an interrupted run resumes where it stopped
// (#880). There is no global "parser read" mark any more — the old `claudeParserVersion` setting chained a
// second full pass behind the gated one and was written even after a failed or cancelled scan.


// --- Project management (#170) ---
//
// Lives in projects.js: it holds no Electron reference of its own, so a plain `node --test` process can
// require it. main.js keeps the wiring and the state it owns (the store root, the live sessions, the
// window) and hands them over. Everything projects.js reads is on this list — a function that is missing
// here is `undefined` at runtime, not inherited (test/projects-wiring.test.js checks it against the real
// module).
const projects = require('./projects/projects');

// (visibleProjectPaths + the Plans/Memory/Work-Files handlers moved to src/app/plans-memory.js — #227.)

// Where a file dialog opens: since Electron 43 the OS no longer remembers it (#843).
const dialogDirs = require('./app/dialog-dirs');
dialogDirs.init({ getSetting, setSetting, log });

projects.init({
  PROJECTS_DIR,
  activeSessions,
  log,
  showOpenDialog: async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Project Folder',
      defaultPath: dialogDirs.lastDialogDir('projectFolder'),
    });
    // The folder the user picked, so the next pick starts beside it rather than in Downloads.
    if (!result.canceled && result.filePaths && result.filePaths[0]) {
      const picked = result.filePaths[0];
      dialogDirs.rememberDialogDir('projectFolder', path.dirname(picked), true);
    }
    return result;
  },
  // The backend registry — trust and remap are BACKEND business now (#171): each declares whether it has
  // a project-trust gate and how to move its own transcripts. No backend id is named in projects.js.
  backends,
  projectMoved: (from, to) => sshHosts.projectMoved(from, to),
  db: {
    getSetting, setSetting, deleteSetting,
    deleteCachedFolder,
    // Row-by-row, for the hard delete: a store folder can hold sessions of more than one project (#157),
    // so the folder is the wrong unit to clear the cache by.
    // Note each explicitly-deleted id into the worker's delete-epoch guard first, so an in-flight reconcile
    // reply can't reverse-resurrect a session removeProject/deleteProjectSessions just deleted.
    deleteCachedSession: (id) => { try { indexWorker.noteDeleted(id); } catch {} return deleteCachedSession(id); },
    deleteSearchSession: deleteTurnSession,
    // A DELIBERATE session delete drops the user's change-tracking rows too (#870); the source-gone delete does not.
    deleteChangesStateForSession,
    getProjectMeta, setProjectAutoHidden, resetProjectAutoHide, getAutoHiddenProjects,
    renameProjectRefs, deleteProjectRefs, setFolderMeta, toggleProjectFavorite,
    getCachedByProjectPath, getBackendsByProjectPath,
    // The register (#167): the project list is a stored list, not a derivation.
    setProjectState, getProjectStates, getProjectTombstones,
    // Worktrees outside the layout, recognised by their `.git` file and remembered (#757).
    getKnownWorktrees, recordKnownWorktree, forgetKnownWorktree,
    // Discovery reads the cached rows directly (one pass, no store readdir), and a project can own more
    // than one store folder — re-registering it has to index every one of them.
    getAllCached, getAllFolderMeta,
  },
  cache: {
    refreshFolder, buildProjectsFromCache, buildProjectsAdmin, shouldAutoHide,
    claudeStoreScope: sessionCache.claudeStoreScope, notifyRendererProjectsChanged,
    // What the scan saw in the stores — including projects it deliberately did not index, which is
    // exactly what the tombstone sweep may not be blind to.
    getStoreProjectPaths: sessionCache.getStoreProjectPaths,
  },
});
projects.registerIpc(ipcMain);

// The Plans tab and the plan convention (#227, #450) — behind the descriptor's plansDir so the core hardcodes no
// ~/.claude path. The Agent Files handlers that once lived here are gone (#823 T12).
const plansMemory = require('./app/plans-memory');
plansMemory.init({
  backends,
  activeSessions,
  log,
  db: { getProjectStates, getProjectDisplayNames, getAllFolderMeta, deleteSearchType, upsertSearchEntries,
    getPlanRefAttributions },
  // Who to tell when a plans directory changes (#452). Every window, not just main: a plans list is drawn
  // wherever the user put it.
  getMainWindow: () => mainWindow,
  getDetachedWindows: () => [...detach.detachedWindows.values()],
  // The settings cascade (#454). Lazy, because the settings module is required further down this file
  // than this wiring runs — and a plans list built at startup would otherwise see no settings at all.
  effectiveSettings: (projectPath) => require('./app/settings').effectiveSettings(projectPath),
});
plansMemory.registerIpc(ipcMain);

// The skills a running session can be handed (#462) — the backend's own, plus the app's. Its own module
// rather than a handler here, and it reads the descriptor for both the listing and the invocation, so
// no path and no slash command for any CLI is written in the core.
const skills = require('./app/skills');
skills.init({
  backends,
  log,
  // The data directory, from the one module that resolves it (db.js, at module load — see :86-89).
  dataDir: require('./db/connection').DATA_DIR,
  // Lazy for the same reason the plans wiring is: the settings module is required further down this file.
  effectiveSettings: (projectPath) => require('./app/settings').effectiveSettings(projectPath),
  // #803 T5: the skill editor speaks only for a registered project (it decides where `skillsDir` resolves).
  projectStates: () => getProjectStates(),
});
skills.registerIpc(ipcMain);

// The plugins and apps the Plugins manager lists (#803) — asked of each descriptor, one per CLI.
const pluginsInventory = require('./app/plugins-inventory');
pluginsInventory.init({ backends, log });
pluginsInventory.registerIpc(ipcMain);

// The agents, commands and rules the Plugins manager lists (#823, spec 44) — the same seam, one row per file.
const resourceInventory = require('./app/resource-inventory');
resourceInventory.init({ backends, log });
resourceInventory.registerIpc(ipcMain);

// The instruction files, memory and settings files of one scope (#823 T5, spec 44).
const instructionFiles = require('./app/instruction-files');
instructionFiles.init({ backends, log, db: { getProjectStates, getAllFolderMeta } });
instructionFiles.registerIpc(ipcMain);

// What a project's agent setup costs and where it is broken, measured without a model (#964, spec 57).
const projectCheck = require('./app/project-check');
projectCheck.init({
  backends, log,
  configuredModel: (descriptor, projectPath) => {
    const options = (require('./app/settings').effectiveSettings(projectPath).launchDefaults || {})[descriptor.id];
    return (options && options.model) || null;
  },
  sessionsOf: getCachedByProjectPath,
  figuresOf: (sessionId) => sessionCache.contextFiguresOf(getCachedSession(sessionId), { reportedWindowOf: getReportedWindow }),
});
projectCheck.registerIpc(ipcMain);

// And the session that judges it: its findings, and applying the ones the user accepts (#964).
const checkRun = require('./app/check-run');
require('./app/check-changes').init({ dataDir: require('./db/connection').DATA_DIR, log });
checkRun.init({
  measure: (projectPath) => projectCheck.measureProject({ projectPath }),
  targets: () => require('./backends/review-targets').checkTargets(backends.list(), backends.launchableIds()),
  targetsOff: () => require('./backends/review-targets').checkTargetsOff(backends.list(), backends.launchableIds()),
  getSetting, setSetting, log,
  agentRpc: { setMode: (...args) => agentRpc.setMode(...args), sendTurn: (...args) => agentRpc.sendTurn(...args), observe: (...args) => agentRpc.observe(...args),
    activityOf: (...args) => agentRpc.activityOf(...args), abortTurn: (...args) => agentRpc.abortTurn(...args),
    answerAsk: (...args) => agentRpc.answerAsk(...args), dropHeld: (id, heldId) => agentRpc.heldAction(id, 'withdraw', heldId) },
  isRunning: (sessionId) => { const s = activeSessions.get(sessionId); return !!s && !s.exited; },
  notifyChanged: (projectPath) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('project-check-changed', projectPath); },
});
checkRun.registerIpc(ipcMain);

/** Is a session of this app at work: a turn or an agent beside it, an open question, or a project check that is not through (#975)? */
function sessionsAtWork() {
  if (checkRun.isUnderWay()) return true;
  for (const [id, session] of activeSessions) {
    if (session.exited) continue;
    if (session._cliBusy || session._progressRuns || liveBusy.get(id) === true || agentRpc.atWork(id)) return true;
  }
  return false;
}

// --- IPC: delete-worktree ---
// The layout the path has to match is `shared/worktree-path.js` (#582) — the same one the sidebar nests
// by, so a worktree can no longer be deletable as one without being displayed as one.

ipcMain.handle('delete-worktree', (_event, worktreePath) => {
  return new Promise((resolve) => {
    // Normalize a trailing separator — either separator, because the path is the cwd out of a transcript.
    const normalizedPath = String(worktreePath || '').replace(/[\\/]$/, '');

    // Validate path matches a known worktree layout
    if (!parseWorktreePath(normalizedPath)) {
      return resolve({ ok: false, error: 'Path does not match a recognized worktree layout' });
    }
    // The TOP-MOST project, not the immediate parent (#586). Every worktree of a repository is
    // registered in that repository's own `.git`, whichever checkout `git worktree add` was run from —
    // so the project answers for all of them, while the immediate parent answers only while it is still
    // there. For a worktree created inside a worktree, deleting the middle one first left the inner one
    // undeletable: `git -C <gone directory>` fails before it reaches the removal.
    // A worktree recognised by its `.git` file (#757) names its repository itself, which need not be the
    // project it is listed under; `worktreeRepoOf` answers that, and the project for a layout path.
    const parentRepo = worktreeRepoOf(normalizedPath);

    // Helper: run git worktree remove, optionally double-force
    function runRemove(doubleForce, callback) {
      const args = ['-C', parentRepo, 'worktree', 'remove', '-f'];
      if (doubleForce) args.push('-f');
      args.push('--', normalizedPath);
      execFile('git', args, (err, _stdout, stderr) => callback(err, stderr));
    }

    // What a failed removal may say to the user (#624). git names the directories it worked on — "fatal:
    // validation failed, cannot remove working tree: …" — and the renderer puts this answer straight into a
    // dialog, so the raw text goes to the log and the user gets a sentence. The same rule as the dirty check
    // in `src/app/vcs.js` above it, and `.claude/rules/main-process.md` has the why.
    const removalFailed = (err, stderr) => {
      log.warn('[worktree] delete failed: ' + String(stderr || (err && err.message) || err).trim());
      return { ok: false, error: 'git could not delete this worktree — see the log for what it said.' };
    };

    runRemove(false, (err, stderr) => {
      if (err && /locked/i.test(stderr || err.message || '')) {
        // Retry with double force for locked worktrees
        runRemove(true, (err2, stderr2) => {
          if (err2) return resolve(removalFailed(err2, stderr2));
          afterRemove();
        });
      } else if (err) {
        return resolve(removalFailed(err, stderr));
      } else {
        afterRemove();
      }
    });

    function afterRemove() {
      // Clean up the DB cache for the deleted worktree — CLAUDE's rows only.
      //
      // Deleting the worktree removed Claude's transcripts (they live under the worktree path). It did
      // NOT remove Codex's rollouts, Hermes' DB rows or Pi's transcripts: those live in each backend's
      // own store, keyed on the cwd. Wiping them here would delete rows whose data is still on disk —
      // they would simply come back on the next scan, or stay invisible until then. The scoped folder
      // cleanup below had this right; this per-row loop did not.
      let removed = 0;
      try {
        // The scope is expressed as "everything EXCEPT these backends" (Claude + its Axis-A profiles
        // share one store), so a row survives when its backend is in that exception list.
        const foreign = new Set(sessionCache.claudeStoreScope().except || []);
        for (const row of getAllCached()) {
          if (row.projectPath !== normalizedPath) continue;
          if (foreign.has(row.backendId || 'claude')) continue;
          // Stamp the delete-epoch so an in-flight worker reply can't reverse-resurrect this id.
          indexWorker.noteDeleted(row.sessionId);
          deleteTurnSession(row.sessionId);   // first: the row is what the folder cleanup below still finds
          deleteCachedSession(row.sessionId);
          deleteChangesStateForSession(row.sessionId); // a deliberate delete: the user's change-tracking rows go too (#870)
          removed++;
        }
      } catch (dbErr) {
        log.warn('[delete-worktree] DB cleanup error:', dbErr.message);
      }

      // The worktree is gone from disk, so take it off the list — but leave NO tombstone (#167). A
      // tombstone exists to stop old sessions from re-registering a project the user removed; this
      // directory is simply not there any more, and if it ever comes back it should come back.
      try {
        // Through the register's own resolver (#566): the path came from the renderer, not from the
        // register, so writing it raw would file the un-registration under a second spelling and leave
        // the listed row untouched.
        setProjectState(projects.registeredPathFor(normalizedPath), { registered: 0, hidden: 0, autoHidden: 0, removedAt: null });
      } catch {}

      // Also clean up folder meta. Scoped to Claude's store — the worktree removal above only took
      // Claude's data with it; another backend's rows for that path must not be collateral.
      try {
        const folder = encodeProjectPath(normalizedPath);
        const claudeScope = sessionCache.claudeStoreScope();
        // The search first: whose session it is, is read from the cache rows.
        deleteTurnFolder(folder, claudeScope);
        deleteCachedFolder(folder, claudeScope);
      } catch {}

      log.info(`[delete-worktree] removed=${normalizedPath} sessions=${removed}`);
      notifyRendererProjectsChanged();
      resolve({ ok: true, removed });
    }
  });
});

// --- VCS status poller + the moved worktree-status handler (#277) ---
// The chip poller lives in src/app/vcs.js (neutral core over src/vcs/*). The old worktree-status
// handler moved there too (F5), gaining `--no-optional-locks` (H1). It asks the same question the
// delete handler above asks, so it rides in on ctx as the shared parser rather than as a second
// pattern — #582 left it holding an injected regex that had been forward-slash only, and its match
// therefore never ran on Windows either.
const vcsPoll = require('./app/vcs');
vcsPoll.init({
  getMainWindow: () => mainWindow,
  getDetachedWindows: () => [...detach.detachedWindows.values()],   // a detached sidebar follows the poller (#858)
  getSetting,
  log,
  parseWorktreePath,
  BrowserWindow,
  shell,
});
vcsPoll.registerIpc(ipcMain);

// --- The worktrees the app creates for a writing task (#805, spec 41) ---
// No IPC of its own: the task runner (#804) is its caller. Under the data folder, outside every project (E5).
const taskWorktrees = require('./app/task-worktree');
taskWorktrees.init({
  vcs: require('./vcs'),
  dataDir: require('./db/connection').DATA_DIR,
  db: { getAppWorktrees, recordAppWorktree, forgetAppWorktree },
  log,
  getAppQuitting: () => appQuitting,
  // A removed checkout takes back the trust a task's start granted it (spec 41 O16), from every CLI that holds an answer.
  trustAskers: () => backends.oneAskerPerCli(backends.list()),
  // A new checkout resolves to its project for settings at once, not after the next sweep (T3). `forget` first: a
  // task id reused for another repository in the same run would otherwise keep the first repository's fact.
  noteWorktree: (p) => {
    const knownWorktree = require('./projects/known-worktree');
    knownWorktree.forget(p);
    return knownWorktree.refresh([p], getProjectStates());
  },
});

// --- IPC: get-projects ---
ipcMain.handle('open-external', (_event, url) => {
  log.info('[open-external IPC]', url);
  if (/^https?:\/\//i.test(url)) return shell.openExternal(url);
});

// --- IPC: open a local file in the OS default app (terminal right-click menu) ---
ipcMain.handle('open-path', (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return;
  const resolved = path.resolve(filePath);
  // Mirror the read/save-file-for-panel guard: never hand a sensitive path
  // (~/.ssh, credentials, etc.) to the OS default opener.
  if (isSensitivePath(resolved)) return;
  // Nor a share no project is on (#780): an OSC 8 link's target is not the text the user clicked.
  if (isForeignNetworkFile(filePath, resolved)) return FOREIGN_NETWORK_REASON;
  return shell.openPath(resolved);
});

// --- IPC: open a local file in the user's configured external editor (#69) ---
// execFile (no shell string interpolation — security convention). Falls back to
// the OS default app when no editor is configured, or if the launch fails.
ipcMain.handle('open-in-editor', (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, error: 'no path' };
  const resolved = path.resolve(filePath);
  if (isForeignNetworkFile(filePath, resolved)) return { ok: false, error: FOREIGN_NETWORK_REASON };
  if (isSensitivePath(resolved)) return { ok: false, error: 'access to sensitive path denied' };
  const cmd = (((getSetting('global') || {}).externalEditorCommand) || '').trim();
  if (!cmd) { shell.openPath(resolved); return { ok: true, fallback: true }; }
  try {
    execFile(cmd, [resolved], { windowsHide: true }, (err) => {
      if (err) { log.warn('[open-in-editor] launch failed, using OS default:', err.message); shell.openPath(resolved); }
    });
    return { ok: true };
  } catch (err) {
    shell.openPath(resolved);
    return { ok: true, fallback: true, error: readableError(err, 'Your editor could not be started, so the system default was used.', log) };
  }
});

// --- IPC: open the OS terminal in a directory (launch-and-forget, no monitoring) ---
ipcMain.handle('open-external-terminal', (_event, cwdPath) => {
  if (typeof cwdPath !== 'string' || !cwdPath) return { ok: false, error: 'no path' };
  const cwd = path.resolve(cwdPath);
  if (!fs.existsSync(cwd)) return { ok: false, error: 'path not found' };
  try {
    if (process.platform === 'win32') {
      // T-3.7: the External Terminal belongs to the TERMINAL bucket, so it follows
      // `terminalShellProfile` (inherit -> the CLI shell). Only when that resolves to 'auto' (no
      // explicit choice) do we keep the historical behaviour of preferring Windows Terminal.
      // Launching the chosen shell INSIDE wt keeps the nice tabbed window; if wt is missing we fall
      // back to starting the shell directly, and finally to a plain cmd window.
      let chosenShell = null;
      try {
        const id = resolveTerminalShellProfileId(cwdPath);
        if (id && id !== 'auto') chosenShell = resolveShell(id);
      } catch { /* fall through to the default behaviour */ }

      if (chosenShell && chosenShell.path) {
        const shellArgv = [absoluteSystemShell(chosenShell.path), ...(chosenShell.args || [])];
        execFile('wt.exe', ['-d', cwd, ...shellArgv], (err) => {
          if (err) {
            execFile(absoluteSystemShell(chosenShell.path), [...(chosenShell.args || [])], { cwd }, (e2) => {
              if (e2) openCmdWindow(cwd);
            });
          }
        });
      } else {
        // Prefer Windows Terminal; fall back to a cmd window in the directory. The cwd
        // is passed via execFile's option (no shell quoting of spaces).
        execFile('wt.exe', ['-d', cwd], (err) => {
          if (err) openCmdWindow(cwd);
        });
      }
    } else if (process.platform === 'darwin') {
      execFile('open', ['-a', 'Terminal', cwd], () => {});
    } else {
      execFile('gnome-terminal', ['--working-directory=' + cwd], (err) => {
        if (err) execFile('x-terminal-emulator', ['--working-directory=' + cwd], (e2) => {
          if (e2) execFile('xterm', [], { cwd }, () => {});
        });
      });
    }
    return { ok: true };
  } catch (e) {
    log.warn('[open-external-terminal]', e?.message || String(e));
    return { ok: false, error: readableError(e, 'The system terminal could not be opened.') };
  }
});

// --- Tier-3 custom launchers (T-3.10) + the ad-hoc custom command (T-3.5) ---
//
// A launcher is the user's OWN command line, run the way they would type it — not an execFile with
// a fixed argv. So it runs in the Terminal bucket's shell (`terminalShellProfile`, T-3.7) and a
// pipeline / redirect / `&&` works. Tier 3 = launch-only: no backend id, no session file, no badge
// (00 §2) — the scanner never learns it exists.

/** The one-line command the shell will run: the raw command plus any argv tokens, quoted for THAT shell. */
function composeLauncherCommand(shellPath, launcher) {
  const command = String((launcher && launcher.command) || '').replace(/[\r\n]+/g, ' ').trim();
  if (!command) return '';
  const args = (launcher && Array.isArray(launcher.args)) ? launcher.args.filter(a => a != null && a !== '') : [];
  return args.length ? command + ' ' + quoteArgvForShell(shellPath, args) : command;
}

/** `cwd` defaults to the launching project — a launch is always in a project, so the folder is known. */
function resolveLauncherCwd(launcher, projectPath) {
  const raw = launcher && typeof launcher.cwd === 'string' ? launcher.cwd.trim() : '';
  if (raw) {
    try {
      const resolved = path.resolve(raw);
      if (fs.existsSync(resolved)) return resolved;
      log.warn(`[launcher] cwd not found, falling back to the project: ${resolved}`);
    } catch { /* fall through to the project */ }
  }
  return projectPath;
}

/** Shell args that RUN the command and leave the external window open so its output stays readable. */
function externalCommandArgs(shellPath, cmd) {
  const base = path.basename(shellPath || '').toLowerCase();
  if (isWslShell(shellPath)) return ['--', 'bash', '-l', '-i', '-c', `${cmd}; exec bash -i`];
  if (base.includes('powershell') || base.includes('pwsh')) return ['-NoLogo', '-NoExit', '-Command', cmd];
  if (base === 'cmd.exe' || base === 'cmd') return ['/K', cmd];
  const shellName = base || 'bash';
  return ['-l', '-i', '-c', `${cmd}; exec ${shellName} -i`];
}

// --- IPC: run-custom-launcher (runMode:'external') ---
// Launch-and-forget in an OS window; the app does not monitor it. `env` values are `$VAR` refs
// resolved HERE, at spawn (resolveEnv drops an unresolved one — a secret is never on disk, §5.2).
//
// Windows note: this deliberately does NOT go through `wt.exe` like the plain External Terminal.
// Windows Terminal re-parses its command line and treats a bare `;` as a pane separator, which
// would silently split a perfectly normal PowerShell command in half. A detached spawn of the shell
// gets its own console window (node's `detached` on Windows) with no such re-parsing.
ipcMain.handle('run-custom-launcher', (_event, payload) => {
  const launcher = normalizeLauncher((payload && payload.launcher) || null);
  if (!launcher) return { ok: false, error: 'invalid launcher' };

  const projectPath = payload && typeof payload.projectPath === 'string' ? payload.projectPath : '';
  if (!projectPath || !fs.existsSync(projectPath)) return { ok: false, error: 'project directory not found' };

  const cwd = resolveLauncherCwd(launcher, projectPath);
  let shellPath;
  try {
    shellPath = resolveShell(resolveTerminalShellProfileId(projectPath)).path;
  } catch {
    shellPath = process.env.COMSPEC || '/bin/sh';
  }

  const cmd = composeLauncherCommand(shellPath, launcher);
  if (!cmd) return { ok: false, error: 'empty command' };
  const env = { ...process.env, ...resolveSpawnEnv(launcher.env, launcher.name || 'Launcher') };

  try {
    const { spawn } = require('child_process');
    const child = spawn(absoluteSystemShell(shellPath), externalCommandArgs(shellPath, cmd), {
      cwd,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', (err) => log.warn(`[launcher] external launch failed: ${err.message}`));
    child.unref();
    log.info(`[launcher] external "${launcher.name}" shell=${path.basename(shellPath)} cwd=${cwd}`);
    return { ok: true };
  } catch (err) {
    log.warn('[launcher] external launch failed:', err?.message || String(err));
    return { ok: false, error: readableError(err, 'That tool could not be started.') };
  }
});

// --- IPC: read clipboard (terminal right-click paste; see clipboard-write-text) ---
ipcMain.handle('read-clipboard', async () => await clipboard.readText());

// --- IPC: clipboard write ---
// The renderer's navigator.clipboard.writeText is gated on focus/user-activation and
// is flaky-to-dead on Linux/Wayland (Ozone). The main-process clipboard has no such
// strings attached, so all terminal copies go through here.
ipcMain.handle('clipboard-write-text', async (_event, text) => {
  if (typeof text === 'string') await clipboard.writeText(text);
});

// --- Terminal images: clipboard bitmaps, dropped images -> app/terminal/images.js (#307/#308) ---
// A CLI reads an image by PATH, so every image reaching a terminal becomes a temp file first. That
// module owns the temp directory, the three ways bytes arrive, and its pruning.
// --- Is a file writable? -> app/file-access.js (#281) ---
// The viewer asks per open so it can pin an unwritable file to the read-only preview.
const fileAccess = require('./app/file-access');
fileAccess.registerIpc(ipcMain);

// --- A project's VS Code tasks, read-only, for the launch popover -> app/vscode-tasks.js (#616) ---
require('./app/vscode-tasks').registerIpc(ipcMain, { isForeignNetworkFile });

const terminalImages = require('./app/terminal/images');
terminalImages.init({ clipboard, net, log });
terminalImages.registerIpc(ipcMain);

// --- What the clipboard hands a {clipboard} insert -> app/clipboard-insert.js (#491) ---
// The same ladder the paste route walks (file, bitmap, text), on the side of the IPC where there is no
// DataTransfer. It borrows the image writer above so a snapshot lands where a pasted one does.
const clipboardInsert = require('./app/clipboard-insert');
clipboardInsert.init({ clipboard, saveImageFromItems: terminalImages.saveImageFromItems, log });

// --- IPC: MCP bridge ---
ipcMain.on('mcp-diff-response', (_event, sessionId, diffId, action, editedContent) => {
  resolvePendingDiff(sessionId, diffId, action, editedContent);
});

function resolvePanelFilePath(filePath) {
  if (typeof filePath === 'string' && filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return path.resolve(filePath);
}

ipcMain.handle('read-file-for-panel', async (_event, filePath) => {
  try {
    const resolved = resolvePanelFilePath(filePath);
    if (isForeignNetworkFile(filePath, resolved)) return { ok: false, error: FOREIGN_NETWORK_REASON };
    if (isSensitivePath(resolved)) return { ok: false, error: 'access to sensitive path denied' };
    const content = fs.readFileSync(resolved, 'utf8');
    return { ok: true, content };
  } catch (err) {
    return { ok: false, error: readableError(err, 'That file could not be read.', log) };
  }
});

// Read a file as a base64 data URL for the panel image preview (#49). Guarded by
// the same sensitive-path check as the text read, with a size cap so a huge file
// can't blow up the renderer.
const { mimeForExt: previewMimeForExt } = require('./shared/preview-kind');
const PREVIEW_DATAURL_MAX = 15 * 1024 * 1024; // 15 MB
ipcMain.handle('read-file-dataurl', async (_event, filePath) => {
  try {
    const resolved = resolvePanelFilePath(filePath);
    if (isForeignNetworkFile(filePath, resolved)) return { ok: false, error: FOREIGN_NETWORK_REASON };
    if (isSensitivePath(resolved)) return { ok: false, error: 'access to sensitive path denied' };
    const stat = fs.statSync(resolved);
    if (stat.size > PREVIEW_DATAURL_MAX) {
      return { ok: false, error: `File too large to preview (${Math.round(stat.size / 1048576)} MB, max 15 MB)` };
    }
    const ext = path.extname(resolved).slice(1).toLowerCase();
    const mime = previewMimeForExt(ext) || 'application/octet-stream';
    const buf = await fs.promises.readFile(resolved);
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
  } catch (err) {
    return { ok: false, error: readableError(err, 'That file could not be read.', log) };
  }
});

ipcMain.handle('save-file-for-panel', async (_event, filePath, content, baseline) => {
  try {
    const resolved = resolvePanelFilePath(filePath);
    if (isForeignNetworkFile(filePath, resolved)) return { ok: false, error: FOREIGN_NETWORK_SAVE_REASON };
    if (isSensitivePath(resolved)) return { ok: false, error: 'access to sensitive path denied' };
    // The bytes go through the one write core (#441), so a file opened in a preview tab gets the same
    // baseline compare, the same atomic rename and the same line endings as one opened in Agent Files.
    // Before this it was the one editor in the app that had none of them.
    const written = writeTextAtomic(resolved, content, { expectPrevious: baseline ?? null, mustExist: true });
    if (!written.ok) {
      if (written.code === 'stale') {
        return { ok: false, conflict: true, diskContent: written.diskContent, error: written.error };
      }
      if (written.code === 'failed') {
        return { ok: false, error: readableError(written.cause, 'That file could not be saved.', log) };
      }
      return { ok: false, error: written.error || 'That file could not be saved.' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: readableError(err, 'That file could not be saved.', log) };
  }
});

// ── File Watching (for viewer panels) ────────────────────────────────
// Moved into src/app/file-watch.js (#452). What lived here watched a file for the MAIN window only, kept
// no refcount, and dropped `rename` — three ways for an open document to stop being live without anything
// reporting a fault. The module takes the two path helpers from here because they are main's.
const fileWatch = require('./app/file-watch');
fileWatch.init({ resolvePanelFilePath, isSensitivePath, isForeignNetworkFile, log });
fileWatch.registerIpc(ipcMain);

// Full re-scan triggered from the UI. Re-reads every jsonl file in the worker
// thread, which is the only path that rebuilds search_fts with the live tail
// of active sessions (refreshFolder uses a header-only read by design — see
// session-cache.js). Concurrent callers share the same in-flight worker via
// populateCacheViaWorker's internal Promise.
ipcMain.handle('rebuild-cache', async () => {
  try {
    // A project root is remembered for the life of the process (derive-project-path). Someone rebuilding
    // the cache is telling us the answers are wrong — so drop what we think we know first, or a directory
    // that has become a repo since startup (a fresh `git init`, a new worktree) keeps its stale "no root".
    try { require('./session/derive-project-path')._resetRootCache(); } catch { /* best effort */ }
    // The worker keeps its OWN _rootCache; a rebuild must clear it there too or it keeps stale roots (F4).
    try { indexWorker.postRootCacheReset(); } catch { /* best effort */ }
    await populateCacheViaWorker();
    // A rebuild must cover EVERY backend's roots, not just Claude's (T-2.7 + T-4.2) — otherwise
    // "Rebuild session cache" would silently drop the user's Codex/other-backend history. And it must
    // FORCE the re-read: the reason to rebuild is that a row is wrong, and a wrong row's change marker
    // matches just fine, so the normal (marker-gated) sweep would skip exactly the rows to repair. The
    // force re-read is an async worker round-trip covering Claude + every backend.
    try { await indexWorker.postReconcile({ force: true }); } catch (err) { log.warn('[rebuild] worker force reconcile failed:', err?.message || err); }
    return { ok: true };
  } catch (err) {
    console.error('Error rebuilding cache:', err);
    return { ok: false, error: readableError(err, 'The session index could not be rebuilt.', log) };
  }
});

// #199 step 3: the index-repair sweep, coalesced and OFF the get-projects response path. Its decision
// moved into src/app/index-sweep.js with #590 — get-projects returns the cached view immediately and
// asks there, and that module decides whether the request is worth a sweep at all (a get-projects the
// app's own projects-changed push provoked is an echo and buys nothing).
const indexSweep = require('./app/index-sweep');
indexSweep.init({
  isAppQuitting: () => appQuitting,
  lastProjectsPushAt: sessionCache.lastProjectsPushAt,
  postReconcile: () => indexWorker.postReconcile(),
});
const queueIndexSweep = () => indexSweep.queue();

ipcMain.handle('get-projects', async (_event, showArchived) => {
  try {
    // A bumped parser is NOT a reason to scan here (#880): the cold scan the app already runs on whenReady
    // re-reads every folder with a stale row. With a populated cache and index the response is the cached
    // view at once and the scan refreshes it through `projects-changed`.
    const scan = searchFill.scanToAwait({ cachePopulated: isCachePopulated(), indexPopulated: hasTurnSessions() });

    if (scan) {
      // First call after a migration that clears session_cache (e.g. v4) finds
      // an empty cache. Returning [] immediately makes the renderer paint an
      // empty list and rely on `notifyRendererProjectsChanged` firing later —
      // which only triggers a reload if the user is on the Sessions tab. To
      // avoid that race, await the scan here so the response carries the
      // freshly-populated cache. An empty cache joins the scan already in flight (a gated scan with no
      // stamps reads everything); get-projects can race `whenReady`, and then no scan exists yet, so the
      // full one starts and the lifecycle's request shares it. An empty SEARCH index asks for the full
      // pass (it escalates behind a gated scan): a gated pass skips stamped folders and would leave
      // search empty.
      await (scan === 'full' ? populateCacheViaWorker() : (scanInFlight() || populateCacheViaWorker()));
    }

    // #199 step 3: the response is now a PURE cache read. The repair/upkeep work that used to run on the
    // MAIN thread on every get-projects (sidebar refresh / tab switch / refresh click) — reconcile the
    // Claude store, sweep the other backends' stores, register newly-seen projects, apply auto-hide —
    // was the 2-5 s stall that froze xterm input mid-paint. It is now taken OFF the response path:
    // queueIndexSweep() runs it just after this returns (coalesced), and it announces via the existing
    // 'projects-changed' push when it actually moves the cache, so the sidebar still converges — it just
    // no longer waits on repair work to paint.
    const built = buildProjectsFromCache(showArchived);
    queueIndexSweep();
    return built;
  } catch (err) {
    // #431: NOT `return []`. An empty array is a real answer — it is what a fresh install looks like —
    // so returning it here made a broken read indistinguishable from having no projects, and the
    // renderer dutifully replaced a populated sidebar with nothing. Rejecting is the only way the other
    // side can tell "none" from "unknown". The cause goes to the log FILE: console.error reaches nobody
    // in a packaged build, which is why this failure could happen quietly for as long as it did.
    //
    // This logs and the IPC guard logs again, and the duplicate is on purpose: this line carries the
    // argument that produced the failure and the whole error object (so, the stack), while the guard's
    // line carries the channel and the message. Neither is a superset of the other, and this is the one
    // failure where the argument matters — `showArchived` decides which query ran.
    log.error(`[get-projects] listing failed (showArchived=${!!showArchived}):`, err);
    throw err;
  }
});

// (get-plans/read-plan/save-plan moved to src/app/plans-memory.js — #227. The dead get-stats
// handler + its stats-cache.json path were removed with them. The old get-stats-from-db / refresh-stats pair went
// with the Stats redesign, #877: src/app/stats.js answers the page now.)

/**
 * Resolve an env bundle for a SPAWN, and say out loud what it had to drop (#169).
 *
 * An unresolved `$VAR` is dropped — that is right, and it stays: emitting the literal would leak the ref
 * text into the child and mask a missing credential behind something that looks like one. What was wrong
 * is that it happened in silence: a template pointed at another provider whose key is not set launched
 * happily, and the user got a provider auth error that named nothing.
 *
 * Warn, do not refuse. Not every dropped reference is fatal — a bundle may carry an optional variable —
 * and refusing a launch on that guess would be its own bug. User-owned refs are SAID: named in the log
 * and as a toast on the session so the user connects the failure to its cause instead of hunting a
 * provider error. Backend-owned default auth refs may opt out because Codex/Pi can authenticate through
 * their own login stores; missing API-key env vars alone are not actionable there.
 *
 * The editor already had this check. It ran where nothing was at stake, and a save-time check can never
 * replace a launch-time one anyway: the variable can vanish BETWEEN the save and the launch.
 */
function resolveSpawnEnv(bundle, source, sessionId, options = {}) {
  const { env, missing } = resolveEnvRefs(bundle);
  if (!missing.length) return env;
  if (options && options.noticeMissing === false) {
    if (log.debug) {
      log.debug('[env] ' + missingRefsMessage(missing, source));
    }
    return env;
  }

  const message = missingRefsMessage(missing, source);
  log.warn('[env] ' + message);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('session-notice', sessionId || null, message);
  }
  return env;
}

// --- IPC: get-usage (#191) ---
//
// One segment per backend that CAN report a quota and IS switched on. The "and is switched on" half is
// the part that used to be missing: this handler called Claude's fetch unconditionally, so a user who
// disabled Claude and ran only Codex still had the app reading Claude's OAuth credentials and calling
// Anthropic's usage endpoint on a timer — for a backend they had turned off. Claude is not exempt from
// being disabled (#162), so that was not hypothetical.
//
// No backend id appears here. A backend that can report usage says so on its descriptor; everything
// below derives from that, which is what lets Antigravity arrive later as a folder and nothing else.
const usageSampler = require('./app/usage-windows').createSampler();
// What a session's agent may ask about these limits (#1008, spec 56): the last answer below, never a fetch of its own.
const usageLimits = require('./app/usage-limits');
usageLimits.init({
  readers: () => backends.usageReaders(),
  accountOf: (backendId) => { const owner = backends.cliOwnerOf(backends.get(backendId)); return owner && owner.usage ? owner.id : null; },
  isTemplate: (backendId) => !!(backends.get(backendId) || {}).isProfile,
  stored: (backendId) => getSetting(`usage:lastSuccessful:${backendId}`),
  sampler: usageSampler,
});
async function collectUsage() {
  const capable = backends.usageReaders();
  if (capable.length === 0) return { backends: [] };

  const results = await Promise.all(capable.map(async (b) => {
    const cacheKey = `usage:lastSuccessful:${b.id}`;
    const cached = getSetting(cacheKey);
    const livePids = [];
    for (const [sessionId, session] of activeSessions) {
      if (!session || session.exited || !session.pty) continue;
      const realId = session.realSessionId || sessionId;
      const owner = sessionBackends.get(realId) || sessionBackends.get(sessionId);
      // A driver's live sessions count for the owner whose account they run on (#885).
      if (!owner?.backendId || backends.rowOwnerOf(owner.backendId) !== b.id) continue;
      const pid = Number(session.pty.pid);
      if (Number.isInteger(pid) && pid > 0) livePids.push(pid);
    }
    const gateSuppressed = isSuccessfulUsage(cached?.usage) && cachedUsageIsFresh(cached);
    let usage;
    try {
      usage = await b.usage.fetch({
        livePids,
        // AGES OUT (#604). This answer is what stops a backend from starting a process of its own just to
        // read a quota, and it used to be permanent: the key is persistent and nothing ever cleared it, so
        // one successful reading switched the probe off for good and the app served that figure until the
        // user happened to run the CLI themselves. A reading old enough that a plan change would have been
        // missed no longer suppresses the probe.
        hasCachedUsage: gateSuppressed,
        processEnv: cleanPtyEnv,
      }) || {};
    } catch (err) {
      log.error(`[usage] ${b.id} fetch threw`, err?.message || String(err));
      usage = { backendId: b.id, _error: true, message: readableError(err, `${b.label || b.id} did not answer.`) };
    }
    // Identity comes from the descriptor, not from the backend's own module — one place decides what a
    // backend is called and what badge it wears, and the usage module cannot disagree with the sidebar.
    usage.backendId = b.id;
    usage.label = b.label;
    usage.icon = b.icon || null;
    usage.monogram = b.monogram || null;
    usage.live = !!b.usage.live;
    const result = withMainProcessUsageCache(usage, cached);
    // Whether this backend's buckets carry a window length and a reset time (#883). Stamped on the ANSWER, after the
    // cache call: a stale reading cached before #883 has no such field, and this is the one place that adds it. A
    // renderer reads a field, never an id.
    result.response.reportsWindows = b.reportsUsageWindows === true;
    // The in-memory sampler of the Stats page's usage windows (#883, E3): fed here, once per poll, nothing persisted.
    if (result.response.reportsWindows) usageSampler.record(result.response, Date.now());
    usageLimits.record(result.response);
    if (result.cacheValue) {
      try { setSetting(cacheKey, result.cacheValue); }
      catch (err) { log.warn(`[usage] ${b.id}: failed to persist cache`, err?.message || String(err)); }
      log.info(`[usage] ${b.id}: fresh`, { buckets: (usage.buckets || []).length });
    } else if (result.fromCache) {
      // The gate was open and produced nothing, so remember the ATTEMPT (#604). Without this the window
      // above governs only the successful cycle: a failure leaves `fetchedAt` where it was — deliberately,
      // so the last good figure survives — and the gate would then stand open from the first failure on,
      // bounded by nothing but the probe's own backoff at one background process an hour.
      if (!gateSuppressed) {
        const touched = touchProbeAttempt(cached);
        if (touched) {
          try { setSetting(cacheKey, touched); }
          catch (err) { log.warn(`[usage] ${b.id}: failed to record probe attempt`, err?.message || String(err)); }
        }
      }
      log.warn(`[usage] ${b.id}: serving cached`, { reason: result.response._staleMessage, cachedAt: result.response._cachedAt });
    } else if (usage._error || usage._rateLimited) {
      log.warn(`[usage] ${b.id}: unavailable`, { error: usage.message, rateLimited: !!usage._rateLimited });
    }
    return result.response;
  }));

  return { backends: results };
}

ipcMain.handle('get-usage', async () => {
  try {
    return await collectUsage();
  } catch (err) {
    log.error('Error fetching usage:', err);
    return { backends: [] };
  }
});

// (The plans handlers moved to src/app/plans-memory.js - #227. The Agent Files handlers are gone, #823.)
// --- IPC: search ---
// Routed through the search-query worker so that slow FTS5 phrase queries
// (e.g. a 60-char pasted URL) do not block the Electron main event loop.
// The renderer already awaits window.api.search(...) — this change is transparent.
// `ok: false` is a search that failed, which is not "nothing found"; `partial` says some rows are not in the index at the moment
// (a repair, #959, or a large write, #951), `building`
// that the sessions' index is being filled for the first time (#951).
ipcMain.handle('search', async (_event, type, query, titleOnly) => {
  const results = await searchViaWorker(type, query, titleOnly);
  return { ok: results !== null, results: type === 'session' ? await searchPlace.markUnreadable(results || []) : results || [], partial: searchRepair.isIndexing(searchIndexRepair[type === 'session' ? 1 : 0]), building: type === 'session' && searchFill.isPending() };
});

// The spell check of a text field (#815): its switch and languages come from the settings blob, and its menu is
// Electron's to draw on request. Wired before the settings module, whose write door re-applies it.
const spellCheck = require('./app/spell-check');
const spellSuggestWindows = require('./app/spell-suggest-windows');
spellSuggestWindows.init({ app, dataDir: () => app.getPath('userData'), log });
spellCheck.init({ app, session, Menu, BrowserWindow, getSetting, log, suggestFromOs: spellSuggestWindows.suggest, osAnswersAtOnce: spellSuggestWindows.ready });
spellCheck.registerIpc(ipcMain);

// --- Settings: the blob, the per-option cascade (#149), export/import (#145) -> app/settings.js ---
// persistSettingsBlob is the trust boundary — the ONE door to disk, so the secret scrub and the backend
// re-arm cannot be walked around. The DB and the two file dialogs go in through ctx, which is what keeps
// the module requirable: its guards used to be scraped out of THIS file's source text and run through
// `new Function`, because main.js needs Electron.
const settings = require('./app/settings');
settings.init({
  // `setProjectState` resolves the register row FIRST (#566, #574). A settings import writes project rows
  // at whatever spelling the imported file carries, and `project_meta` upserts on the path string — so a
  // raw write opens a SECOND row beside the one the sidebar reads and reports success, which is the exact
  // failure #566 fixed inside projects.js. It is wrapped here rather than required over there because
  // `projects.js` already requires `app/settings`, so the direct import would be a cycle.
  db: {
    getSetting, setSetting, deleteSetting, listSettings, getProjectStates,
    setProjectState: (p, state) => setProjectState(projects.registeredPathFor(p), state),
  },
  dialog,
  getParentWindow: (sender) => BrowserWindow.fromWebContents(sender) || mainWindow,
  broadcastSettingsChanged: () => broadcastSettingsChanged(),
  startBackendWatchers: () => startBackendWatchers(),
  indexWorker,
  notifyRendererProjectsChanged: () => notifyRendererProjectsChanged(),
  applySpellCheck: () => spellCheck.apply(),
  // A project's external MCP list or prune flag changed (#910): running sessions hear of it. `mcpReload` is required
  // further down and only read when a write happens, long after wiring.
  noteMcpSettings: (ownerPath, changed) => {
    if (changed.list) mcpReload.noteSettingsChanged(ownerPath);
    if (changed.prune) mcpReload.notePruneChanged(ownerPath);
  },
  log,
});
settings.registerIpc(ipcMain);

// Other projects' access (#918, spec 51): the grant store and its three IPC doors, and the access module the spawn path
// builds one `forCaller` from per registration. This file only passes what the module needs; the secret, the ask and the
// window checks are the module's (`wire`). A secret that cannot be made turns cross-project access off with a warning.
const projectAccess = require('./app/project-access');
const projectAccessWiring = projectAccess.wire({
  dataDir: require('./db/connection').DATA_DIR,
  getProjectBlob: settings.getProjectBlob,
  persistProjectBlob: settings.persistProjectBlob,
  getGlobalSettings: () => getSetting('global'),
  projectStates: () => getProjectStates(),
  displayNames: () => getProjectDisplayNames(),
  isForeignNetworkFile: (p) => isForeignNetworkFile(p),
  isQuitting: () => appQuitting,
  // A grant was written: every window is told (the settings window gets no `projects-changed`), none is excluded.
  notifyAccessChanged: () => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (w && !w.isDestroyed()) w.webContents.send('mcp-access-changed'); } catch { /* a closing window */ }
    }
  },
  log,
});
projectAccess.registerIpc(ipcMain);

// The built-in browser (#952, spec 52): the address lists, the question and the pages. The door to the window is the
// cross-project question's. The spawn path builds one browser per registration through `createBrowser`.
const browserAccess = require('./app/browser-access').createBrowserAccess({
  getProjectBlob: settings.getProjectBlob,
  persistProjectBlob: settings.persistProjectBlob,
  getGlobalSettings: () => getSetting('global'),
  // Not `persistSettingsBlob`: that re-arms the watchers and reconciles every backend for a line in a list.
  mergeGlobalSettings: (partial) => setSetting('global', { ...(getSetting('global') || {}), ...partial }),
  notifyChanged: () => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send('browser-access-changed'); } catch { /* a closing window */ }
    }
  },
  log,
});
browserAccess.registerIpc(ipcMain);
// One question at a time in the app, whichever feature asks it (#952, #954).
const agentConsent = require('./app/consent').createConsent({ ...projectAccessWiring.door, isQuitting: () => appQuitting, log });
const browserService = require('./app/browser-view').createBrowserService({
  electron: { WebContentsView, BaseWindow, BrowserWindow, session },
  access: browserAccess,
  consent: agentConsent,
  windows: () => BrowserWindow.getAllWindows(),
  record: (sessionId, label, entry) => timeline.recordLifecycle(sessionId, 'browser-permission', label, entry, true),
  hash: (owner) => require('crypto').createHash('sha256').update(require('./app/path-containment').pathKey(owner)).digest('hex').slice(0, 16),
  log,
});
browserService.registerIpc(ipcMain);

// SSH hosts for agents (#954, spec 53): the list, the installed programs and the per-session half the spawn path builds through `createSsh`.
const sshHosts = require('./app/ssh-hosts').createSshHosts({
  getGlobalSettings: () => getSetting('global'),
  mergeGlobalSettings: (partial) => setSetting('global', { ...(getSetting('global') || {}), ...partial }),
  getProjectBlob: settings.getProjectBlob,
  persistProjectBlob: settings.persistProjectBlob,
  projectOwners: () => [...getProjectStates().keys()],
  notifyChanged: () => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send('ssh-hosts-changed'); } catch { /* a closing window */ }
    }
  },
  log,
});
const sshExec = require('./app/ssh-exec').createSshExec({
  dataDir: require('./db/connection').DATA_DIR, home: os.homedir(), platform: process.platform, env: () => process.env,
  settings: () => getSetting('global') || {}, spawn: require('child_process').spawn, log,
});
sshExec.sweep();
const sshService = require('./app/ssh-service').createSshService({
  hosts: sshHosts,
  exec: sshExec,
  consent: agentConsent,
  record: (sessionId, kind, label, detail) => timeline.recordLifecycle(sessionId, kind, label, detail, true),
  isForeignNetworkFile: (p) => isForeignNetworkFile(p),
  windowOf: (sender) => BrowserWindow.fromWebContents(sender),
  pickFolder: async (win) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Folder agents may copy files from and to' });
    return r.canceled ? null : r.filePaths[0] || null;
  },
  log,
});
sshService.registerIpc(ipcMain);

// Where a handoff packet lives (#468). Files in the project rather than rows in the database, so this
// module owns the directories, the file format, and getting the old rows out of the table before it goes.
//
// Wired BELOW the settings module on purpose, not with the other tabs above: `init` migrates the old rows
// on the spot, and which directory each packet lands in is a cascade answer. Wired earlier it would read
// no settings at all and write every project's packets into the default directory.
const handoffs = require('./app/handoffs');
handoffs.init({
  backends,
  db: { getProjectStates, getProjectDisplayNames, readLegacyHandoffs, deleteLegacyHandoff, dropLegacyHandoffTable },
  log,
  effectiveSettings: (projectPath) => require('./app/settings').effectiveSettings(projectPath),
  // For the one dialog this module opens: picking another folder when a write was refused.
  dialog,
  getMainWindow: () => mainWindow,
});
handoffs.registerIpc(ipcMain);
const { effectiveSettings, migrateClaudeLaunchDefaults, migrateRetiredChoices, migrateSharedLaunchDefaults, SETTING_DEFAULTS } = settings;

// Where a project keeps handoffs and plans, for the two features that have to NAME one rather than read
// it: the handoff prompt an agent is sent, and an insert template's {handoffDir}/{planDir}. One module so
// a prompt and a template cannot name different directories.
const conventionDirs = require('./app/convention-dirs');
conventionDirs.init({ effectiveSettings: (projectPath) => effectiveSettings(projectPath) });
// A project's GitHub or GitLab issues, read-only (#816).
const forgeIssues = require('./app/forge-issues');
forgeIssues.init({
  effectiveSettings: (projectPath) => effectiveSettings(projectPath), getSetting, isForeignNetworkFile, log,
  // The refresh timer of an open, visible issues list (#882) pauses while the user is away and ends with the quit.
  isUserAway: () => presence.isUserAway(), getAppQuitting: () => appQuitting,
});
forgeIssues.registerIpc(ipcMain);
conventionDirs.registerIpc(ipcMain);


// --- Saved variables + secret materialization (spec 12) -> app/variables.js ---
// The secret paths are the trust boundary and they live in the module: plaintext never reaches the
// terminal input, the shell family comes from the SESSION, and every failure unlinks what it wrote.
// safeStorage, userData and the DB go in through ctx so the module needs no electron and no db.js
// require of its own (db.js resolves DATA_DIR at module load — see the SWITCHBOARD_DATA_DIR block at
// the top of this file).
const variables = require('./app/variables');
variables.init({
  activeSessions,
  getSetting,
  getSecretRefDir,
  safeStorage,
  db: { listSavedVariables, listAllSavedVariables, getSavedVariable, saveSavedVariable, deleteSavedVariable, touchSavedVariable, reorderSavedVariables },
  log,
  // For a template naming a convention directory ({handoffDir} and friends) — resolved for the project
  // the inserting session belongs to, never for the one the variable was defined in.
  conventionDirs: (projectPath) => conventionDirs.dirsFor(projectPath),
  // What the system clipboard holds, for a template naming {clipboard} (#491) — a file's path, a
  // snapshotted bitmap's path, or text. The ladder is app/clipboard-insert.js; the quoting and the
  // cleaning happen in variables.js, which is the side that knows the shell.
  clipboardInsert: () => clipboardInsert.readClipboardInsert(),
  // Who else has the Variables admin on screen (#382), and the window class needed to tell the asker
  // apart from them. Both through ctx so the module stays loadable in `node --test`.
  BrowserWindow,
  getMainWindow: () => mainWindow,
  detachedWindowsShowingView: (kind) => detach.detachedWindowsShowingView(kind),
});
variables.registerIpc(ipcMain);
const { cleanupSecretRefsForSession, cleanupSecretRefs } = variables;

// The secret-ref temp files hang off userData, which a dev build keeps separate from the installed
// app's (#216) — so this is resolved per call, never captured.
function getSecretRefDir() {
  return path.join(app.getPath('userData'), 'secret-refs');
}

// --- Shell resolution helpers (the terminal + spawn paths) ---
// Map a resolved shell path to the coarse family we build references for.
function classifyShellType(shellPath) {
  if (isWslShell(shellPath)) return 'unknown'; // temp file is a Windows path WSL can't cat directly
  const base = path.basename(shellPath || '').toLowerCase();
  if (base.includes('powershell') || base.includes('pwsh')) return 'pwsh';
  if (base === 'cmd.exe' || base === 'cmd') return 'cmd';
  if (base.includes('bash') || base.includes('zsh') || base === 'sh' || base === 'dash' || base === 'ksh') return 'bash';
  return 'unknown';
}

// Resolve a bare command name to a directly-executable binary, for backends that ask for argv-mode
// spawn (00 §4). Returns null when it can't be executed directly — notably a `.cmd`/`.bat` npm shim
// on Windows, which CreateProcess (and therefore node-pty's argv spawn) cannot run. The caller then
// falls back to the shell path, which resolves shims fine.
function resolveArgvExecutable(command) {
  if (!command) return null;
  const directlyExecutable = (p) => !isWindows || /\.(exe|com)$/i.test(p);

  if (path.isAbsolute(command)) {
    try { if (fs.statSync(command).isFile() && directlyExecutable(command)) return command; } catch {}
    return null;
  }
  // POSIX: let execvp resolve it via PATH.
  if (!isWindows) return command;

  // One PATH walk, one PATHEXT list — findOnPath owns both (#240). It answers "where is it"; the
  // shim check below is this function's own question, and the reason it cannot just return that path.
  const found = findOnPath(command);
  if (!found) return null;
  return directlyExecutable(found) ? found : null;   // a `.cmd` shim -> use the shell instead
}

// The TERMINAL bucket's shell (T-3.7): the in-app plain terminal + the External Terminal action.
// `terminalShellProfile` defaults to 'inherit', which falls back to the CLI shell (`shellProfile`),
// so the split is a no-op until the user picks a different terminal shell. Both keys cascade
// global → project through effectiveSettings, like every other setting.
function resolveTerminalShellProfileId(projectPath) {
  const eff = effectiveSettings(projectPath) || {};
  const t = eff.terminalShellProfile;
  return (t && t !== 'inherit') ? t : eff.shellProfile;
}


// --- Claude Code hook → attention ingest (spec 05) -> app/hooks.js ---
// The loopback server's token check (#77) is the trust boundary; it lives in the module, which stays
// Electron-free so `node --test` can drive it. getSetting comes in through ctx, not a require: db.js
// resolves DATA_DIR at module load (see the SWITCHBOARD_DATA_DIR block at the top of this file).
const hooks = require('./app/hooks');
// #223: which terminal cleared which session. State only — the hook ingest fills it, the transition
// detector reads it, and neither owns it.
const clearClaims = require('./session/clear-claims');

// #495: a `Stop` that arrives while the CLI still owes a turn. The core asks the descriptor and holds
// the signal on its answer; no transcript is read here, and a backend that declares no `readTurnQueue`
// gets exactly today's behaviour.
const turnHold = require('./app/turn-hold');
turnHold.init({
  log,
  readTurnQueue: (sessionId, sinceMs) => {
    // A session driven over a pipe whose runtime answers no turn line: the core knows what it wrote while a
    // turn ran, and that is the only answer in time for the idle it holds (#660 — Claude writes a `later`
    // line's queue entry only as the turn before it ends). Lazy: agentRpc is required further down.
    const live = agentRpc.turnQueueOf(sessionId, sinceMs);
    if (live && live.queued > 0) return live;
    const row = getCachedSession(sessionId);
    const backend = row && row.backendId ? backends.get(row.backendId) : null;
    if (!backend || typeof backend.readTurnQueue !== 'function') return null;
    // The path goes through the descriptor (#211) — this must not compose one under Claude's store.
    const file = backend.transcriptPathFor(row);
    return file ? backend.readTurnQueue(file, sinceMs) : null;
  },
});

// The backend of a session a hook names. One the index has not seen yet is known by its running entry.
const backendOfSession = (sessionId) => {
  const id = (activeSessions.get(sessionId) || {}).backendId || (getCachedSession(sessionId) || {}).backendId;
  return id ? backends.get(id) : null;
};
const contextReport = require('./app/context-report').createContextReport({
  backendOf: backendOfSession,
  load: getReportedWindow, save: setReportedWindow, notifyChanged: () => notifyRendererProjectsChanged(), log,
});
hooks.init({
  getMainWindow: () => mainWindow,
  getSetting,
  activeSessions,
  indexWorker,
  log,
  // Dev builds do not touch the user's shared ~/.claude/settings.json unless opted in (#219).
  isPackaged: app.isPackaged,
  // #303: a terminal reporting which session it is running now. Lazy on purpose — sessionTransitions is
  // required further down, and this is only ever called once a POST arrives.
  adoptSessionId: (tag, id) => sessionTransitions.adoptSessionId(tag, id),
  // The same signal, written to the session's own record (#396) and echoed to the window that renders it
  // (#395). Raising it — the inbox, the badge, the chime — stays here, on the channel above.
  sendTimelineSignal: recordAndRouteTimelineSignal,
  // #495. `holdReady` answers whether this "the agent finished" is about to be wrong; `cancelHeldReady`
  // drops a held one the moment any other signal for that session arrives.
  holdReady: (sessionId, deliver) => turnHold.holdReady(sessionId, deliver),
  cancelHeldReady: (sessionId) => turnHold.cancel(sessionId),
  settleInterrupt: (sessionId, deliver) => turnHold.settleInterrupt(sessionId, deliver),
  cancelInterrupt: (sessionId) => turnHold.cancelInterrupt(sessionId),
  // #530: a binding that also reports whether a prompt is still waiting. The backend that owns the
  // session keeps it, because how long such an answer stays true is its own format's business; a backend
  // that declares no `noteTurnQueue` simply never hears about it.
  //
  // A session the cache does not know yet drops its report, and that is the honest outcome rather than a
  // gap to paper over: without a row there is no backend to hand it to, and guessing one would be the
  // `|| 'claude'` this repo spent #212 removing. The cost is bounded — the first turns of a brand-new
  // session answer `null`, which is today's behaviour — and it heals as soon as the transcript is indexed.
  noteTurnQueue: (sessionId, state) => {
    const row = getCachedSession(sessionId);
    const backend = row && row.backendId ? backends.get(row.backendId) : null;
    if (backend && typeof backend.noteTurnQueue === 'function') backend.noteTurnQueue(sessionId, state);
  },
  // #931: the context window the CLI reports at the end of a turn.
  noteContextReport: (sessionId, payload) => contextReport.note(sessionId, payload),
  // #937: what a CLI's own hook says, in the binding's words.
  readBindSignal: (sessionId, payload) => {
    const backend = backendOfSession(sessionId);
    return backend && typeof backend.readBindSignal === 'function' ? backend.readBindSignal(payload) : null;
  },
});
hooks.registerIpc(ipcMain);
const { startAttentionHookServer, removeClaudeAttentionHook, attentionHooksEnabled } = hooks;

// Renderer saved a new log level — apply it live, no restart (#121).
ipcMain.handle('set-log-level', (_event, level) => {
  const resolved = applyLogLevel(level);
  log.info(`[log] level set to ${resolved}`);
  return { ok: true, level: resolved };
});

ipcMain.handle('get-shell-profiles', () => {
  invalidateShellProfiles(); // drop the module-private cache so newly installed shells appear without a restart
  return getShellProfiles();
});


// --- IPC: get-active-sessions ---
ipcMain.handle('get-active-sessions', () => {
  const active = [];
  for (const [sessionId, session] of activeSessions) {
    if (!session.exited) active.push(sessionId);
  }
  return active;
});

// --- IPC: get-active-terminals --- (plain terminal sessions for renderer restore)
ipcMain.handle('get-active-terminals', () => {
  const terminals = [];
  for (const [sessionId, session] of activeSessions) {
    if (!session.exited && session.isPlainTerminal) {
      terminals.push({ sessionId, projectPath: session.projectPath });
    }
  }
  return terminals;
});

// --- IPC: stop-session --- (the stop itself is shared with the review runner, spec 39)
const { stopSession } = require('./app/terminal/stop-session');
ipcMain.handle('stop-session', (_event, sessionId) =>
  stopSession(activeSessions.get(sessionId), sessionId, { timeline, reason: 'Stopped by the user.' }));

// --- IPC: toggle-star ---
ipcMain.handle('toggle-star', (_event, sessionId) => {
  const starred = toggleStar(sessionId);
  return { starred };
});

// --- Windows ConPTY build-number hint → app/terminal/conpty.js + spawn.js (#268) ---
// The pure build-number logic moved to app/terminal/conpty.js (now unit-tested), and the
// synchronous get-windows-build IPC handler moved to spawn.js's registerIpc — where it
// resolves the build PER PROJECT (project → global conptyBackend cascade) instead of the
// single global value this used to cache at window load, so the xterm wrapping hint and
// the actual ConPTY backend chosen in the same spawn path can no longer disagree.

// --- IPC: bookmarks ---
ipcMain.handle('bookmark-toggle', (_event, payload) => {
  const { sessionId, entryIndex, timestamp, label } = payload || {};
  return toggleBookmark(sessionId, entryIndex, timestamp, label);
});
ipcMain.handle('bookmark-remove', (_event, id) => {
  removeBookmark(id);
  return { ok: true };
});
ipcMain.handle('bookmark-list', (_event, sessionId) => {
  return listBookmarks(sessionId || null);
});

// Enrich raw bookmark rows with display names (project + session), resolved from
// the session cache. Bookmarks store no projectPath (unlike tasks), so it's
// derived here at query time — kept out of the DB layer, mirroring enrichTasks.
function enrichBookmarks(rows) {
  const displayNames = getProjectDisplayNames() || {};
  return (rows || []).map((b) => {
    const cached = b.sessionId ? getCachedSession(b.sessionId) : null;
    const projectPath = (cached && cached.projectPath) || null;
    const sessionName = cached
      ? (cached.name || cached.aiTitle || cached.summary || b.sessionId)
      : (b.sessionId || null);
    const projectDisplayName = projectPath ? (displayNames[projectPath] || projectPath) : null;
    // Which CLI ran the referenced session (#202) — the backlink shows its badge. Already on the cached
    // row; only passed through here. Null for a bookmark whose session is not (or no longer) cached.
    const backendId = cached ? (cached.backendId || 'claude') : null;
    return { ...b, projectPath, sessionName, projectDisplayName, backendId };
  });
}

// Scope-filtered bookmark list for the scope switcher + large project view (#68).
// filter: { sessionId } | { projectPath } | {}. Session uses the indexed DB query;
// project filters the enriched set in JS (no projectPath column to query on).
ipcMain.handle('bookmark-list-admin', (_event, filter) => {
  const f = filter || {};
  if (f.sessionId) return enrichBookmarks(listBookmarks(f.sessionId));
  const all = enrichBookmarks(listBookmarks(null));
  if (f.projectPath) return all.filter((b) => b.projectPath === f.projectPath);
  return all;
});

// { projectPath: bookmarkCount } — drives the project-header bookmark-icon highlight.
ipcMain.handle('bookmark-counts-by-project', () => {
  const out = {};
  for (const b of enrichBookmarks(listBookmarks(null))) {
    if (b.projectPath) out[b.projectPath] = (out[b.projectPath] || 0) + 1;
  }
  return out;
});

// --- IPC: tasks (scoped task/note system) ---

// Enrich raw task rows with display names (project + session), resolved from the
// session cache. Kept out of the DB layer so the stored rows stay minimal.
function enrichTasks(rows) {
  const displayNames = getProjectDisplayNames() || {};
  return (rows || []).map((t) => {
    const cached = t.sessionId ? getCachedSession(t.sessionId) : null;
    const sessionName = cached
      ? (cached.name || cached.aiTitle || cached.summary || t.sessionId)
      : (t.sessionId || null);
    const projectDisplayName = t.projectPath
      ? (displayNames[t.projectPath] || t.projectPath)
      : null;
    // Which CLI ran the referenced session (#202) — see enrichBookmarks.
    const backendId = cached ? (cached.backendId || 'claude') : null;
    return { ...t, sessionName, projectDisplayName, backendId };
  });
}

ipcMain.handle('task-create', (_event, payload) => {
  const task = createTask(payload || {});
  if (!task) return { error: 'Invalid task (title required)' };
  return { task: enrichTasks([task])[0] };
});
ipcMain.handle('task-list', (_event, filter) => {
  return { tasks: enrichTasks(listTasks(filter || {})) };
});
ipcMain.handle('task-update', (_event, payload) => {
  const { id, ...fields } = payload || {};
  if (id == null) return { error: 'Missing task id' };
  const task = updateTask(id, fields);
  if (!task) return { error: 'Task not found' };
  return { task: enrichTasks([task])[0] };
});
ipcMain.handle('task-remove', (_event, id) => {
  removeTask(id);
  return { ok: true };
});
ipcMain.handle('task-open-counts', () => {
  return { sessions: openTaskCountsBySession(), projects: openTaskCountsByProject() };
});

// (the handoff library's handlers moved to src/app/handoffs.js — #468, where the packets now live.)

// --- IPC: session tags ---
ipcMain.handle('session-tags-get', (_event, sessionId) => {
  return getSessionTags(sessionId);
});
ipcMain.handle('session-tags-set', (_event, payload) => {
  const { sessionId, tags } = payload || {};
  return setSessionTags(sessionId, tags);
});
ipcMain.handle('tags-list-all', () => {
  return listAllTags();
});
ipcMain.handle('session-tags-all', () => {
  return getAllSessionTags();
});

// --- IPC: multi-LLM backends (Phase 1, T-1.5). Kebab-case, matching the convention above.
// Renderer reads the registry + the launch-time overlay; it doesn't act on them yet (Phase 2/3).
ipcMain.handle('backends-list', () => {
  // Whose usage reading is shown right now (#885), asked once per projection: the owner's own switch or a driver's.
  const usageRead = new Set(backends.usageReaders().map(r => r.id));
  // Only JSON-safe descriptor data crosses IPC (hook functions are stripped).
  return {
    backends: backends.list().map(b => ({
      id: b.id, label: b.label, description: b.description || null, tier: b.tier, axis: b.axis, status: b.status,
      enabled: !!b.enabled, isProfile: !!b.isProfile, icon: b.icon || null,
      // What a template runs on, its name, and the options its record sets (#972). The launch dialogs layer both over the base's
      // stored options; without them every template read as one on Claude and its own options reached no launch. Its
      // env stays here.
      baseId: b.isProfile ? b.baseId : null, baseLabel: b.isProfile ? b.baseLabel : null,
      templateOptions: b.isProfile ? (b.templateOptions || {}) : null,
      monogram: b.monogram || null, colour: b.colour || null,
      // A field may say where its choices come from instead of listing them (#632: "Resources from" lists
      // other backends, which its own folder cannot name). Filled here, once, so every form that reads the
      // fields — settings, Configure, the template editor, the tour — gets the same list.
      configFields: resourceSources.projectFields(b),
      // Bare PageUp/PageDown either reach this backend's TUI or scroll xterm's viewport. The renderer
      // applies the declaration without naming a backend; unknown values conservatively reach the PTY.
      pageKeyTarget: b.pageKeyTarget || 'pty',
      // Which bytes Shift+Enter has to send for THIS CLI to take a newline instead of submitting (#493).
      // No fallback: a backend that declares none gets an inert chord rather than one that submits a
      // half-written prompt through some other CLI's sequence.
      newlineKeySequence: b.newlineKeySequence || null,
      // How this CLI reads the mouse wheel on the alternate screen when the PTY layer kept its mouse request
      // from xterm (#775). Absent: xterm's own handling, as for every backend before.
      altScreenWheel: b.altScreenWheel || null,
      // How the session is driven (#568): absent for a CLI in a PTY, the transport's name for one driven
      // over a pipe. The renderer mounts a conversation view instead of a terminal on it, naming no backend.
      transport: b.transport || null,
      // Whose rows this backend drives (#568, #670): the owner's id for a driver, null otherwise. The renderer
      // pairs a session's owner with its drivers through this field — the Resume dialog's View field — and
      // names no backend doing it.
      transcriptsOf: b.transcriptsOf || null,
      // The short name of how a driver opens its owner's rows (#761), e.g. 'GUI'; null for a backend that is not one.
      modeLabel: b.modeLabel || null,
      // Which images a turn of such a session may carry (#662): `{ types, maxBytes }`, or null for none. The
      // conversation view offers attaching only where this is set and refuses what it does not allow.
      imageInput: (b.rpc && b.rpc.imageInput) || null,
      // Whether a `!` line typed into such a session runs in a shell (#643, #786): by the runtime or by the app.
      // The composer shows its shell mode only where this is set (#788).
      shellLines: !!(b.rpc && (typeof b.rpc.shellCommand === 'function' || typeof b.rpc.shellLineResult === 'function')),
      modelDiscovery: typeof b.listModels === 'function',
      resourceDiscovery: typeof b.listResources === 'function',
      // Is the binary actually installed? Settings shows the reason instead of letting the user enable
      // a backend whose first launch then dies with a raw shell error.
      available: b.available !== false, unavailableReason: b.unavailableReason || null,
      // Can this backend fork a session? The sidebar hides the Fork button when it cannot — offering
      // it launches an unrelated empty session, which is worse than not offering it.
      supportsFork: b.supportsFork === true || (!!b.isProfile),
      // Does this backend have subagents (#230)? The renderer gates the subagent sidebar settings on it —
      // like usage/integrations above, the DECLARATION has to cross IPC or the gate is always false.
      supportsSubagents: b.supportsSubagents === true,
      // A standing gotcha the user cannot see from inside the app (Pi: a stored OAuth login silently
      // beats an injected key). Rendered on the backend's settings page.
      caveat: b.caveat || null,
      // How long this CLI needs before it can accept input at all (Hermes: ~12s of Python imports).
      // The handoff seeding path waits it out instead of pasting into a process that cannot hear it.
      seedGraceMs: Number(b.seedGraceMs) || 0,
      // Does this CLI report its own session as live before it can have taken any input (#640)? Where it
      // does, the seeding path waits for that report rather than for a quiet spell, which on a CLI that
      // pauses mid-startup arrives seconds too early.
      announcesSessionReady: !!b.announcesSessionReady,
      // Can this backend report a quota, and is that figure live (#191)? The DECLARATION crosses IPC;
      // the fetch stays in main. Settings offers a status-bar checkbox only for backends that say yes —
      // Hermes and Pi have no quota at all, so they never get a control that could never show a value.
      // `read` says whether that reading is shown now (#885): the owner's switch OR a launchable driver's.
      usage: b.usage ? { live: !!b.usage.live, read: usageRead.has(b.id) } : null,
      // Backend-owned extras that are not launch options (#212) — Claude's attention hook patches its
      // own settings.json, so it belongs to Claude and not to a generic app section. The DECLARATION
      // crosses IPC, exactly like `usage` above: the settings panel renders what is declared and names
      // no backend. A backend without integrations sends null and gets no section.
      integrations: backends.integrationsOf(b),
      // Which env-var family this CLI reads its endpoint from (#212), or null. The profile editor shows
      // its Endpoint fields only for a base that declares one — it used to ask whether the id was
      // `claude`. A TEMPLATE always sends null: `profileToDescriptor` builds an explicit field list and
      // does not carry this (nor `integrations`, nor `description`). That is fine and not an oversight —
      // the editor asks the BASE, off the built-ins, never the template's own descriptor.
      endpointEnv: b.endpointEnv || null,
      // What this backend can do, one answer per catalog row (#439). Declared on the descriptor and
      // normalised here, exactly like `usage` and `integrations`: the DECLARATION crosses IPC and the
      // renderer draws whatever arrived, so a new backend is complete without touching the renderer.
      capabilities: backendCapabilities.answersFor(b),
    })),
    // The rows themselves, once per payload rather than once per backend — labels and descriptions live
    // in the core so the renderer holds no capability table of its own.
    capabilityCatalog: backendCapabilities.catalogForRenderer(),
    defaultLaunchTarget: backends.getDefaultLaunchTarget(),
  };
});

// Can this session be forked RIGHT NOW?
//
// Claude accepts `--session-id`, so the id we launched under IS its id — forking it always works. Codex,
// Hermes and Pi NAME THEIR OWN sessions, and we only adopt that name once they have written their store
// record, i.e. after the first turn. Before that, the only id we hold is our own, which means nothing to
// them: `pi --fork <our-uuid>` answers "No session found" and the user gets a dead tab.
//
// So: ask the backend whether it knows this session. If it does not, say why — the fix is one message.
ipcMain.handle('backend-can-fork', (_event, sessionId) => {
  if (!sessionId) return { ok: false, reason: 'Unknown session.' };

  const live = activeSessions.get(sessionId);
  const mapped = sessionBackends.get((live && live.realSessionId) || sessionId);
  let backendId = mapped && mapped.backendId;
  if (!backendId) {
    try {
      const row = getCachedSession(sessionId);
      backendId = row && row.backendId;
    } catch { /* cache unavailable */ }
  }
  const backend = backends.get(backendId || 'claude');
  if (!backend) return { ok: false, reason: 'Unknown backend.' };

  if (backend.supportsFork !== true) {
    return { ok: false, reason: `${backend.label || backend.id} cannot fork a session.` };
  }
  // A backend that names its own sessions must actually HAVE this one in its store — asked of whoever keeps
  // that store, which for a backend that only drives another's binary is the owner (#568).
  const recordOwner = backends.recordOwnerOf(backend);
  if (recordOwner && typeof recordOwner.liveRefFor === 'function') {
    let known = null;
    try { known = recordOwner.liveRefFor(sessionId); } catch { known = null; }
    if (!known) {
      return {
        ok: false,
        reason: `${backend.label || backend.id} has not written this session yet — it names its own sessions, `
          + 'and only records one once the agent has answered. Send it a message first, then fork.',
      };
    }
  }
  return { ok: true };
});

// A path a DIFFERENT agent can read, for the handoff route where a fresh session reads the old one.
//
// Backends declare how their transcript is reachable (`transcriptAccess`), because it is a property of
// the backend, not a quirk of Hermes: 'file' = it is on disk, hand over the path; 'export' = it lives in
// a store with no file, so we write it out. Any future db-backed backend declares 'export' and works.
//
// The export is a temp file (plain markdown — an agent reads that better than raw rows) and is cleaned
// up when the app quits. It contains the conversation, which is exactly what the user is asking a fresh
// agent to read, so nothing is exposed that they did not just ask for.
ipcMain.handle('handoff-transcript-path', (_event, sessionId) => {
  if (!sessionId) return { ok: false, reason: 'Unknown session.' };

  let row = null;
  try { row = getCachedSession(sessionId); } catch { /* cache unavailable */ }
  if (!row) return { ok: false, reason: 'This session is not in the cache yet.' };

  const backend = backends.get(row.backendId || 'claude');
  const access = (backend && backend.transcriptAccess) || 'file';

  if (access === 'file') {
    const filePath = row.filePath
      || (row.folder ? path.join(PROJECTS_DIR, row.folder, sessionId + '.jsonl') : null);
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, reason: 'This session has no transcript file on disk (yet).' };
    }
    return { ok: true, path: filePath };
  }

  // 'export': the backend hands us its messages and we write them out.
  if (typeof backend.readMessages !== 'function') {
    return { ok: false, reason: `${backend.label || row.backendId} cannot expose this session's transcript.` };
  }
  let entries;
  try { entries = backend.readMessages(sessionId) || []; } catch (err) { return { ok: false, reason: readableError(err, "This session's transcript could not be read.", log) }; }
  if (!entries.length) return { ok: false, reason: 'This session has no messages to read.' };

  try {
    const dir = path.join(app.getPath('temp'), 'switchboard-handoff');
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.md`);
    const body = entries.map(e => {
      const role = (e.message && e.message.role) || 'unknown';
      const text = (e.message && typeof e.message.content === 'string') ? e.message.content : '';
      return `## ${role}\n\n${text}\n`;
    }).join('\n');
    fs.writeFileSync(out, `# Transcript — session ${sessionId}\n\n${body}`, 'utf8');
    handoffExports.add(out);
    return { ok: true, path: out, exported: true };
  } catch (err) {
    return { ok: false, reason: readableError(err, 'The transcript could not be written out.', log) };
  }
});

ipcMain.handle('session-backends-get-all', () => {
  return sessionBackends.getAll();
});

// --- IPC: user Axis-A profiles (Phase 2, T-2.1). Kebab-case.
ipcMain.handle('profiles-list', () => {
  return { profiles: profiles.list(), defaultProfileId: profiles.getDefault() };
});
ipcMain.handle('profiles-save', (_event, payload) => {
  const { profile, allowSecrets } = payload || {};
  // Secret hardening (T-2.4): a value that looks like a pasted raw key is rejected unless the user
  // explicitly acknowledged it. Auth belongs in a $VAR ref, never on disk (§5.2).
  return profiles.save(profile, { allowSecrets: !!allowSecrets });
});
// Check a template WITHOUT writing it. The editor stages its changes now and they are only committed by
// Save Settings — but the checks that matter (a raw secret, a host-key leak) must still happen while the
// user is looking at the dialog, not minutes later when they press Save somewhere else. Same validator,
// no side effects.
ipcMain.handle('profiles-validate', (_event, payload) => {
  const { profile, allowSecrets } = payload || {};
  const res = profiles.validateProfile(profile, { allowSecrets: !!allowSecrets });
  return res.ok
    ? { ok: true, profile: res.profile }
    : { ok: false, error: res.error, secretKeys: res.secretKeys, leak: res.leak };
});
ipcMain.handle('profiles-delete', (_event, id) => {
  return profiles.remove(id);
});
ipcMain.handle('profiles-set-default', (_event, id) => {
  return profiles.setDefault(id == null ? null : id);
});
// Which host env vars a profile's `$VAR` refs actually resolve to right now — drives the editor's
// live "resolves ✓ / not set ✗" badge per env row (UX#3) so a missing key surfaces in the editor
// instead of as a cryptic auth failure on first launch. Returns only presence, never the VALUES.
ipcMain.handle('env-refs-check', (_event, names) => {
  const out = {};
  if (Array.isArray(names)) {
    for (const n of names) {
      if (typeof n === 'string' && n) out[n] = typeof process.env[n] === 'string' && process.env[n] !== '';
    }
  }
  return out;
});

// --- IPC: project tags (#98) ---
ipcMain.handle('project-tags-get', (_event, projectPath) => {
  return getProjectTags(projectPath);
});
ipcMain.handle('project-tags-set', (_event, payload) => {
  const { projectPath, tags } = payload || {};
  // Colour now lives on the tag def (#138), and setProjectTags upserts it — so a
  // recolour here reaches every project at once, without touching session tags of
  // the same name, which are a separate vocabulary.
  return setProjectTags(projectPath, tags);
});
ipcMain.handle('project-tags-list-all', () => {
  return listAllProjectTags();
});
ipcMain.handle('project-tags-all', () => {
  return getAllProjectTags();
});

// --- IPC: tag definitions (#138) ---
// A tag is an entity: it can exist unassigned, be renamed, recoloured, hidden,
// disabled and deleted. `kind` keeps project and session vocabularies apart.
// Every handler returns { ok, error? } so the renderer can surface the reason —
// notably "a tag with that name already exists" on rename.
ipcMain.handle('tag-defs-list', (_event, kind) => {
  try { return { ok: true, tags: listTagDefs(kind) }; } catch (err) { return { ok: false, error: readableError(err, 'The tag store could not be reached.', log) }; }
});
ipcMain.handle('tag-def-create', (_event, kind, name, color) => {
  try { return createTagDef(kind, name, color); } catch (err) { return { ok: false, error: readableError(err, 'The tag store could not be reached.', log) }; }
});
ipcMain.handle('tag-def-rename', (_event, kind, oldName, newName) => {
  try { return renameTagDef(kind, oldName, newName); } catch (err) { return { ok: false, error: readableError(err, 'The tag store could not be reached.', log) }; }
});
ipcMain.handle('tag-def-color', (_event, kind, name, color) => {
  try { return setTagDefColor(kind, name, color); } catch (err) { return { ok: false, error: readableError(err, 'The tag store could not be reached.', log) }; }
});
ipcMain.handle('tag-def-flags', (_event, kind, name, flags) => {
  try { return setTagDefFlags(kind, name, flags || {}); } catch (err) { return { ok: false, error: readableError(err, 'The tag store could not be reached.', log) }; }
});
ipcMain.handle('tag-def-delete', (_event, kind, name) => {
  try { return deleteTagDef(kind, name); } catch (err) { return { ok: false, error: readableError(err, 'The tag store could not be reached.', log) }; }
});

// --- IPC: rename-session ---
ipcMain.handle('rename-session', (_event, sessionId, name) => {
  name = nameAfterRename(getMeta(sessionId), name);
  setName(sessionId, name);
  // Update search index title to include the new name
  const cached = getCachedSession(sessionId);
  const summary = cached?.summary || '';
  // The name is stored; a title that could not be written now comes with the session's next report.
  try { updateTurnTitle(sessionId, (name || cached?.aiTitle ? `${name || cached.aiTitle} ` : '') + summary); } catch (err) { log.warn(`[search] a new title was not indexed: ${err.code || err.message}`); }
  return { name };
});

// --- IPC: archive-session ---
// Read a transcript jsonl into { entries } for the viewer IPCs below (#79).
// Async read — a large transcript must not block the main process. Unparsable
// lines are skipped.
async function readJsonlEntries(jsonlPath) {
  try {
    const content = await fs.promises.readFile(jsonlPath, 'utf-8');
    const entries = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch {}
    }
    return { entries };
  } catch (err) {
    return { error: readableError(err, 'That transcript could not be read.', log) };
  }
}

function normalizeTranscriptResult(backend, result) {
  if (!result || result.error || !Array.isArray(result.entries)) return result;
  if (!backend || typeof backend.normalizeTranscriptEntries !== 'function') return result;
  try {
    return { ...result, entries: backend.normalizeTranscriptEntries(result.entries) || [] };
  } catch (err) {
    return { error: readableError(err, 'That transcript could not be read.', log) };
  }
}

ipcMain.handle('read-session-jsonl', async (_event, sessionId) => {
  const row = getCachedSession(sessionId);
  if (!row) return { error: 'Session not found in cache' };

  // An Axis-A profile runs the same binary into the same store, so it reads like Claude. Only an
  // Axis-B backend owns a store of its own.
  const backendId = row.backendId || 'claude';
  const b = backends.get(backendId);

  // A backend whose transcript is NOT a plain text file EXPORTS its messages instead of being read as
  // JSONL — Hermes (a DB with no file) and agy (a binary SQLite/protobuf `.db`). This must come BEFORE
  // the `filePath` branch: agy's `.db` IS a discovered file, so reading it as JSONL yields garbage, and
  // handing that path to a fresh agent (handoff) hands over a binary blob. Backend-neutral — keyed on
  // `transcriptAccess`, no hardcoded id. Without it the viewer and the handoff pre-fill (#148) break.
  if (((b && b.transcriptAccess) || 'file') !== 'file' && typeof b.readMessages === 'function') {
    try {
      return normalizeTranscriptResult(b, { entries: b.readMessages(sessionId) || [] });
    } catch (err) {
      return { error: readableError(err, 'That transcript could not be read.', log) };
    }
  }

  // Claude's transcripts live at PROJECTS_DIR/<folder>/<id>.jsonl; another file backend records its own
  // absolute path (v11) — reconstructing Claude's layout for it would read the wrong file.
  if (row.filePath) return normalizeTranscriptResult(b, await readJsonlEntries(row.filePath));

  // An Axis-B backend with its own store but no file and no exporter: say so, don't ENOENT at the user.
  if (b && b.axis === 'B') {
    return { error: `${b.label || backendId} keeps this session in its own store, not in a transcript file — there is nothing to show here.` };
  }
  const folder = row.folder || getCachedFolder(sessionId);
  if (!folder) return { error: 'Session not found in cache' };
  return normalizeTranscriptResult(b, await readJsonlEntries(path.join(PROJECTS_DIR, folder, sessionId + '.jsonl')));
});

// A subagent row's transcript, resolved through its BACKEND (#233) — the same way read-session-jsonl
// resolves a top-level one. Both subagent handlers used to call Claude's resolveJsonlPath directly, which
// was harmless only because Claude is the sole backend declaring supportsSubagents (#230): the first
// other one would have resolved to a path under Claude's store. `transcriptPathFor` (#211) is the hook
// that answers this, and Claude's reconstructs from folder + parent id + agent id exactly as before.
const { resolveSubagentFile: resolveSubagentFileWith } = require('./session/subagent-transcript');
const { followSubagentFile } = require('./session/subagent-tail');
const resolveSubagentFile = (parentSessionId, agentId) =>
  resolveSubagentFileWith({ backends, getCachedSession }, parentSessionId, agentId);

ipcMain.handle('read-subagent-jsonl', async (_event, parentSessionId, agentId) => {
  const resolved = resolveSubagentFile(parentSessionId, agentId);
  if (resolved.error) return { error: resolved.error };
  const b = backends.get(resolved.backendId);
  // A backend that EXPORTS its transcript (agy's binary `.db`, #739) is read through `readMessages`, the
  // same branch read-session-jsonl takes for a top-level row — never handed to the JSONL reader.
  if (((b && b.transcriptAccess) || 'file') !== 'file' && typeof b.readMessages === 'function') {
    try {
      return normalizeTranscriptResult(b, { entries: b.readMessages(resolved.sessionId) || [] });
    } catch (err) {
      return { error: readableError(err, 'That transcript could not be read.', log) };
    }
  }
  // Read the way the parent's history is read (#705): through the owning backend's normaliser.
  return normalizeTranscriptResult(b, await readJsonlEntries(resolved.filePath));
});

ipcMain.handle('list-subagents', (_event, parentSessionId) => {
  return getCachedByParent(parentSessionId).map(r => ({
    sessionId: r.sessionId,
    agentId: r.agentId,
    subagentType: r.subagentType,
    description: r.description,
    modified: r.modified,
    messageCount: r.messageCount,
  }));
});

// ── Subagent live-tail watchers ──────────────────────────────────────────────

ipcMain.handle('start-subagent-watch', (_event, parentSessionId, agentId) => {
  const resolved = resolveSubagentFile(parentSessionId, agentId);
  if (resolved.error) return { error: resolved.error };
  const filePath = resolved.filePath;
  // The lines are drawn the way a reopen draws them (#717), through the owning backend's normaliser over the
  // whole file — `src/session/subagent-tail.js` says why.
  const backend = backends.get(resolved.backendId);
  // A byte tail of an exported transcript is not a transcript (#739: agy's `.db` is binary). Declined, and
  // the viewer then draws no live marker and polls nothing.
  if (((backend && backend.transcriptAccess) || 'file') !== 'file') {
    return { error: `${backend.label || backend.id} cannot follow a subagent transcript live.` };
  }
  // A file rewritten in place rather than appended to is answered with every entry and `reset`, and the view
  // redraws — `followSubagentFile` says how a rewrite is told apart.
  const follower = followSubagentFile(filePath, backend && backend.normalizeTranscriptEntries);

  const watchId = ++subagentWatcherSeq;

  function readNewEntries() {
    try {
      const update = follower.poll();
      if (update && mainWindow && !mainWindow.isDestroyed()) {
        if (update.reset) log.info(`[subagent-watch] transcript rewritten, redrawing watchId=${watchId} agentId=${agentId}`);
        mainWindow.webContents.send('subagent-watch-event', { parentSessionId, agentId, entries: update.entries, reset: update.reset });
      }
    } catch {}
  }

  // fs.watchFile gives reliable polling on Linux where inotify can be unreliable for JSONL appends
  fs.watchFile(filePath, { interval: 1000, persistent: false }, readNewEntries);

  // Store the listener fn so stop-subagent-watch / window-close can pass it to
  // fs.unwatchFile — without the reference Node removes ALL watchers for the
  // path, so two watches on the same file would kill each other (issue #76).
  subagentWatchers.set(watchId, { filePath, parentSessionId, agentId, listener: readNewEntries });
  log.info(`[subagent-watch] start watchId=${watchId} parent=${parentSessionId} agentId=${agentId}`);
  return { watchId };
});

ipcMain.handle('stop-subagent-watch', (_event, watchId) => {
  const entry = subagentWatchers.get(watchId);
  if (!entry) return { ok: false };
  fs.unwatchFile(entry.filePath, entry.listener);
  subagentWatchers.delete(watchId);
  log.info(`[subagent-watch] stop watchId=${watchId}`);
  return { ok: true };
});

ipcMain.handle('archive-session', (_event, sessionId, archived) => {
  const val = archived ? 1 : 0;
  setArchived(sessionId, val);
  return { archived: val };
});



// --- Terminal I/O: input, resize, redraw, flow control (#74), detach -> app/terminal/io.js ---
const terminalIo = require('./app/terminal/io');
terminalIo.init({ activeSessions, log, windowForSession: (sessionId) => detach.windowForSession(sessionId) });
terminalIo.registerIpc(ipcMain);


// Session transitions → session-transitions.js
const sessionTransitions = require('./session/session-transitions');
sessionTransitions.init({ PROJECTS_DIR, activeSessions, getMainWindow: () => mainWindow, log, rekeyMcpServer, rekeySessionBackend: sessionBackends.rekeySession,
  // #670: a re-key keeps the view the user chose for the session.
  copyOpener,
  // Spec 39: and the link between a review session and its caller, from both ends.
  rekeySpawnLinks,
  // #235: which backend spawned a live session — the launch overlay is what knows, so the subagent
  // dispatch asks it instead of reading a field an activeSessions entry never carries.
  getSessionBackend: (id) => sessionBackends.get(id),
  // #223: the clear claim a backend reported for one of this folder's live terminals, and the way to
  // consume it once it has been paired with a child.
  getClearClaim: (opts) => clearClaims.resolveSingleClaim(opts),
  releaseClearClaim: (tag) => clearClaims.releaseClaim(tag),
  // #193: persist a /clear child's provenance the moment the re-key resolves it (the scanner can't).
  // The kind is the caller's (#303): a terminal that simply reported a new id witnessed no cause, and
  // says 'terminal' rather than claiming a clear it did not see.
  recordLineage: (childId, folder, parentId, kind = 'clear') => setSessionLineage(childId, folder, parentId, kind) });
// Point the Claude backend's file-mode discovery at the app's actual projects dir (may differ from
// ~/.claude/projects when CLAUDE_DIR is overridden). The scanner adopts discoverSessions() in T-4.2.
try { require('./backends/claude').setRoots([PROJECTS_DIR]); } catch {}
// Give the registry access to user state (T-2.1): the `backendEnabled.<id>` flags + defaultLaunchTarget
// live in the global settings blob, user Axis-A profiles in profiles.json. backends.list() then returns
// built-ins ∪ profiles with their merged enabled flags.
backends.init({ getGlobalSettings: () => getSetting('global') || {}, profiles });
const backendModels = require('./app/backend-models');
backendModels.init({ backends, log });
backendModels.registerIpc(ipcMain);
const backendResources = require('./app/backend-resources');
backendResources.init({
  backends, shell, log,
});
backendResources.registerIpc(ipcMain);
// #632: which of another backend's resources a session takes over — the choices of "Resources from" (read
// by `backends-list` above) and the settings screen's preview of what a launch would get. Required at the
// top, beside the registry, because that handler reads it.
resourceSources.init({ backends });
resourceSources.registerIpc(ipcMain);
// #789 slice D: the static check of a project's external MCP server entries (command, variables, per-backend verdicts).
const externalMcpCheck = require('./app/external-mcp-check');
externalMcpCheck.init({ backends, getSetting, isForeignNetworkFile, log });
externalMcpCheck.registerIpc(ipcMain);
// #790, #977: the MCP server list behind the Marketplace: a page when it is first shown, a search on the user's click.
const mcpRegistry = require('./app/mcp-registry');
mcpRegistry.init({ log });
mcpRegistry.registerIpc(ipcMain);
// #977: installing one of them in a terminal tab, and what uv and pipx hold.
const mcpPackages = require('./app/mcp-packages');
mcpPackages.init({
  log,
  isForeignNetworkPath: (p) => isForeignNetworkFile(p),
  terminalShellIsWsl: (projectPath) => isWslShell(resolveShell(resolveTerminalShellProfileId(projectPath)).path),
  openTab: (tab) => windows.runInMainWindow('run-command-tab', tab),
  getSetting, setSetting, listSettings, getProjectStates, activeSessions,
});
mcpPackages.registerIpc(ipcMain);
const { detectSessionTransitions } = sessionTransitions;

// Set once quit begins so a still-pending debounced flush (or a late worker
// message) doesn't touch the DB after closeDb() — "The database connection is
// not open" on quit (#90).
let appQuitting = false;

// Transcripts we exported for a "let the new session read the old one" handoff. Temp files: they exist
// so another agent can read them once, and they do not outlive the app.
const handoffExports = new Set();
// --- Watching: Claude's projects dir, the other backends' stores, identity adoption -> src/watch/ ---
// appQuitting stays HERE (13 readers, across windows, spawn, the cache ctx and the lifecycle) and the
// modules take a getter — never the value: a captured false lets a late flush touch the DB after
// closeDb() (#90). liveStoreRef/liveBusy are the opposite case: `const` Maps, so the reference is passed
// straight through and main's PTY exit handler deletes from the very Maps adopt.js maintains.
const watchAdopt = require('./watch/adopt');
const watchProjects = require('./watch/projects');
const watchStores = require('./watch/stores');

watchAdopt.init({
  activeSessions,
  getMainWindow: () => mainWindow,
  // A store-derived busy edge is the ONLY source for the backends that name their own sessions, so a
  // window of its own hears nothing about them without this (#395) — and it is what writes the record
  // for them too (#396).
  sendTimelineSignal: recordAndRouteTimelineSignal,
  // Adoption moves a session onto the id its backend chose; the record's busy latch has to move with it,
  // exactly as adopt.js's own liveBusy does, or the turn spanning the move never ends.
  rekeyTimelineSession: (fromId, toId) => timeline.rekeySession(fromId, toId),
  rekeyMcpServer: (fromId, toId) => rekeyMcpServer(fromId, toId),
  // A tab whose conversation moved to a child row (a branch, a compression continuation) goes through the
  // same re-key a CLI-announced move does (#864), which already carries the timeline, the view and the window.
  rekeyLiveSession: (fromId, session, toId, origin, reason) => sessionTransitions.rekeyLiveSession(fromId, session, toId, origin, reason),
  // …and so does the view the user chose for the session (#670, `session_meta.opener`).
  copyOpener,
  // …and the link between a review session and its caller (spec 39), from both ends.
  rekeySpawnLinks,
  // "No record for this session" is published as a state rather than sent as a toast (#460) — the tab
  // it explains stays blank for as long as the session lives.
  noteMissingStoreRecord: (sessionId, message) => storeRecordNotice.notice(sessionId, message),
  clearMissingStoreRecord: (sessionId) => storeRecordNotice.clear(sessionId),
  backends,
  sessionBackends,
  log,
});
watchProjects.init({
  projectsDir: PROJECTS_DIR,
  getAppQuitting: () => appQuitting,
  indexWorker,
  detectSessionTransitions,
  log,
});
watchStores.init({
  backends,
  getAppQuitting: () => appQuitting,
  indexWorker,
  log,
});

// The PTY exit handler drops a dead session's claim from these; nothing else in main touches them.
const { liveStoreRef, liveBusy } = watchAdopt;
const { startProjectsWatcher, stopProjectsWatcher } = watchProjects;
const { startBackendWatchers, stopBackendWatchers } = watchStores;

// This wiring sits HERE, after watch/adopt.js has been destructured, and not up at the handler it
// registers: init() PASSES liveStoreRef/liveBusy, so it reads them at call time. Placed earlier it
// throws "Cannot access 'liveStoreRef' before initialization" and the app comes up with no window.
// Registration order does not matter to Electron — a handler only runs when the renderer calls it.
// --- The spawn: open-terminal -> app/terminal/spawn.js ---
// The crossroads of the nine: it mutates watch/adopt.js's live maps on exit, calls variables.js's secret
// cleanup, asks settings.js for the cascade. Everything main.js still owns goes in as a reference or a
// getter — never a captured value.
// #568: a session DRIVEN over a runtime protocol rather than watched in a PTY. The pipe, the ops it turns
// into and the IPC the conversation view talks to; spawn.js hands it the child and gets back a PTY-shaped
// process, so the stop, the quit and the re-key paths never learn there are two kinds of session.
// #731: what the user already allowed for a session or a project, so a question answered once is not put again.
// Through the settings module's write door, so a project rule is scrubbed and pushed like any other save.
const approvalMemory = require('./app/approval-memory');
approvalMemory.init({
  db: { getSetting, setSetting },
  persistSettingsBlob: (key, value) => settings.persistSettingsBlob(key, value),
  broadcastSettingsChanged: () => broadcastSettingsChanged(),
  log,
});
// Idle maintenance (spec 45): what a pipe-driven session does while it sits idle. Before the module that reports to it.
const idleMaintenance = require('./app/idle-maintenance');
idleMaintenance.init({
  effectiveSettings: (projectPath) => settings.effectiveSettings(projectPath),
  capabilityOf: (handle) => {
    const descriptor = backends.get(handle.backendId);
    // The session's own environment, for a backend whose answer depends on where it runs (a profile's agent directory).
    return descriptor && typeof descriptor.idleMaintenance === 'function'
      ? descriptor.idleMaintenance({ env: typeof handle.env === 'function' ? handle.env() : null })
      : null;
  },
  // The settings screen has no session to ask: every backend that leaves the refresh to its runtime says so (#861).
  runtimeWarmNotes: () => backends.list()
    .filter((b) => b.status === 'ready' && b.enabled && typeof b.idleMaintenance === 'function')
    .map((b) => ({ backendId: b.id, label: b.label, answer: b.idleMaintenance() }))
    .filter((r) => r.answer && r.answer.warmBy && r.answer.warmNote)
    .map((r) => ({ backendId: r.backendId, label: r.label, note: String(r.answer.warmNote) })),
  recordLifecycle: (id, kind, label, detail) => timeline.recordLifecycle(id, kind, label, detail),
  recordMaintenance: (turn) => { if (turn.sessionId) recordMaintenanceTurn(turn); },
  // The session's own override, kept with its id so a resumed session runs on what the user last picked (spec 45, O2).
  loadOverride: (sessionId) => getIdleOverride(sessionId),
  saveOverride: (sessionId, overrides) => setIdleOverride(sessionId, overrides),
  // The switch in the status bar (#989): shown where maintenance is in use, and the same in every window.
  globalMode: () => settings.effectiveSettings(null).idleMaintenanceMode,
  onPauseChanged: (state) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('idle-maintenance-pause-changed', state);
  },
  log,
});
idleMaintenance.registerIpc(ipcMain);

// Live MCP reload (spec 50): which running sessions owe their backend a reload and when it is applied. It hears the same
// edges as the idle schedule; the trigger (settings) and the dialog's action reach it through `requestReload` /
// `noteSettingsChanged`. Before the module that reports to it.
const mcpReload = require('./app/mcp-reload');
mcpReload.init({
  capabilityOf: (handle) => {
    const descriptor = backends.get(handle.backendId);
    return descriptor && typeof descriptor.mcpReload === 'function' ? descriptor.mcpReload() : null;
  },
  // The list the launch would compose for this session now, from the launch's own composer.
  desiredRows: (handle) => {
    const descriptor = backends.get(handle.backendId);
    if (!descriptor) return null;
    return mcpInject.rowsForRunningSession({
      backend: descriptor, getSetting, projectPath: handle.projectPath,
      getEnv: () => (typeof handle.env === 'function' ? handle.env() : null), log,
    }).rows;
  },
  settingsOwnerOf: (projectPath) => settingsOwnerPath(projectPath),
  // Prune is fixed at launch: only a backend that has the hook has a setting to restart for.
  prunes: (handle) => { const descriptor = backends.get(handle.backendId); return !!descriptor && descriptor.providesMcpPrune === true; },
  log,
});

// What a session's own agent may ask about its context (#963, spec 56): the figures, and a compaction after its turn. It hears the
// same edges as the idle schedule. Before the module that reports to it.
const sessionContext = require('./app/session-context');
sessionContext.init({
  effectiveSettings: (projectPath) => settings.effectiveSettings(projectPath),
  canCompact: (handle) => {
    const descriptor = backends.get(handle.backendId);
    const answer = descriptor && typeof descriptor.idleMaintenance === 'function'
      ? descriptor.idleMaintenance({ env: typeof handle.env === 'function' ? handle.env() : null }) : null;
    return !!answer && answer.compact === true;
  },
  liveContextOf: (sessionId) => agentRpc.liveContextOf(sessionId),
  storedContextOf: (sessionId) => {
    const row = getCachedSession(sessionId);
    const figures = row ? sessionCache.contextFiguresOf(row, { reportedWindowOf: getReportedWindow }) : null;
    return figures ? { ...figures, at: Date.parse(row.lastInputAt) || null } : null;
  },
  consent: agentConsent,
  titleOf: (sessionId) => {
    const row = getCachedSession(sessionId) || {};
    return String((getMeta(sessionId) || {}).name || row.aiTitle || row.summary || '').slice(0, 80);
  },
  recordLifecycle: (id, kind, label, detail) => timeline.recordLifecycle(id, kind, label, detail),
  recordTurn: (turn) => recordMaintenanceTurn(turn),
  log,
});

const agentRpc = require('./app/agent-rpc');
agentRpc.init({
  // A model switched in a running session moves the window its badge is read against (#865).
  notifyProjectsChanged: () => notifyRendererProjectsChanged(),
  // Each listener on its own: one that throws must not skip the others.
  onMaintenanceEdge: (report) => {
    try { sessionContext.track(report); } catch (err) { log.warn(`[session-context] an edge was not taken: ${err.message}`); }
    try { checkRun.track(report); } catch (err) { log.warn(`[check-run] an edge was not taken: ${err.message}`); }
    try { idleMaintenance.track(report); } catch (err) { log.warn(`[idle-maintenance] an edge was not taken: ${err.message}`); }
    try { mcpReload.track(report); } catch (err) { log.warn(`[mcp-reload] an edge was not taken: ${err.message}`); }
  },
  maintenanceTurnsOf: (sessionId) => getMaintenanceTurns(sessionId),
  // A message the app sent a session (#941), kept beside the maintenance turns so its line is marked on read-back.
  recordAppTurn: (turn) => { if (turn.sessionId) recordMaintenanceTurn(turn); },
  // The server dialog's "Reload servers" goes through the reload module (spec 50); agent-rpc cannot require it.
  requestMcpReload: (sessionId, opts) => mcpReload.requestReload(sessionId, opts),
  canReloadMcp: (sessionId) => mcpReload.canReload(sessionId),
  approvalMemory,
  getMainWindow: () => mainWindow,
  windowForSession: (sessionId) => detach.windowForSession(sessionId),
  activeSessions,
  getAppQuitting: () => appQuitting,
  // The re-key every live binding goes through, lazily for the same reason as the hook server's above.
  adoptSessionId: (tag, id) => sessionTransitions.adoptSessionId(tag, id),
  // …and the one delivery of a backend's own busy/idle/waiting report.
  deliverBindSignal: (sessionId, hook) => hooks.deliverBindSignal(sessionId, hook),
  // Where a file a session produced goes when nobody named a path (#643, `/export`), and the clipboard a
  // session may be asked to fill (#643, `/copy`) — through ctx like every other Electron part, so the
  // module stays loadable under `node --test`.
  dataDir: require('./db/connection').DATA_DIR,
  clipboard,
  // The shell a `!` line runs in when the runtime has none of its own (#786): the project's terminal profile,
  // the same answer a terminal opened there gets.
  shellFor: (cwd) => resolveShell(resolveTerminalShellProfileId(cwd)).path,
  log,
});
agentRpc.registerIpc(ipcMain);

// #755: opening a document an agent read — only a path this session's backend reported.
const documents = require('./app/documents');
documents.init({ shell, isSensitivePath, registryFor: (id) => agentRpc.documentRegistryOf(id), getGlobalSettings: () => getSetting('global') || {}, log });
documents.registerIpc(ipcMain);

// #924: the files of a session back to before one of its prompts, through its CLI, and the undo, which is the app's.
const fileRestore = require('./app/file-restore');
fileRestore.init({
  dataDir: require('./db/connection').DATA_DIR,
  restoreFiles: (id, point, opts) => agentRpc.restoreFiles(id, point, opts),
  restoreContext: (id, point) => agentRpc.restoreContext(id, point),
  sessionFree: (id) => agentRpc.filesAtRest(id),
  hold: (id) => agentRpc.holdForRestore(id),
  backgroundTasks: (id) => agentRpc.backgroundTasks(id),
  cwdOf: (id) => agentRpc.cwdOf(id) || (getCachedSession(id) || {}).projectPath || '',
  isForeignNetworkFile,
  log,
});
fileRestore.registerIpc(ipcMain);

// #834: the CPU and memory of a session's process tree, measured only when the session sidebar asks.
const processUsage = require('./app/process-usage');
processUsage.init({ activeSessions: () => activeSessions, log });
processUsage.registerIpc(ipcMain);

// The Flow tab of a session (#826, spec 46): a short-lived worker reads the transcript into one snapshot.
const flowRead = require('./app/session-flow');
flowRead.init({ getCachedSession, getSetting, reportedWindowOf: getReportedWindow, getTimelineEvents, liveWindowOf: (id) => agentRpc.liveWindowOf(id), launchedOptionsOf, getAppQuitting: () => appQuitting, log });
flowRead.registerIpc(ipcMain);

// What a session changed since the last review (#870, spec 47): the derived rows, the lineage timeline and the version
// control reads behind the session sidebar's Changes group and its Details window.
const sessionChanges = require('./app/session-changes');
sessionChanges.init({
  getCachedSession, getFolderLineage, getCachedByParent, getCachedByProjectPath, getSessionScopeRows,
  store: { getSessionChanges, addChangeEntry, setChangeStartSha, listChangeEntries, getChangesView, setChangesView },
  getVcsStatus: (cwd) => { const s = vcsPoll._scheduler(); return s ? s.getCached(cwd) : null; },
  onVcsStatus: (fn) => vcsPoll.onStatus(fn),
  followFolder: (key, cwd) => vcsPoll.followFolder(key, cwd),
  refreshFolder: (cwd) => { const s = vcsPoll._scheduler(); if (s) s.refresh(cwd); },
  getAppQuitting: () => appQuitting,
  log,
});
sessionChanges.registerIpc(ipcMain);
const flowExport = require('./app/flow-export');
flowExport.init({ BrowserWindow, dialog, getParentWindow: (sender) => BrowserWindow.fromWebContents(sender) || mainWindow, getAppVersion: () => app.getVersion(), log });
flowExport.registerIpc(ipcMain);

const spawn = require('./app/terminal/spawn');
spawn.init({
  getMainWindow: () => mainWindow,
  // The projects the user has (#862): a network path on one of their shares may be checked for existence.
  knownProjectPaths,
  // A question the CLI asks at start where no hook fires (#935): told through the same path a binding's
  // `waiting` edge takes, so the tab and the inbox say the session waits for the user.
  deliverBindSignal: (sessionId, hook) => hooks.deliverBindSignal(sessionId, hook),
  clearMissingStoreRecord: (sessionId) => storeRecordNotice.clear(sessionId),
  // Which window renders a given session (#2). Only `terminal-data` uses it; status and lifecycle
  // events keep going to the main window, where the sidebar and the attention inbox live.
  windowForSession: (sessionId) => detach.windowForSession(sessionId),
  // …and the record-only echo for the window that renders it (#395). Sends nothing when that window
  // IS the main one, so status still reaches main exactly once, through the channels above. It also
  // writes the session's own record on the way past (#396) — see recordAndRouteTimelineSignal.
  sendTimelineSignal: recordAndRouteTimelineSignal,
  // The record's busy latch, dropped where every other per-session map is dropped on exit.
  forgetTimelineSession: (sessionId) => timeline.forgetSession(sessionId),
  // …and the "no record for this session" marker (#460), for the same reason: a dead session explains
  // nothing, and a marker left behind would outlive the row it belongs to.
  clearStoreRecordNotice: (sessionId) => storeRecordNotice.clear(sessionId),
  // …and the lifecycle facts, which are not signals: a spawn and an exit each happen once, here.
  recordTimelineLifecycle: (sessionId, kind, label, detail) => timeline.recordLifecycle(sessionId, kind, label, detail),
  getAppQuitting: () => appQuitting,
  activeSessions,
  liveStoreRef,
  liveBusy,
  cleanPtyEnv,
  projectsDir: PROJECTS_DIR,
  backends,
  sessionBackends,
  getSetting,
  effectiveSettings,
  attentionHooksEnabled,
  classifyShellType,
  resolveArgvExecutable,
  resolveTerminalShellProfileId,
  resolveLauncherCwd,
  composeLauncherCommand,
  resolveSpawnEnv,
  getCachedSession,
  // #670: the view a session opens in, as the user chose it. Read before the launch record on a resume,
  // written only after a spawn that carried an explicit choice succeeded.
  getOpener,
  setOpener,
  // Spec 39: a resume of a review row reads its stored link back, so it stays a review.
  getSpawnedBy,
  cleanupSecretRefsForSession,
  ensureProjectAdded: (p, opts) => projects.ensureProjectAdded(p, opts),
  startMcpServer,
  shutdownMcpServer,
  // Spec 34: the app's own HTTP MCP endpoint, for the per-spawn injection's "own server" source.
  registerMcpHttpSession: (opts) => require('./servers/mcp-http').registerSession(opts),
  // #918: one access check per registration that has a group using it (null when cross-project access is off).
  projectAccessFor: (opts) => projectAccessWiring.forCaller(opts),
  // #507: the project-scoped reader behind the discovery tools, one per registration ({ projectPath, callerSessionId }).
  createDiscoveryReader: (scope) => require('./app/discovery-reader').createDiscoveryReader({ ...scope, getCachedSessions: getAllCached, turnIndex: { getTurnSession, getTurn, hasTurn, findTurnAt }, searchSessions: async (ids, query, limit) => (hasTurnSessions() ? searchClient.searchSessionsIn(ids, query, limit) : null), // an index not built yet is a failure, not "no hits"
    isSearchBuilding: () => searchFill.isPending(), isSearchPartial: () => searchRepair.isIndexing(searchIndexRepair[1]), getSessionMeta: getAllMeta, activeSessions, backends, handoffs, isForeignNetworkFile: (p) => isForeignNetworkFile(p), log }),
  // Spec 39: the review runner behind the review tools, one per registration ({ projectPath, callerTag }).
  createReviewRunner: (scope) => require('./app/review-runner').createReviewRunner({ ...scope, maxMs: Number(process.env.SWITCHBOARD_REVIEW_MAX_MS) || undefined, ctx: { listTargets: () => require('./backends/review-targets').reviewTargets(backends.list(), backends.launchableIds()), openTerminal: (...args) => spawn.openTerminal(...args), agentRpc, activeSessions, stopSession, timeline, linkSession: (childId, parentId, kind) => setSpawnedBy(childId, parentId, kind), storedModel: (backendId, projectPath) => { const b = backends.get(backendId); return b ? (spawn.spawnOptionsFor(b, projectPath, {}).model || '') : ''; }, storedOptions: (backendId, projectPath) => { const b = backends.get(backendId); return b ? spawn.spawnOptionsFor(b, projectPath, {}) : {}; }, listModels: (backendId) => backendModels.listModels(backendId, ''), notifyProjectsChanged: () => notifyRendererProjectsChanged(), getAppQuitting: () => appQuitting, log } }),
  // Spec 41 (#804): the task runner behind the tasks tools, one per registration ({ projectPath, callerTag }). The review's
  // effects plus the worktree service and the targets' own trust (O16: inherited from the caller's project).
  createTaskRunner: (scope) => require('./app/task-runner').createTaskRunner({ ...scope, maxMs: Number(process.env.SWITCHBOARD_TASK_MAX_MS) || undefined, ctx: { listTargets: () => require('./backends/review-targets').taskTargets(backends.list(), backends.launchableIds()), openTerminal: (...args) => spawn.openTerminal(...args), agentRpc, activeSessions, stopSession, timeline, linkSession: (childId, parentId, kind) => setSpawnedBy(childId, parentId, kind), storedModel: (backendId, projectPath) => { const b = backends.get(backendId); return b ? (spawn.spawnOptionsFor(b, projectPath, {}).model || '') : ''; }, storedOptions: (backendId, projectPath) => { const b = backends.get(backendId); return b ? spawn.spawnOptionsFor(b, projectPath, {}) : {}; }, listModels: (backendId) => backendModels.listModels(backendId, ''), notifyProjectsChanged: () => notifyRendererProjectsChanged(), getAppQuitting: () => appQuitting, log, checkouts: taskWorktrees, projectTrust: (backendId) => { const b = backends.get(backendId); return b && b.projectTrust ? b.projectTrust : null; }, trustRequired: (backendId) => { const b = backends.get(backendId); return !!(b && b.trustBeforeStart === true); } } }),
  // #952: the session's browser behind the browser tools, one per registration.
  createBrowser: (scope) => browserService.forSession(scope),
  // #954: and its SSH hosts.
  createSsh: (scope) => sshService.forSession(scope),
  // #963: and what it may ask about its own context; #1008: and about its usage limits, each where its backend can answer.
  createSessionContext: (scope) => sessionContext.forSession({
    ...scope,
    readsContext: backendCapabilities.normalizeAnswer(((backends.get(scope.backendId) || {}).capabilities || {}).contextFill).state !== 'no',
    usageLimits: usageLimits.forBackend(scope.backendId),
  }),
  // #973: and the reader of its project's documentation.
  createDocsReader: (scope) => docsReader.createDocsReader(scope),
  // #964: and the project check it runs, when it was started as one.
  isCheckSession: (launch) => checkRun.isCheck(launch),
  createCheck: (scope) => checkRun.forSession(scope),
  // #223 live re-binding: where a backend may put its per-spawn binding file (userData — never the
  // user's own CLI config), the URL its hook posts to, and the way to forget a dead terminal's claim.
  bindingDir: path.join(app.getPath('userData'), 'clear-bindings'),
  // #569: and where a backend may put the per-spawn prompt templates that let a session offer this
  // app's document conventions as commands of its own. A directory of its own, NOT `clear-bindings`:
  // two features sweeping one directory is how one deletes the other's file.
  promptTemplateDir: path.join(app.getPath('userData'), 'prompt-templates'),
  clearBindUrl: hooks.clearBindUrl,
  // #303: and the URL its ordinary turn hooks re-state "this terminal is that session" on.
  sessionBindUrl: hooks.sessionBindUrl,
  forgetClearClaims: (tag) => clearClaims.forgetTag(tag),
  // #568: the pipe a backend with a `transport` runs on instead of a PTY.
  startAgentProcess: (opts) => agentRpc.start(opts),
  // #912: the message queue of such a session, for a word from the app itself.
  agentRpc: { queueAppTurn: (id, msg) => agentRpc.queueAppTurn(id, msg), recheckAppTurns: (id) => agentRpc.recheckAppTurns(id) },
  log,
});
spawn.registerIpc(ipcMain);

// Which view a session opens in (#670): taking a stored choice back. Setting one is an open, and the spawn
// above stores it; the clear is the one write that is not a spawn.
// #804 T8 (spec 41): what the user can do with a task's row; the renderer names a session, main finds its worktree.
const taskActions = require('./app/task-actions');
taskActions.init({ checkouts: taskWorktrees, getCachedSession, activeSessions, liveSessionsIn: (p) => projects.liveSessionsIn(p), notifyProjectsChanged: () => notifyRendererProjectsChanged(), log });
taskActions.registerIpc(ipcMain);
const sessionView = require('./app/session-view');
sessionView.init({ getOpener, setOpener, notifyRendererProjectsChanged, log });
sessionView.registerIpc(ipcMain);

// #960: where in its transcript a hit of the sidebar's search is, and which hits have no transcript to open.
const searchPlace = require('./app/search-place');
searchPlace.init({ getCachedSession, backends, getTurn, searchSessionsIn: searchClient.searchSessionsIn, isForeignNetworkFile, log });
searchPlace.registerIpc(ipcMain);

// The Stats page's answer (#877, spec 48): the filter, the range, the folds and the payload. The worktree
// list is refreshed before every query (the sidebar build is not guaranteed to have run first).
const stats = require('./app/stats');
stats.init({
  getSetting, setSetting, log, backends, isForeignNetworkFile,
  now: () => new Date(),
  refreshKnownWorktrees: (paths, states) => require('./projects/known-worktree').refresh(paths, states),
  usageSampler,
  db: { getStatsPayload, getStatsFacets, getStatsFirstDate, getStatsProjectPaths, getUsageWindowFigures, getProjectStates, getProjectDisplayNames },
});
stats.registerIpc(ipcMain);
// The Stats page's export (#877, spec 48 V10): re-runs the page's query in full, asks the save dialog, writes through safe-write.
const statsExport = require('./app/stats-export');
statsExport.init({ stats, dialog, getParentWindow: (sender) => BrowserWindow.fromWebContents(sender) || mainWindow, log });
statsExport.registerIpc(ipcMain);


// --- IPC: app version ---
ipcMain.handle('get-app-version', () => app.getVersion());

// Build provenance (branch @ short-hash), stamped at build time by
// scripts/gen-build-info.js into build-info.json (bundled). Falls back to a live
// git read in dev, then to "unknown". Cached — read once.
let _buildInfo;
function readBuildInfo() {
  if (_buildInfo) return _buildInfo;
  try {
    _buildInfo = require('../build-info.json');
  } catch {
    try {
      const { execFileSync } = require('child_process');
      const g = (a) => execFileSync('git', a, { encoding: 'utf8', cwd: path.join(__dirname, '..') }).trim();
      _buildInfo = {
        branch: g(['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown',
        commit: g(['rev-parse', '--short', 'HEAD']) || 'unknown',
        dirty: g(['status', '--porcelain']).length > 0,
        builtAt: null,
      };
    } catch {
      _buildInfo = { branch: 'unknown', commit: 'unknown', dirty: false, builtAt: null };
    }
  }
  return _buildInfo;
}

// Version + runtime info for the settings "About" pane.
ipcMain.handle('get-about-info', () => ({
  version: app.getVersion(),
  build: readBuildInfo(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  v8: process.versions.v8,
  platform: process.platform,
  arch: process.arch,
}));

// --- App lifecycle -> app/lifecycle.js ---
// The composition root's last act: hand the module everything the boot and the teardown need. The
// teardown ORDER is load-bearing (appQuitting first, then flush, then terminate, then closeDb) and lives
// in the module with the reasons; main.js only supplies the pieces.
const lifecycle = require('./app/lifecycle');

// #430: the merge + reclaim pass. Wired here rather than inside lifecycle.js for the usual reason — the
// module takes the DB through ctx, so it stays loadable without Electron.
const dbUpkeep = require('./app/db-upkeep');
dbUpkeep.init({
  repairSearchIndex: () => searchRepair.run(),
  db: { freeSpace, optimizeSearchIndex, needsFullVacuum, incrementalVacuum, fullVacuum, autoVacuumMode },
  activeSessions,
  getAppQuitting: () => appQuitting,
  log,
});

const lifecycleCtx = {
  app,
  session,
  BrowserWindow,
  getMainWindow: () => mainWindow,
  setAppQuitting: (v) => { appQuitting = v; },
  activeSessions,
  cleanPtyEnv,
  log,
  // boot
  cleanupSecretRefs,
  // #223: the per-terminal binding files a backend wrote at spawn. Removed on PTY exit, but a crash or a
  // force-kill skips that — so sweep whatever survived, the way secret refs are swept.
  cleanupClearBindings: () => {
    const dir = path.join(app.getPath('userData'), 'clear-bindings');
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }   // never created: nothing to do
    let removed = 0;
    for (const name of names) {
      try { fs.unlinkSync(path.join(dir, name)); removed++; } catch { /* in use or already gone */ }
    }
    if (removed) log.info(`[clear-bind] swept ${removed} leftover binding file(s)`);
  },
  // #569: the same sweep for the per-spawn prompt-template directories. These are DIRECTORIES, not
  // files, so the removal is recursive — and it is the same reasoning as above: the PTY exit handler
  // removes one, and a crash or a force-kill (`npm run stop:dev` is one) never reaches that handler.
  cleanupPromptTemplates: () => {
    const dir = path.join(app.getPath('userData'), 'prompt-templates');
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }   // never created: nothing to do
    let removed = 0;
    for (const name of names) {
      try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); removed++; } catch { /* in use or already gone */ }
    }
    if (removed) log.info(`[prompt-templates] swept ${removed} leftover template directory/ies`);
  },
  migrateClaudeLaunchDefaults,
  migrateRetiredChoices,
  migrateSharedLaunchDefaults,
  buildMenu,
  createWindow,
  createTray: () => notifications.createTray(),
  startProjectsWatcher,
  startBackendWatchers,
  startAttentionHookServer,
  startLiveOwners: () => liveOwners.start(),
  startPresencePoll: () => presence.startSystemIdlePoll(),
  startDbUpkeep: () => dbUpkeep.start(),
  cleanStaleLockFiles,
  populateCacheViaWorker,
  startSearchFill: () => searchFill.start(),
  queueIndexSweep,
  applyAutoHide: (onStartup) => projects.applyAutoHide(onStartup),
  startTriggerWatcher: (opts) => require('./watch/trigger-watcher').start(opts),
  searchFtsRecreated: () => searchFtsRecreated,
  getSetting,
  SETTING_DEFAULTS,
  resolveShell,
  backends,
  ensureProjectAdded: (p, opts) => projects.ensureProjectAdded(p, opts),
  quoteArgvForShell,
  shellArgs,
  spawnChild: (cmd, args, opts) => require('child_process').spawn(cmd, args, opts),
  // teardown
  attentionHooksEnabled,
  removeClaudeAttentionHook,
  cleanupHandoffExports: () => {
    for (const file of handoffExports) {
      try { fs.unlinkSync(file); } catch { /* best effort */ }
    }
    handoffExports.clear();
  },
  shutdownAllMcp,
  destroyTray: () => notifications.destroyTray(),
  stopPresencePoll: () => presence.stopSystemIdlePoll(),
  stopVcsPoll: () => vcsPoll.stop(),
  stopIdleMaintenance: () => idleMaintenance.stop(),
  stopSessionContext: () => sessionContext.stop(),
  stopMcpReload: () => mcpReload.stop(),
  shutdownProjectAccess: () => projectAccessWiring.shutdown(),
  shutdownBrowser: () => browserService.shutdown(),
  stopForgeIssues: () => forgeIssues.stop(),
  stopProjectsWatcher,
  stopBackendWatchers,
  flushSessionBackends: () => sessionBackends.flushNow(),
  flushPendingReindex: () => sessionCache.flushPendingReindex(),
  terminateScanWorker: () => sessionCache.terminateScanWorker(),
  terminateIndexWorker: () => indexWorker.terminate(),
  terminateSessionFlow: () => flowRead.terminateAll(),
  stopDocsReader: () => docsReader.stop(),
  destroyFlowPdf: () => require('./app/flow-pdf').destroyPending(),
  shutdownSearchClient: () => searchClient.shutdown(),
  // Both viewer-side watches (#452): the per-file ones the panels hold and the plans-directory one
  // that keeps the list live.
  stopFileWatches: () => { fileWatch.closeAll(); plansMemory.stopWatchingPlansDirs(); },
  closeDb,
};

lifecycle.start(lifecycleCtx);
lifecycle.registerQuitHandlers(lifecycleCtx);
