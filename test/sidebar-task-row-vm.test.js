'use strict';
// Spec 41 T8 (#804), behaviour half (#891). `test/sidebar-review-nesting.test.js` pins the task row partly by reading the
// source, which a row that drew nothing would also pass. This file builds the rows with the real `buildSessionItem`
// (shell/sidebar-session-row.js) and routes clicks through the real `dispatchSidebarActivation` (shell/sidebar-events.js),
// both loaded into one jsdom vm context with the few runtime names they reach for:
//   - the task row's Task pill and its two worktree buttons, and the caller's "N tasks" pill;
//   - `revealStartedTask` opening a closed worktrees fold, a collapsed worktree block and a deferred "N older" fold (#516);
//   - a task worktree's header Delete taking the task's door, "Remove Anyway" included;
//   - a caller re-keyed while its task runs: the link moves in the store and on the live child, the payload carries it,
//     and the caller's pill and reveal work under the new id.
// The click on the real sidebar stays the main session's (CLAUDE.md reflex 2).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { DatabaseSync } = require('node:sqlite');
const { applySchema } = require('../src/db/schema');
const { runMigrations } = require('../src/db/migrations');
const { taskChildIndexOf } = require('../src/renderer/shell/sidebar-state');

const REN = path.join(__dirname, '..', 'src', 'renderer');

// The real meta store over an in-memory database, as test/session-spawned-by.test.js does: `node:sqlite` behind a
// stubbed `src/db/connection.js`, in place before the store loads (.claude/rules/db.md).
const db = new DatabaseSync(':memory:');
applySchema(db);
runMigrations(db);
db.transaction = (fn) => (...args) => {
  db.exec('BEGIN');
  try { const out = fn(...args); db.exec('COMMIT'); return out; } catch (err) { db.exec('ROLLBACK'); throw err; }
};
const connectionPath = require.resolve('../src/db/connection');
require.cache[connectionPath] = { id: connectionPath, filename: connectionPath, loaded: true, exports: { db } };
const meta = require('../src/db/meta-store');

const PROJECT = '/invented/demo';
const WT = '/invented/data/worktrees/aaaa1111';

const caller = (over = {}) => ({ sessionId: 'caller', name: 'Plan the release', projectPath: PROJECT, modified: '2026-11-20T10:00:00Z', type: 'session', ...over });
const task = (over = {}) => ({
  sessionId: 'task-1', name: 'task preamble', projectPath: WT, modified: '2026-11-20T11:00:00Z', type: 'session',
  spawnedBy: 'caller', spawnKind: 'task', ...over,
});

const windows = [];
test.after(() => { for (const w of windows) w.close(); });

// One context holding the row builder and the delegated click handler, with what both read at call time stubbed.
function setup() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="sidebar-content"></div></body></html>', {
    url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  windows.push(window);
  const ctx = dom.getInternalVMContext();
  const doc = window.document;

  // What buildSessionItem reads, as in test/sidebar-session-row-vm.test.js: the status maps real, the helpers stubbed.
  Object.assign(window, {
    activePtyIds: new Set(), attentionSessions: new Set(), responseReadySessions: new Set(),
    sessionBusyState: new Map(), subagentActiveSessions: new Set(), lastActivityTime: new Map(),
  });
  window.formatDate = () => 'just now';
  window.cleanDisplayName = (s) => s || '';
  window.getSessionStatus = () => ({ className: 'status-active', label: 'Active' });
  window.getSessionRuntimeState = () => ({});
  window.getSessionHealth = () => ({ className: 'health-ok', label: 'OK', state: 'healthy' });
  window.getQuietDetailParts = () => [];
  window.getWorktreeLabel = () => '';
  window.sessionBackendId = (s) => s.backendId || 'claude';
  window._defaultBackendId = 'claude';
  window._showAllBadges = false;
  window.getBackend = () => null;
  window.backendMonogram = (id) => id.slice(0, 2).toUpperCase();
  window.sessionBadgeBackendId = (s) => window.sessionBackendId(s);
  // The worktree's name, the one its block shows (src/shared/worktree-path.js), simplified to the last segment.
  window.worktreeLabelOf = (p) => (p && p.startsWith('/invented/data/worktrees/') ? p.split('/').pop() : null);

  // app.js's session map and row lookup (canonicalSessionRow is copied from app.js: one line, no ancestor copies).
  window.sessionMap = new Map();
  window.canonicalSessionRow = (id, root = doc) => root.querySelector(`.session-item[data-session-id="${id}"]:not([data-ancestor-copy])`);
  window.sidebarContent = doc.getElementById('sidebar-content');
  window.sidebarTaskChildIndex = new Map();

  // Everything the clicks under test reach outside these two files, recorded.
  const calls = { open: [], changes: [], remove: [], plainDelete: [], dialogs: [], messages: [], loads: 0, refreshes: 0, scrolled: [] };
  window.openSession = (s) => calls.open.push(s.sessionId);
  calls.projectCollapsed = [];
  window.setProjectCollapsed = (p, collapsed) => calls.projectCollapsed.push([p, collapsed]);
  window.loadProjects = () => { calls.loads++; return Promise.resolve(); };
  window.refreshSidebar = () => { calls.refreshes++; if (typeof window.onRefresh === 'function') window.onRefresh(); };
  window.dialogAnswers = [];
  window.showControlDialog = async (opts) => { calls.dialogs.push(opts.confirmLabel); return window.dialogAnswers.shift(); };
  window.showControlMessage = async (opts) => { calls.messages.push(opts.title); };
  window.removeAnswers = [];
  window.api = {
    sessionChangesOpenDetails: (id) => calls.changes.push(id),
    taskRemoveWorktree: async (id, opts) => { calls.remove.push([id, !!(opts && opts.force)]); return window.removeAnswers.shift(); },
    deleteWorktree: async (p) => { calls.plainDelete.push(p); return { ok: true }; },
  };
  window.Element.prototype.scrollIntoView = function scrollIntoView() { calls.scrolled.push(this.dataset.sessionId); };

  for (const rel of ['lib/a11y-utils.js', 'lib/icons.js', 'shell/sidebar-session-row.js', 'shell/sidebar-events.js']) {
    vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  }
  window.sidebarContent.addEventListener('click', vm.runInContext('dispatchSidebarActivation', ctx));

  const build = (session) => vm.runInContext('buildSessionItem', ctx)(session);
  // Projects, the way a render hands them on: the payload index, the session map, and the click-time project list.
  const load = (projects) => {
    window.sidebarTaskChildIndex = taskChildIndexOf(projects);
    window.sessionMap.clear();
    for (const p of projects) for (const s of p.sessions) window.sessionMap.set(s.sessionId, s);
    window.__projects = projects;
    vm.runInContext('sidebarProjects = __projects', ctx);
  };
  const el = (cls, parent, tag = 'div') => {
    const n = doc.createElement(tag);
    n.className = cls;
    if (parent) parent.appendChild(n);
    return n;
  };
  const click = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const reveal = (id) => vm.runInContext('revealStartedTask', ctx)(window.sessionMap.get(id));
  return { window, doc, calls, build, load, el, click, reveal };
}

// The sidebar's shape around a task's worktree (shell/sidebar.js): the project's list, its caller row, the closed
// "1 worktree" fold, the worktree's collapsed block, and that block's "N older" fold. `deferred` leaves the task row unbuilt
// behind that fold (#516); otherwise it is built straight into the worktree's list.
function drawSidebar(s, { deferred, collapsedProject = false, missing = false }) {
  const projectGroup = s.el('project-group', s.window.sidebarContent);
  projectGroup.dataset.projectPath = PROJECT;
  const projectHeader = s.el('project-header' + (collapsedProject ? ' collapsed' : ''), projectGroup);
  const list = s.el('project-sessions', projectGroup);
  list.appendChild(s.build(s.window.sessionMap.get('caller')));
  const wtToggle = s.el('sidebar-children-caret worktree-fold-toggle', list);
  wtToggle.setAttribute('aria-expanded', 'false');
  const wtList = s.el('worktree-fold-list', list);
  wtList.style.display = 'none';
  const wtGroup = s.el('worktree-group' + (missing ? ' missing' : ''), wtList);
  wtGroup.dataset.projectPath = WT;
  const header = s.el('worktree-header collapsed', wtGroup);
  s.el('worktree-delete-btn', header, 'button');
  const wtSessions = s.el('worktree-sessions', wtGroup);
  if (!deferred) {
    wtSessions.appendChild(s.build(s.window.sessionMap.get('task-1')));
    return { wtToggle, wtList, header, projectHeader };
  }
  const more = s.el('sidebar-children-caret sessions-more-toggle', wtSessions);
  more.dataset.olderCount = '1';
  s.el('sessions-more-label', more, 'span');
  more.setAttribute('aria-expanded', 'false');
  const older = s.el('sessions-older', wtSessions);
  older.style.display = 'none';
  older.dataset.deferred = '1';
  // What the render the fold's toggle asks for does to an open deferred fold: it builds the rows (shell/sidebar.js). A
  // stand-in: the render's own decision (`olderListIsShowing`) is not run here, so this proves the reveal asks for a
  // render and looks again, not that the real render fills the fold. The click test covers that half.
  s.window.onRefresh = () => {
    if (older.style.display === 'none' || older.dataset.deferred !== '1') return;
    delete older.dataset.deferred;
    older.appendChild(s.build(s.window.sessionMap.get('task-1')));
  };
  return { wtToggle, wtList, header, more, older, projectHeader };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a task row carries the Task pill naming its caller, and its two worktree buttons act on the session', () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const row = s.build(s.window.sessionMap.get('task-1'));
  s.window.sidebarContent.appendChild(row);

  const pill = row.querySelector('.session-spawn-task-chip');
  assert.ok(pill, 'the Task pill is drawn');
  assert.equal(pill.textContent, 'Task');
  assert.equal(pill.className, 'session-detail-pill session-review-chip session-spawn-task-chip', 'the review pill\'s look, not the task list\'s chip');
  assert.match(pill.title, /^Started by “Plan the release” for a task/);
  assert.equal(row.querySelector('.session-task-chip'), null, 'the task LIST\'s chip is another thing');
  assert.equal(row.querySelector('.session-tasks-link-chip'), null, 'a task starts no tasks of its own here');

  const changes = row.querySelector('.session-task-changes-btn');
  const remove = row.querySelector('.session-task-remove-wt-btn');
  assert.ok(changes && remove, 'both buttons are drawn');
  assert.equal(changes.parentElement, remove.parentElement);
  assert.ok(changes.parentElement.classList.contains('session-actions'), 'in the row\'s actions, beside its other buttons');
  assert.equal(remove.nextElementSibling, row.querySelector('.session-archive-btn'), 'before Archive');
  assert.ok(changes.querySelector('svg') && remove.querySelector('svg'), 'icons, not bare buttons');

  s.click(changes);
  assert.deepEqual([...s.calls.changes], ['task-1'], 'the session\'s Changes window, by session id');
  assert.deepEqual([...s.calls.open], [], 'a button does not open the row');
});

test('the Task pill falls back to a neutral caller when the caller is not in the map', () => {
  const s = setup();
  s.load([{ projectPath: WT, sessions: [task({ spawnedBy: 'gone' })] }]);
  const pill = s.build(s.window.sessionMap.get('task-1')).querySelector('.session-spawn-task-chip');
  assert.match(pill.title, /^Started by another session's agent for a task/);
});

test('a row that is no task draws neither the pill nor the buttons; a review keeps its own pill', () => {
  const s = setup();
  const review = { ...task({ sessionId: 'rev-1', spawnKind: 'review', projectPath: PROJECT }) };
  s.load([{ projectPath: PROJECT, sessions: [caller(), review] }]);
  for (const id of ['caller', 'rev-1']) {
    const row = s.build(s.window.sessionMap.get(id));
    assert.equal(row.querySelector('.session-spawn-task-chip'), null, id);
    assert.equal(row.querySelector('.session-task-changes-btn'), null, id);
    assert.equal(row.querySelector('.session-task-remove-wt-btn'), null, id);
  }
  assert.equal(s.build(s.window.sessionMap.get('rev-1')).querySelector('.session-review-chip').textContent, 'Review');
});

test('the caller row counts its tasks in a pill named by their worktrees; one task is singular, none draws nothing', () => {
  const s = setup();
  const second = task({ sessionId: 'task-2', projectPath: '/invented/data/worktrees/bbbb2222', modified: '2026-11-20T12:00:00Z' });
  s.load([
    { projectPath: PROJECT, sessions: [caller()] },
    { projectPath: WT, sessions: [task()] },
    { projectPath: second.projectPath, sessions: [second] },
  ]);
  const pill = s.build(s.window.sessionMap.get('caller')).querySelector('.session-tasks-link-chip');
  assert.ok(pill);
  assert.equal(pill.textContent, '2 tasks');
  assert.equal(pill.className, 'session-detail-pill session-tasks-link-chip');
  assert.equal(pill.getAttribute('role'), 'button', 'reachable from the keyboard');
  assert.equal(pill.getAttribute('tabindex'), '0');
  assert.match(pill.title, /bbbb2222, aaaa1111\. Click to show the newest\.$/, 'newest first, by worktree name');

  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  assert.equal(s.build(s.window.sessionMap.get('caller')).querySelector('.session-tasks-link-chip').textContent, '1 task');
  s.load([{ projectPath: PROJECT, sessions: [caller()] }]);
  assert.equal(s.build(s.window.sessionMap.get('caller')).querySelector('.session-tasks-link-chip'), null);
});

test('the reveal opens the closed worktrees fold and the collapsed block, then marks the row and opens nothing', () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const { wtToggle, wtList, header } = drawSidebar(s, { deferred: false });
  s.click(s.window.sidebarContent.querySelector('.session-tasks-link-chip'));

  assert.equal(wtList.style.display, '', 'the worktrees fold is open');
  assert.ok(wtToggle.classList.contains('expanded'));
  assert.equal(wtToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(header.classList.contains('collapsed'), false, 'the worktree block is open');
  const row = s.window.canonicalSessionRow('task-1');
  assert.ok(row.classList.contains('task-revealed'), 'the row is marked');
  assert.deepEqual([...s.calls.scrolled], ['task-1']);
  assert.deepEqual([...s.calls.open], [], 'a reveal opens no session');
});

test('the reveal opens a deferred "N older" fold through its own toggle, looks again, and finds the built row (#516)', async () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const { wtToggle, wtList, header, more, older } = drawSidebar(s, { deferred: true });
  assert.equal(s.window.canonicalSessionRow('task-1'), null, 'not built behind the closed fold');

  s.click(s.window.sidebarContent.querySelector('.session-tasks-link-chip'));
  assert.ok(more.classList.contains('expanded'), 'the fold was opened by its own toggle');
  assert.equal(older.style.display, '');
  assert.equal(s.calls.refreshes, 1, 'which asked for the render that builds a deferred fold');

  // The second look is a 100 ms timer; under the suite's load it can come later, so wait for it with a deadline.
  for (let t = 0; t < 50 && !s.window.canonicalSessionRow('task-1')?.classList.contains('task-revealed'); t++) await wait(100);
  const row = s.window.canonicalSessionRow('task-1');
  assert.ok(row, 'the row is built');
  assert.ok(row.classList.contains('task-revealed'), 'and marked on the second look');
  assert.equal(wtList.style.display, '');
  assert.ok(wtToggle.classList.contains('expanded'));
  assert.equal(header.classList.contains('collapsed'), false);
  assert.deepEqual([...s.calls.scrolled], ['task-1']);
  assert.deepEqual([...s.calls.open], []);
});

test('the reveal opens a collapsed project above the task and keeps it open (#901); an open project is left alone', () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const { projectHeader } = drawSidebar(s, { deferred: false, collapsedProject: true });
  // A real click cannot reach a pill under a collapsed header, but the inbox and the keyboard reach the caller's row, and
  // the caller may sit in another project than its task. The reveal is driven directly here.
  s.reveal('caller');
  assert.equal(projectHeader.classList.contains('collapsed'), false, 'the project is open');
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.projectCollapsed)), [[PROJECT, false]], 'through the stored state its toggle writes');
  assert.ok(s.window.canonicalSessionRow('task-1').classList.contains('task-revealed'));

  const open = setup();
  open.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  drawSidebar(open, { deferred: false });
  open.click(open.window.sidebarContent.querySelector('.session-tasks-link-chip'));
  assert.deepEqual(JSON.parse(JSON.stringify(open.calls.projectCollapsed)), [], 'nothing written for a project that was open');
});

test('the reveal gives up after ten looks when the row never comes, and does not click an open fold shut', async () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const { more } = drawSidebar(s, { deferred: true });
  s.window.onRefresh = () => {}; // a render that builds nothing
  // Each look asks for the row once: the first, then ten more, then no further.
  let looks = 0;
  const lookup = s.window.canonicalSessionRow;
  s.window.canonicalSessionRow = (...args) => { looks++; return lookup(...args); };
  // The retries are timers; they are run here by hand, so the count does not depend on how loaded the machine is.
  const pending = [];
  s.window.setTimeout = (fn) => { pending.push(fn); return pending.length; };
  s.click(s.window.sidebarContent.querySelector('.session-tasks-link-chip'));
  for (let n = 0; pending.length && n < 50; n++) pending.shift()();
  assert.equal(looks, 11, 'bounded: the first look and ten more');
  assert.equal(pending.length, 0, 'and nothing after the last');
  assert.ok(more.classList.contains('expanded'), 'opened once and left open: a later look does not toggle it again');
  assert.equal(s.calls.refreshes, 1);
  assert.deepEqual([...s.calls.scrolled], [], 'nothing to scroll to');
});

test('a task worktree\'s header Delete takes the task\'s door: asked, then dirty, then "Remove Anyway" forces', async () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const { header } = drawSidebar(s, { deferred: false });
  s.window.dialogAnswers.push(true, true);
  s.window.removeAnswers.push({ dirty: true }, { ok: true });
  s.click(header.querySelector('.worktree-delete-btn'));
  await wait(20);
  assert.deepEqual([...s.calls.dialogs], ['Remove Worktree', 'Remove Anyway']);
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.remove)), [['task-1', false], ['task-1', true]], 'by session id, never a path');
  assert.deepEqual([...s.calls.plainDelete], [], 'not the plain git worktree remove');
  assert.equal(s.calls.loads, 1, 'the sidebar reloads once it is gone');
  assert.equal(header.classList.contains('collapsed'), true, 'the button does not toggle the block');
});

test('declining "Remove Anyway" keeps the worktree; a refusal is said, not swallowed', async () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [task()] }]);
  const row = s.build(s.window.sessionMap.get('task-1'));
  s.window.sidebarContent.appendChild(row);

  s.window.dialogAnswers.push(true, false);
  s.window.removeAnswers.push({ dirty: true });
  s.click(row.querySelector('.session-task-remove-wt-btn'));
  await wait(20);
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.remove)), [['task-1', false]], 'no forced second call');
  assert.equal(s.calls.loads, 0);

  s.window.dialogAnswers.push(true);
  s.window.removeAnswers.push({ ok: false, error: 'A session is still running in this worktree.' });
  s.click(row.querySelector('.session-task-remove-wt-btn'));
  await wait(20);
  assert.deepEqual([...s.calls.messages], ['Remove Worktree Failed']);
  assert.equal(s.calls.loads, 0);
});

test('a worktree with no task row keeps the plain git delete', async () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, sessions: [] }]);
  s.window.showDeleteWorktreeDialog = async () => true;
  const { header } = drawSidebar(s, { deferred: true });
  s.click(header.querySelector('.worktree-delete-btn'));
  await wait(20);
  assert.deepEqual([...s.calls.plainDelete], [WT]);
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.remove)), []);
});

test('a caller re-keyed while its task runs: the link follows, the payload carries it, the pill and the reveal work', () => {
  db.exec('DELETE FROM session_meta');
  meta.setSpawnedBy('task-1', 'caller', 'task');

  // The running task as the spawn records it (src/app/terminal/spawn.js), and its caller, which then names a new id.
  const transitions = require('../src/session/session-transitions');
  const liveTask = { _spawnedBy: 'caller', _spawnKind: 'task', _terminalTag: 'tag-task', projectPath: WT, _openedAt: 1 };
  const liveCaller = { _terminalTag: 'tag-caller', _idNamed: true, projectPath: PROJECT, _openedAt: 2 };
  const activeSessions = new Map([['caller', liveCaller], ['task-1', liveTask]]);
  transitions.init({
    PROJECTS_DIR: '/invented/nowhere', activeSessions, getMainWindow: () => null,
    log: { info() {}, warn() {}, debug() {}, error() {} },
    rekeyMcpServer: () => {}, rekeySessionBackend: () => {},
    rekeySpawnLinks: meta.rekeySpawnLinks,
    getClearClaim: () => null, releaseClearClaim: () => {},
  });
  transitions.adoptSessionId('tag-caller', 'caller-2');
  assert.ok(activeSessions.has('caller-2'), 'the caller moved');

  assert.deepEqual(meta.getSpawnedBy('task-1'), { spawnedBy: 'caller-2', spawnKind: 'task' }, 'stored: moved, still a task');
  assert.equal(liveTask._spawnedBy, 'caller-2', 'live: the running child follows');
  const live = require('../src/app/live-sessions');
  live.init({ activeSessions, sessionBackends: { get: () => null }, backends: { get: () => null } });
  const snap = live.snapshot().find((r) => r.sessionId === 'task-1');
  assert.deepEqual([snap.spawnedBy, snap.spawnKind], ['caller-2', 'task'], 'a running task with no transcript yet keeps its kind');

  // The payload the reload after the re-key reads (src/index/projects-view.js), from the store.
  const view = require('../src/index/projects-view');
  const cached = (sessionId, projectPath, modified) => ({ sessionId, projectPath, modified, summary: 'work', messageCount: 1, backendId: 'claude' });
  view.init({
    PROJECTS_DIR: '/invented/nowhere',
    activeSessions: new Map(),
    db: {
      getAllMeta: () => new Map([['task-1', { sessionId: 'task-1', ...meta.getSpawnedBy('task-1') }]]),
      getAllCached: () => [cached('caller-2', PROJECT, '2026-11-20T10:00:00Z'), cached('task-1', WT, '2026-11-20T11:00:00Z')],
      getAllFolderMeta: () => new Map(),
      setFolderMeta: () => {},
      getFavoritedProjects: () => new Set(),
      getProjectDisplayNames: () => new Map(),
      getProjectStates: () => new Map([[PROJECT, { registered: true, registeredAt: '2026-01-01T00:00:00Z' }], [WT, { registered: true, registeredAt: '2026-01-01T00:00:00Z' }]]),
    },
  });
  const payload = view.buildProjectsFromCache(false);
  const index = taskChildIndexOf(payload);
  assert.deepEqual([...index.keys()], ['caller-2'], 'the index answers the new id');
  assert.equal(index.has('caller'), false, 'and nothing under the old one');

  // The sidebar drawn from that payload: the caller under its new id still reaches its task. Drawn in the quiet shape
  // (the worktree inside the fold); a running one sits beside the fold (#598), which the reveal walks the same way.
  const s = setup();
  s.load(payload.map((p) => ({ projectPath: p.projectPath, sessions: p.sessions })));
  s.window.sessionMap.set('caller', s.window.sessionMap.get('caller-2')); // drawSidebar looks the caller up by its fixture name
  drawSidebar(s, { deferred: false });
  const pill = s.window.sidebarContent.querySelector('.session-tasks-link-chip');
  assert.equal(pill && pill.textContent, '1 task');
  assert.equal(pill.closest('.session-item').dataset.sessionId, 'caller-2');
  s.click(pill);
  assert.ok(s.window.canonicalSessionRow('task-1').classList.contains('task-revealed'));
  assert.deepEqual([...s.calls.open], []);
});

// #900: a task whose worktree was removed stays as a missing worktree block; the pill still counts it, the reveal still
// finds it, and that block's Delete is the clean-up of the history, never the task's removal door again.
test('a removed task worktree stays reachable: the pill counts it, the reveal finds it, Delete cleans up', async () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, missing: true, sessions: [task()] }]);
  const { header } = drawSidebar(s, { deferred: false, missing: true });
  const pill = s.window.sidebarContent.querySelector('.session-tasks-link-chip');
  assert.equal(pill && pill.textContent, '1 task');
  s.click(pill);
  assert.ok(s.window.canonicalSessionRow('task-1').classList.contains('task-revealed'));
  const cleaned = [];
  s.window.cleanupMissingEntry = async (p) => { cleaned.push(p); };
  s.click(header.querySelector('.worktree-delete-btn'));
  await wait(20);
  assert.deepEqual(cleaned, [WT]);
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.remove)), [], 'not the task door: the checkout is already gone');
  assert.equal(s.calls.loads, 1);
});

// #902: a row under a missing folder reads, and starts nothing. The owner's decision covers every such row.
test('a row under a missing worktree opens its transcript read-only; resume, fork and archive stay refused', () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, missing: true, sessions: [task()] }]);
  drawSidebar(s, { deferred: false, missing: true });
  const viewed = [];
  const timelines = [];
  s.window.showJsonlViewer = (x) => viewed.push(x.sessionId);
  s.window.showTimelineViewer = (x) => timelines.push(x.sessionId);
  s.window.forkSessionFromRow = () => { throw new Error('a fork in a folder that is gone'); };
  s.window.archiveSessionFromRow = () => { throw new Error('no action but reading'); };
  const row = s.window.canonicalSessionRow('task-1');
  s.click(row.querySelector('.session-summary'));
  assert.deepEqual(viewed, ['task-1'], 'the row click reads the transcript');
  assert.deepEqual([...s.calls.open], [], 'and resumes nothing');
  s.click(row.querySelector('.session-timeline-btn'));
  assert.deepEqual(timelines, ['task-1']);
  s.click(row.querySelector('.session-archive-btn'));
  s.click(row.querySelector('.session-task-remove-wt-btn'));
  assert.deepEqual(JSON.parse(JSON.stringify(s.calls.remove)), [], 'the task door is refused there too');
  assert.deepEqual(viewed, ['task-1'], 'an action button is not a read');
});

test('under a missing folder the lineage toggle still folds, the gutter opens nothing, a drag is refused', () => {
  const s = setup();
  s.load([{ projectPath: PROJECT, sessions: [caller()] }, { projectPath: WT, missing: true, sessions: [task()] }]);
  drawSidebar(s, { deferred: false, missing: true });
  const viewed = [];
  s.window.showJsonlViewer = (x) => viewed.push(x.sessionId);
  s.window.setLineageExpanded = () => {};
  const row = s.window.canonicalSessionRow('task-1');
  // The thread shape sidebar-lineage.js builds: a toggle and a closed list inside the head row.
  const thread = s.el('session-lineage-thread', row);
  const toggle = s.el('session-lineage-toggle sidebar-children-caret', thread);
  const list = s.el('session-lineage-ancestors', thread);
  list.style.display = 'none';
  s.click(toggle);
  assert.equal(list.style.display, '', 'the older sessions of the chain can be shown');
  s.click(thread);
  assert.deepEqual(viewed, [], 'neither the toggle nor the gutter is a read');
  assert.equal(s.window.sessionUnderMissingFolder(row), true);
  assert.equal(s.window.sessionUnderMissingFolder({ sessionId: 'x', parentSessionId: 'task-1' }), true, 'a subagent answers through its parent row');
  assert.equal(s.window.sessionUnderMissingFolder(s.window.canonicalSessionRow('caller')), false);
  // In panes mode, where a row can be dropped on a pane.
  s.window.panesView = { active: () => true };
  let refused = false;
  s.window.handleSessionDragStart({ target: row.querySelector('.session-summary'), preventDefault: () => { refused = true; }, dataTransfer: null });
  assert.equal(refused, true, 'not dropped on a pane, whose Launch would resume it where nothing is');
  assert.equal(s.window.__sessionDragId, undefined);
});
