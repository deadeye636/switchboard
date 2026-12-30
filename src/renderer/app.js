const statusBarInfo = document.getElementById('status-bar-info');
const statusBarUsage = document.getElementById('status-bar-usage');
const statusBarActivity = document.getElementById('status-bar-activity');
const terminalsEl = document.getElementById('terminals');
const sidebarContent = document.getElementById('sidebar-content');
const plansContent = document.getElementById('plans-content');
const placeholder = document.getElementById('placeholder');
const restoreProgressEl = document.getElementById('restore-progress');
const archiveToggle = document.getElementById('archive-toggle');
const starToggle = document.getElementById('star-toggle');
const searchInput = document.getElementById('search-input');
const terminalHeader = document.getElementById('terminal-header');
const terminalHeaderName = document.getElementById('terminal-header-name');
// `#terminal-header-id` was here and is gone (#358): the id is a string to copy, not to read, so it
// moved into the name's tooltip. The project took its place on the row, which is the fact that tells
// two sessions with the same summary apart.
const terminalHeaderProject = document.getElementById('terminal-header-project');
let headerRenaming = false; // true while a session name is being inline-renamed (issue #95, #358)
let activeRename = null;    // { el, sessionId, finish } for the edit that flag belongs to (#358)
const terminalHeaderStatus = document.getElementById('terminal-header-status');
const terminalHeaderShell = document.getElementById('terminal-header-shell');
const terminalVariablesBtn = document.getElementById('terminal-variables-btn');
const terminalStopBtn = document.getElementById('terminal-stop-btn');
const runningToggle = document.getElementById('running-toggle');
const todayToggle = document.getElementById('today-toggle');
const favoriteToggle = document.getElementById('favorite-toggle');
const projectTagFilters = document.getElementById('project-tag-filters');
const springCleaningBtn = document.getElementById('spring-cleaning-btn');
const planViewer = document.getElementById('plan-viewer');
const planPanel = new ViewerPanel(planViewer, {
  copyPath: true, copyContent: true,
  language: 'markdown', storageKey: 'markdownPreviewMode',
  onSave: (filePath, content, baseline) => window.api.savePlan(filePath, content, baseline),
});

// currentPlanContent, currentPlanFilePath, currentPlanFilename → plans-memory-view.js
const sessionFilters = document.getElementById('session-filters');
const searchBar = document.getElementById('search-bar');
const statsContent = document.getElementById('stats-content');
const statsViewer = document.getElementById('stats-viewer');
const statsViewerBody = document.getElementById('stats-viewer-body');
const projectsViewer = document.getElementById('projects-viewer');
const tasksViewer = document.getElementById('tasks-viewer');
const bookmarksViewer = document.getElementById('bookmarks-viewer');
const projectCheckViewer = document.getElementById('project-check-viewer');
const variablesAdminContent = document.getElementById('variables-admin-content');
const terminalArea = document.getElementById('terminal-area');
// `settingsViewer` was here. The overlay is gone (#365) — this page has no `#settings-viewer`, so the
// const would be null and every `.style.display` on it a TypeError.
const globalSettingsBtn = document.getElementById('global-settings-btn');
const addProjectBtn = document.getElementById('add-project-btn');
const resortBtn = document.getElementById('resort-btn');
const collapseAllToggle = document.getElementById('collapse-all-toggle');
const jsonlViewer = document.getElementById('jsonl-viewer');
const jsonlViewerTitle = document.getElementById('jsonl-viewer-title');
const jsonlViewerSessionId = document.getElementById('jsonl-viewer-session-id');
const jsonlViewerBody = document.getElementById('jsonl-viewer-body');
const timelineViewer = document.getElementById('timeline-viewer');
const timelineViewerTitle = document.getElementById('timeline-viewer-title');
const timelineViewerSessionId = document.getElementById('timeline-viewer-session-id');
const timelineViewerBody = document.getElementById('timeline-viewer-body');
const timelineSearchInput = document.getElementById('timeline-search-input');
const timelineKindFilter = document.getElementById('timeline-kind-filter');
const gridViewer = document.getElementById('grid-viewer');
const gridViewerCount = document.getElementById('grid-viewer-count');
const appLiveRegion = document.getElementById('app-live-region');
let gridViewActive = localStorage.getItem('gridViewActive') === '1';
// Project sorting (#17). Persisted in localStorage, render-synchronous.
//
// Two layers since #181. The SAVED value comes from Settings and is the fallback and the source of
// truth; the View menu in the sidebar sets an OVERRIDE that lives for this run of the app only — it is
// never written anywhere, so a restart is back to what Settings says. `projectSortMode` and
// `favoritesOwnList` are the EFFECTIVE values the renderers read: the override if there is one, the
// saved value otherwise.
let savedProjectSortMode = (() => {
  const m = localStorage.getItem('projectSortMode');
  return m === 'alpha' || m === 'manual' ? m : 'activity';
})();
// Favorites presentation: false = favorites pinned on top (block + divider);
// true ("Eigene Favoritenliste") = favorites only via the star filter, not pinned.
let savedFavoritesOwnList = localStorage.getItem('favoritesOwnList') === '1';
let sortOverride = null;   // { projectSortMode, favoritesOwnList } — this session only, never persisted
let projectSortMode = savedProjectSortMode;
let favoritesOwnList = savedFavoritesOwnList;
let projectOrder = (() => {
  try { const a = JSON.parse(localStorage.getItem('projectOrder')); return Array.isArray(a) ? a : []; }
  catch { return []; }
})();
const navigationEntry = performance.getEntriesByType?.('navigation')?.[0];
const isRendererReload = navigationEntry?.type === 'reload';

// Map<sessionId, { terminal, element, fitAddon, session, closed }>
const openSessions = new Map();
window._openSessions = openSessions;
// Sessions the user deliberately stopped/archived. onProcessExited suppresses the
// "exited (code 1) — re-click to relaunch" banner and the timed auto-close for these
// (both are meant for sessions that end on their own), and closes the tab cleanly.
const userStoppedSessions = new Set();
window._markUserStopped = (id) => { if (id) userStoppedSessions.add(id); };
let activeSessionId = sessionStorage.getItem('activeSessionId') || null;

// Visit history (#36). setActiveSession is the choke point every focus path funnels
// through — showSession, focusGridCard, tabs, the attention inbox — so recording
// here catches them all. `navigatingHistory` suppresses the record while a
// back/forward jump is in flight: without it the jump would append itself and
// destroy the forward tail, degrading back/forward into "toggle the last two".
const sessionHistory = createSessionHistory();
let navigatingHistory = false;

function setActiveSession(id) {
  // A picker palette captured ONE terminal when it opened (#207). Leaving it up across a session
  // switch would aim its Enter at the session the user just left, so it goes with the switch —
  // whatever caused it, keyboard or click. The command palette (#274) captured no terminal and is
  // often what CAUSED the switch, so it is exempt: closing it here would shut it on its own pick.
  if (id !== activeSessionId && typeof closePalette === 'function'
      && !(typeof paletteIsSessionless === 'function' && paletteIsSessionless())) {
    closePalette({ refocus: false });
  }
  activeSessionId = id;
  if (id) sessionStorage.setItem('activeSessionId', id);
  else sessionStorage.removeItem('activeSessionId');
  if (id && !navigatingHistory) visitSession(sessionHistory, id);
  // A detached window is named after the session it is showing (#325). No-op in the main window.
  if (typeof window.updateDetachedWindowTitle === 'function') window.updateDetachedWindowTitle();
  // Update file panel to show this session's open files/diffs
  if (typeof switchPanel === 'function') switchPanel(id);
  // Which sidebar is the active session's decides how closely its issues list is refreshed (#882).
  if (typeof sessionSidebarActiveChanged === 'function') sessionSidebarActiveChanged();
}

// The session an action that depends on focus is about (#473). ONE rule for all of them, so a second
// such action cannot answer the question differently.
//
// `activeSessionId` is the answer, and the DOM focus is not: `setActiveSession` above is the choke point
// every focus path funnels through — tabs, grid cards, pane focus, the attention inbox — so it stays
// right while the caret sits in the sidebar, a settings field or a plan view. A rule that read the
// focused element would go blank exactly when someone is reading a plan and decides to hand over. What
// keeps it unambiguous is not the rule but the row: an action built on this NAMES the session it means.
//
// Null when no session is active, or when the id no longer resolves — the caller is expected to drop the
// action rather than offer one that would fail on use.
function focusedActionSession() {
  if (!activeSessionId) return null;
  return sessionMap.get(activeSessionId) || (openSessions.get(activeSessionId) || {}).session || null;
}

// What the focused session TYPES INTO, for an action that inserts text — the four insert pickers, which
// the hotkey hands `(target, sessionId)` and which have nowhere to put their text without one (#489).
//
// Deliberately not derived from `focusedActionSession`: that answers "which session does the user mean"
// and resolves through `sessionMap`, which holds sessions whose CLI has exited and, in panes mode, ones
// that were never mounted. A picker needs something MOUNTED to type into, so this asks `openSessions` —
// the map that holds exactly the surfaces that exist — and answers null for everything else, which is
// what lets the action be ABSENT rather than fail on use.
//
// Two kinds of surface answer (#637). An xterm is one. A session with no terminal is the other: its
// surface is a text field, and what a picker needs of a terminal is only a rectangle to sit under and a
// way to hand the focus back — which is exactly what the conversation view's own anchor is, and it is
// asked for rather than rebuilt here, because the hotkey inside that view opens the same pickers with
// the same object and two anchors would drift.
function focusedActionTerminal() {
  if (!activeSessionId) return null;
  const entry = openSessions.get(activeSessionId);
  if (!entry || entry.closed) return null;
  if (entry.terminal) return { terminal: entry.terminal, sessionId: activeSessionId };
  const anchor = entry.conversation && entry.conversation.paletteAnchor;
  return anchor ? { terminal: anchor, sessionId: activeSessionId } : null;
}

// A history entry is navigable only while its session is still mounted — a closed
// or evicted session would otherwise be a dead jump target.
function sessionHistoryAlive(sessionId) {
  const entry = openSessions.get(sessionId);
  return !!entry && !entry.closed;
}

// Step through the visit history. Direction: -1 back, +1 forward.
function navigateSessionHistory(direction) {
  const target = direction < 0
    ? historyBack(sessionHistory, sessionHistoryAlive)
    : historyForward(sessionHistory, sessionHistoryAlive);
  if (!target || target === activeSessionId) return;
  navigatingHistory = true;
  try {
    if (gridViewActive) focusGridCard(target);
    else showSession(target);
  } finally {
    navigatingHistory = false;
  }
}
// Persist slug group expand state across reloads AND restarts (localStorage, so
// the "letzter Stand" collapse-default actually survives an app restart).
function getExpandedSlugs() {
  return new Set(readLsJson('expandedSlugs', '[]'));
}
function saveExpandedSlugs() {
  const expanded = [];
  document.querySelectorAll('.slug-group:not(.collapsed)').forEach(g => { if (g.id) expanded.push(g.id); });
  localStorage.setItem('expandedSlugs', JSON.stringify(expanded));
}
// Explicit per-project collapse state (keyed by projectPath) so the "last state"
// startup default also remembers top-level project headers — which otherwise only
// follow a render-time age heuristic and aren't persisted. { path: true|false }.
function getProjectCollapseState() {
  return readLsJson('projectCollapseState', '{}');
}
function setProjectCollapsed(projectPath, collapsed) {
  if (!projectPath) return;
  const s = getProjectCollapseState();
  s[projectPath] = !!collapsed;
  try { localStorage.setItem('projectCollapseState', JSON.stringify(s)); } catch { /* ignore */ }
}
let showArchived = false;
let showStarredOnly = false;
let showRunningOnly = false;
let showTodayOnly = false;
let showFavoritedProjectsOnly = false;
// Project tag filter (#98): AND multi-select of colored chips. activeProjectTagFilter
// holds the selected tags; projectTagMap is projectPath -> Set<tag> for matching.
let activeProjectTagFilter = new Set();
let projectTagMap = new Map();
// The same tags kept for display (#741): projectPath -> [{ tag, color }], read by the project second line.
let projectTagDisplayMap = new Map();
// Session tag filter (#164), in the SAME chip bar. A project tag drops whole projects; a session tag
// drops session rows and a project disappears as a consequence. Selected together they AND across the
// two kinds — "sessions tagged bug IN projects tagged kunde" — which is the reason they share one bar.
let activeSessionTagFilter = new Set();
let sessionTagMap = new Map();
let cachedProjects = [];
let cachedAllProjects = [];
// A project's user-set display name, reachable from a session that has no project object to hand — the
// terminal header, the session-bar tooltip and the attention inbox all name a project that way (#435).
// Keyed BOTH ways on purpose: by session id, which inherits main's canonical bucketing of one directory
// spelled two ways (#245), and by every raw spelling main put into a bucket, for a session that is not in
// one yet (a pending launch, a session `/clear` just re-keyed — #667). `projectDisplayNameIndex` in
// lib/project-name.js builds it. Re-derived by loadProjects, never edited in place.
let projectDisplayNames = { bySession: new Map(), byPath: new Map() };
let loadProjectsGen = 0; // bumped per loadProjects() call; stale responses bail (issue #75)
let activePtyIds = new Set();
let sortedOrder = []; // [{ projectPath, itemIds: [itemId, ...] }, ...] — single source of truth for sidebar order
let activeTab = 'sessions';
// The main-area admin views (they take over the workspace, hiding the terminal). Each carries a close × that
// returns to `previousTab` (#300). `previousTab` records the last NON-admin view left, so × never lands in
// another admin overlay — a single slot with the literal last tab would ping-pong between two admin tabs.
const ADMIN_TABS = ['variables', 'projects', 'stats'];
let previousTab = 'sessions';
let cachedPlans = [];
// The value the sidebar limits on until the boot has read the settings (below). It is NOT the default —
// that lives once, in SETTING_DEFAULTS (#237); this only has to be sane for the first paint, and the two
// must not drift, which test/settings-defaults.test.js pins.
let visibleSessionCount = 10;
let sessionMaxAgeDays = 3;
// The sidebar's startup fold (#278). `auto` folds a project whose newest session is older than
// sidebarCollapseAgeDays; `remember` is pure last state; `expanded`/`collapsed` force everything and are
// applied after the render by sidebar-collapse.js. `auto` is the default because it is what every install
// did before the mode existed — the heuristic used to run whatever the setting said.
let sidebarCollapseDefault = 'auto';
let sidebarCollapseAgeDays = 3;
let vcsChipEnabled = true;   // #277: master switch for the sidebar/card VCS chip (read by sidebar-vcs.js)
let vcsShowBadge = false;    // #277: show the branch/counts badge (default off — the glyph button alone opens the window)
let sidebarProjectSecondLine = false;   // #741: a line under each main project header (tag dots); default off
const pendingSessions = new Map(); // sessionId → { session, projectPath, folder }

// Sessions whose PTY has RUN AND EXITED while still pending (#290). A pending entry survives the exit on
// purpose — it is the row the user relaunches from when no transcript was ever written — but it must stop
// meaning "starting". The reconciliation in loadProjects only drops a pending entry once real session data
// appears, and for a backend that never recorded the session that never happens: the entry, and with it the
// `Running` chip and the running-first sort, would have outlived the process for the life of the window.
// Populated by the PTY-exit handler in shell/session-ipc.js. Cleared in four places, and it has to be all
// four or the marker outlives what it describes: the moment the id turns up in activePtyIds again (a
// relaunch — see pollActiveSessions), and alongside each of the three `pendingSessions.delete` sites
// (real data arrived below, the plain-terminal teardown, and the id re-key on adoption).
const launchExitedSessions = new Set();

/**
 * Is this session still on its way up — pending, and not already dead? The question every "running or
 * about to be" site asks (the status helper's last branch, the sidebar's sort and slug grouping, the
 * lineage rows). `pendingSessions.has()` alone answers it wrongly after an exit.
 */
function launchPending(sessionId) {
  return pendingSessions.has(sessionId) && !launchExitedSessions.has(sessionId);
}

// Inject a pending (not-yet-on-disk) session into the cached project lists so
// the sidebar shows it immediately. Shared by the new-session/new-terminal
// dialogs and the refresh reconcile loop (#79). The default list mirrors the
// backend's archive exclusion: don't inject an archived pending session there,
// or an otherwise-empty project looks non-empty and the sidebar's "all filtered
// out" guard drops the whole project (kept in the archived list so undo still
// works). Re-injection on refresh is deduped by sessionId.
// The group is the one main already holds for the directory, in whichever spelling its sessions carry
// (`findProjectGroup` in lib/project-name.js, #671) — a raw compare on the group's own spelling opened a
// second group for one directory spelled two ways. A spelling no group holds still opens a new one.
function injectPendingSession(session, projectPath, folder) {
  const lists = [cachedAllProjects, cachedProjects];
  for (const projList of [cachedProjects, cachedAllProjects]) {
    if (projList === cachedProjects && session && session.archived) continue;
    let proj = findProjectGroup(projList, projectPath, lists);
    if (!proj) {
      proj = { folder, projectPath, sessions: [] };
      projList.unshift(proj);
    }
    if (!proj.sessions.some(s => s.sessionId === session.sessionId)) {
      proj.sessions.unshift(session);
    }
  }
}

// Bridge functions for settings-panel.js
window._setVisibleSessionCount = (v) => { visibleSessionCount = v; };
window._setSessionMaxAge = (v) => { sessionMaxAgeDays = v; };
window._setSidebarCollapseDefault = (v) => { sidebarCollapseDefault = v; };
window._setSidebarCollapseAgeDays = (v) => { sidebarCollapseAgeDays = v; };
window._applyTerminalTheme = (themeName) => {
  currentThemeName = themeName;
  TERMINAL_THEME = getTerminalTheme();
  for (const [, entry] of openSessions) {
    if (entry.terminal) entry.terminal.options.theme = TERMINAL_THEME;   // a conversation view (#568) has none
    entry.element.style.backgroundColor = TERMINAL_THEME.background;
  }
};

// Cached copy of the global settings blob, kept in sync with the settings panel.
// Used for the attention alert sound and the next-attention hotkey binding.
let appGlobalSettings = {};

// What every caller of `getSessionHealth` passes (#620): the global handoff threshold. One reader of the
// setting, so the sidebar row, the grid card and the handoff dialog cannot judge one session differently.
function sessionHealthOptions() {
  return { handoffPercent: appGlobalSettings && appGlobalSettings.contextFillHandoffPercent };
}

// Whether a session row shows its context fill as text (#620, E4). Default ON: only an explicit false hides it.
function contextFillShown() {
  return !(appGlobalSettings && appGlobalSettings.showContextFill === false);
}

// What each session driven over a pipe runs in the background (#691): sessionId -> { shells, agents, other }.
// Main pushes it to THIS window whichever window renders the session, because the sidebar is here. The row
// asks `backgroundTaskCountFor`, which also carries the setting (`showBackgroundTasks`, default ON).
const backgroundTaskCounts = new Map();
function backgroundTaskCountFor(sessionId) {
  if (appGlobalSettings && appGlobalSettings.showBackgroundTasks === false) return null;
  const c = backgroundTaskCounts.get(sessionId);
  return c ? { ...c, total: c.shells + c.agents + c.other } : null;
}
if (window.api && typeof window.api.onAgentBackground === 'function') {
  window.api.onAgentBackground((sessionId, counts) => {
    const next = {
      shells: Number(counts && counts.shells) || 0,
      agents: Number(counts && counts.agents) || 0,
      other: Number(counts && counts.other) || 0,
    };
    const prev = backgroundTaskCounts.get(sessionId);
    const same = prev ? prev.shells === next.shells && prev.agents === next.agents && prev.other === next.other
      : !(next.shells + next.agents + next.other);
    if (same) return;
    if (next.shells + next.agents + next.other) backgroundTaskCounts.set(sessionId, next);
    else backgroundTaskCounts.delete(sessionId);
    // A task starts or ends a few times a turn at most, so the row is rebuilt rather than patched.
    if (typeof refreshSidebar === 'function') refreshSidebar();
  });
}

let nextAttentionBinding =
  typeof DEFAULT_NEXT_ATTENTION_BINDING !== 'undefined'
    ? DEFAULT_NEXT_ATTENTION_BINDING
    : { key: 'a', mod: true, shift: true, alt: false };

window._applyNotificationSettings = (settings) => {
  appGlobalSettings = settings || {};
  const override = appGlobalSettings.shortcuts && appGlobalSettings.shortcuts.nextAttention;
  if (override) nextAttentionBinding = override;
  // Sticky attention inbox (default on) — pure CSS, toggled on the scroll container.
  const sidebarContentEl = document.getElementById('sidebar-content');
  if (sidebarContentEl) {
    sidebarContentEl.classList.toggle('sticky-inbox', appGlobalSettings.stickyAttentionInbox !== false);
  }
  // #383: the pixel Sessions icon. Default off — the classic mark stays until it is turned on, so
  // this reads `=== true` rather than `!== false`.
  if (typeof applyPixelSessionIcon === 'function') {
    applyPixelSessionIcon(appGlobalSettings.pixelSessionIcon === true);
    updateSessionsTabWorking();
  }
  // #112: apply the subagent live-status toggle to the overlay right away.
  if (appGlobalSettings.subagentLiveStatus === false) {
    if (subagentActiveSessions.size) { subagentActiveSessions.clear(); refreshSessionStatusViews(); }
  } else {
    if (typeof window._liveSubagentParents === 'function') {
      for (const p of window._liveSubagentParents()) recomputeSubagentActive(p);
    }
  }
};

function getNextAttentionBinding() {
  return nextAttentionBinding;
}

// Live-apply the terminal right-click behavior (terminalRightClickMode lives in
// terminal-context-menu.js); takes effect on the next right-click, no relaunch.
window._applyTerminalRightClick = (mode) => {
  terminalRightClickMode = (typeof resolveRightClickMode === 'function')
    ? resolveRightClickMode(mode)
    : (mode || 'menu');
  // Leaving 'action-bar' mode: drop any open selection bar (#88).
  if (typeof closeSelectionBar === 'function') closeSelectionBar();
};
// Live-apply terminal mouse mode (setTerminalMouseReporting lives in
// terminal-manager.js). 'native' | 'select' (local left-drag select + native
// wheel) | 'off' (strip all mouse-tracking). Resets open terminals immediately.
window._applyTerminalMouseReporting = (mode) => { if (typeof setTerminalMouseReporting === 'function') setTerminalMouseReporting(mode); };
let searchMatchIds = null; // null = no search active; Set<string> = matched session IDs
let searchMatchHits = null; // { query, hits: Map<sessionId, hit> } beside searchMatchIds, for the excerpt on a row (#960)
let searchMatchProjectPaths = null; // Set<string> of project paths matched by name

// --- Activity tracking ---
//
// Activity is determined by two signals:
//   1. OSC 0 braille spinner (authoritative: Claude CLI sets title to spinner chars)
//   2. Noise-filtered terminal output (fallback: non-noise, non-TUI-repaint data)
//
// Both feed into setActivity(sessionId, active):
//   active=true  → cli-busy (spinner dot)
//   active=false → response-ready if not focused (terminal state until user clicks)
// OSC 0 idle signal is the authoritative source for marking sessions as idle.
//
const attentionSessions = new Set(); // sessions needing user action (OSC 9 or hook)
const attentionReason = new Map(); // sessionId → { reason, source } — for hook>osc9 precedence
const responseReadySessions = new Set(); // Claude finished, user hasn't looked (terminal state)
const sessionBusyState = new Map(); // sessionId → boolean (currently active)
// Subagent activity overlay (#112). Not a status of its own: with async subagents
// the parent keeps generating, so it stays Working/Running and merely gains a
// two-color dot. Membership follows the live-subagent set, which the
// SubagentStart/SubagentStop hooks drive exactly and the JSONL scan backs up (#119).
const subagentActiveSessions = new Set();
const finishedAt = new Map(); // sessionId → ms timestamp of the last busy→idle edge (drives running-in-inbox)
const turnStartedAt = new Map(); // sessionId → ms timestamp of the last idle→busy edge (a seed's readback, #648)
const lastActivityTime = new Map(); // sessionId → Date of last terminal output
// `lastViewedTime` and `filesTouchedSinceViewed` used to live here. They are in the record now (#396) as
// the `viewed` and `file-touched` kinds — they had the same lifetime bug as the timeline, in the same
// surface: a reload lost the files half of the recap and left it unable to tell a first look from a
// return. See shell/away-overview-view.js.
const sessionTimelineStore = createTimelineStore();

// --- Sessions their backend has no record of (#151, #460) ---------------------------------------
//
// A backend whose busy/idle comes from its own store can only report a state once the live session has
// been paired with a record. Where that pairing never happens the tab shows no working/idle for as long
// as the session lives — and until #460 the only thing that said so was a toast that faded in eight
// seconds. Main holds the fact (`app/store-record-notice.js`) and publishes the whole list; this window
// keeps the latest one and the three surfaces that draw a status dot read it while rendering.
//
// It is a cache of someone else's fact: nothing in this window may add to it, and nothing here may turn
// it into an attention signal. The user is not being waited on — this says a state is UNKNOWN.
let noStoreRecordBySession = new Map(); // sessionId → the sentence to show

/** Same sessions, same sentences? A broadcast that changed nothing must not repaint every view. */
function sameStoreRecordNotices(a, b) {
  if (a.size !== b.size) return false;
  for (const [id, message] of a) if (b.get(id) !== message) return false;
  return true;
}

function setStoreRecordNotices(list) {
  const next = new Map();
  for (const entry of list || []) {
    if (entry && entry.sessionId && entry.message) next.set(entry.sessionId, entry.message);
  }
  if (sameStoreRecordNotices(noStoreRecordBySession, next)) return;
  noStoreRecordBySession = next;
  refreshSessionStatusViews();
}

/** Why this session can show no working/idle state, or null. Read by the row/tab/card builders. */
function noStoreRecordFor(sessionId) {
  return (sessionId && noStoreRecordBySession.get(sessionId)) || null;
}

// --- Sessions whose live binding never arrived (#305) --------------------------------------------
//
// The sibling of the notice above, and the same shape on purpose: main holds the fact, this window keeps
// the latest answer, and the surfaces that describe a session read it while rendering. The difference is
// where it comes from — this rides on the live-sessions payload (`app/live-sessions.js`) rather than a
// broadcast, because it is a property of a running process and dies with it.
//
// Main answers the whole question, not half of it: `liveBindingMissing` is already the pairing of "this
// backend CAN report" with "this spawn did not get what makes it report". Nothing here asks about a
// backend, and nothing here may — the two ids that would be needed are exactly what reflex 5 keeps out.
let liveBindingMissingSessions = new Set();

function setLiveBindingMissing(liveList) {
  const next = new Set();
  for (const entry of liveList || []) {
    if (entry && entry.sessionId && entry.liveBindingMissing) next.add(entry.sessionId);
  }
  if (next.size === liveBindingMissingSessions.size
      && [...next].every(id => liveBindingMissingSessions.has(id))) return;
  liveBindingMissingSessions = next;
  refreshSessionStatusViews();
  // …and the tabs-mode header on top of it, because `refreshSessionStatusViews` reaches the panes chrome
  // and not this one. The two surfaces read the same tooltip from `sessionBarTooltipFor`, so a repaint
  // that covered only one of them would show the note in panes mode and not in tabs mode.
  if (typeof refreshSessionHeaderChrome === 'function') refreshSessionHeaderChrome();
}

/** The sentence for a session that will never announce a turn, or null. */
function liveBindingNoteFor(sessionId) {
  if (!sessionId || !liveBindingMissingSessions.has(sessionId)) return null;
  return 'Not announcing its turns — this session started without its status link, '
    + 'so no working/idle, no inbox entry and no chime. Its transcript is unaffected.';
}

// Noise patterns — these don't count as activity
const activityNoiseRe = /file-history-snapshot|^\s*$/;
// The attention/activity engine — setActivity, applyAttention, announceAttentionSummary and the
// attention chime — is shell/attention-engine.js (#218/#228). It loads BEFORE app.js (pure function
// declarations, no parse-time effects), so app.js can call into it without a guard. The state it works
// on (attentionSessions/responseReadySessions Sets, refreshSessionStatusViews) stays here: the rest of
// the renderer reads it.

function getAllKnownSessionsForStatus() {
  const sessionsById = new Map();
  for (const session of sessionMap.values()) sessionsById.set(session.sessionId, session);
  for (const project of [...cachedProjects, ...cachedAllProjects]) {
    for (const session of project.sessions || []) sessionsById.set(session.sessionId, session);
  }
  // An archived session is hidden from the sidebar and must not count toward the attention inbox or the
  // status summary either. This used to be implicit: archiving stops the pty, and the repaint cleared
  // the flags with it — but flags now outlive a pty exit (#259), so an archived-but-flagged session
  // would otherwise inflate the count. Filter it at the source.
  return [...sessionsById.values()].filter(s => !s.archived);
}


// #383: "is at least one session working?" for the Sessions tab icon. WORKING, not merely running —
// a live terminal sitting at a prompt is not work, and `busy` is the state session-status.js labels
// "Working". sessionBusyState carries every session this window has seen a busy edge for, hook-driven
// as well as terminal-driven, so it is not limited to the sessions that happen to be open in a tab.
function updateSessionsTabWorking() {
  if (typeof setPixelSessionIconWorking !== 'function') return;
  let working = false;
  for (const active of sessionBusyState.values()) {
    if (active) { working = true; break; }
  }
  setPixelSessionIconWorking(working);
}

function refreshSessionStatusViews() {
  // Ahead of the restore guard below: the icon is one class toggle, and a restore that opens a
  // busy session must not leave it standing there until the next unrelated edge.
  updateSessionsTabWorking();
  // During the launch restore the whole view settles once at the end; skip the
  // per-session churn that pollActiveSessions would otherwise trigger N times.
  if (typeof window !== 'undefined' && window.__restoringOpenSessions) return;
  if (activeTab === 'sessions') {
    // Status edges fire per session activity — patch the rendered DOM in place
    // (#80) and fall back to the full rebuild when the patcher can't (running
    // filter active, sidebar not rendered yet).
    if (typeof patchSidebarStatuses !== 'function' || !patchSidebarStatuses()) refreshSidebar();
  }
  if (gridViewActive) refreshGridView();
  // Panes mode (#309): the same trade-off #124 made for the retired strip — patch the dots in place
  // rather than rebuilding, because a rebuild on every busy edge churns the DOM. The chrome rebuild is
  // separate because a stop button appears/disappears with the running state,
  // which the dot patcher does not touch.
  if (window.panesView && window.panesView.active()) {
    window.panesView.patchStatuses();
    window.panesView.refreshChrome();
  }
  announceAttentionSummary();
  // syncNativeNotifications lives in shell/native-notifications.js, which loads AFTER app.js (#228). A
  // refreshSessionStatusViews that runs before that script has parsed — a boot path racing the module's
  // fetch — would otherwise throw here and abort the rest of boot. Guarded like patchTabStatuses above.
  if (typeof syncNativeNotifications === 'function') syncNativeNotifications();
  // A staged prompt (#614) is handed over on the edges the status surfaces already repaint on, rather
  // than from a poll of its own: this function IS the choke point every busy, ready, attention and
  // pty-set change funnels through, so the delivery gate is re-asked exactly when its answer can have
  // changed. It returns immediately when nothing is staged, which is the ordinary case.
  if (typeof deliverStagedPrompts === 'function') deliverStagedPrompts();
}

// --- Running sessions in the attention inbox (configurable) ---
// A live-but-idle terminal isn't inherently "your turn". The inbox membership of
// `running` sessions is therefore user-configurable; the classification itself
// lives in the pure session-status.js helper (inboxIncludes). We only feed it the
// current setting + `finishedAt` map. Default 'until-read': a session that
// finished while you were looking at it stays in the inbox until you open it,
// nothing silently drops.
// The default lives ONCE, in session-status.js, and both layers read it from there (#238).
let runningInboxSetting = { mode: RUNNING_INBOX_DEFAULT_MODE, minutes: RUNNING_INBOX_DEFAULT_MINUTES };
const RUNNING_INBOX_MODES = ['always', 'never', 'after-finish', 'until-read', 'timed'];

// Runtime fields the inbox filter needs, merged into every runtime snapshot that
// feeds getAttentionInboxItems / getNextAttentionInboxItem.
function attentionInboxRuntimeFields() {
  return {
    finishedAt,
    runningInboxMode: runningInboxSetting.mode,
    runningInboxMinutes: runningInboxSetting.minutes,
    now: Date.now(),
  };
}

// Window-based modes ('after-finish', 'timed') need a heartbeat: a finished
// session must drop out of the inbox once its window elapses even when no other
// event fires a re-render.
let runningInboxTick = null;
function ensureRunningInboxTick() {
  const need = runningInboxSetting.mode === 'after-finish' || runningInboxSetting.mode === 'timed';
  if (need && !runningInboxTick) {
    runningInboxTick = setInterval(() => { if (finishedAt.size) refreshSessionStatusViews(); }, 30000);
  } else if (!need && runningInboxTick) {
    clearInterval(runningInboxTick);
    runningInboxTick = null;
  }
}

// Bridge for settings-panel.js so the toggle applies live without a restart.
window._setRunningInboxSetting = (cfg) => {
  runningInboxSetting = {
    mode: RUNNING_INBOX_MODES.includes(cfg?.mode) ? cfg.mode : RUNNING_INBOX_DEFAULT_MODE,
    minutes: cfg?.minutes > 0 ? cfg.minutes : RUNNING_INBOX_DEFAULT_MINUTES,
  };
  ensureRunningInboxTick();
  refreshSessionStatusViews();
};

// --- The runtime snapshot every view feeds getSessionStatus ---
// ONE builder (#260). It used to have four near-copies — here, in sidebar.js, in grid-view.js, and
// inline in attention-engine.js — so a field added to the status helper had to be added in four places
// and a copy whose author forgot silently reported a stale state. The status maps are the base; the
// inbox fields (finishedAt / mode / minutes / now) matter only to getAttentionInboxItems, but they are
// harmless to the others (getSessionStatus never reads them), so one shape serves every caller.
// Exposed on window so the sibling scripts (sidebar.js, grid-view.js) share this exact object rather
// than restating it.
function sessionRuntimeState() {
  return {
    activePtyIds,
    pendingSessions,
    launchExitedSessions,
    attentionSessions,
    responseReadySessions,
    sessionBusyState,
    openSessions,
    lastActivityTime,
    activeSessionId,
    ...attentionInboxRuntimeFields(),
  };
}
window.sessionRuntimeState = sessionRuntimeState;
// statusRuntime kept as the name the inbox-focus callers already use; now just the shared builder.
const statusRuntime = sessionRuntimeState;

// Open/focus a single attention inbox item. Shared so the sidebar "Focus next"
// button and the keyboard shortcut stay in sync.
function focusAttentionItem(item) {
  if (!item || !item.session) return;
  openSession(item.session);
  // Mirror the native-notification path (onFocusSession): openSession doesn't
  // clear the inbox state synchronously for a session not yet open in this
  // renderer, so clear it here too or the item lingers after being opened (#92).
  clearNotifications(item.session.sessionId);
}

// Focus the next session needing attention (wrap-around handled by the helper).
function focusNextAttention() {
  if (typeof getNextAttentionInboxItem !== 'function') return;
  // Every session the app knows of — except in a window of its own, which can only show the ones it
  // holds (#394). The shortcut would otherwise pick a session that lives in another window and focus
  // nothing, and since #395 gave such a window real status to work with, that stopped being
  // theoretical.
  //
  // The set comes from detach-window.js rather than from `openSessions` directly: that map holds
  // MOUNTED terminals, so a dormant tab — a session this window shows with a Launch placeholder, and
  // one that can still be flagged, since the flags outlive a pty exit (#259) — would be unreachable.
  const detached = typeof window.isDetachedWindow === 'function' && window.isDetachedWindow();
  let candidates = getAllKnownSessionsForStatus();
  if (detached && typeof window.sessionIdsInThisWindow === 'function') {
    const mine = new Set(window.sessionIdsInThisWindow());
    candidates = candidates.filter((s) => mine.has(s.sessionId));
  }
  const next = getNextAttentionInboxItem(candidates, statusRuntime(), activeSessionId);
  focusAttentionItem(next);
}



// --- The session timeline: read from main, never written here (#396) ---
//
// This window used to BUILD the timeline, which meant it died with the window and a session moved
// between windows handed its past to a window that never had it. Main writes it now — it sees every
// event before any renderer does — and this fetches a session's history once and is kept current by
// `timeline-appended`.
//
// `recordTimelineEvent` is gone rather than made a no-op: every one of its former callers describes a
// fact main already knows, and a second writer is how the two copies drifted in the first place.

/**
 * Make sure this window has a session's history before something reads it.
 *
 * Every reader here is synchronous (the timeline viewer, the away recap), so the fetch has to happen
 * before them rather than inside them. Fetching once per session and per window is the whole cost.
 */
async function ensureTimelineLoaded(sessionId) {
  if (!sessionId || isTimelineLoaded(sessionTimelineStore, sessionId)) return;
  try {
    const events = await window.api.getSessionTimeline(sessionId);
    // A second call may have landed while this one was in flight — the later answer is not fresher.
    if (!isTimelineLoaded(sessionTimelineStore, sessionId)) {
      hydrateTimeline(sessionTimelineStore, sessionId, events);
    }
  } catch {
    // A history that cannot be read must not stop the view that wanted it. It stays unloaded, so the
    // next attempt tries again rather than believing an empty answer.
  }
}

function wireTimelineUpdates() {
  window.api.onTimelineAppended((event) => {
    if (!event || !event.sessionId) return;
    addTimelineEvent(sessionTimelineStore, event.sessionId, event.kind, event.label, {
      id: event.id, detail: event.detail, at: event.at,
    });
    if (timelineViewer.style.display !== 'none' && timelineViewer.dataset.sessionId === event.sessionId) {
      renderTimelineViewer(event.sessionId);
    }
  });
}

// Central activity dispatcher
// Recompute the subagent-activity overlay for one session. Gated by the subagent
// live-status setting (default on).
function recomputeSubagentActive(sessionId) {
  if (!sessionId) return;
  const enabled = !(typeof appGlobalSettings !== 'undefined' && appGlobalSettings.subagentLiveStatus === false);
  const liveCount = (typeof window._liveSubagentCount === 'function') ? window._liveSubagentCount(sessionId) : 0;
  const active = enabled && liveCount > 0;
  const had = subagentActiveSessions.has(sessionId);
  if (active) subagentActiveSessions.add(sessionId);
  else subagentActiveSessions.delete(sessionId);
  if (had !== active) refreshSessionStatusViews();
}
// Called by sidebar.js whenever the live-subagent set changes.
window._recomputeSubagentActive = recomputeSubagentActive;



// Terminal output activity — updates lastActivityTime only, busy state driven by backend
function trackActivity(sessionId, data) {
  if (activityNoiseRe.test(data)) return;
  lastActivityTime.set(sessionId, new Date());
}

function clearUnread(sessionId) {
  const changed = responseReadySessions.delete(sessionId);
  for (const item of sessionRowEls(sessionId)) item.classList.remove('response-ready');
  if (changed) refreshSessionStatusViews();
}

/**
 * Settle everything that puts a session in the attention inbox: the attention flag and its reason, the
 * ready flag, and the finish stamp the running-inbox reads.
 *
 * `keepTimedStamp` is the one difference between the two callers. Opening a session leaves a 'timed'
 * stamp alone — that mode keeps a session for its full window regardless of being opened, removal by
 * timeout only — but a DISMISS is the user saying "gone", and honouring the timer there would make the
 * × do nothing at all in that mode.
 */
function settleAttentionState(sessionId, { keepTimedStamp = false } = {}) {
  clearUnread(sessionId);
  const changed = attentionSessions.delete(sessionId);
  attentionReason.delete(sessionId);
  // Drop the finish stamp so it won't reappear in the running-inbox (until-read removal / after-finish
  // "you looked"). A running session isn't in attentionSessions, so this stamp removal is the *only*
  // state change for until-read — fold it into the re-render guard or the item lingers until some
  // unrelated event repaints the sidebar.
  const stampCleared = (keepTimedStamp && runningInboxSetting.mode === 'timed')
    ? false
    : finishedAt.delete(sessionId);
  for (const item of sessionRowEls(sessionId)) item.classList.remove('needs-attention');
  if (changed || stampCleared) refreshSessionStatusViews();
}

function clearNotifications(sessionId) {
  // Focus choke point: every focus path (showSession, focusGridCard) flows through
  // here. Compute the "while you were away" recap before unread/attention state is
  // cleared, then stamp the session as viewed.
  handleSessionViewed(sessionId);
  settleAttentionState(sessionId, { keepTimedStamp: true });
}

/**
 * Take an inbox item off the list without opening it (#402) — the × on the row.
 *
 * The same settling a focus does, minus the part that claims the user looked: nothing is stamped as
 * viewed, so the recap still counts this session as one they have not seen. "I do not care about this
 * one" and "I read this one" are different statements, and only the second belongs in the record.
 */
function dismissAttentionItem(sessionId) {
  if (!sessionId) return;
  settleAttentionState(sessionId);
  // …and the terminal's caption (#615). Wired to the DISMISS and deliberately not to `settleAttentionState`
  // itself, because the other caller of that is the focus path: "I do not care about this one" answers the
  // question the caption asks, while arriving to look at it is the moment the caption exists FOR. Focus
  // leaves it standing and the first keystroke takes it down.
  if (typeof clearTerminalAttentionNotice === 'function') clearTerminalAttentionNotice(sessionId);
  refreshSidebar();
}

// Native notifications, the dock badge and the tray funnel (Spec 01) are shell/native-notifications.js
// (#218/#228). Like search-bar.js it loads AFTER app.js, because its onFocusSession IPC listener and
// window-focus listeners reach app.js state (sessionMap, openSession, …) at call time. app.js reaches
// in at syncNativeNotifications and window._setNotificationSettings, both call-time.

// The "while you were away" recap — the inbox entry, the overview and the two facts only the UI can see
// — is shell/away-overview-view.js (#402), beside the pure shell/away-summary.js it renders. It owns its
// own state; app.js calls into it at recordFileTouched and handleSessionViewed.
// Terminal themes, utils (cleanDisplayName, formatDate, escapeHtml, shellEscape)
// are defined in terminal-themes.js and utils.js (loaded before app.js).

// Terminal key bindings, write buffering, isAtBottom, safeFit, fitAndScroll, refreshViewport → terminal-manager.js

// The session-lifecycle IPC listeners (terminal data, MCP open-diff/file, session detect/fork, process
// exit, notices, attention signals, CLI busy state) are shell/session-ipc.js (#218/#228). It loads AFTER
// app.js and consumes its state one-way — main reaches the listeners over IPC, app.js never calls back,
// so nothing here needs a guard.

// --- Single entry point for all sidebar renders ---
// resort=true: re-sort items by priority+time (use for user-initiated actions)
// resort=false (default): preserve existing DOM order, new items go to top
// keepProjectOrder=true: an action inside the project list (a pin, a favorite) re-sorts the items it changed,
// but the Activity order of the projects keeps holding while the list is in use (#867).
function refreshSidebar({ resort = false, keepProjectOrder = false } = {}) {
  // When searching, always use all projects (search ignores archive filter)
  let projects = (searchMatchIds !== null)
    ? cachedAllProjects
    : (showArchived ? cachedAllProjects : cachedProjects);

  // Mixed-mode decision for the provider badges (T-3.1/T-3.4): recomputed from the full session set
  // (not the filtered one) so a search doesn't flip badges on and off. A single-backend user gets no
  // badges at all — the app looks exactly as it did before multi-LLM.
  if (typeof computeShowAllBadges === 'function') {
    const all = [];
    // A terminal tab (plain Terminal, or a Tier-3 custom launcher, T-3.10) is NOT a backend
    // session: it has no provenance, so sessionBackendId would read it as Claude and a single
    // terminal tab could flip a Codex-only user into mixed mode. The sidebar skips it for the
    // badge too — keep the counting side in step.
    //
    // Only a session of an ENABLED backend counts (§5.8: disabling removes a backend from the
    // mixed-mode counting — its history stays visible, it just stops making the app "mixed").
    // Otherwise one Codex session from months ago badges every row forever, and turning Codex off
    // would not stop it.
    for (const p of (cachedAllProjects || [])) {
      for (const s of (p.sessions || [])) {
        if (s.type === 'terminal') continue;
        if (typeof isBackendEnabled === 'function' && !isBackendEnabled(sessionBackendId(s))) continue;
        all.push(s);
      }
    }
    computeShowAllBadges(all);
  }

  if (searchMatchIds !== null) {
    projects = projects.map(p => {
      const hasMatchingSessions = p.sessions.some(s => searchMatchIds.has(s.sessionId));
      const projectMatched = searchMatchProjectPaths && searchMatchProjectPaths.has(p.projectPath);
      if (!hasMatchingSessions && !projectMatched) return null;
      return {
        ...p,
        sessions: hasMatchingSessions ? p.sessions.filter(s => searchMatchIds.has(s.sessionId)) : [],
        _projectMatchedOnly: projectMatched && !hasMatchingSessions,
      };
    }).filter(Boolean);
  }

  // Project tag filter (#98): AND match — keep only projects carrying every
  // selected tag. No-op when nothing is selected. Pure logic in project-tags-filter.js.
  if (activeProjectTagFilter.size > 0 && typeof filterProjectsByTags === 'function') {
    projects = filterProjectsByTags(projects, projectTagMap, activeProjectTagFilter);
  }

  // Session tag filter (#164): one axis down — keep the sessions carrying every selected session tag,
  // and drop the projects left with none. Applied AFTER the project filter, so the two AND together.
  if (activeSessionTagFilter.size > 0 && typeof filterProjectSessionsByTags === 'function') {
    projects = filterProjectSessionsByTags(projects, sessionTagMap, activeSessionTagFilter);
  }

  renderProjects(projects, resort, keepProjectOrder);
  if (typeof updateCollapseAllToggle === 'function') updateCollapseAllToggle();
}

// The tag-filter chip bar and the archive/star/running/today/favorite toggles are
// shell/sidebar-filters.js (#218/#228). It loads AFTER app.js and writes the filter state that lives
// here (projectTagMap/sessionTagMap/activeProjectTagFilter/activeSessionTagFilter and the show* flags,
// all read by the sidebar render above). app.js calls back into it guarded (see that file).

if (springCleaningBtn) {
  springCleaningBtn.innerHTML = ICONS.cleanup(16);
  springCleaningBtn.addEventListener('click', () => showSpringCleaningDialog());
}


// The project-sort controller — saved mode, the View menu session override, manual drag order and the
// Refresh button — is shell/sidebar-sort.js (#218/#228). It loads AFTER app.js and writes the sort state
// that lives here (savedProjectSortMode/savedFavoritesOwnList/projectSortMode/favoritesOwnList/
// sortOverride/projectOrder), read by project-sort.js, sidebar.js, view-menu.js and settings.

// The collapse/expand-all controller — fold/unfold every collapsible section, plus the startup collapse
// default — is shell/sidebar-collapse.js (#218/#228). It loads AFTER app.js (its click listener binds to
// the collapseAllToggle const here) and app.js calls back into it guarded (updateCollapseAllToggle at
// :819, applyCollapseDefault below).

// --- Global settings gear button ---
globalSettingsBtn.innerHTML = ICONS.gear(18);
// Always a window of its own (#365). It used to be a choice, and the overlay it chose between covered
// the app while it was open — the wrong shape for a panel consulted while looking at a session, and a
// second layout of the same screen to keep working as the settings grow.
globalSettingsBtn.addEventListener('click', () => window.api.openSettingsWindow('global'));

// #803: the Plugins manager from the command palette — the global Settings window, on its Plugins view.
if (typeof registerCommandAction === 'function') {
  registerCommandAction({
    id: 'settings.plugins',
    title: 'Open Plugins',
    group: 'Settings',
    keywords: 'plugins apps mcp mcps servers skills marketplace extensions',
    run: () => window.api.openSettingsWindow('global', null, { cat: 'plugins-plugins' }),
  });
}

// --- Add project button ---
addProjectBtn.addEventListener('click', () => {
  showAddProjectDialog();
});

syncTitleToAriaLabel(document);

// The sidebar search bar — debounce, 3-char floor, per-tab dispatch, Enter/refresh reindex — is
// shell/search-bar.js (#218/#228). It loads AFTER app.js (it reads searchInput/searchBar at parse
// time) and writes searchMatchIds/searchMatchHits/searchMatchProjectPaths, which stay declared here for the sidebar
// render to read.

// --- Stop session helper ---
async function confirmAndStopSession(sessionId) {
  const session = sessionMap.get(sessionId);
  const label = cleanDisplayName(session?.name || session?.aiTitle || session?.summary) || sessionId;
  const confirmed = await showControlDialog({
    title: 'Stop Session',
    // Said whether or not the sidebar shows the count (`showBackgroundTasks`): this is a loss, not a decoration.
    // The counts go to the main window only; a session's own window asks the conversation it draws.
    message: ['This will terminate the running process. The session history stays available in the sidebar.', stopEndsBackground(backgroundTaskCounts.get(sessionId) || countBackgroundTasks(openSessions.get(sessionId)?.conversation?.tasks?.()), window.api.platform)].filter(Boolean).join(' '),
    confirmLabel: 'Stop Session',
    tone: 'danger',
    details: {
      Session: label,
      Project: session?.projectPath ? session.projectPath.split('/').filter(Boolean).slice(-2).join('/') : '',
    },
  });
  if (!confirmed) return;
  userStoppedSessions.add(sessionId); // suppress the relaunch banner + timed auto-close
  await window.api.stopSession(sessionId);
  // The 'stopped' event is main's to write (#396) — `stop-session` is the one place that knows the
  // process did not merely end, the user ended it.
  activePtyIds.delete(sessionId);
  if (!gridViewActive && activeSessionId === sessionId) {
    setActiveSession(null);
    terminalHeader.style.display = 'none';
    placeholder.style.display = '';
  }
  refreshSidebar();
}

// --- Terminal header controls ---
terminalStopBtn.addEventListener('click', () => {
  if (activeSessionId) confirmAndStopSession(activeSessionId);
});

terminalVariablesBtn.addEventListener('click', () => {
  const entry = activeSessionId ? openSessions.get(activeSessionId) : null;
  const session = activeSessionId ? (sessionMap.get(activeSessionId) || entry?.session) : null;
  window.showVariablesQuickPick?.({
    sessionId: activeSessionId,
    projectPath: session?.projectPath || null,
    running: !!activeSessionId && activePtyIds.has(activeSessionId),
    anchor: terminalVariablesBtn,
  });
});

// Switch the sidebar to the Variables admin tab (from quick-pick "Manage…" and
// the terminal context menu). Clicking the tab button runs the normal handler.
window.openVariablesTab = () => {
  const btn = document.querySelector('.sidebar-tab[data-tab="variables"]');
  if (btn) btn.click();
};


// --- Poll for active PTY sessions ---
// Adaptive cadence: poll fast (3s) only while PTYs are running; when idle, back
// off to 30s. Every renderer path that starts a session (launchNewSession,
// openSession, launchTerminalSession, onSessionDetected/Forked) calls
// pollActiveSessions() explicitly, which re-arms the fast cadence immediately.
// The 30s idle floor still catches sessions started outside the renderer
// (a PTY started by another window, a resume from outside) within at most 30s.
const POLL_FAST_MS = 3000;
const POLL_IDLE_MS = 30000;
let pollTimer = null;

function scheduleActiveSessionsPoll() {
  if (pollTimer) clearTimeout(pollTimer);
  const delay = activePtyIds.size > 0 ? POLL_FAST_MS : POLL_IDLE_MS;
  pollTimer = setTimeout(pollActiveSessions, delay);
}

async function pollActiveSessions() {
  try {
    const ids = await window.api.getActiveSessions();
    activePtyIds = new Set(ids);
    if (typeof FlowView !== 'undefined') FlowView.notifyRunningChanged(); // re-arms the Flow poll for a session that just started
    // The same set again, with enough on it to draw a row for a session the index does not know (#461).
    // Two calls rather than one: `getActiveSessions` reports every key a live session is held under,
    // including the launch id during an adoption, and `getLiveSessions` deduplicates to the id the row is
    // drawn for. Deriving the running set from the shorter answer would blank a session's Running state
    // for the moment it takes the fold to arrive.
    if (window.api.getLiveSessions) {
      const live = await window.api.getLiveSessions().catch(() => null);
      // Only when the invented set actually moved: this runs every three seconds while anything is alive,
      // and a sidebar rebuild per tick is exactly the churn the poll is careful about elsewhere.
      if (live && syncLiveUnindexedSessions(live) && !window.__restoringOpenSessions) refreshSidebar();
    }
    // A live PTY under an id we had marked as exited means it was relaunched (every launch path polls
    // immediately after spawning). Clearing here rather than at the four openTerminal call sites keeps
    // the marker honest for a session started from anywhere — including another window.
    for (const id of ids) launchExitedSessions.delete(id);
    updateRunningIndicators();
    updateTerminalHeader();
    // While the grid is open, keep it filled with every running session — newly
    // active sessions surface automatically (reattach only, never a new spawn).
    if (gridViewActive && typeof ensureGridActiveSessionsMounted === 'function') {
      ensureGridActiveSessionsMounted();
    }
  } catch {}
  scheduleActiveSessionsPoll();
}

// Signature of the pty-id set from the last updateRunningIndicators() call.
// The two full sidebar querySelectorAll scans below only matter when a session
// started/stopped (the set changed); a sorted join is a cheap O(n log n)
// signature for the small counts expected (<20 active sessions). Grid card
// statuses run every call because sessionBusyState (CLI-busy) can change
// without the pty-set changing. Attention/ready/busy transitions reach
// refreshSessionStatusViews() on their own paths, so gating the sidebar scans
// here cannot drop a status update.
let _lastPtySignature = '';

function updateRunningIndicators() {
  const sig = Array.from(activePtyIds).sort().join(',');
  const ptySetChanged = sig !== _lastPtySignature;
  _lastPtySignature = sig;

  let statusChanged = false;
  if (ptySetChanged) {
    document.querySelectorAll('.session-item').forEach(item => {
      const id = item.dataset.sessionId;
      const running = activePtyIds.has(id);
      if (item.classList.contains('has-running-pty') !== running) statusChanged = true;
      item.classList.toggle('has-running-pty', running);
      // "Bring back to this window" used to be patched here, because it was disabled without a live
      // process and this repaint is where a row learns its pty died. Since #332 the move works with or
      // without one, so the button no longer depends on anything this loop knows — leaving the patch in
      // would keep re-deriving a state the button does not have.
      if (!running) {
        // A pty that vanished takes only the busy flag with it — "Working" is meaningless without a
        // live process. attention/ready (and the finish stamp / reason behind them) are the user's
        // unfinished business and OUTLIVE the exit: a session that crashed while it needed you must not
        // lose the flag that says so at the exact moment it matters. They are cleared by
        // clearNotifications when the user opens the session — a lifecycle event, not this repaint (#259).
        if (sessionBusyState.delete(id)) statusChanged = true;
        item.classList.remove('cli-busy');
      }
      // The dot no longer follows activePtyIds directly (#254) — a pty-set change always flips
      // has-running-pty above, so statusChanged is set and the refreshSessionStatusViews below runs
      // patchSidebarStatuses, which repaints the dot from status.className.
    });
    // Update slug group running dots
    document.querySelectorAll('.slug-group').forEach(group => {
      const hasRunning = group.querySelector('.session-item.has-running-pty') !== null;
      const dot = group.querySelector('.slug-group-dot');
      if (dot) dot.classList.toggle('running', hasRunning);
    });
  }
  // Update grid card dots and status text in place (shared with refreshGridView).
  // Always run — sessionBusyState can change without the pty-set changing.
  if (typeof updateGridCardStatuses === 'function') updateGridCardStatuses();
  if (statusChanged) refreshSessionStatusViews();
}

function updateTerminalHeader() {
  if (!activeSessionId) return;
  const running = activePtyIds.has(activeSessionId);
  terminalHeaderStatus.className = running ? 'running' : 'stopped';
  terminalHeaderStatus.textContent = running ? 'Running' : 'Stopped';
  terminalStopBtn.style.display = running ? '' : 'none';
  updatePtyTitle();
}

const terminalHeaderPtyTitle = document.getElementById('terminal-header-pty-title');

function updatePtyTitle() {
  if (!activeSessionId || !terminalHeaderPtyTitle) return;
  const entry = openSessions.get(activeSessionId);
  const title = entry?.ptyTitle || '';
  terminalHeaderPtyTitle.textContent = title;
  terminalHeaderPtyTitle.style.display = title ? '' : 'none';
}

scheduleActiveSessionsPoll();

// --- Finding a session's row(s) in the sidebar (#289) ---
//
// A session can be rendered MORE THAN ONCE: the lineage thread lists a head's whole ancestor chain (#193),
// so a session that also has its own top-level row \u2014 it is running, it is the active tab, or it is an
// ancestor of two heads \u2014 appears twice. `querySelector` takes whichever comes first in document order,
// which is why these two exist instead: state that belongs to the SESSION is written to every row of it,
// while navigation (scroll, expand, focus) must land on the canonical row, or it takes the user to a copy
// sitting in a group the session does not live in.
//
// `root` is a parameter because the sidebar re-applies state to the DETACHED tree it is about to morph in.
function sessionRowEls(sessionId, root = document) {
  return root.querySelectorAll(`.session-item[data-session-id="${sessionId}"]`);
}

function canonicalSessionRow(sessionId, root = document) {
  return root.querySelector(`.session-item[data-session-id="${sessionId}"]:not([data-ancestor-copy])`);
}

// Shared session map so all caches reference the same objects
const sessionMap = new Map();

function dedup(projects) {
  for (const p of projects) {
    for (let i = 0; i < p.sessions.length; i++) {
      const s = p.sessions[i];
      if (sessionMap.has(s.sessionId)) {
        Object.assign(sessionMap.get(s.sessionId), s);
        p.sessions[i] = sessionMap.get(s.sessionId);
      } else {
        sessionMap.set(s.sessionId, s);
      }
    }
  }
}

// --- Live sessions the index has never seen (#461) -----------------------------------------------
//
// The sidebar list and `sessionMap` are both built out of the projects payload, which is the session
// INDEX. A session whose backend never recorded it is not in there — that is the premise of #151 — and it
// is drawn anyway only because the window that launched it holds it in `pendingSessions` and in a pane
// tab. Both are memory. Reload the window and it is a running process with nothing on screen.
//
// So a live session the index does not know gets a row invented for it here, out of what main can say
// about a running process (`getLiveSessions`). Downstream nothing knows the difference: the sidebar draws
// it, the restore can look it up, panes keeps its tab, and the muted no-record marker from #460 has
// something to hang on.
//
// It is RECOMPUTED, never accumulated. `loadProjects` replaces both cached lists wholesale on every store
// write, so a set patched once would be wiped within the second; and the reap below is what makes adoption
// need no special case at all — a session re-keyed onto the id its backend chose stops being live under
// the old one, the invented row goes, and the new id gets its own on the same pass.
const syntheticLiveSessions = new Set(); // sessionIds this window invented a row for

// What a session looks like when the only thing known about it is that its process is running.
//
// `modified` carries the spawn time rather than 0: a row at the epoch sorts below everything alive and
// reads to spring cleaning as twenty thousand days old.
//
// `summary` carries the session's own id, because there is nothing else — no transcript, so no first
// prompt and no title anyone could have generated. A row with an empty name renders as a backend badge and
// a status and nothing to tell two of them apart, which is being present without being identifiable. The
// id is what the pane tab falls back to for the same reason, so the two agree.
function syntheticSessionRow(live) {
  const when = new Date(live.startedAt || Date.now()).toISOString();
  return {
    sessionId: live.sessionId,
    projectPath: live.projectPath,
    backendId: live.backendId || undefined,
    name: null, summary: live.sessionId, firstPrompt: '',
    starred: 0, archived: 0, messageCount: 0,
    created: when, modified: when,
    // A session a review started (spec 39) nests under its caller before its transcript is read.
    spawnedBy: live.spawnedBy || null,
    spawnKind: live.spawnKind || null,
  };
}

function dropSessionFromCachedLists(sessionId) {
  for (const projList of [cachedProjects, cachedAllProjects]) {
    for (const proj of projList) {
      const i = proj.sessions.findIndex((s) => s.sessionId === sessionId);
      if (i >= 0) proj.sessions.splice(i, 1);
    }
  }
}

/**
 * Bring the invented rows in line with what is actually running.
 *
 * `indexedIds` is passed only from `loadProjects`, where a fresh payload says what the index now holds.
 * An id in it is the index's session from that moment on — this stops claiming it, so a later exit reaps
 * a row that belongs to somebody else. Without that hand-off the answer would be cached, and a healed row
 * that ended would be taken off the sidebar.
 *
 * Returns whether anything changed, so the 3-second poll can leave the sidebar alone when nothing did.
 */
function syncLiveUnindexedSessions(liveList, indexedIds = null) {
  // Every live session, not only the ones this function invents a row for (#305). An unbound session is
  // usually an ORDINARY indexed one — it has a transcript, the index knows it, and `planLiveSessionRows`
  // deliberately drops it here. Reading the note off the same list before that filter is what keeps the
  // two questions apart: which rows to invent, and which sessions cannot announce themselves.
  setLiveBindingMissing(liveList);
  const { add, drop, release } = planLiveSessionRows(liveList, {
    indexedIds, synthetic: syntheticLiveSessions, known: sessionMap,
  });

  for (const sessionId of release) syntheticLiveSessions.delete(sessionId);

  let changed = false;
  for (const sessionId of drop) {
    syntheticLiveSessions.delete(sessionId);
    sessionMap.delete(sessionId);
    dropSessionFromCachedLists(sessionId);
    // …and the pane tab, but ONLY a dormant one. A tab for a session this window has no record of any
    // more is inert: nothing can mount it, and `loadTree` is the only thing that prunes it, which means
    // not before the next start. It gets there when a backend adopts the session onto its own id while
    // the tab was dormant — `session-forked` re-keys a MOUNTED tab and bails on one that was never
    // clicked, which is exactly the state a reload leaves behind.
    //
    // Dormant is the whole condition. A mounted entry is a terminal on screen, and a tab whose process
    // exited but which the auto-close setting deliberately KEEPS still holds its entry — taking either
    // would be this code overruling something the user can see or has asked for.
    if (typeof openSessions !== 'undefined' && !openSessions.has(sessionId)
        && window.panesView && typeof window.panesView.dropSession === 'function') {
      window.panesView.dropSession(sessionId);
    }
    changed = true;
  }

  for (const entry of add) {
    const existing = sessionMap.get(entry.sessionId);
    const session = existing || syntheticSessionRow(entry);
    if (!existing) { sessionMap.set(entry.sessionId, session); changed = true; }
    syntheticLiveSessions.add(entry.sessionId);
    // Re-inserted on every pass, because `loadProjects` has just replaced the lists this row was in.
    injectPendingSession(session, entry.projectPath, encodeProjectPath(entry.projectPath));
  }
  return changed;
}

// The list, before it exists (#186). Placeholder rows in the shape of what is coming — a project header
// and a few session cards — so the sidebar has the same silhouette while it loads and the real list grows
// out of it. No text, no toolbar movement. Replaced wholesale by the first render.
function showSidebarSkeleton() {
  if (!sidebarContent) return;
  const card = '<div class="sk-card"><div class="sk-line sk-title"></div><div class="sk-line sk-meta"></div></div>';
  const group = (cards) => `<div class="sk-group"><div class="sk-line sk-head"></div>${card.repeat(cards)}</div>`;
  sidebarContent.innerHTML = `<div class="sidebar-skeleton" aria-hidden="true">${group(3)}${group(2)}${group(1)}</div>`;
}

// ...and taking it away again, for the one case that has no first render to replace it: the very first
// load failed (#431). Leaving the placeholder rows up would promise a list that is not coming.
function hideSidebarSkeleton() {
  if (!sidebarContent) return;
  if (sidebarContent.querySelector('.sidebar-skeleton')) sidebarContent.innerHTML = '';
}

// The other loading state: the list is already there, and the reload was asked for at the Refresh button
// (#180). Mark it at the trigger — replacing the list with a skeleton would take away what you are
// looking at and rebuild it, which is a flicker for nothing.
function setRefreshSpinning(on) {
  if (resortBtn) resortBtn.classList.toggle('spinning', !!on);
}

// Both lookups above, from the project lists as they stand. Archived first so a live bucket's spelling
// wins where a directory appears in both.
function rebuildProjectDisplayNames() {
  projectDisplayNames = projectDisplayNameIndex([cachedAllProjects, cachedProjects]);
}

// The display name of the project a SESSION belongs to, or '' — the callers pair it with the path tail
// they already show through projectDisplayLabel, so an empty answer leaves them exactly as they were.
window.projectDisplayNameForSession = function (session) {
  return projectDisplayNameOf(projectDisplayNames, session);
};

// #431: the list could not be re-read. Says so where the list is, keeps the cause in the tooltip, and
// retries on click — the same shape as the unlisted notice above, deliberately, because it lands in the
// same slot and a second visual language there would read as a different kind of thing.
function showProjectsError(err) {
  const el = document.getElementById('projects-error-notice');
  if (!el) return;
  const notice = window.projectsFailureNotice(err, cachedProjects.length > 0 || cachedAllProjects.length > 0);
  el.textContent = notice.text;
  el.title = notice.title;
  el.style.display = '';
  // The status bar too — the sidebar line is easy to miss when the window is scrolled, and this is the
  // one channel that already carries "something happened" for the whole app.
  //
  // Cancelling `activityTimer` first is not tidiness: onStatusUpdate schedules a clear for whatever it
  // last wrote (3 s after a `done`, immediately for an empty text), and that timer does not check what
  // is in the element when it fires. A status message that arrived a moment before this failure would
  // therefore wipe this one — silently, and only sometimes, which is the worst kind.
  if (statusBarActivity) {
    if (activityTimer) { clearTimeout(activityTimer); activityTimer = null; }
    statusBarActivity.textContent = 'Project list unavailable';
    statusBarActivity.className = '';
  }
}

// Retired by the next load that works — never by a timer. A warning that expires on its own would leave
// a stale sidebar looking current.
function clearProjectsError() {
  const el = document.getElementById('projects-error-notice');
  if (!el || el.style.display === 'none') return;
  el.style.display = 'none';
  el.textContent = '';
  el.title = '';
  if (statusBarActivity && statusBarActivity.textContent === 'Project list unavailable') {
    statusBarActivity.textContent = '';
  }
}

{
  const el = document.getElementById('projects-error-notice');
  if (el) el.addEventListener('click', () => loadProjects());
}

async function loadProjects({ resort = false } = {}) {
  const myGen = ++loadProjectsGen;
  const wasEmpty = cachedProjects.length === 0;
  // #186: a skeleton ONLY when there is nothing there \u2014 it stands where the list is about to be, so the
  // list grows out of it instead of out of nothing. With content already on screen a skeleton would take
  // away the list you are looking at and rebuild it, a flicker for nothing: mark the trigger instead.
  // (The "Loading\u2026" text this replaces sat in the filter toolbar, resizing a row of icons.)
  if (wasEmpty) showSidebarSkeleton();
  else setRefreshSpinning(true);
  // #431: the listing can now FAIL, and a failure is not an empty list. Both calls are awaited together,
  // so one broken read makes the whole answer unknown — which is right: a half-known list is not one the
  // sidebar can be rebuilt from. Everything below the assignment is skipped in that case, so what is on
  // screen stays exactly where it is, and the failure gets a line of its own instead of looking like a
  // user with no projects.
  let defaultProjects, allProjects, liveSessions;
  try {
    // The live set is fetched HERE, with the lists, and not after them (#461). `sessionMap` must never
    // exist in a state that has the index's sessions and not the running-but-unindexed ones: panes prunes
    // a tab whose session it cannot find in that map, and a gap of one IPC round trip is enough for it to
    // throw away the tab of the very session this exists to keep.
    [defaultProjects, allProjects, liveSessions] = await Promise.all([
      window.api.getProjects(false),
      window.api.getProjects(true),
      window.api.getLiveSessions ? window.api.getLiveSessions().catch(() => []) : Promise.resolve([]),
    ]);
  } catch (err) {
    // The generation check belongs here too: a stale failure must not overwrite the state a newer call
    // has already established, warning included.
    if (myGen !== loadProjectsGen) return;
    setRefreshSpinning(false);
    if (wasEmpty) hideSidebarSkeleton();
    showProjectsError(err);
    // Not the list, but everything that is not about the list: what is running is a separate question and
    // still has an answer.
    try { await pollActiveSessions(); } catch {}
    return;
  }
  // A newer loadProjects() started while we awaited — drop this stale response
  // so it can't overwrite fresher cachedProjects with older data.
  // (A newer call owns the spinner too, so a stale one leaves it running for them.)
  if (myGen !== loadProjectsGen) return;
  // The worktrees main recognised by their `.git` file rather than their spelling (#757), into this
  // window's copy of the shared module before anything below asks it — the sidebar nests by it, the card
  // and the dialogs name by it. Every group of the full list, so a hidden one is known too.
  if (typeof setKnownWorktrees === 'function') {
    setKnownWorktrees((allProjects || [])
      .filter(p => p && p.knownWorktreeParent)
      .map(p => ({ path: p.projectPath, parentPath: p.knownWorktreeParent })));
  }
  setRefreshSpinning(false);
  clearProjectsError();
  cachedProjects = defaultProjects;
  cachedAllProjects = allProjects;
  dedup(cachedProjects);
  dedup(cachedAllProjects);
  // …and the running sessions the index has never heard of (#461), before anything renders or reads
  // `sessionMap`. `allProjects` is the widest answer the index has, so it decides which ids have stopped
  // being this window's to invent.
  const indexedIds = new Set();
  for (const proj of cachedAllProjects) for (const s of proj.sessions) indexedIds.add(s.sessionId);
  syncLiveUnindexedSessions(liveSessions, indexedIds);
  rebuildProjectDisplayNames();
  // A row that is still only the slash command it opened with borrows the name of the session it
  // continues (#229). Over the shared map, so both project lists and every view that reads a session
  // object show the same title, and after the invented live rows so a just-launched one is included.
  // Nothing is stored: the next payload re-derives it.
  if (typeof applyContinuationTitles === 'function') {
    applyContinuationTitles([...sessionMap.values()], id => sessionMap.get(id));
  }

  // Reconcile pending sessions: remove ones that now have real data
  let hasReinjected = false;
  for (const [sid, pending] of [...pendingSessions]) {
    const realExists = allProjects.some(p => p.sessions.some(s => s.sessionId === sid));
    if (realExists) {
      pendingSessions.delete(sid);
      launchExitedSessions.delete(sid); // nothing pending left to qualify — don't keep the marker for ever
    } else {
      hasReinjected = true;
      // Still pending — re-inject into cached data
      injectPendingSession(pending.session, pending.projectPath, pending.folder);
    }
  }

  // Track active plain terminals in pendingSessions/sessionMap (data now comes from backend)
  try {
    const activeTerminals = await window.api.getActiveTerminals();
    for (const { sessionId, projectPath } of activeTerminals) {
      if (pendingSessions.has(sessionId)) continue; // already tracked
      const folder = encodeProjectPath(projectPath);
      // Find the session object already injected by the backend
      let session;
      for (const proj of cachedAllProjects) {
        session = proj.sessions.find(s => s.sessionId === sessionId);
        if (session) break;
      }
      if (!session) continue;
      pendingSessions.set(sessionId, { session, projectPath, folder });
      sessionMap.set(sessionId, session);
    }
  } catch {}

  // Another loadProjects() may have superseded us during the awaits above — bail
  // before rendering so the newer call owns the final sidebar/grid state.
  if (myGen !== loadProjectsGen) return;
  await pollActiveSessions();
  refreshSidebar({ resort });
  // Reloaded project data can carry new titles (user renames, AI titles, /title)
  // and membership changes; keep the grid view in sync too — otherwise grid cards
  // stay stale until the layout is reset or the grid is toggled off and on.
  if (gridViewActive) refreshGridView();
  // The active session header reads the in-memory session object, which dedup() just refreshed with
  // any newly generated AI title. Re-render it so the primary name does not stay stuck on
  // "New session" while the sidebar already shows the title (issue #73).
  if (activeSessionId && typeof cleanDisplayName === 'function') {
    const active = sessionMap.get(activeSessionId);
    const name = active && cleanDisplayName(active.name || active.aiTitle || active.summary);
    if (name && !headerRenaming) terminalHeaderName.textContent = name;
  }
  // A terminal session's context fill came with the same objects; a collapsed Context group shows it in its header (#840).
  if (typeof sessionSidebarSessionsChanged === 'function') sessionSidebarSessionsChanged();
  renderDefaultStatus();
  refreshUnlistedNotice();
}

// #183: what the sidebar is NOT showing. A session in a project that is not on the list is indexed and
// searchable and painted nowhere — correct (the register decides, and in manual mode discovery may not
// write to it), and silent, which is not: the session you were in an hour ago is simply not there, with
// nothing to click and no reason given. This says how much is being withheld, and opens the manager on
// exactly those projects, where one click puts one on the list. It adds nothing by itself.
async function refreshUnlistedNotice() {
  const el = document.getElementById('unlisted-notice');
  if (!el || typeof window.api.getUnlistedProjects !== 'function') return;
  let res;
  try { res = await window.api.getUnlistedProjects(); } catch { return; }
  const projects = (res && res.projects) || [];
  if (projects.length === 0) { el.style.display = 'none'; return; }

  const sessions = res.sessionCount || 0;
  const s = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  el.textContent = `${s(sessions, 'session')} in ${s(projects.length, 'project')} not on your list`;
  // #583: a worktree reaches this list only when its parent is NOT listed — otherwise it is already on
  // screen, nested under that parent. The one that does reach it says whose it is, so it does not read as
  // an unrelated project.
  el.title = projects.map(p => {
    const row = `${p.projectPath} — ${s(p.sessionCount, 'session')}`;
    return p.worktreeOf ? `${row} (worktree of ${p.worktreeOf})` : row;
  }).join('\n')
    + '\n\nClick to see them in the project manager, where you can put one on the list.';
  el.style.display = '';
}

{
  const el = document.getElementById('unlisted-notice');
  if (el) {
    el.addEventListener('click', () => {
      window._paUnlistedOnly = true;                       // the manager opens filtered to them
      document.querySelector('.sidebar-tab[data-tab="projects"]')?.click();
    });
  }
}

// Sidebar rendering (slugId, folderId, buildSlugGroup, renderProjects,
// rebindSidebarEvents, buildSessionItem, startRename) → sidebar.js


async function launchNewSession(project, sessionOptions, seedText) {
  const sessionId = crypto.randomUUID();
  const projectPath = project.projectPath;
  const session = {
    sessionId,
    summary: 'New session',
    firstPrompt: '',
    projectPath,
    name: null,
    starred: 0,
    archived: 0,
    messageCount: 0,
    modified: new Date().toISOString(),
    created: new Date().toISOString(),
    // The provenance of a session that does not exist on disk yet. Without it the row falls through
    // sessionBackendId() to the launch overlay — which the renderer only loads at start-up, so it has
    // never heard of the session being launched right now — and lands on the default. A Codex session
    // therefore wore Claude's badge for as long as it took the cache to catch up. We are the ones
    // launching it; we know what it is.
    //
    // `_defaultBackendId` is already resolved to something launchable, or '' when nothing is (#225), so
    // it needs no rescuing here. It used to end `|| 'claude'`, which named a backend that may not even
    // be enabled — and this row is what the sidebar badges.
    backendId: (sessionOptions && sessionOptions.backendId) || window._defaultBackendId,
  };

  // Track as pending (no .jsonl yet)
  const folder = encodeProjectPath(projectPath);
  pendingSessions.set(sessionId, { session, projectPath, folder });

  // Inject into cached project data so it appears in sidebar immediately
  sessionMap.set(sessionId, session);
  // 'started' is recorded by the spawn itself (#396), after the PTY exists — so a launch that fails
  // never claims to have started anything.
  // The group main already holds for this directory, whichever spelling the launch was handed (#671) — the
  // same lookup `injectPendingSession` uses, so a typed path, a handoff or a launcher does not open a second
  // group for a project that is listed.
  for (const projList of [cachedProjects, cachedAllProjects]) {
    let proj = findProjectGroup(projList, projectPath, [cachedAllProjects, cachedProjects]);
    if (!proj) {
      proj = { folder, projectPath, sessions: [] };
      projList.unshift(proj);
    }
    proj.sessions.unshift(session);
  }
  refreshSidebar();

  const entry = createTerminalEntry(session);

  // A first prompt for a TERMINAL session goes on the CLI's command line where its backend takes one (#888), so the
  // CLI shows its own start-up screens (an update offer, a trust question, a sign-in) before it sends it. Typed into
  // the screen instead, it answered whichever of those came first. Main decides and answers `initialPrompt`.
  const seed = seedText && String(seedText).trim() ? String(seedText) : '';
  const launchOptions = (seed && !entry.conversation)
    ? { ...(sessionOptions || {}), initialPrompt: seed }
    : (sessionOptions || null);

  // Open terminal in main process with session options
  let result = await window.api.openTerminal(sessionId, projectPath, true, launchOptions);
  // A backend that starts only in a trusted project refused this one (#655). A new session is always somebody
  // at the keyboard — a click, a fork, a handoff — so the question is put to them, and a yes starts it again.
  if (!result.ok && result.untrusted && typeof grantTrustForLaunch === 'function'
      && await grantTrustForLaunch(result.untrusted)) {
    result = await window.api.openTerminal(sessionId, projectPath, true, launchOptions);
  }
  // A fork of a session another account started (#927): the copy goes on this login, and the user says so first.
  if (!result.ok && result.accountMismatch && launchOptions && launchOptions.forkFrom
      && typeof confirmForeignFork === 'function' && await confirmForeignFork(result.accountMismatch, result.error)) {
    result = await window.api.openTerminal(sessionId, projectPath, true, { ...launchOptions, accountChoice: 'fork' });
  }
  if (!result.ok) {
    writeEntryError(entry, result.error);
    entry.closed = true;
    // The launch that would have cleared this never happened. Left behind, the pending entry keeps the
    // row sorting and grouping as if it were starting, forever — while its chip reads Exited (#255).
    pendingSessions.delete(sessionId);
    showSession(sessionId);
    return null;
  }
  entry.pathShell = result.pathShell || null; // how a pasted or dropped path is quoted (#700)
  if (typeof setSessionMcpActive === 'function') setSessionMcpActive(sessionId, !!result.mcpActive);

  syncPtySize(sessionId); // PTY spawned at 120x30 — push the real dimensions (#81)
  attachEntrySurface(entry); // a session with no terminal loads its conversation instead (#568)
  showSession(sessionId);
  pollActiveSessions();

  // The first message (the guided handoff flow and its siblings). Three ways, by what the session is (#888):
  //   - driven over a pipe: sent as a turn once the runtime reads, as before;
  //   - on the command line already (`initialPrompt: 'applied'`): the CLI sends it itself, nothing to do here;
  //   - anything else: NOT typed. The user gets it to insert once the session is up, because nothing can tell
  //     this app whether a quiet screen is the composer or a dialog the keystrokes would answer.
  if (seed) {
    if (entry.conversation) {
      const backend = (typeof getBackend === 'function' && sessionOptions && sessionOptions.backendId)
        ? getBackend(sessionOptions.backendId)
        : null;
      seedSessionWhenReady(sessionId, seed, {
        graceMs: (backend && backend.seedGraceMs) || 0,
        announcesReady: !!(backend && backend.announcesSessionReady),
      });
    } else if (result.initialPrompt === 'applied') {
      window.api.noteTimelineEvent(sessionId, 'started', 'Handoff seeded',
        'Started the session with the handoff packet as its first message.');
    } else {
      offerSeedToUser(sessionId, seed);
    }
  }

  return sessionId;
}

// Seed a freshly-launched session with its first message once the CLI can take it.
//
// TWO ways of knowing that, and the better one is only available where a backend declares it. Where the
// CLI ANNOUNCES its own session (`announcesSessionReady`), that announcement is waited for: it is what
// re-keys this entry, so the launch id giving way to the CLI's own id is the report itself, and no
// number is guessed anywhere. Everywhere else we still watch lastActivityTime (populated by
// trackActivity for every session's output) for the boot UI to render and then settle.
//
// The quiet rule is a heuristic and it is WRONG on a CLI that pauses mid-startup — measured on Pi: the
// pause after its update check satisfies "700 ms of quiet" about 1.2 s into a startup that prints until
// 6.2 s, the submit is refused, and the text is left sitting in the CLI's own composer (#640). That is
// why an announcing backend REPLACES this rule rather than being offered it as a second chance.
//
// Best-effort either way: seeds anyway at timeout — and on an announcing backend that is what carries the
// cost of this choice, which is worth stating rather than discovering: if the report never arrives (the
// binding POST is swallowed, the extension did not load, the CLI is too old) the seed waits the full
// MAX_WAIT_MS instead of the ~1.2 s the quiet rule would have taken. Slower, and it is the right way round
// — the quiet rule's speed there was the bug, and the packet arrives either way.
//
// `graceMs` (from the backend descriptor) is a floor, not a hint: Hermes needs ~12s of Python imports
// before its TUI can take input at all, and it PRINTS during that time (our own startup hint does too),
// so "the terminal went quiet" arrives long before the process can hear anything. Without the floor the
// packet is pasted into a process with no input loop and is simply gone — on exactly the backend whose
// handoff support this feature was extended for.
// A terminal session STARTED for its message never reaches this function (#888): `launchNewSession` puts the message on
// the command line or offers it, and the handoff that resumes a stopped session offers it too. What is typed here is a
// pipe session, or a terminal session that was already running and is past its start-up.
function seedSessionWhenReady(sessionId, seedText, { graceMs = 0, announcesReady = false, timelineLabel, timelineNote } = {}) {
  const SETTLE_MS = 700;
  const POLL_MS = 250;
  const MAX_WAIT_MS = 12000 + graceMs;
  const startedAt = Date.now();
  let seeded = false;
  // The ENTRY, not the id, is what is followed. A backend that names its own session can re-key it while
  // this waits — the runtime-driven Pi does within seconds of starting (#568) — and the re-key moves this
  // same object under the new id. Looking the launch id up again would find nothing and drop the seed.
  const launchedEntry = openSessions.get(sessionId) || null;
  const currentEntry = () => {
    const byId = openSessions.get(sessionId);
    if (byId) return byId;
    if (!launchedEntry) return null;
    for (const e of openSessions.values()) if (e === launchedEntry) return e;
    return null;
  };

  function attempt() {
    if (seeded) return;
    const entry = currentEntry();
    if (!entry || entry.closed) return; // session closed before it was ready
    const liveId = (entry.session && entry.session.sessionId) || sessionId;

    const elapsed = Date.now() - startedAt;
    if (elapsed < graceMs) { setTimeout(attempt, POLL_MS); return; }   // it cannot listen yet

    // A session driven over a pipe (#568) has no screen to settle and queues what it is sent until it can
    // read it — so it is seeded at once rather than after a quiet spell that never comes.
    const pipe = !!entry.conversation;
    const last = lastActivityTime.get(liveId);
    const quietFor = last ? Date.now() - last.getTime() : Infinity;
    const settled = last && quietFor >= SETTLE_MS;
    const timedOut = elapsed >= MAX_WAIT_MS;

    // A backend that ANNOUNCES its session (`announcesSessionReady`) is not guessed at. Where that exists
    // it replaces the quiet rule rather than joining it — the quiet rule is what fires too early on such a
    // CLI, so keeping it as an alternative would keep the bug (#640). The timeout still backstops it.
    //
    // **Ask whether the CLI announced, never whether the id changed.** Two unrelated routes re-key a
    // session, and the other one is a transcript file appearing in a store — which on Pi is born about
    // 1.8 s in, before its own report and before it takes a prompt. An id comparison cannot tell them
    // apart and would read a file's birth as readiness, which is this bug with a different cause.
    const announced = announcesReady
      && typeof window.sessionWasAnnounced === 'function' && window.sessionWasAnnounced(liveId);
    const ready = announcesReady ? announced : settled;

    if (pipe || ready || timedOut) {
      seeded = true;
      // Bracketed only when the CLI turned bracketed paste on, with any end-of-paste marker inside the text removed,
      // the rules the context-menu paste follows (#888). Without the mode a line break would be an Enter, so a
      // multi-line message is offered instead of typed in pieces.
      const term = entry.terminal || null;
      const bracketed = !pipe && !!(term && term.modes && term.modes.bracketedPasteMode);
      if (!pipe && !bracketed && /[\r\n]/.test(seedText)) {
        offerSeedToUser(liveId, seedText, { label: timelineLabel });
        return;
      }
      const body = pipe || bracketed
        ? `\x1b[200~${String(seedText).replace(/\x1b\[201~/g, '')}\x1b[201~`
        : String(seedText);
      // Bracketed paste keeps the multi-line text intact, then SUBMIT.
      //
      // The submit is a CARRIAGE RETURN (\r), not a newline (\n). Enter is 0x0D on a terminal; 0x0A only
      // moves the cursor down. The handoff's other route sent \n and so pasted its prompt into the input
      // and never submitted it — while the code that follows sat waiting for an answer the user had to
      // press Enter to get. Both routes use this one function now, so they cannot drift apart again.
      // Through the renderer's one input seam (`shell/prompt-staging.js`), like every writer of a
      // session's stdin: this chunk ENDS in the submit, so it leaves the prompt line clean, and a
      // staged prompt must not be held behind text that was sent before anyone could look at it.
      const seededAt = Date.now();
      sendSessionInput(liveId, `${body}\r`);
      // The write is not the end of it (#648): a CLI can refuse the submit, and then the text sits unsent in
      // its own composer. A pipe session answers for itself — main hands a refused turn back to its view.
      if (!pipe) watchSeedSubmit({ currentEntry, launchId: sessionId, seedText, seededAt });
      // Main cannot see this one: from its side a seeded session is a session that received input. So
      // it is NOTED rather than recorded here — main still writes it, and every window still hears it.
      window.api.noteTimelineEvent(
        liveId, 'started',
        timelineLabel || 'Handoff seeded',
        timelineNote || 'Seeded fresh session with the handoff packet.',
      );
      return;
    }
    setTimeout(attempt, POLL_MS);
  }

  setTimeout(attempt, POLL_MS);
}

// Did a seed's submit land? (#648)
//
// A seed used to be written and forgotten, so a submit the CLI refused was lost by construction: the user
// found an idle session with their text sitting unsent in the CLI's own composer (#640 was one way there).
// The readback is the one thing every backend already reports whatever its CLI: the session STARTING WORK.
// A busy edge after the write, a turn that already finished, or the session being busy now all say the
// submit landed. Nothing here reads what the CLI printed — its words for "not ready" stay in its own
// folder, and no backend id is asked.
//
// No turn within SEED_CONFIRM_MS: the user is told, with the text to copy, rather than left to find it. It used to
// send the bare Enter again first, twice — and an Enter into a dialog the CLI opened in the meantime picks its default
// unseen, which nothing here can rule out (#888). So the app presses nothing it cannot see. The cost of the
// heuristic is stated here rather than discovered — a backend whose busy report is slow, or missed for a
// very short turn, can draw this notice about a message that did go out. That is the cheaper mistake: it
// costs a glance, while the one it replaces cost the message.
const SEED_CONFIRM_MS = 15000;

function seedTurnStarted(ids, since) {
  for (const id of ids) {
    if (!id) continue;
    if (sessionBusyState.get(id)) return true;
    if ((turnStartedAt.get(id) || 0) >= since) return true;
    if ((finishedAt.get(id) || 0) >= since) return true;
  }
  return false;
}

function watchSeedSubmit({ currentEntry, launchId, seedText, seededAt }) {
  function check() {
    const entry = currentEntry();
    if (!entry || entry.closed) return;   // closed before it could be asked
    const liveId = (entry.session && entry.session.sessionId) || launchId;
    // The process ended: there is no composer left to submit into, and its own exit says what happened.
    if (!activePtyIds.has(liveId) && !activePtyIds.has(launchId)) return;
    if (seedTurnStarted([launchId, liveId], seededAt)) return;
    // Named the way every other toast names a session (shell/prompt-staging.js).
    const session = sessionMap.get(liveId) || entry.session || null;
    const name = (typeof stagedPromptSessionLabel === 'function' && stagedPromptSessionLabel(session)) || 'this session';
    showControlToast({
      message: `The first message for “${name}” was not submitted. It may still be in the session's input — press Enter there, or copy it from here.`,
      actionLabel: 'Copy message',
      onAction: async () => { try { await navigator.clipboard.writeText(seedText); } catch { /* nothing to copy into */ } },
      timeoutMs: 60000,
    });
  }
  setTimeout(check, SEED_CONFIRM_MS);
}

// A first message the app will not type (#888): the session may be showing a start-up dialog, and keystrokes would
// answer it. The user gets the text with two ways to use it once they see the session's composer: Insert puts it
// there through the context-menu paste (bracketed only when the CLI asks for it, never submitted), Copy hands it over.
// The id is followed like the seed does: a backend that names its own session re-keys the entry while this waits.
//
// The toast stays until the user closes it: the text may exist nowhere else (an edited packet, a generated prompt), and
// a start-up dialog can take longer than any timeout. Copy leaves it open. `seedOffers` remembers, by the launch id,
// that a message was offered and when it was inserted, so a caller that waits for the answer (the handoff reading the
// previous session) counts from the Insert instead of from the launch.
const seedOffers = new Map();

function seedOfferState(sessionId) {
  return seedOffers.get(sessionId) || null;
}

function offerSeedToUser(sessionId, seedText, { label } = {}) {
  seedOffers.set(sessionId, { insertedAt: 0 });
  const launchedEntry = openSessions.get(sessionId) || null;
  const currentEntry = () => {
    const byId = openSessions.get(sessionId);
    if (byId) return byId;
    for (const e of openSessions.values()) if (e === launchedEntry) return e;
    return null;
  };
  const session = sessionMap.get(sessionId) || (launchedEntry && launchedEntry.session) || null;
  const name = (typeof stagedPromptSessionLabel === 'function' && stagedPromptSessionLabel(session)) || 'this session';
  // A session that ends takes its offer with it: the toast goes, and a caller waiting for the Insert is told (#888).
  let watch = null;
  const close = () => {
    if (watch) clearInterval(watch);
    watch = null;
    if (toast && toast.isConnected) toast.remove();
  };
  const toast = showControlToast({
    message: `${label || 'The first message'} for “${name}” is ready. Once the session shows its input, insert it there `
      + 'and send it yourself; it is not typed for you, because the CLI may be asking something first.',
    actions: [
      {
        // Kept open until the text really went in: an Insert into a session that has gone must not lose the text.
        label: 'Insert',
        keepOpen: true,
        onAction: () => {
          const entry = currentEntry();
          if (!entry || entry.closed || !entry.terminal) return;
          const liveId = (entry.session && entry.session.sessionId) || sessionId;
          pasteIntoTerminal(entry.terminal, liveId, seedText);
          entry.terminal.focus();
          const offer = seedOffers.get(sessionId);
          if (offer) offer.insertedAt = Date.now();
          close();
          // Kept long enough for the caller waiting on it to read the Insert, then forgotten.
          setTimeout(() => { if (seedOffers.get(sessionId) === offer) seedOffers.delete(sessionId); }, 60 * 60 * 1000);
        },
      },
      {
        label: 'Copy',
        keepOpen: true,
        onAction: async () => { try { await navigator.clipboard.writeText(seedText); } catch { /* nothing to copy into */ } },
      },
      { label: 'Dismiss', onAction: () => { close(); seedOffers.delete(sessionId); } },
    ],
    timeoutMs: 0,
  });
  // Only a session this window holds is watched; one mounted elsewhere is not "gone" because it is not here. When it
  // ends, the offer ends for whoever waits on it, but the toast stays: Copy still holds text that may exist nowhere else.
  if (launchedEntry) {
    watch = setInterval(() => {
      const entry = currentEntry();
      if (entry && !entry.closed) return;
      clearInterval(watch);
      watch = null;
      seedOffers.delete(sessionId);
    }, 2000);
  }
}

// Legacy alias
function openNewSession(project) {
  return launchNewSession(project);
}

// Inline-rename a session from wherever its name is shown, mirroring the sidebar's startRename:
// click → edit in place → save on Enter/blur, cancel on Escape, then sync the sidebar. Same backend as
// the sidebar (issue #95).
//
// It takes the element and the session (#358), because there are now two places a session's name is
// read and edited: the tabs-mode header and every pane's action row. A second implementation would have
// meant a second answer to "what does an empty name mean" — and the answer here is load-bearing: a name
// equal to the AI-title fallback is stored as `null`, which is what puts the session back to following
// its own summary instead of freezing today's summary as a manual name.
//
// `headerRenaming` stays a single flag rather than one per element: it exists to stop the AI-title
// refresh from overwriting the text mid-edit, and only one edit can be in flight — the caret is in it.
function startSessionRename(el, sessionId) {
  // The element an edit lives in can be destroyed under it — a pane's action bar is rebuilt on every
  // status edge (#358). `activeRename` is what lets the owner of that DOM end the edit first, and what
  // makes a lost element recoverable: without this the flag stayed true and every later rename, plus the
  // header's own AI-title refresh, was dead until the renderer restarted.
  if (activeRename && !activeRename.el.isConnected) endActiveRename(false);
  if (headerRenaming || !el || !sessionId) return;
  const entry = openSessions.get(sessionId);
  const session = (entry && entry.session) || sessionMap.get(sessionId);
  if (!session) return;
  headerRenaming = true;
  const original = el.textContent;
  el.contentEditable = 'plaintext-only';
  el.spellcheck = false;
  el.classList.add('editing');
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  const finish = async (commit) => {
    if (!headerRenaming) return;
    headerRenaming = false;
    activeRename = null;
    el.removeEventListener('keydown', onKey);
    el.removeEventListener('blur', onBlur);
    el.contentEditable = 'false';
    el.classList.remove('editing');
    if (commit) {
      el.textContent = await saveSessionName(session, el.textContent);
    } else {
      el.textContent = original;
    }
  };
  function onKey(e) {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  }
  function onBlur() { finish(true); }
  el.addEventListener('keydown', onKey);
  el.addEventListener('blur', onBlur);
  activeRename = { el, sessionId, finish };
}

// Store a typed name and repaint everywhere it shows. Answers the text to display.
async function saveSessionName(session, typed) {
  const fallback = cleanDisplayName(session.aiTitle || session.summary);
  // The shared rule (#358): empty or "the automatic title again" both store null, which is what puts
  // the session back to following its own summary. The sidebar's copy of this had drifted.
  let nameToSave = resolveRenameTarget(typed, fallback);
  // The answer is the name it has now: without one of its own the session takes the CLI's title again (#961).
  try { nameToSave = (await window.api.renameSession(session.sessionId, nameToSave)).name; } catch {}
  session.name = nameToSave;
  if (typeof refreshSidebar === 'function') refreshSidebar();
  // The name is on screen in three places at once — the sidebar row, the header and every pane's
  // action row (#358). Repaint them from the record we just changed, or the one the user did NOT
  // rename from keeps yesterday's name until something else redraws it.
  if (window.panesView && window.panesView.active()) window.panesView.render();
  refreshSessionHeaderChrome();
  return nameToSave || fallback || session.sessionId;
}

// A rename typed as a command (`/rename <name>` in a conversation, #915): the same rule and repaint as the inline edit.
window.renameSessionTo = async (sessionId, typed) => {
  const entry = openSessions.get(sessionId);
  const session = (entry && entry.session) || sessionMap.get(sessionId);
  if (!session) return;
  const shown = await saveSessionName(session, typed);
  if (sessionId === activeSessionId && !headerRenaming) terminalHeaderName.textContent = shown;
};

// Is an inline rename open — in this element, or anywhere? Asked by whoever is about to rebuild the DOM
// the edit lives in (#358).
function isSessionRenaming(el) {
  if (!activeRename || !activeRename.el.isConnected) return false;
  return el ? activeRename.el === el : true;
}
// End an open edit before its element goes away. `commit` defaults to keeping what was typed: a repaint
// the user did not ask for must not throw their text away.
function endActiveRename(commit) {
  if (!activeRename) { headerRenaming = false; return; }
  const rename = activeRename;
  activeRename = null;
  headerRenaming = true; // finish() bails unless this is set — it was, unless the element already died
  rename.finish(commit !== false);
}
window.isSessionRenaming = isSessionRenaming;
window.endSessionRename = endActiveRename;
// The pane's action row calls the same thing with its own element (#358).
window.startSessionRename = startSessionRename;
function startHeaderRename() { startSessionRename(terminalHeaderName, activeSessionId); }
// A single click renames, and the double-click that used to be the only way still works — the gesture
// this was discovered by should not stop working because a cheaper one was added.
terminalHeaderName.addEventListener('click', (e) => { e.stopPropagation(); startHeaderRename(); });
terminalHeaderName.addEventListener('dblclick', (e) => { e.stopPropagation(); startHeaderRename(); });

// The header's name carries what the row no longer spells out: the AI title behind a rename, the
// terminal's own title, and the session id (#358). Beside the name goes the project, which is the fact
// that tells two sessions with the same summary apart and was the one thing the row never showed.
// Re-derived rather than written once, because all three inputs change under a running session — a fork
// re-keys the id, the CLI rewrites its title, and dedup fills in an AI title minutes later.
function refreshSessionHeaderChrome() {
  window.browserPane?.headerChanged(activeSessionId); // #952
  const session = activeSessionId
    ? ((openSessions.get(activeSessionId) || {}).session || sessionMap.get(activeSessionId))
    : null;
  if (!session) return;
  const runtime = (typeof getSessionRuntimeState === 'function') ? getSessionRuntimeState() : {};
  const status = (typeof getSessionStatus === 'function') ? getSessionStatus(session, runtime) : null;
  const ptyTitle = (openSessions.get(activeSessionId) || {}).ptyTitle || '';
  const tooltip = (typeof window.sessionBarTooltipFor === 'function')
    ? window.sessionBarTooltipFor(session, status, ptyTitle) : '';
  terminalHeaderName.title = [tooltip, 'Click to rename'].filter(Boolean).join('\n');
  if (terminalHeaderProject) {
    const project = (typeof window.sessionProjectLabel === 'function')
      ? window.sessionProjectLabel(session) : '';
    terminalHeaderProject.textContent = project;
    terminalHeaderProject.style.display = project ? '' : 'none';
  }
}
window.refreshSessionHeaderChrome = refreshSessionHeaderChrome;

async function showTerminalHeader(session) {
  const displayName = cleanDisplayName(session.name || session.aiTitle || session.summary);
  if (!headerRenaming) terminalHeaderName.textContent = displayName;
  terminalHeader.style.display = '';
  refreshSessionHeaderChrome();
  updateTerminalHeader();

  // Show active shell profile
  try {
    const effective = await window.api.getEffectiveSettings(session.projectPath);
    const profileId = effective.shellProfile || 'auto';
    if (profileId === 'auto') {
      terminalHeaderShell.style.display = 'none';
    } else {
      const profiles = await window.api.getShellProfiles();
      const profile = profiles.find(p => p.id === profileId);
      terminalHeaderShell.textContent = profile ? profile.name : profileId;
      terminalHeaderShell.style.display = '';
    }
  } catch {
    terminalHeaderShell.style.display = 'none';
  }
}

// Session timeline viewer (renderTimelineViewer, renderTimelineFilters, showTimelineViewer + the two filter
// listeners) → session/timeline-view.js (#302). Loaded after app.js, since those listeners read app.js DOM
// consts at parse time.

// Terminal lifecycle (createTerminalEntry, destroySession, showSession, setupDragAndDrop) → terminal-manager.js

// `show: false` mounts the session without switching the view to it — the launch
// restore reopens several at once and would otherwise reveal, focus and re-fit
// each terminal in turn before landing on the one that should have focus.
// `ignoreLiveOwner` is the user overruling the "this session is running elsewhere" refusal (#172). It is
// a flag on the third argument rather than a customOptions object, because customOptions REPLACES the
// resolved launch options — passing one just to carry a flag would strip the session's own model,
// permission mode and everything else the cascade resolved.
// `askTrust: false` is a mount nobody asked for at the keyboard (the boot fallback): a backend refusing an
// untrusted project then says so in the tab, and no dialog appears in front of a user who clicked nothing
// (#655). A `show: false` mount is the launch restore, and asks nothing either.
// `openerChoice` (#670) is the view the user picked for this open — the owner ("Terminal") or a driver of it
// ("GUI") — when it is not already in `customOptions` (the conflict retry carries it here, because a
// customOptions object would replace the resolved launch options). Main validates it and stores it once the
// spawn succeeded.
// `missingCwd` is the answer to "the folder this session ran in is gone" (#862): 'continue' runs it in the project's folder.
// `accountChoice` is the answer to "this session belongs to another account" (#927): 'continue' resumes it on this login.
async function openSession(session, customOptions, { show = true, ignoreLiveOwner = false, askTrust = true, openerChoice = null, missingCwd = null, accountChoice = null } = {}) {
  // Opening a terminal session is a fresh navigation — drop any pending
  // "return to tasks" target so a later viewer-close doesn't jump back to tasks.
  window.__tasksReturnTarget = null;
  window.__bookmarksReturnTarget = null;
  const { sessionId, projectPath } = session;
  // The view explicitly asked for (#670), from the Resume dialog or carried through a retry.
  const requestedView = (customOptions && customOptions.openerChoice) || openerChoice || null;

  // The session lives in a window of its own (#2). Mounting it here as well would put two xterms on one
  // PTY — every keystroke echoed twice, both fighting over the size. Raise its window instead.
  if (typeof window.isSessionDetached === 'function' && window.isSessionDetached(sessionId)) {
    window.api.focusDetachedWindow(sessionId);
    return;
  }

  // If already open, handle closed-session cleanup or just show it
  if (openSessions.has(sessionId)) {
    const entry = openSessions.get(sessionId);
    if (entry.closed) {
      destroySession(sessionId);
      if (session.type === 'terminal') {
        launchTerminalSession({ projectPath: session.projectPath });
        return;
      }
    } else {
      if (show) showSession(sessionId);
      return;
    }
  }

  // Something OUTSIDE Switchboard is already running this session (#172). ASK BEFORE OPENING ANYTHING:
  // the alternative is a tab that appears, prints a refusal and sits there exited, which is the shape
  // this issue exists to remove. The main process guards this too — that one catches a call this check
  // never saw (a stale renderer, a window that opened between two polls) and answers with the same
  // dialog, so both routes end in the user choosing rather than in a dead terminal.
  //
  // Not a verdict: a background agent listed as blocked was measured resuming perfectly well. The list
  // says a process is associated, not that the CLI will refuse — hence a question with three answers.
  if (!ignoreLiveOwner && typeof liveOwnerFor === 'function' && typeof window.showResumeConflict === 'function') {
    const owner = liveOwnerFor(sessionId);
    if (owner) {
      window.showResumeConflict({ sessionId, projectPath, owner, openerChoice: requestedView });
      return;
    }
  }

  // What was left of the session's last run is not about this one: a timed close would take the tab, and whatever this start
  // says in it, and a stop nobody's exit answered would do the same.
  if (typeof window.cancelTabAutoClose === 'function') window.cancelTabAutoClose(sessionId);
  userStoppedSessions.delete(sessionId);

  // Create new terminal entry (hidden until showSession). With a view asked for (#670), the surface is the
  // REQUESTED backend's — a terminal or a conversation — not the one the row carried until now, because a
  // fresh spawn does not replay what it wrote before an entry existed to receive it.
  const entry = createTerminalEntry(requestedView ? { ...session, backendId: requestedView } : session);

  // Open terminal in main process.
  // Resume is binary-bound (§5.11): main reapplies the session's RECORDED backend, so we must not
  // hand it Claude's launch defaults when the session belongs to another binary — Claude's `model`
  // would land on Codex's `-m`, and its permission mode means nothing there. Resolve the options for
  // the session's OWN backend instead. (No backendId is sent: main reapplies the recorded one.)
  //
  // The guard here only fires when backend-registry.js has not loaded at all — `sessionBackendId` carries
  // its own documented fallback for a session that predates provenance. And if the registry is missing,
  // nothing about backends is known, so there is no id to give: '' resolves no options, and main still
  // reapplies the session's RECORDED backend, which is what decides the binary either way. Naming Claude
  // here (as this did) only ever meant "hand Claude's options to whatever this session is".
  //
  // A requested view resolves the options of the TARGET (#670): the other view of the pair has options of
  // its own. The dedicated `openerChoice` survives the `backendId` delete below — it is not the generic key.
  const resumeBackendId = requestedView || (window.sessionBackendId ? window.sessionBackendId(session) : '');
  const resumeOptions = customOptions || await resolveLaunchOptionsFor({ projectPath }, resumeBackendId);
  if (resumeOptions) delete resumeOptions.backendId;
  if (resumeOptions && requestedView) resumeOptions.openerChoice = requestedView;
  // Options the user chose for this launch (the Resume-with-config dialog) beat the model the session last ran on;
  // settings-resolved ones do not (#754). Main reads the mark and never passes it on. The dialog sends every field
  // and names the ones the user changed in `resumeChosen` (#760): only those count as chosen.
  if (resumeOptions && customOptions) {
    const chosen = Array.isArray(resumeOptions.resumeChosen) ? resumeOptions.resumeChosen : null;
    delete resumeOptions.resumeChosen;
    resumeOptions.resumeOverride = chosen || true;
  }
  // The `worktree` default applies to NEW sessions only. Resuming must reuse the
  // session's existing directory, so never pass --worktree on resume — otherwise
  // a plain-click resume tries to spin up a fresh git worktree and fails to attach
  // (the Resume-with-config dialog already omits worktree, which is why it works).
  if (resumeOptions) { delete resumeOptions.worktree; delete resumeOptions.worktreeName; }
  // Carried through the spawn guard as the user's own answer (#172), never set by the app itself.
  const spawnOptions = (ignoreLiveOwner || missingCwd || accountChoice)
    ? {
      ...(resumeOptions || {}),
      ...(ignoreLiveOwner ? { ignoreLiveOwner: true } : {}),
      ...(missingCwd ? { missingCwd } : {}),
      ...(accountChoice ? { accountChoice } : {}),
    }
    : resumeOptions;
  let result = await window.api.openTerminal(sessionId, projectPath, false, spawnOptions);
  // Refused for want of trust (#655): asked of the user when they opened it, and started again on a yes.
  if (!result.ok && result.untrusted && show && askTrust && typeof grantTrustForLaunch === 'function'
      && await grantTrustForLaunch(result.untrusted)) {
    result = await window.api.openTerminal(sessionId, projectPath, false, spawnOptions);
  }
  if (!result.ok) {
    writeEntryError(entry, result.error);
    entry.closed = true;
    if (show) showSession(sessionId);
    // A session something else is running is not a failure to report and forget (#172): the CLI names a
    // way out — fork a copy — and the app can take it. The refusal carries the entry that says so.
    if (result.liveOwner && typeof window.showResumeConflict === 'function') {
      window.showResumeConflict({ sessionId, projectPath, owner: result.liveOwner, message: result.error, openerChoice: requestedView });
    }
    // The folder the session ran in is gone (#862): the backend would ask, so the app does, before any launch.
    if (result.cwdGone && show && typeof window.showMissingCwdChoice === 'function') {
      window.showMissingCwdChoice({ session, projectPath, info: result.cwdGone, message: result.error, openerChoice: requestedView });
    }
    // The session belongs to another account (#927): the CLI would stop at a dialog nobody sees, so the app asks.
    if (result.accountMismatch && show && typeof window.showAccountMismatchChoice === 'function') {
      window.showAccountMismatchChoice({ session, projectPath, info: result.accountMismatch, message: result.error, openerChoice: requestedView });
    }
    return;
  }
  // The view is now the requested one, and main has stored it (#670). The row says so at once rather than
  // on the next projects refresh.
  if (requestedView && typeof sessionMap !== 'undefined') {
    const known = sessionMap.get(sessionId);
    if (known) { known.backendId = requestedView; known.openerStored = true; }
    // The row's view symbol and switch button are built from this row; nothing else re-renders it (the
    // pty edge only patches a class), so without this the row keeps saying the old view.
    refreshSidebar();
  }
  entry.pathShell = result.pathShell || null; // how a pasted or dropped path is quoted (#700)
  if (typeof setSessionMcpActive === 'function') setSessionMcpActive(sessionId, !!result.mcpActive);

  syncPtySize(sessionId); // push real dimensions to the (re)spawned/reattached PTY (#81)
  attachEntrySurface(entry); // …or, with no terminal, its conversation so far (#568)
  if (show) showSession(sessionId);
  // The rows behind a fold nobody opened are not built (#516), and a session BEHIND one can be opened
  // without ever passing a render — from the palette, a bookmark, a direct call. Session cycling and the
  // grid read their membership off the sidebar's rows, so a session with a tab open and no row is one the
  // grid gives no card and Ctrl+Shift+[/] skips. The fold keeps an open session's row; this is what makes
  // the sidebar notice that it now has one.
  if (sidebarContent && sidebarContent.querySelector('.session-item') && !canonicalSessionRow(sessionId)) {
    refreshSidebar();
  }
  pollActiveSessions();
}

// Relaunch a session from the tab context menu. If it's still running, stop the
// PTY first and wait for it to actually exit — main deletes the session from
// activeSessions on exit (see ptyProcess.onExit), so the follow-up open-terminal
// resumes a fresh process instead of reattaching to the dead PTY. Then reopen.
async function relaunchSession(sessionId) {
  const session = sessionMap.get(sessionId) || openSessions.get(sessionId)?.session;
  if (!session) return;
  const entry = openSessions.get(sessionId);
  if (entry && !entry.closed) {
    userStoppedSessions.add(sessionId); // suppress the "re-click to relaunch" banner
    try { await window.api.stopSession(sessionId); } catch { /* ignore */ }
    // Wait (bounded ~3s) until the exit event marks the entry closed — by then
    // main has cleared activeSessions, so openSession spawns fresh.
    for (let i = 0; i < 100 && !openSessions.get(sessionId)?.closed; i++) {
      await new Promise(r => setTimeout(r, 30));
    }
  }
  destroySession(sessionId);
  await openSession(session);
}
window.relaunchSession = relaunchSession;

// Mount (attach) an already-running session's terminal WITHOUT switching the
// single-terminal view — used by the grid auto-open path so every active
// session surfaces as a card without the user clicking it first. The session is
// guaranteed live (it comes from activePtyIds), so the main-process
// open-terminal handler takes its reattach branch: we attach to the existing
// PTY and never spawn a new `claude` process. Returns true once a usable
// terminal entry exists. Callers batch these and trigger a single grid rebuild.
async function attachRunningSession(session) {
  const { sessionId, projectPath } = session;
  // Same rule as openSession: a session rendered in a window of its own must not be mounted here as
  // well (#2). This path skips openSession entirely — the grid auto-open calls it directly — so the
  // guard has to be repeated, or switching to grid mode would put a second xterm on a live PTY.
  if (typeof window.isSessionDetached === 'function' && window.isSessionDetached(sessionId)) return false;
  const existing = openSessions.get(sessionId);
  if (existing) {
    if (!existing.closed) return true; // already mounted — nothing to do
    destroySession(sessionId);
  }

  const entry = createTerminalEntry(session);
  // Resume options mirror openSession() (worktree stripped) so that, in the rare race where the PTY
  // exited between the last poll and now, the fallback spawn still resumes the existing session rather
  // than starting a fresh one.
  //
  // They must be THIS session's backend's options, not Claude's: resolving Claude's defaults here would
  // hand a Claude model to `pi --model` / `codex -m` in exactly that race. (openSession() was fixed for
  // this; this caller was missed.) Which is why the fallback must not name Claude either — it only fires
  // when backend-registry.js has not loaded, and then '' is the honest answer (#225).
  const backendId = (typeof sessionBackendId === 'function' ? sessionBackendId(session) : null) || '';
  const resumeOptions = await resolveLaunchOptionsFor({ projectPath }, backendId);
  if (resumeOptions) { delete resumeOptions.worktree; delete resumeOptions.worktreeName; }
  const result = await window.api.openTerminal(sessionId, projectPath, false, resumeOptions);
  if (!result || !result.ok) {
    if (result && result.error) writeEntryError(entry, result.error);
    entry.closed = true;
    return false;
  }
  attachEntrySurface(entry);
  entry.pathShell = result.pathShell || null; // how a pasted or dropped path is quoted (#700)
  if (typeof setSessionMcpActive === 'function') setSessionMcpActive(sessionId, !!result.mcpActive);
  syncPtySize(sessionId); // see openSession (#81)
  return true;
}

// Handle window resize
window.addEventListener('resize', () => {
  if (gridViewActive) {
    for (const entry of openSessions.values()) {
      fitAndScroll(entry);
    }
    return;
  }
  if (activeSessionId && openSessions.has(activeSessionId)) {
    const entry = openSessions.get(activeSessionId);
    safeFit(entry);
    refreshViewport(entry); // repaint after resize so it doesn't leave a staircase (no atlas clear — shared, #262)
  }
});

/**
 * Is this admin view already open in another window (#381)?
 *
 * The file-driven views ask the same question on every pick (`routeFileToViewWindow`), so a Plan
 * opened from the sidebar lands in the window that holds the viewer. These three are opened by the
 * TAB and have no file to route, so nothing asked — and this window built a second copy of a view it
 * could see was elsewhere.
 *
 * Answers false for everything except "it is genuinely somewhere else", which is what keeps the local
 * path the one that always works: an older main process, a missing binding or a thrown call all land
 * there. The tab name IS the view kind for all three — `test/admin-tab-kinds.test.js` pins that,
 * because the day it stops being true this silently asks about a kind that does not exist.
 */
async function adminViewOpenedElsewhere(tabName) {
  if (typeof window.api?.focusViewWindow !== 'function') return false;
  let res = null;
  try { res = await window.api.focusViewWindow(tabName); } catch { return false; }
  if (!res || !res.focused) return false;
  if (typeof showControlToast === 'function') {
    // Named after the VIEW, not the window. A window is titled after the view it currently shows, and
    // raising it brings ours to the front — so the title main answered with is the one it had a moment
    // ago: asking for Projects announced “Already open in Activity +1”, naming the tab that just
    // stopped being in front.
    const label = window.panesView?.viewKindTitle?.(tabName) || tabName;
    showControlToast({ message: `${label} is already open in another window`, timeoutMs: 2500 });
  }
  return true;
}

// --- Tab switching ---
document.querySelectorAll('.sidebar-tab').forEach(tab => {
  tab.addEventListener('click', async () => {
    const tabName = tab.dataset.tab;
    if (tabName === activeTab) return;
    // Before ANY of the state below moves: a tab that raises another window must leave this one
    // exactly as it was, or the sidebar ends up marking a view that is not on screen here — the same
    // mismatch `closeAdminView` exists to prevent (#342). Only the three admin tabs ask; every other
    // tab keeps the synchronous path it has always had.
    if (ADMIN_TABS.includes(tabName) && await adminViewOpenedElsewhere(tabName)) return;
    // Remember where to return when an admin view is closed (#300). Only non-admin views are recorded, so the
    // close × always reaches a working view rather than bouncing between two admin overlays.
    if (!ADMIN_TABS.includes(activeTab)) previousTab = activeTab;
    activeTab = tabName;
    document.querySelectorAll('.sidebar-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tabName));

    // Clear search on tab switch. The box and the match state live here; the debounce timer lives in
    // shell/search-bar.js, so cancel it there too — a timer armed just before the switch would otherwise
    // fire runSearchQuery on the new tab.
    searchInput.value = '';
    searchBar.classList.remove('has-query');
    const wasFiltered = searchMatchIds !== null;
    searchMatchIds = null;
    searchMatchHits = null;
    searchMatchProjectPaths = null;
    window._cancelSearchDebounce?.();
    if (wasFiltered) refreshSidebar({ resort: true });   // the list would keep the hits of a search whose text is gone (#960)

    // Hide all sidebar content areas
    sidebarContent.style.display = 'none';
    // The "not on your list" notice belongs to the session list it stands under (#183).
    const unlistedNotice = document.getElementById('unlisted-notice');
    if (unlistedNotice) unlistedNotice.style.display = 'none';
    plansContent.style.display = 'none';
    statsContent.style.display = 'none';
    projectsViewer.style.display = 'none';
    variablesAdminContent.style.display = 'none';
    // statsViewer is the third main-area admin overlay (position:absolute; inset:0). It was omitted here and
    // only hidden by hideAllViewers() in the sessions/stats/projects/variables branches — so switching to a
    // sidebar-list tab (plans) left it covering the workspace. Closing Stats via × routes
    // through exactly that path, so hide it unconditionally like its two siblings (#300).
    statsViewer.style.display = 'none';
    sessionFilters.style.display = 'none';
    searchBar.style.display = 'none';
    // applyProjectTagFilterVisibility is in shell/sidebar-filters.js (loads after app.js, #228).
    if (typeof applyProjectTagFilterVisibility === 'function') applyProjectTagFilterVisibility(); // #133 — chips belong to Sessions only

    if (tabName === 'sessions') {
      sessionFilters.style.display = '';
      searchBar.style.display = '';
      searchInput.placeholder = 'Search...';
      sidebarContent.style.display = '';
      refreshUnlistedNotice();   // #183 — it hangs under this list, and only under it
      // Restore terminal area
      returnToTerminal();
      // Catch up on changes that happened while on another tab
      if (projectsChangedWhileAway) {
        projectsChangedWhileAway = false;
        loadProjects();
      }
    } else if (tabName === 'plans') {
      restoreMainArea();   // #301 — this sidebar-list tab keeps the terminal in the main area; restore it in
      searchBar.style.display = '';   // case we arrived from a takeover view that hid it.
      searchInput.placeholder = 'Search plans...';
      plansContent.style.display = '';
      loadPlans();
    } else if (tabName === 'stats') {
      statsContent.style.display = '';
      // Immediately show stats viewer in main area. hideAllViewers() (in
      // plans-memory-view.js) replaces the previously hand-maintained hide
      // lists, which had already diverged between branches (#79).
      hideAllViewers();
      placeholder.style.display = 'none';
      terminalArea.style.display = 'none';
      statsViewer.style.display = 'flex';
      loadStats();
    } else if (tabName === 'projects') {
      // Big-viewport admin list in the main area (its own filter, no sidebar content).
      hideAllViewers();
      placeholder.style.display = 'none';
      terminalArea.style.display = 'none';
      projectsViewer.style.display = 'flex';
      loadProjectsAdmin();
    } else if (tabName === 'variables') {
      // Session-independent variable management in the main area (own filter).
      // hideAllViewers doesn't know variablesAdminContent — the tab prologue
      // above hides it on every switch, so showing it here is enough.
      hideAllViewers();
      placeholder.style.display = 'none';
      terminalArea.style.display = 'none';
      variablesAdminContent.style.display = 'flex';
      loadVariablesAdmin();
    }
  });
});

// Plans & viewer helpers → plans-memory-view.js


// Grid view → grid-view.js
// Initialize grid observers now that DOM refs are ready
initGridObservers();

// JSONL viewer (renderJsonlText, formatDuration, makeCollapsible, renderJsonlEntry, showJsonlViewer) → jsonl-viewer.js

// Stats view (loadStats, requestStats, buildChartSection, buildKeyFigures, buildRhythm, drawUsageStrip, buildHeatmap) → stats-view.js, its chart → stats-chart.js

// Plan viewer → plans-memory-view.js


// Dialogs (resolveDefaultSessionOptions, forkSession, showNewSessionPopover,
// showNewSessionDialog, showResumeSessionDialog, showAddProjectDialog, launchTerminalSession) → dialogs.js


// --- Sidebar toggle ---
{
  const sidebar = document.getElementById('sidebar');
  const collapseBtn = document.getElementById('sidebar-collapse-btn');
  const expandBtn = document.getElementById('sidebar-expand-btn');

  collapseBtn.addEventListener('click', () => sidebar.classList.add('collapsed'));
  expandBtn.addEventListener('click', () => sidebar.classList.remove('collapsed'));
}

// --- Sidebar resize ---
{
  const sidebar = document.getElementById('sidebar');
  const handle = document.getElementById('sidebar-resize-handle');
  let dragging = false;

  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const width = Math.min(600, Math.max(200, e.clientX));
    sidebar.style.width = width + 'px';
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    // Refit active terminal
    if (!gridViewActive && activeSessionId && openSessions.has(activeSessionId)) {
      const entry = openSessions.get(activeSessionId);
      safeFit(entry);
    }
    // Save sidebar width to settings
    const width = parseInt(sidebar.style.width);
    if (width) {
      // Atomic key-scoped merge (see session-tabs persistOrder) — avoids clobbering
      // unrelated settings on a concurrent save / second window (issue #75).
      window.api.mergeSetting('global', { sidebarWidth: width });
    }
  });
}

// Close any open viewer overlay (Message History / Timeline / etc.) and restore
// the terminal area — grid, the active single session, or the placeholder.
function returnToTerminal() {
  // If a viewer (e.g. View messages) was opened by jumping from a task, closing
  // it returns to that task list instead of the terminal.
  if (window.__tasksReturnTarget && typeof openTasksView === 'function') {
    const t = window.__tasksReturnTarget;
    window.__tasksReturnTarget = null;
    openTasksView(t.filter, t.label);
    return;
  }
  // Same idea for a jump from the bookmark view — return to that list (#68).
  if (window.__bookmarksReturnTarget && typeof openBookmarksView === 'function') {
    const b = window.__bookmarksReturnTarget;
    window.__bookmarksReturnTarget = null;
    openBookmarksView(b.filter, b.label);
    return;
  }
  restoreMainArea();
}

// Restore the main area to its terminal state — grid, the active single session, or the placeholder. Split out
// of returnToTerminal (#301) so the sidebar-list tabs (Plans) can reuse it: those branches
// only fill the sidebar and assume the main area already shows the terminal, so entering one from a takeover
// admin view (Variables/Projects/Stats, which hid the terminal) left the main area blank. Unlike
// returnToTerminal this skips the tasks/bookmarks return-target hop — a tab switch is not a viewer close.
function restoreMainArea() {
  hideAllViewers();
  if (gridViewActive) {
    placeholder.style.display = 'none';
    terminalHeader.style.display = 'none';
    gridViewer.style.display = 'block';
    for (const entry of openSessions.values()) {
      if (!entry.closed) fitAndScroll(entry);
    }
  } else if (activeSessionId && openSessions.has(activeSessionId)) {
    showSession(activeSessionId);
  } else {
    placeholder.style.display = '';
  }
}

// Close the current main-area admin view (#300) by re-activating the previous view. Clicking the sidebar tab
// reuses the whole switch handler (hide/show/load + activeTab), so nothing goes stale — the same internal API
// openVariablesTab already uses. previousTab is a non-admin view by construction; the includes() guard is
// belt-and-braces.
function closeAdminView() {
  const target = ADMIN_TABS.includes(previousTab) ? 'sessions' : previousTab;
  document.querySelector('.sidebar-tab[data-tab="' + target + '"]')?.click();
}

// Re-apply global settings live — called when the pop-out settings window saves
// (Phase 2). Mirrors the apply done by the in-app settings save.
async function reapplyGlobalSettings() {
  const g = await window.api.getSetting('global');
  if (!g) return;
  try { window._applyNotificationSettings?.(g); } catch {}
  if (g.notifications) window._setNotificationSettings?.(g.notifications);
  if (g.runningInbox) window._setRunningInboxSetting?.(g.runningInbox);
  if (g.terminalTheme) window._applyTerminalTheme?.(g.terminalTheme);
  if (g.terminalFontFamily) window._setTerminalFontFamily?.(g.terminalFontFamily);
  if (g.terminalFontSize) window._setTerminalFontSize?.(g.terminalFontSize);
  if (g.terminalRightClick) window._applyTerminalRightClick?.(g.terminalRightClick);
  if (g.terminalMouseReporting && typeof setTerminalMouseReporting === 'function') setTerminalMouseReporting(g.terminalMouseReporting);
  const gpuMode = (g.gpuAcceleration === 'on' || g.gpuAcceleration === 'off' || g.gpuAcceleration === 'auto')
    ? g.gpuAcceleration
    : (g.terminalWebgl === false ? 'off' : 'auto'); // migrate old boolean (#87); default auto
  // Only on a CHANGE (#829): the switch resets the fallback and the loss count and loads WebGL into every open
  // terminal past the per-mode policy (#140, #320). Every window gets this broadcast for any global write, a
  // section move in the session sidebar included, and an unchanged value must not cost a WebGL reload each time.
  if (typeof window._getGpuAcceleration !== 'function' || window._getGpuAcceleration() !== gpuMode) {
    window._setGpuAcceleration?.(gpuMode);
  }
  window._setUsageThresholds?.({ fiveHWarn: g.usage5hWarn, fiveHCrit: g.usage5hCrit, sevenDWarn: g.usage7dWarn, sevenDCrit: g.usage7dCrit });
  window._setUsageBackendSelection?.(g.usageBackends || {});
  // The usage tray icon (#113). Off unless asked for, and it draws from the same payload the
  // status bar just rendered — no poll of its own.
  window._setUsageTray?.(g.usageTray || {});
  // The status bar's idle switch (#989) is shown by the global mode, among others: main answers.
  window.refreshIdleSwitch?.();
  if (g.visibleSessionCount != null) window._setVisibleSessionCount?.(g.visibleSessionCount);
  if (g.sessionMaxAgeDays != null) window._setSessionMaxAge?.(g.sessionMaxAgeDays);
  if (g.sidebarCollapseDefault) window._setSidebarCollapseDefault?.(g.sidebarCollapseDefault);
  if (Number.isFinite(g.sidebarCollapseAgeDays)) window._setSidebarCollapseAgeDays?.(g.sidebarCollapseAgeDays);
  if (g.shortcuts && typeof setAppShortcuts === 'function') setAppShortcuts(g.shortcuts);
  window._applySessionDisplaySettings?.(g);
  window._applyProjectSortSettings?.(g);
  // #281: the formatting bar's placement and visibility apply to an already-open
  // file, not only to the next one.
  window._applyViewerFormatSettings?.();
  // Tag definitions (name, colour, hidden/disabled) are edited in the same window
  // and are committed without a Save, so re-read them here: from the standalone
  // settings window this broadcast is the only thing that reaches the chips in the
  // sidebar and on the session cards (#174).
  window._refreshProjectTagFilter?.();
  window.bookmarksTags?.reloadTags?.();
  window.refreshCheckRun?.();   // #964: a backend that was switched on can run a project check
  // #277: VCS chip globals apply live on a settings change, not only at boot.
  vcsChipEnabled = g.vcsChipEnabled !== false;
  vcsShowBadge = g.vcsShowBadge === true;
  sidebarProjectSecondLine = g.sidebarProjectSecondLine === true;   // #741
  refreshSidebar?.();
  // #829: the order of the session sidebar's sections, moved in another window. Reads the cache refreshed above.
  if (typeof sessionSidebarOrderChanged === 'function') sessionSidebarOrderChanged();
  // #835: the sections hidden in another window, from the same cache.
  if (typeof sessionSidebarHiddenChanged === 'function') sessionSidebarHiddenChanged();
  // #892: one sidebar state for every session, switched on or moved in another window.
  if (typeof sessionSidebarSharedChanged === 'function') sessionSidebarSharedChanged();
  // #950: how many tasks and issues the session sidebar shows.
  if (typeof sessionSidebarRowLimitChanged === 'function') sessionSidebarRowLimitChanged();
  // #620: the handoff threshold and the fill text judge grid cards too. The sidebar rebuilds above; a grid
  // card only re-reads its health on a status update, which could be 30 s away in an idle window.
  if (typeof gridViewActive !== 'undefined' && gridViewActive && typeof updateGridCardStatuses === 'function') {
    updateGridCardStatuses();
  }
}

// --- Grid view toggle button (next to resort button in sidebar filters) ---
{
  // Viewer-overlay close buttons (Message History / Timeline headers) → back to terminal.
  document.querySelectorAll('[data-close-viewer]').forEach(btn => {
    btn.addEventListener('click', returnToTerminal);
  });

  // Close × on the main-area admin views (Variables / Projects / Stats, #300). Delegated because two of the
  // three headers (.va-header, .pa-header) are re-rendered on each load, so a directly-attached listener would
  // be lost. NOT data-close-viewer — that is bound to returnToTerminal above, which leaves activeTab stale
  // (and #variables-admin-content, being position:absolute, would then cover the restored terminal).
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-admin]')) closeAdminView();
  });

  // Terminal-header toolbar: View messages + Tasks scoped to the active session.
  const activeSessionObject = () =>
    (activeSessionId && openSessions.has(activeSessionId)) ? openSessions.get(activeSessionId).session : null;
  // View timeline sits left of View messages. Opens on Flow, or on the tab picked last (#826, #953).
  const timelineBtn = document.getElementById('terminal-timeline-btn');
  if (timelineBtn) {
    timelineBtn.addEventListener('click', () => {
      const s = activeSessionObject();
      if (s && typeof showTimelineViewer === 'function') showTimelineViewer(s);
    });
  }
  document.getElementById('terminal-browser-btn')?.addEventListener('click', () => {
    const s = activeSessionObject();
    if (s) window.browserPane?.toggle(s.sessionId);
  });
  const messagesBtn = document.getElementById('terminal-messages-btn');
  if (messagesBtn) {
    messagesBtn.addEventListener('click', () => {
      const s = activeSessionObject();
      if (s && typeof showJsonlViewer === 'function') showJsonlViewer(s);
    });
  }
  const sessionSidebarBtn = document.getElementById('terminal-sidebar-btn');
  if (sessionSidebarBtn) {
    sessionSidebarBtn.addEventListener('click', () => {
      const s = activeSessionObject();
      if (s && typeof sessionSidebarToggle === 'function') sessionSidebarToggle(s.sessionId);
    });
  }
  const sessionTasksBtn = document.getElementById('terminal-tasks-btn');
  if (sessionTasksBtn) {
    sessionTasksBtn.addEventListener('click', () => {
      const s = activeSessionObject();
      if (!s || typeof openTasksView !== 'function') return;
      openTasksView({ sessionId: s.sessionId }, 'Session · ' + (s.name || s.aiTitle || s.summary || s.sessionId));
    });
  }

  // The settings pop-out button was here. It moved the panel from the overlay into a window of its
  // own, and with the overlay gone (#365) there is nothing to move: settings open in that window.
  if (window.api && typeof window.api.onSettingsChanged === 'function') {
    window.api.onSettingsChanged(reapplyGlobalSettings);
  }

  // Closing the window kills every running session — a CLI mid-turn included. Main cancels the close and
  // asks here, so the question looks like the rest of the app instead of like a Windows system box, and
  // then closes for real if the answer is yes. Not dismissible: a stray click on the backdrop must not
  // read as an answer to a question about work that cannot be got back.
  if (window.api && typeof window.api.onConfirmClose === 'function') {
    window.api.onConfirmClose(async (warning) => {
      let ok = false;
      try {
        ok = await showControlDialog({
          title: warning?.title || 'Sessions are still running',
          message: warning?.message || 'Closing Switchboard stops every running session.',
          details: warning?.details || [],
          // Main words this; the literal is the fallback for a warning that carries no label.
          confirmLabel: warning?.confirmLabel || 'Close and stop them',
          cancelLabel: 'Cancel',
          tone: 'danger',
          dismissible: false,
          // Enter answers with the safe choice, as the native fallback's defaultId does: a reflexive Enter
          // must not stop every running session.
          initialFocus: 'cancel',
        });
      } catch { ok = false; }
      window.api.confirmCloseResult(!!ok);
    });
  }

  const gridToggleBtn = document.createElement('button');
  gridToggleBtn.id = 'grid-toggle-btn';
  gridToggleBtn.title = gridViewActive ? 'Exit session overview' : 'Session overview';
  gridToggleBtn.setAttribute('aria-label', gridToggleBtn.title);
  gridToggleBtn.setAttribute('data-tooltip', gridToggleBtn.title);
  gridToggleBtn.innerHTML = '<svg width="14" height="14" stroke="currentColor" fill="none" stroke-width="2" viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg>';
  gridToggleBtn.addEventListener('click', toggleGridView);
  // Insert next to the resort button
  resortBtn.parentElement.insertBefore(gridToggleBtn, resortBtn);

  // Global keyboard shortcuts (covers non-terminal focus)
  // When a terminal is focused, xterm's customKeyEventHandler fires first and sets
  // e._handled to prevent the document listener from double-firing the same action.
  document.addEventListener('keydown', (e) => {
    if (e._handled) return;
    // Whatever is pressed in a dialog is not for the views behind it (#979).
    const inDialog = !!dialogOfKey(e);
    // Grid move mode owns Esc/Enter/arrows while it runs — check before the
    // Escape branch below, which would otherwise close a viewer instead.
    if (!inDialog && typeof handleGridMoveModeKey === 'function' && handleGridMoveModeKey(e)) return;
    if (e.key === 'Escape' && inDialog) return;
    // Esc closes an open Message History / Timeline viewer → back to terminal.
    if (e.key === 'Escape' && (jsonlViewer.style.display !== 'none' || timelineViewer.style.display !== 'none'
        || (tasksViewer && tasksViewer.style.display !== 'none')
        || (bookmarksViewer && bookmarksViewer.style.display !== 'none')
        || (projectCheckViewer && projectCheckViewer.style.display !== 'none'))) {
      e.preventDefault();
      returnToTerminal();
      return;
    }
    // Esc closes an open main-area admin view (Variables / Projects / Stats) → previous view (#300). After the
    // viewer branch above, so a viewer opened by shortcut over an admin tab still closes to the terminal first.
    if (e.key === 'Escape' && ADMIN_TABS.includes(activeTab)) {
      e.preventDefault();
      closeAdminView();
      return;
    }
    // The command palette (default F1, #274/#491). Before the view shortcuts below so it opens from
    // anywhere; a focused terminal never reaches here, which is why terminal-manager has its own branch.
    if (matchShortcut('commandPalette', e, isMac, appShortcuts)) {
      e.preventDefault();
      if (typeof openCommandPalette === 'function') openCommandPalette();
      return;
    }
    // Toggle grid view (default Cmd/Ctrl+Shift+G)
    if (matchShortcut('gridToggle', e, isMac, appShortcuts)) {
      e.preventDefault();
      toggleGridView();
      return;
    }
    // Cmd/Ctrl+Shift+A (data-driven) → focus next session needing attention
    if (typeof isNextAttentionKey === 'function' && isNextAttentionKey(e, nextAttentionBinding)) {
      e.preventDefault();
      focusNextAttention();
      return;
    }
    // Bookmark (default Cmd/Ctrl+Shift+B) — context-aware toggle.
    if (matchShortcut('toggleBookmark', e, isMac, appShortcuts)) {
      e.preventDefault();
      window.bookmarksTags?.handleBookmarkShortcut();
      return;
    }
    // Create task from the current transcript selection (default Cmd/Ctrl+Shift+T).
    if (matchShortcut('createTask', e, isMac, appShortcuts)) {
      e.preventDefault();
      window.bookmarksTags?.createTaskFromSelection();
      return;
    }
    // Session navigation: Cmd+Shift+[/], Cmd+Arrow
    handleSessionNavKey(e);
  });

  // Tray "Focus next attention" menu item (spec 01); guarded so it's a no-op
  // until that IPC bridge exists.
  if (window.api && typeof window.api.onFocusNextAttention === 'function') {
    window.api.onFocusNextAttention(() => focusNextAttention());
  }

  // The usage tray's own two menu items (#113). Both are things the window already does — the tray is a
  // shortcut into them, never a second implementation. Guarded the same way the item above is: an older
  // preload has neither.
  if (window.api && typeof window.api.onOpenStats === 'function') {
    window.api.onOpenStats(() => document.querySelector('.sidebar-tab[data-tab="stats"]')?.click());
  }
  if (window.api && typeof window.api.onRefreshUsage === 'function') {
    window.api.onRefreshUsage(() => {
      if (typeof refreshStatusBarUsage === 'function') refreshStatusBarUsage();
    });
  }
}

// Warm up xterm.js renderer so first terminal open is fast
setTimeout(() => {
  const warmEl = document.createElement('div');
  warmEl.style.cssText = 'position:absolute;left:-9999px;width:400px;height:200px;';
  document.body.appendChild(warmEl);
  const warmTerm = new Terminal({ cols: 80, rows: 10 });
  const warmFit = new FitAddon.FitAddon();
  warmTerm.loadAddon(warmFit);
  warmTerm.open(warmEl);
  warmTerm.write(' ');
  requestAnimationFrame(() => {
    warmTerm.dispose();
    warmEl.remove();
  });
}, 100);


// --- Init: restore settings ---
(async () => {
  const global = await window.api.getSetting('global');
  if (global) {
    window._applyNotificationSettings(global);
    if (global.sidebarWidth) {
      document.getElementById('sidebar').style.width = global.sidebarWidth + 'px';
    }
    // From the CASCADE, not from the raw blob (#237): an unsaved key used to leave the renderer on its own
    // literal, which is how a second default came to exist and disagree. The cascade already layers the
    // stored global over the default, so there is no raw-blob read for this key any more — one that only
    // ever assigned the same value would be a second answer waiting to drift again.
    try {
      const eff = await window.api.getEffectiveSettings(null);
      if (eff && eff.visibleSessionCount != null) visibleSessionCount = eff.visibleSessionCount;
    } catch { /* keep the boot value */ }
    if (global.sessionMaxAgeDays != null) {
      sessionMaxAgeDays = global.sessionMaxAgeDays;
    }
    // Read before the first render, not from the later applyCollapseDefault call: the fold is decided
    // while the rows are built, so a boot that learned the mode afterwards would paint one render on the
    // defaults. A stored 0 must survive, which `||` would eat.
    if (global.sidebarCollapseDefault) sidebarCollapseDefault = global.sidebarCollapseDefault;
    if (Number.isFinite(global.sidebarCollapseAgeDays)) sidebarCollapseAgeDays = global.sidebarCollapseAgeDays;
    vcsChipEnabled = global.vcsChipEnabled !== false;   // #277: default on
    vcsShowBadge = global.vcsShowBadge === true;        // #277: badge default off
    sidebarProjectSecondLine = global.sidebarProjectSecondLine === true;   // #741: default off
    if (global.terminalTheme && TERMINAL_THEMES[global.terminalTheme]) {
      currentThemeName = global.terminalTheme;
      TERMINAL_THEME = getTerminalTheme();
    }
    // Terminal font (size + family) — set the module vars before any terminal is
    // created so the first open already uses them.
    if (global.terminalFontFamily) window._setTerminalFontFamily?.(global.terminalFontFamily);
    if (global.terminalFontSize) window._setTerminalFontSize?.(global.terminalFontSize);
    if (global.notifications) {
      // _setNotificationSettings is assigned by shell/native-notifications.js (loads after app.js, #228);
      // `?.` so a boot that reaches here before that script parses degrades to a no-op, like the font
      // setters above, rather than throwing and aborting the rest of this IIFE (which ends in refreshSidebar).
      window._setNotificationSettings?.(global.notifications);
    }
    if (global.runningInbox) {
      window._setRunningInboxSetting(global.runningInbox);
    }
    if (global.terminalRightClick) terminalRightClickMode = resolveRightClickMode(global.terminalRightClick);
    if (global.terminalMouseReporting && typeof setTerminalMouseReporting === 'function') {
      setTerminalMouseReporting(global.terminalMouseReporting);
    }
    window._setGpuAcceleration?.(
      (global.gpuAcceleration === 'on' || global.gpuAcceleration === 'off' || global.gpuAcceleration === 'auto')
        ? global.gpuAcceleration
        : (global.terminalWebgl === false ? 'off' : 'auto')); // migrate old boolean (#87); default auto
    window._setUsageThresholds?.({ fiveHWarn: global.usage5hWarn, fiveHCrit: global.usage5hCrit, sevenDWarn: global.usage7dWarn, sevenDCrit: global.usage7dCrit });
    window._setUsageBackendSelection?.(global.usageBackends || {});
    window._setUsageTray?.(global.usageTray || {});
    if (global.shortcuts) setAppShortcuts(global.shortcuts);
    if (typeof window._applySessionDisplaySettings === 'function') window._applySessionDisplaySettings(global);
    // The project sort comes from Settings, and the boot never read it: it was taken from the
    // localStorage mirror alone, which is only written when the settings are SAVED. A profile whose
    // localStorage says something else — a fresh one, a cleared one — sorted by that instead, and the
    // saved value was ignored until the next save. It is the fallback the View menu falls back TO (#181),
    // so it has to be read here.
    if (typeof window._applyProjectSortSettings === 'function') window._applyProjectSortSettings(global);
  }

  refreshSidebar();
  // A recap left pending when this window last went away survives the reload now (#422) — asked for
  // here, after the settings are in, because the recap's own switch is one of them. It refreshes the
  // sidebar itself once it has something to show.
  if (typeof restoreAwayRecap === 'function') restoreAwayRecap();
})();

// Let the settings panel push updated key bindings live (no restart needed).
window._applyShortcuts = (stored) => setAppShortcuts(stored);

// Load the backend registry + the launch-time overlay once at startup (T-3.1), so the sidebar and the
// launch picker can resolve a session's backend synchronously. Best-effort: a failure here must not
// block the app — the caches simply stay empty and everything falls back to Claude.
if (typeof refreshBackendCaches === 'function') {
  refreshBackendCaches().then(() => refreshSidebar()).catch(() => {});
}

loadProjects().then(async () => {
  // Build the project tag-filter chip bar once projects are loaded (#98). _refreshProjectTagFilter is in
  // shell/sidebar-filters.js (loads after app.js, #228); `?.` so this boot callback degrades to a no-op if
  // it runs before that script parses, like the sibling call at the top of reapplyGlobalSettings.
  window._refreshProjectTagFilter?.();
  // Apply the configured startup collapse default once the sidebar (incl. project
  // sections) is built. 'remember' is a no-op (persisted state already applied).
  let gridAllowed = true;
  try {
    const g = await window.api.getSetting('global');
    // applyCollapseDefault is in shell/sidebar-collapse.js (loads after app.js, #228); guard so a boot that
    // reaches here before that script parses degrades to a no-op rather than throwing and skipping the mode.
    if (typeof applyCollapseDefault === 'function') applyCollapseDefault(g?.sidebarCollapseDefault || 'auto');
    gridAllowed = gridAllowedForMode(g?.sessionDisplayMode);
  } catch { /* ignore */ }

  // Restore grid view preference before opening sessions so they enter grid mode.
  // The mosaic belongs to grid mode alone (#343) — tabs is single-view, panes hosts
  // its tree in #terminals. In both, heal a stale grid flag (a desync from a lost
  // startup race, or a boot that predates the gate) back to 0 so it can't fire next
  // boot either. Read the mode from settings, not the <body> class — the class is
  // set by a separate async chain that can still be pending here.
  if (!gridAllowed) {
    if (localStorage.getItem('gridViewActive') === '1') localStorage.setItem('gridViewActive', '0');
    // The RUNTIME flag has to be healed too, not just the stored one. `gridViewActive` is read at
    // parse time (line 89) and `showSession`'s grid branch trusts it directly, so leaving it true
    // would keep a fifth door open all boot long — and the body class this could otherwise be read
    // from is set by a separate async chain that has not necessarily run yet.
    gridViewActive = false;
  } else if (localStorage.getItem('gridViewActive') === '1') {
    showGridView();
    // Auto-fill the grid with already-running sessions on launch. A fresh poll
    // refreshes activePtyIds (the idle cadence may not have run yet); its
    // handler then mounts them via ensureGridActiveSessionsMounted().
    pollActiveSessions();
  }
  if (isRendererReload) return;
  // Reopen the set of sessions that were open at the last ordinary quit.
  const restoredOpenSessions = await restoreOpenSessionsOnLaunch();
  if (restoredOpenSessions) return;
  // Fallback: restore the single active session (e.g. after a reload).
  if (activeSessionId && !openSessions.has(activeSessionId)) {
    const session = sessionMap.get(activeSessionId);
    if (session) openSession(session, null, { askTrust: false });
  }
}).then(() => {
  // The welcome tour on a first launch (#146) — chained AFTER the whole boot callback, including the
  // paths above that return early, because the restore ends in `showSession` → `terminal.focus()`. A
  // dialog opened before that resolves has its focus taken away by a terminal.
  //
  // The catch is on THIS call and not on the chain: a `.catch()` at the end would also swallow a throw
  // from the boot callback itself, and an unhandled rejection in the console is how a boot failure is
  // found at all (`node scripts/drive-app.js console`).
  Promise.resolve(window.welcomeTour?.maybeShowOnLaunch?.()).catch(() => {});
});

// Settings → Maintenance asks for the tour again; main relays it to this window (#146).
if (window.api && typeof window.api.onShowWelcomeTour === 'function') {
  window.api.onShowWelcomeTour(() => window.welcomeTour?.open?.());
}

// Live-reload sidebar when filesystem changes are detected
let projectsChangedTimer = null;
let projectsAdminChangedTimer = null;
let projectsChangedWhileAway = false;
/**
 * Is one of the app's own surfaces actually on screen in THIS window?
 *
 * One test for both layouts. In panes mode the element is adopted into a pane and its inline
 * `display` stops meaning anything — `.pane-hosted` forces `flex !important` and
 * `.pane-hosted-hidden` forces `none !important`, so an adopted-and-visible element can read
 * `display: none` inline while filling the pane. The computed value is right in every mode.
 */
function viewSurfaceOnScreen(id) {
  const el = document.getElementById(id);
  return !!el && getComputedStyle(el).display !== 'none';
}

window.api.onProjectsChanged(() => {
  // Debounce to avoid rapid re-renders during bulk changes
  if (projectsChangedTimer) clearTimeout(projectsChangedTimer);
  // The ADMIN table is a second surface onto the same data, and it reloaded on nothing (#382): a
  // project added while you were looking at it simply did not appear. In a detached window it is the
  // only thing on screen, so there it was the whole of the staleness — but the main window was stale
  // too, for as long as the table was the tab you were on.
  // A working session pushes on every transcript write, so this is debounced too and refreshes in
  // place rather than reloading (#672) — a full reload per push made the table unusable while it worked.
  if (projectsAdminChangedTimer) clearTimeout(projectsAdminChangedTimer);
  projectsAdminChangedTimer = setTimeout(() => {
    projectsAdminChangedTimer = null;
    if (viewSurfaceOnScreen('projects-viewer') && typeof refreshProjectsAdmin === 'function') {
      refreshProjectsAdmin().catch(err => console.warn('[projects-admin] refresh failed:', err));
    }
  }, 500);
  if (activeTab !== 'sessions') {
    projectsChangedWhileAway = true;
    return;
  }
  projectsChangedTimer = setTimeout(() => {
    projectsChangedTimer = null;
    loadProjects();
  }, 300);
});

// The saved-variable set moved in another window (#382). Only that window is told, so this never
// races the local optimistic update — and only a surface on screen is worth reloading.
window.api.onSavedVariablesChanged?.(() => {
  if (viewSurfaceOnScreen('variables-admin-content') && typeof loadVariablesAdmin === 'function') loadVariablesAdmin();
});

// Status bar
let activityTimer = null;
// The usage segments — their state, the colour thresholds, the two window._set* entry points, the
// snapshot and the poll — are shell/statusbar-usage.js (#218). The status bar is three elements that only
// ever shared this heading: renderDefaultStatus below paints status-bar-info, activityTimer and the
// onStatusUpdate listener paint status-bar-activity, and status-bar-usage is the module's.

function renderDefaultStatus() {
  const totalSessions = cachedAllProjects.reduce((n, p) => n + p.sessions.length, 0);
  const totalProjects = cachedAllProjects.length;
  const running = activePtyIds.size;
  const parts = [];
  if (running > 0) parts.push(`${running} running`);
  parts.push(`${totalSessions} sessions`);
  parts.push(`${totalProjects} projects`);
  statusBarInfo.replaceChildren(document.createTextNode(parts.join(' \u00b7 ')));

  // How full this window is (#352). Only from the threshold up \u2014 below it the number is clutter, and
  // the point is to be noticed on the day it matters. `terminal-pressure.js` owns the thresholds and
  // the sentence; this only paints them.
  const pressure = terminalPressure(openSessions.size);
  if (pressure.level === 'none') return;
  const seg = document.createElement('span');
  seg.className = 'status-bar-terminals ' + pressure.level;
  seg.textContent = pressure.label;
  seg.title = pressure.title;
  statusBarInfo.appendChild(document.createTextNode(' \u00b7 '));
  statusBarInfo.appendChild(seg);
}


// The session-restore cluster — the durable open-sessions blob, the progress bar and the relaunch
// mount — is shell/session-restore.js (#218). It reads the state declared here and writes none of it,
// so it moved unchanged; its pure half was already in shell/update-restart.js.

// A dev run only (#975): the code on disk is newer than the code that runs, until the sessions at work are done.
window.api.onDevRestartHeld?.(() => showControlToast({
  message: 'The code of this app changed. It restarts once no session is working.', timeoutMs: 0,
  actions: [{ label: 'Restart now', onAction: () => window.api.devRestartNow() }, { label: 'Hide', onAction: () => {} }],
}));

window.api.onStatusUpdate((text, type) => {
  if (activityTimer) clearTimeout(activityTimer);
  statusBarActivity.textContent = text;
  statusBarActivity.className = type === 'done' ? 'status-done' : '';
  if (!text || type === 'done') {
    activityTimer = setTimeout(() => {
      statusBarActivity.textContent = '';
      statusBarActivity.className = '';
    }, type === 'done' ? 3000 : 0);
  }
});

scheduleUsageStatusRefresh();

// --- Keep this window's copy of the session histories current (#396) ---
// Registered at parse time, before anything can fetch one: an event that arrives between a fetch and
// its listener would otherwise be the one line missing from the recap.
wireTimelineUpdates();


// --- Initialize file panel (MCP bridge UI) ---
if (typeof initFilePanel === 'function') initFilePanel();
