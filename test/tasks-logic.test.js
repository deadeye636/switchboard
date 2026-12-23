'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  TASK_STATUS_ORDER,
  taskStatusLabel,
  taskScopeLabel,
  nextTaskStatus,
  filterTasks,
  sortTasks,
} = require('../src/renderer/views/tasks-logic.js');

const sample = [
  { id: 1, title: 'Fix scroll bug', note: 'header clipped', quote: null, status: 'open', createdAt: 100, updatedAt: 400, projectDisplayName: 'switchboard', sessionName: 'sess A' },
  { id: 2, title: 'Refactor db', note: null, quote: 'CREATE TABLE tasks', status: 'in_progress', createdAt: 300, updatedAt: 150, projectDisplayName: 'switchboard', sessionName: 'sess B' },
  { id: 3, title: 'Write docs', note: null, quote: null, status: 'done', createdAt: 200, updatedAt: 250, projectDisplayName: 'other', sessionName: 'sess C' },
  { id: 4, title: 'Old idea', note: null, quote: null, status: 'dropped', createdAt: 50, updatedAt: 500, projectDisplayName: 'other', sessionName: 'sess D' },
];

test('nextTaskStatus cycles through the status order and wraps', () => {
  assert.strictEqual(nextTaskStatus('open'), 'in_progress');
  assert.strictEqual(nextTaskStatus('in_progress'), 'done');
  assert.strictEqual(nextTaskStatus('done'), 'dropped');
  assert.strictEqual(nextTaskStatus('dropped'), 'open');
  // Unknown status → treated as index -1, so wraps to the first entry.
  assert.strictEqual(nextTaskStatus('bogus'), TASK_STATUS_ORDER[0]);
});

test('status/scope labels are human-readable with fallbacks', () => {
  assert.strictEqual(taskStatusLabel('in_progress'), 'In progress');
  assert.strictEqual(taskStatusLabel('open'), 'Open');
  assert.strictEqual(taskStatusLabel('weird'), 'weird');
  assert.strictEqual(taskScopeLabel('message'), 'Message');
  assert.strictEqual(taskScopeLabel('project'), 'Project');
});

test('filterTasks by status ("all" keeps everything)', () => {
  assert.strictEqual(filterTasks(sample, { status: 'all' }).length, 4);
  const open = filterTasks(sample, { status: 'open' });
  assert.deepStrictEqual(open.map(t => t.id), [1]);
});

test('filterTasks text search spans title, note, quote and names (case-insensitive)', () => {
  assert.deepStrictEqual(filterTasks(sample, { text: 'CLIPPED' }).map(t => t.id), [1]);   // note
  assert.deepStrictEqual(filterTasks(sample, { text: 'create table' }).map(t => t.id), [2]); // quote
  assert.deepStrictEqual(filterTasks(sample, { text: 'sess docs' }).map(t => t.id), [3]);   // session name and title
  assert.deepStrictEqual(filterTasks(sample, { text: 'other' }).map(t => t.id), [3, 4]);    // project name
  assert.strictEqual(filterTasks(sample, { text: 'nomatch' }).length, 0);
});

test('the text search takes the words one by one, in any order and field (#950)', () => {
  const { filterIssues } = require('../src/renderer/views/tasks-logic');
  const issues = [{ number: 1, title: 'Search in the sidebar', labels: ['ui'], author: 'ann', body: '' }];
  for (const q of ['sidebar search', 'SEARCH  Sidebar', 'ui search ann', '#1 side']) assert.equal(filterIssues(issues, q).length, 1, q);
  assert.equal(filterIssues(issues, 'sidebar missing').length, 0, 'every word has to occur');
  assert.deepStrictEqual(filterTasks(sample, { text: 'table create' }).map(t => t.id), [2]);
});

test('matches are ranked title, names, long text; the sort holds within a rank (#950)', () => {
  const { rankedIssueRows, rankTasks, issueMatchNote, taskMatchNote } = require('../src/renderer/views/tasks-logic');
  const issue = (number, title, extra) => ({ number, title, labels: [], author: 'a', body: '', createdAt: number, url: 'u' + number, ...extra });
  const loaded = [
    issue(1, 'Crash on start'), issue(2, 'Other', { labels: ['crash'] }), issue(3, 'Third', { body: 'a crash' }),
    issue(4, 'Fourth', { body: 'crash too' }), issue(5, 'Crash again'), issue(6, 'Nothing'),
  ];
  const found = [issue(90, 'Crash far back'), issue(5, 'Crash again')];
  assert.deepStrictEqual(rankedIssueRows(loaded, found, { text: 'crash' }, 'newest').map((i) => i.number), [5, 1, 2, 4, 3, 90], 'the forge\'s finds last');
  assert.deepStrictEqual(rankedIssueRows(loaded, null, { text: 'crash' }, 'oldest').map((i) => i.number), [1, 5, 2, 3, 4]);
  assert.deepStrictEqual(rankedIssueRows(loaded, null, { text: '' }, 'newest').map((i) => i.number), [6, 5, 4, 3, 2, 1], 'no text, the plain order');
  assert.equal(issueMatchNote(loaded[2], 'crash'), 'in description');
  assert.equal(issueMatchNote(loaded[0], 'crash'), '');
  assert.equal(issueMatchNote(loaded[2], ''), '');
  const tasks = [{ id: 1, title: 'x', note: 'find me' }, { id: 2, title: 'Find me' }];
  assert.deepStrictEqual(rankTasks(tasks, 'find').map((t) => t.id), [2, 1]);
  assert.equal(taskMatchNote(tasks[0], 'find'), 'in note');
});

test('filterTasks combines status and text', () => {
  const r = filterTasks(sample, { status: 'in_progress', text: 'switchboard' });
  assert.deepStrictEqual(r.map(t => t.id), [2]);
});

test('sortTasks newest/oldest by createdAt', () => {
  assert.deepStrictEqual(sortTasks(sample, 'newest').map(t => t.id), [2, 3, 1, 4]);
  assert.deepStrictEqual(sortTasks(sample, 'oldest').map(t => t.id), [4, 1, 3, 2]);
});

test('sortTasks updated/updated_oldest by updatedAt', () => {
  assert.deepStrictEqual(sortTasks(sample, 'updated').map(t => t.id), [4, 1, 3, 2]);
  assert.deepStrictEqual(sortTasks(sample, 'updated_oldest').map(t => t.id), [2, 3, 1, 4]);
});

test('sortTasks by status follows the status order, newest within a status', () => {
  const byStatus = sortTasks(sample, 'status').map(t => t.id);
  // open(1) → in_progress(2) → done(3) → dropped(4)
  assert.deepStrictEqual(byStatus, [1, 2, 3, 4]);
});

test('sortTasks does not mutate the input array', () => {
  const before = sample.map(t => t.id);
  sortTasks(sample, 'oldest');
  assert.deepStrictEqual(sample.map(t => t.id), before);
});

// --- createTask's entryIndex / scope derivation ---
//
// better-sqlite3 is compiled against Electron's Node ABI and cannot be required under plain
// node:test (the constraint auto-hide / main-ctx-db-wiring document), so this (a) mirrors the
// derivation in src/db/tasks-store.js and (b) source-guards the real file so the two stay in step.
//
// The case that made this worth a test: `Number(null)` is 0, not NaN. An explicit
// `entryIndex: null` — which is exactly what the renderer's createFromSource sends for a task made
// from the TERMINAL — passed the finite-and-non-negative check, was stored as index 0, and the task
// was filed as scope 'message'. It then read as "Message" in the list and jumped to the first line
// of the transcript instead of to its session.

function deriveEntryIndex(raw) {
  return raw == null || raw === ''
    ? null
    : (Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : null);
}

function deriveScope({ scope, entryIndex, sessionId }) {
  const SCOPES = ['project', 'session', 'message'];
  const idx = deriveEntryIndex(entryIndex);
  return SCOPES.includes(scope) ? scope : (idx != null ? 'message' : (sessionId ? 'session' : 'project'));
}

test('entryIndex: absent stays absent, 0 is a real index', () => {
  assert.strictEqual(deriveEntryIndex(null), null);
  assert.strictEqual(deriveEntryIndex(undefined), null);
  assert.strictEqual(deriveEntryIndex(''), null);
  assert.strictEqual(deriveEntryIndex(0), 0);        // the FIRST message is a legitimate anchor
  assert.strictEqual(deriveEntryIndex('7'), 7);
  assert.strictEqual(deriveEntryIndex(-1), null);
  assert.strictEqual(deriveEntryIndex('abc'), null);
});

test('scope: an explicit entryIndex: null is a session task, not a message task', () => {
  // From the terminal: a session, no message anchor.
  assert.strictEqual(deriveScope({ entryIndex: null, sessionId: 's1' }), 'session');
  // From a transcript block: message, including block 0.
  assert.strictEqual(deriveScope({ entryIndex: 0, sessionId: 's1' }), 'message');
  assert.strictEqual(deriveScope({ entryIndex: 4, sessionId: 's1' }), 'message');
  // Neither: a project task.
  assert.strictEqual(deriveScope({ entryIndex: null, sessionId: null }), 'project');
  // An explicit scope always wins over the derivation.
  assert.strictEqual(deriveScope({ scope: 'project', entryIndex: 3, sessionId: 's1' }), 'project');
});

test('tasks-store guards absent BEFORE it looks at the number', () => {
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'src', 'db', 'tasks-store.js'), 'utf8');
  // The null/'' rejection must come first — a bare Number(t.entryIndex) check is the bug.
  assert.match(src, /rawEntryIndex == null \|\| rawEntryIndex === ''/,
    'tasks-store.js must reject an absent entryIndex before coercing it to a number');
});

// #830: the issue filters' pure half.
const logic = require('../src/renderer/views/tasks-logic.js');

test('issue filter: text and label combine, and the old string form still works', () => {
  const rows = [
    { number: 1, title: 'Crash on start', labels: ['bug', 'P1'] },
    { number: 2, title: 'Crash on quit', labels: ['bug'] },
    { number: 3, title: 'Idea', labels: ['feature'] },
  ];
  assert.deepStrictEqual(logic.filterIssues(rows, 'crash').map((r) => r.number), [1, 2]);
  assert.deepStrictEqual(logic.filterIssues(rows, { label: 'bug' }).map((r) => r.number), [1, 2]);
  assert.deepStrictEqual(logic.filterIssues(rows, { text: 'start', label: 'bug' }).map((r) => r.number), [1]);
  assert.deepStrictEqual(logic.filterIssues(rows, { label: 'bu' }), [], 'a label is matched whole');
  assert.strictEqual(logic.filterIssues(rows, {}), rows);
});

test('issue filter: the stored shape is cut down to what it may hold', () => {
  assert.deepStrictEqual(logic.normalizeIssueFilter(null), { state: 'open', assignee: false, author: false, label: '', sort: 'newest' });
  assert.deepStrictEqual(logic.normalizeIssueFilter({ state: 'x', assignee: 1, author: 'true', label: 5, text: 'kept?', sort: 'random' }),
    { state: 'open', assignee: false, author: false, label: '', sort: 'newest' }, 'no text is ever part of it, an unknown order is the default');
  assert.deepStrictEqual(logic.normalizeIssueFilter({ state: 'closed', assignee: true, author: true, label: 'bug', sort: 'updated' }),
    { state: 'closed', assignee: true, author: true, label: 'bug', sort: 'updated' });
  assert.strictEqual(logic.normalizeIssueFilter({ label: 'x'.repeat(255) }).label.length, 255, 'a GitLab-long label is kept whole');
  assert.strictEqual(logic.normalizeIssueFilter({ label: 'x'.repeat(5000) }).label, '', 'an oversized label is dropped, not cut');
  assert.deepStrictEqual(logic.issueQueryOf({ state: 'all', author: true, label: 'bug' }), { state: 'all', assignee: false, author: true });
});

test('issue filter: its own settings row, keyed by the owner path', () => {
  assert.strictEqual(logic.issueFilterKey('<project>'), 'forgeIssueFilter:<project>');
  assert.strictEqual(logic.issueFilterKey(''), '');
  assert.strictEqual(logic.issueFilterKey(undefined), '');
  assert.ok(!logic.issueFilterKey('<project>').startsWith('project:'), 'never inside the project blob the settings window replaces');
});

test('issue filter: labels offered, and "N of M" with the cap', () => {
  const rows = [{ labels: ['b', 'a'] }, { labels: ['a'] }, { labels: [] }, {}];
  assert.deepStrictEqual(logic.issueLabels(rows), ['a', 'b']);
  assert.deepStrictEqual(logic.issueLabels(rows, 'gone'), ['gone', 'a', 'b'], 'the chosen label stays on offer');
  assert.deepStrictEqual(logic.issueLabels(rows, 'a'), ['a', 'b']);
  assert.strictEqual(logic.issueCountLabel(3, 12, 100), '3 of 12');
  assert.strictEqual(logic.issueCountLabel(30, 100, 100), '30 of 100+');
  assert.strictEqual(logic.issueCountLabel(0, 0), '0 of 0');
  assert.strictEqual(logic.issueCountLabel(0, 0, 0), '0 of 0', 'no cap, no plus');
});

test('issue filter: read and write go through the row, and a failing read is the default', async () => {
  const store = new Map();
  // merge-setting as main does it: the patch over what is stored.
  const api = { getSetting: async (k) => store.get(k), mergeSetting: async (k, p) => { store.set(k, { ...(store.get(k) || {}), ...p }); } };
  const saved = await logic.patchIssueFilter(api, '<project>', { state: 'all', label: 'bug', text: 'never' });
  assert.deepStrictEqual(store.get('forgeIssueFilter:<project>'), { state: 'all', label: 'bug' }, 'only the named fields, never the text');
  assert.deepStrictEqual(saved, { state: 'all', assignee: false, author: false, label: 'bug', sort: 'newest' });
  // Another window, holding an older copy, changes one toggle: the state set here survives.
  const after = await logic.patchIssueFilter(api, '<project>', { assignee: true });
  assert.deepStrictEqual(after, { state: 'all', assignee: true, author: false, label: 'bug', sort: 'newest' });
  // The order (#874) is stored like the rest, as one field of its own.
  const sorted = await logic.patchIssueFilter(api, '<project>', { sort: 'oldest' });
  assert.strictEqual(sorted.sort, 'oldest');
  assert.strictEqual(sorted.assignee, true);
  await logic.patchIssueFilter(api, '<project>', { sort: 'newest' });
  assert.deepStrictEqual(logic.issueFilterPatch({ state: '--x', author: 'yes' }), { state: 'open', author: false });
  assert.deepStrictEqual(await logic.readIssueFilter(api, '<project>'), after);
  const broken = { getSetting: async () => { throw new Error('gone'); } };
  assert.deepStrictEqual(await logic.readIssueFilter(broken, '<project>'), logic.normalizeIssueFilter(null));
  assert.deepStrictEqual(await logic.readIssueFilter(api, ''), logic.normalizeIssueFilter(null));
});

// session-sidebar.js loads before tasks-logic.js and listens at parse time, so it spells the event name itself.
test('issue filter: the sidebar listens for the event name tasks-logic sends', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'renderer', 'session', 'session-sidebar.js'), 'utf8');
  assert.ok(src.includes(`'${logic.ISSUE_FILTER_EVENT}'`), 'session-sidebar.js must listen for ISSUE_FILTER_EVENT');
});

// #874: one issue as the preview's Markdown.
test('an issue becomes Markdown with its fields, description and comments', () => {
  const t = Date.parse('2026-11-13T09:05:00Z');
  const md = logic.issuePreviewMarkdown({ number: 9, title: 'Two\nlines', state: 'closed', author: 'a', createdAt: t, labels: ['bug', 'x`y'],
    url: 'https://x/9', body: 'The body', comments: [{ author: 'b', body: 'first', createdAt: t }, { body: '' }] }, 'GitHub');
  assert.match(md, /^# #9 Two lines\n/);
  assert.match(md, /Closed · opened by a · 2026-11-13 09:05/);
  assert.match(md, /Labels: `bug` `xy`/);
  assert.match(md, /\[Open on GitHub\]\(https:\/\/x\/9\)/);
  assert.match(md, /## Comments \(2\)/);
  assert.match(md, /\*\*b\*\* · 2026-11-13 09:05\n\nfirst/);
  assert.match(md, /\*\*someone\*\*\n\n_Empty\._/);
  assert.match(logic.issuePreviewMarkdown({ number: 1, title: 'T' }), /_No description\._/);
});

test('the sidebar order sorts issues by their own dates like tasks', () => {
  const rows = [{ number: 1, createdAt: 1, updatedAt: 9 }, { number: 2, createdAt: 5, updatedAt: 2 }];
  assert.deepStrictEqual(logic.sortTasks(rows, 'newest').map((r) => r.number), [2, 1]);
  assert.deepStrictEqual(logic.sortTasks(rows, 'updated').map((r) => r.number), [1, 2]);
  assert.deepStrictEqual(logic.ISSUE_SORT_MODES, ['newest', 'oldest', 'updated', 'updated_oldest']);
});

// #897: the forge's own search, beside the issues read.
test('the forge searches only when the list read was capped and the text is long enough', () => {
  const { forgeSearchText } = require('../src/renderer/views/tasks-logic');
  const capped = { ok: true, issues: new Array(100).fill({}), limit: 100 };
  assert.equal(forgeSearchText(capped, '  crash '), 'crash');
  assert.equal(forgeSearchText(capped, 'c'), '', 'one character starts nothing');
  assert.equal(forgeSearchText({ ...capped, issues: new Array(99).fill({}) }, 'crash'), '', 'below the cap the list is complete');
  assert.equal(forgeSearchText({ ok: false }, 'crash'), '');
  assert.equal(forgeSearchText(null, 'crash'), '');
});

test('what the forge found joins what was read, once each, by label only', () => {
  const { issueRowsWithSearch, issueSearchNote } = require('../src/renderer/views/tasks-logic');
  const loaded = [{ number: 1, title: 'Crash on start', labels: ['bug'] }, { number: 2, title: 'Idea', labels: [] }];
  const found = [{ number: 1, title: 'Crash on start', labels: ['bug'] }, { number: 300, title: 'crashes later', labels: ['bug'] }, { number: 301, title: 'crash', labels: [] }];
  assert.deepEqual(issueRowsWithSearch(loaded, found, { text: 'crash' }).map((i) => i.number), [1, 300, 301]);
  assert.deepEqual(issueRowsWithSearch(loaded, found, { text: 'crash', label: 'bug' }).map((i) => i.number), [1, 300]);
  assert.deepEqual(issueRowsWithSearch(loaded, null, { text: 'idea' }).map((i) => i.number), [2]);
  // Another repository's #1 (a `repo:` qualifier in the text) is its own issue, told apart by its address.
  const mine = [{ number: 1, title: 'Crash', labels: [], url: 'https://example.org/o/r/issues/1' }];
  const foreign = [{ number: 1, title: 'Crash elsewhere', labels: [], url: 'https://example.org/x/y/issues/1' }];
  assert.deepEqual(issueRowsWithSearch(mine, foreign, { text: 'crash' }).map((i) => i.url), [mine[0].url, foreign[0].url]);
  assert.equal(issueSearchNote(null, 0, 'GitHub'), '');
  assert.equal(issueSearchNote({ loading: true }, 0, 'GitHub'), ' · searching GitHub…');
  assert.equal(issueSearchNote({ ok: true }, 2, 'GitHub'), ' · 2 more found on GitHub');
  assert.equal(issueSearchNote({ ok: true }, 0, 'GitLab'), ' · nothing more on GitLab');
  assert.equal(issueSearchNote({ ok: false }, 0, 'GitHub'), ' · the search on GitHub failed');
});
