'use strict';
// main.js does not grow back (#222).
//
// #213 took main.js from 5011 lines to ~2470 by moving eleven blocks into `src/app/` and `src/watch/`.
// What is left is a composition root plus the 86 IPC handlers below, which stayed on purpose: they are
// thin, they share no state, and moving them would buy churn and nothing else.
//
// That is also the problem. Writing the NEXT handler into main.js is the natural thing to do — there are
// 86 of them there showing you how. Do it a few more times and the split was cosmetic.
//
// So this is the invariant, and it is deliberately NOT "main.js has no handler bodies" (it has 86 and
// they are staying): main.js gains no NEW ones. The list below is grandfathered by name. A new handler
// fails here until it either moves into a module or is added to the list on purpose, with the reason.
//
// The set is compared BOTH ways. A stale entry — a handler that moved into a module but stayed in the
// list — is not just untidy: it is a hole, because it would let that same handler be written back into
// main.js later and pass. Moving one out means deleting its line here, and the failure says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const MAIN = path.join(__dirname, '..', 'src', 'main.js');

// The handlers #213 deliberately left in main.js (76 then; count the list for today's number). Append to this list ONLY with a reason, and only
// after asking whether the handler belongs in one of the modules in the "Where an IPC handler goes"
// table (.claude/rules/main-process.md). Shrinking it is always right.
const GRANDFATHERED = [
  'archive-session', 'backend-can-fork', 'backends-list', 'bookmark-counts-by-project', 'bookmark-list',
  'bookmark-list-admin', 'bookmark-remove', 'bookmark-toggle', 'clipboard-write-text',
  'delete-worktree', 'env-refs-check', 'get-about-info', 'get-active-sessions',
  'get-active-terminals', 'get-app-version', 'get-projects',
  'get-shell-profiles', 'get-usage',
  'handoff-transcript-path', 'index-worker-status', 'list-subagents',
  'mcp-diff-response', 'open-external', 'open-external-terminal', 'open-in-editor', 'open-path',
  'profiles-delete', 'profiles-list', 'profiles-save', 'profiles-set-default', 'profiles-validate',
  'project-tags-all', 'project-tags-get', 'project-tags-list-all', 'project-tags-set', 'read-clipboard',
  'read-file-dataurl', 'read-file-for-panel', 'read-session-jsonl',
  'read-subagent-jsonl', 'rebuild-cache', 'rename-session',
  'run-custom-launcher', 'save-file-for-panel',
  'search', 'session-backends-get-all', 'session-tags-all', 'session-tags-get',
  'session-tags-set', 'set-log-level', 'start-subagent-watch', 'stop-session', 'stop-subagent-watch',
  'tag-def-color', 'tag-def-create', 'tag-def-delete', 'tag-def-flags', 'tag-def-rename', 'tag-defs-list',
  'tags-list-all', 'task-create', 'task-list', 'task-open-counts', 'task-remove', 'task-update',
  'toggle-star',
];
// 'worktree-status' moved to src/app/vcs.js (#277 F5) — deleted from this list so it cannot be written
// back into main.js and pass.
// 'save-clipboard-image' moved to src/app/terminal/images.js (#307), which now owns every image the
// terminal inserts as a path — the clipboard snapshot, dropped bytes, a remote image — and their pruning.
// 'save-handoff' / 'list-handoffs' / 'delete-handoff' moved to src/app/handoffs.js (#468), which owns the
// directories a packet is read from and written to now that it is a file rather than a row.
// Shrank by 10 in #227: get-plans/read-plan/save-plan/get-memories/read-memory/save-memory/
// get-work-files/read-work-file/delete-work-file moved to src/app/plans-memory.js, and the dead
// get-stats handler was deleted. A name left here would let its handler be written back into main.js.

// Where a new handler goes instead. A red test that only says "no" ends as a new allow-list entry, so it
// has to name the alternative. .claude/rules/main-process.md's "Where an IPC handler goes" carries the
// same modules in
// prose — a rule with no mechanism gets skipped, a mechanism with no rule just gets an entry added to its
// list. Change one, change the other. The test below checks that every module named here still exists, so
// at least the advice cannot rot into a dead path.
//
// "Change one, change the other" was written and then not done: for six modules this list said nothing
// while the rule's table named them, and this list is the half an agent actually reads — it is the
// failure message. A handler with no home here becomes a GRANDFATHERED entry, which is the outcome the
// whole file exists to prevent. Nothing checks that the two agree; the test below only checks that the
// paths named here exist, so a module missing from BOTH stays missing quietly.
const WHERE_IT_GOES = `
A NEW IPC handler does not go in src/main.js. Pick the module that owns the area:

  src/app/windows.js             windows, the settings window, zoom, the close guard
  src/app/settings.js            the settings blob, the cascade, export/import
  src/app/notifications.js       notifications, the badge, the tray
  src/app/variables.js           saved variables and secret materialization
  src/app/hooks.js               the Claude Code hook server
  src/app/terminal/spawn.js      opening a terminal
  src/app/terminal/io.js         terminal input/resize/redraw/flow control
  src/app/plans-memory.js        the Plans tab and the plan convention
  src/app/handoffs.js            handoff packets — listing, saving, deleting
  src/app/vcs.js                 version-control status, the changes/diff windows
  src/app/detach.js              detached session windows, which window renders a session, moving one
  src/app/presence.js            whether the user is at the machine (focus + input, across every window)
  src/app/renderer-stalls.js     a window's own thread held for long, written to the log
  src/app/timeline.js            what happened to a session, and reading its history back
  src/app/store-record-notice.js live sessions their backend has no record of (no busy/idle to show)
  src/app/live-sessions.js       what main knows about a running session the index has never seen
  src/app/live-owners.js         whether something OUTSIDE Switchboard is holding a session
  src/app/backend-models.js      a backend's model discovery, and its notes on a typed option value
  src/app/backend-resources.js   a backend's own files — listing, reading, writing
  src/app/file-access.js         may this file be written
  src/app/file-watch.js          keeping an open document live while something else rewrites it
  src/app/convention-dirs.js     where a project keeps its handoffs and its plans
  src/app/skills.js              what a running session can be asked to run, and the neutral skill inventory
  src/app/plugins-inventory.js   the installed plugins and reported apps the Plugins manager lists
  src/app/resource-inventory.js  the agents, commands and rules the Plugins manager lists, and their read/save/create/delete doors (#823)
  src/app/instruction-files.js   the instruction, memory and settings files of one scope, their read/save doors, the project's work files (#823)
  src/app/project-check.js       what a project's agent setup costs and where it is broken, without a model (#964)
  src/app/check-run.js           the session that judges a project's agent setup, applying what the user accepted and taking it back (#964)
  src/app/terminal/images.js     images pasted or dropped into a terminal
  src/app/terminal/stop-session.js  stopping a running session on purpose (the user's Stop, the review runner); the stop-session handler stays in main.js and calls it
  src/app/agent-rpc.js           a session driven over a runtime protocol instead of a terminal
  src/app/idle-maintenance.js    what a pipe-driven session does while it sits idle, and its running-session override
  src/app/resource-sources.js    which of another backend's skills, commands, agents and MCP servers a session takes over
  src/app/external-mcp-check.js  the static check of a project's external MCP server entries (command, variables, which backends take it)
  src/app/mcp-registry.js        the search in the official MCP Registry (one outbound GET, on the user's click)
  src/app/session-view.js        which view (terminal or GUI) a session opens in, when that is not a spawn
  src/app/search-place.js        where in its transcript a hit of the sidebar's search is, and whether there is one to open (#960)
  src/app/documents.js           opening a document an agent read (only a path its session's backend reported)
  src/app/spell-check.js         the spell check of a text field: its languages and its right-click menu
  src/app/forge-issues.js        a project's GitHub or GitLab issues, read through their CLIs
  src/app/session-flow.js        a session's flow (the Flow tab): reading a transcript into a snapshot in a worker, its status and cancel
  src/app/flow-export.js         a session's flow saved to a file (JSON, SVG, PDF, Mermaid): fresh read, save dialog, safe-write
  src/app/process-usage.js       the CPU and memory of a session's process tree (one shared sample, on the sidebar's ask)
  src/app/session-changes.js     what a session changed since the last review (the Changes group, Details, Clear, a diff by row id)
  src/app/file-restore.js        a session's files back to before one of its prompts, and the undo
  src/app/vscode-tasks.js        a project's VS Code tasks, read-only, as plain rows for the launch popover (#616)
  src/app/task-actions.js        a task's row: remove the worktree it worked in, named by the session (#804)
  src/app/browser-view.js        the built-in browser: its pages, the pane's place and controls (#952)
  src/app/browser-access.js      the built-in browser's address lists (#952)
  src/app/ssh-service.js         the SSH hosts agents may use: the list, the test, the folders (#954)
  src/app/stats.js               the Stats page: its filter, range, folds and payload (#877), and its usage windows (#883)
  src/app/stats-export.js        the Stats page saved to a file (CSV of a table, JSON of all): full re-query, save dialog, safe-write (#877)
  src/app/project-access.js      what other projects' sessions may reach in a project: the grant, its settings door, the project picker and the answer to its in-app question (#918)

None of the above? A NEW src/app/<area>.js — not main.js.

Wire it the way those do:

  function registerIpc(ipc) { ipc.handle('my-thing', ...); }   // takes ipc — do NOT require electron
  function init(ctx) { ... }                                   // ctx carries the DB and Electron

  main.js:  const mine = require('./app/mine'); mine.init(ctx); mine.registerIpc(ipcMain);
  preload.js: add the window.api.* binding

The ctx rules, and each one is paid for:
  - A const passes straight through. A let ONLY as a getter (getMainWindow()) — a captured mainWindow
    addresses a window that no longer exists after a reopen, and the UI silently stops updating.
  - NEVER top-level-require('../db/db') — it resolves DATA_DIR at module load, before main.js sets it,
    and the dev build then writes to the installed app's database. (test/main-modules-no-db.test.js)
  - Electron arrives through ctx too, which is what keeps the module loadable in node --test. That is the
    whole point: the code that moved out got its first real test the day it stopped importing electron.

If it genuinely belongs in main.js anyway, add its name to GRANDFATHERED in this file WITH the reason.
That is a deliberate act, which is the only thing being asked for here.
`;

function readMain() {
  return fs.readFileSync(MAIN, 'utf8');
}

// ipcMain.handle('name' / ipcMain.on('name — the literal-name form, which is the only form used.
// `handleOnce`/`once` are in here because they register a channel exactly like their siblings do; neither
// appears in main.js today, and the point is that adding one does not walk past this guard.
// Longest alternative first — `handle` would otherwise match inside `handleOnce` and fail on the paren.
//
// WHAT THIS GUARD CANNOT SEE, stated plainly so nobody mistakes green for proof:
//   - `const im = ipcMain; im.handle('x', …)` — an alias defeats a textual match on `ipcMain.`.
//   - a handler registered by a helper in ANOTHER file that main.js requires and calls.
// Neither is cheap to catch by reading text, and neither is what actually happens: the thing this guards
// against is someone appending one more handler next to the ones already here, because that is the
// natural move. The second case also does not violate the invariant — a handler in another file is a
// handler that is not in main.js, which is the whole ask. Where it belongs is judgement, and the issue
// deliberately keeps that out of scope.
const LITERAL = /ipcMain\.(?:handleOnce|handle|once|on)\(\s*(['"])([^'"]+)\1/g;
// Every registration, literal-named or not. The two counts must match, or something registers a name
// this guard cannot see.
const ANY = /ipcMain\.(?:handleOnce|handle|once|on)\(/g;

function registeredNames(src) {
  return [...src.matchAll(LITERAL)].map(m => m[2]);
}

test('the modules this guard points a new handler at still exist', () => {
  // The advice IS the mechanism here — "no" alone ends as a new allow-list entry. A renamed module would
  // leave the failure message pointing at a path nobody can find, and the next reader would shrug and
  // append to GRANDFATHERED instead.
  const paths = [...WHERE_IT_GOES.matchAll(/(src\/[\w/-]+\.js)/g)].map(m => m[1]);
  assert.ok(paths.length >= 7, 'the table in this file names the modules a handler can go in');

  const missing = paths.filter(p => !fs.existsSync(path.join(__dirname, '..', p)));
  assert.deepEqual(missing, [],
    `this guard's failure message sends a new handler to module(s) that do not exist: ${missing.join(', ')}\n` +
    'Fix WHERE_IT_GOES here and the matching table in .claude/rules/main-process.md.');
});

test('main.js registers no IPC handler this guard cannot read', () => {
  const src = readMain();
  const all = (src.match(ANY) || []).length;
  const literal = registeredNames(src).length;

  assert.equal(literal, all,
    `${all - literal} ipcMain.handle/on call(s) in main.js do not use a literal channel name, so the ` +
    'allow-list below cannot see them. Register with a string literal — a computed channel name walks ' +
    'straight past this guard.');
});

test('main.js has gained no new IPC handler', () => {
  const names = registeredNames(readMain());

  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(dupes, [], `registered twice in main.js: ${dupes.join(', ')}`);

  const added = names.filter(n => !GRANDFATHERED.includes(n)).sort();
  const removed = GRANDFATHERED.filter(n => !names.includes(n)).sort();

  assert.deepEqual(added, [],
    `new IPC handler(s) in src/main.js: ${added.join(', ')}\n${WHERE_IT_GOES}`);

  assert.deepEqual(removed, [],
    `these are in this file's GRANDFATHERED list but no longer in main.js: ${removed.join(', ')}\n\n` +
    'If you moved them into a module: delete those lines from GRANDFATHERED — that is the whole fix, ' +
    'and thank you. The list has to shrink when main.js does, because a name left standing here would ' +
    'let that handler be written back into main.js later and pass.');
});
