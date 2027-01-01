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
  assert.deepStrictEqual(logic.issueQueryOf({ state: 'all', author: true, label: 'bug' }), { state: 'all', assignee: false, author: true, label: 'bug', sort: 'newest' });
});

test('issue filter: its own settings row, keyed by the owner path', () => {
  assert.strictEqual(logic.issueFilterKey('<project>'), 'forgeIssueFilter:<project>');
  assert.strictEqual(logic.issueFilterKey(''), '');
  assert.strictEqual(logic.issueFilterKey(undefined), '');
  assert.ok(!logic.issueFilterKey('<project>').startsWith('project:'), 'never inside the project blob the settings window replaces');
});

test('issue filter: labels offered, and "N of M" with the forge\'s total', () => {
  const rows = [{ labels: ['b', 'a'] }, { labels: ['a'] }, { labels: [] }, {}];
  assert.deepStrictEqual(logic.issueLabels(rows), ['a', 'b']);
  assert.deepStrictEqual(logic.issueLabels(rows, 'gone'), ['gone', 'a', 'b'], 'the chosen label stays on offer');
  assert.deepStrictEqual(logic.issueLabels(rows, 'a'), ['a', 'b']);
  assert.deepStrictEqual(logic.issueLabels(rows, 'a', ['z', 'a']), ['a', 'b', 'z'], 'the project\'s own labels too');
  const read = (n, more) => ({ issues: new Array(n).fill({}), ...more });
  assert.strictEqual(logic.issueCountLabel(100, read(100, { total: 943, next: 'x' }), ''), '100 of 943');
  assert.strictEqual(logic.issueCountLabel(3, read(100, { total: 943, next: 'x' }), 'crash'), '3 found in 100 of 943');
  assert.strictEqual(logic.issueCountLabel(3, read(12, { total: 12, next: null }), 'crash'), '3 of 12', 'every issue was read');
  assert.strictEqual(logic.issueCountLabel(100, read(100, { total: null, next: 2 }), ''), '100 of 100+', 'a forge that does not say');
  assert.strictEqual(logic.issueCountLabel(3, read(1000, { total: 1500, next: null, reach: 1000 }), 'crash'), '3 found in 1000 of 1500');
  assert.strictEqual(logic.issueCountLabel(0, read(0, { total: 0, next: null }), ''), '0 of 0');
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
test('the forge searches only while there are issues nobody has read and the text is long enough', () => {
  const { forgeSearchText } = require('../src/renderer/views/tasks-logic');
  const capped = { ok: true, issues: new Array(100).fill({}), next: 'x' };
  assert.equal(forgeSearchText(capped, '  crash '), 'crash');
  assert.equal(forgeSearchText(capped, 'c'), '', 'one character starts nothing');
  assert.equal(forgeSearchText({ ...capped, next: null }, 'crash'), '', 'the list is complete');
  assert.equal(forgeSearchText({ ...capped, next: null, reach: 1000 }, 'crash'), 'crash', 'read as far as the forge hands out, which is not all');
  assert.equal(forgeSearchText({ ...capped, preview: true }, 'crash'), '', 'not before the list has been read');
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
  assert.equal(issueSearchNote({ ok: true, issues: new Array(100), total: 240, next: 'x' }, 2, 'GitHub'), ' · 2 more found on GitHub (100 of 240 matches read)');
});

// #1004: the pages of a list.
const pageRows = (from, to) => Array.from({ length: from - to + 1 }, (_, i) => ({ number: from - i, url: `u${from - i}`, title: 'T', labels: [], createdAt: from - i, updatedAt: 1000 - (from - i) }));
const numbers = (a) => a.issues.map((i) => i.number);
const firstPage = (from, to, extra) => ({ ok: true, source: 's', repo: 'o/r', query: { state: 'open' }, limit: 5, issues: pageRows(from, to), total: 20, next: 'c1', labels: ['x'], ...extra });

test('a page goes to the end of its list, each issue once, and nowhere else', () => {
  const held = firstPage(20, 16);
  const page = { ok: true, source: 's', repo: 'o/r', query: { state: 'open' }, issues: pageRows(16, 12), total: 21, next: 'c2' };
  const both = logic.appendIssuePage(held, page, 'c1');
  assert.deepStrictEqual(numbers(both), [20, 19, 18, 17, 16, 15, 14, 13, 12]);
  assert.deepStrictEqual([both.total, both.next, both.paged, both.labels], [21, 'c2', true, ['x']]);
  assert.strictEqual(held.issues.length, 5, 'the list held is not changed');
  assert.strictEqual(logic.appendIssuePage(both, page, 'c1'), both, 'the list has moved on');
  for (const other of [{ source: 't' }, { repo: 'o/x' }, { query: { state: 'closed' } }, { query: { state: 'open', label: 'x' } }]) {
    assert.strictEqual(logic.appendIssuePage(held, { ...page, ...other }, 'c1'), held, JSON.stringify(other));
  }
});

test('a first page read again keeps the later pages, or stands alone where that cannot be right', () => {
  const held = { ...firstPage(20, 11), paged: true, next: 'c2' };
  const merge = (fresh, over) => logic.mergeIssuePages({ ...held, ...over }, fresh);
  const more = firstPage(22, 18, { total: 22 });
  assert.deepStrictEqual(numbers(merge(more)), [22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11], 'two new ones on top');
  assert.strictEqual(merge(more).next, 'c2', 'and reading on starts where it would have');
  // 19 was closed: it is missing in the stretch the fresh page covers.
  const gone = firstPage(20, 15, { issues: pageRows(20, 15).filter((i) => i.number !== 19), total: 19 });
  assert.deepStrictEqual(numbers(merge(gone)), [20, 18, 17, 16, 15, 14, 13, 12, 11]);
  assert.strictEqual(merge(more, { paged: false }), more, 'there were no later pages');
  assert.strictEqual(merge(more, { source: 't' }), more);
  const short = firstPage(20, 16, { total: 8 });
  assert.strictEqual(merge(short), short, 'more held than there are');
  const hidden = firstPage(20, 16, { total: 11 });
  assert.strictEqual(merge(hidden, { next: null }), hidden, 'all were read, and one is missing');
  const last = firstPage(20, 16, { total: 5, next: null });
  assert.strictEqual(merge(last), last);
  // So much is new on top that the fresh page does not reach the list held: what lies between is in neither.
  const far = firstPage(40, 36, { total: 40 });
  assert.strictEqual(merge(far), far);
  // Pages counted from the top: after one has gone, page 3 begins behind an issue nobody has read, so page 2 is next.
  const counted = { counted: true, next: 3, starts: ['first', 2] };
  assert.deepStrictEqual([merge({ ...gone, counted: true, next: 2 }, counted).next, merge({ ...gone, counted: true, next: 2 }, counted).starts], [2, ['first']]);
  assert.strictEqual(merge({ ...more, counted: true, next: 2 }, counted).next, 3, 'new ones on top only repeat what was read');
  // All the forge hands out was read, and it has more: that is no list with a hole.
  const reach = { counted: true, reach: 10, total: 30 };
  assert.strictEqual(merge(firstPage(20, 16, reach), { ...reach, next: null }).issues.length, 10);
  assert.strictEqual(merge(firstPage(20, 16, reach), { ...reach, next: null, issues: pageRows(20, 12) }).issues.length, 9, 'one came twice while it was read');
});

test('a counted page that has moved is not added, the page before is read again', () => {
  const held = { ...firstPage(20, 16), counted: true, next: 2 };
  const page = (from, to, total, next) => ({ ok: true, source: 's', repo: 'o/r', query: { state: 'open' }, issues: pageRows(from, to), total, next, counted: true });
  const back = logic.appendIssuePage(held, page(14, 10, 19, 3), 2);
  assert.deepStrictEqual([back.issues.length, back.total, back.next, back.starts], [5, 19, 'first', []]);
  const two = logic.appendIssuePage(logic.appendIssuePage(back, page(19, 15, 19, 2), 'first'), page(14, 10, 19, 3), 2);
  assert.deepStrictEqual(numbers(two), [20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10]);
  assert.deepStrictEqual([two.next, two.starts], [3, ['first', 2]]);
  assert.strictEqual(logic.appendIssuePage(held, page(15, 11, null, 3), 2).issues.length, 10, 'a page without a total is added');
  // A forge whose first page always says one more than its second: a few steps back, then on.
  let odd = held;
  let reads = 0;
  for (; odd.issues.length < 10 && reads < 50; reads++) odd = logic.appendIssuePage(odd, odd.next === 'first' ? page(20, 16, 20, 2) : page(15, 11, 19, 3), odd.next);
  assert.ok(reads < 15, `${reads} reads`);
});

test('an issue touched after it was read moves to its new place in the least recently updated order', () => {
  const query = { state: 'open', sort: 'updated_oldest' };
  const held = { ...firstPage(20, 16), query };
  const touched = { ...held.issues[0], updatedAt: 5000 };
  const both = logic.appendIssuePage(held, { ...held, issues: [...pageRows(15, 12), touched], next: null }, 'c1');
  assert.deepStrictEqual(numbers(both), [19, 18, 17, 16, 15, 14, 13, 12, 20]);
  assert.strictEqual(both.issues.at(-1).updatedAt, 5000);
});

// Issues come and go while pages and refreshes are read, in the order that shows them: every issue that is still there at
// the end must have been shown.
test('no issue is lost however the forge changes between two reads, in either way of paging', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  for (let round = 0; round < 400; round++) {
    const counted = round % 2 === 0;
    const limit = 5;
    let all = pageRows(40, 1);
    let top = 40;
    const read = (after) => {
      const from = after === 'first' || after == null ? 0 : counted ? (after - 1) * limit : all.findIndex((i) => i.number < after);
      const issues = from < 0 ? [] : all.slice(from, from + limit);
      const more = from >= 0 && from + limit < all.length;
      return { ok: true, source: 's', repo: 'o/r', query: { state: 'open' }, limit, issues, total: all.length, counted, next: !more ? null : counted ? from / limit + 2 : issues.at(-1).number };
    };
    let list = read(null);
    for (let step = 0; list.next != null && step < 200; step++) {
      if (step < 30) {
        for (let n = rnd(3); n > 0 && all.length > 10; n--) all.splice(rnd(all.length), 1);
        if (rnd(4) === 0) for (let n = rnd(9); n > 0; n--) { top++; all = [...pageRows(top, top), ...all]; }
        if (rnd(4) === 0) list = logic.mergeIssuePages(list, read(null));
      }
      if (list.next != null) list = logic.appendIssuePage(list, read(list.next), list.next);
      const seen = numbers(list);
      assert.strictEqual(new Set(seen).size, seen.length, 'each once');
    }
    const seen = new Set(numbers(list));
    const oldest = Math.max(...seen);
    assert.deepStrictEqual(all.map((i) => i.number).filter((n) => n <= oldest && !seen.has(n)), [], `round ${round}`);
  }
});

test('the oldest and the updated order keep the pages after their own edge', () => {
  const up = { query: { state: 'open', sort: 'oldest' } };
  const asc = (from, to) => pageRows(to, from).reverse();
  const held = { ...firstPage(1, 1, up), issues: asc(1, 10), paged: true };
  assert.deepStrictEqual(numbers(logic.mergeIssuePages(held, { ...firstPage(1, 1, up), issues: asc(1, 5) })), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // By update, newest first: an issue of page 2 that was touched moves to the top and stays once.
  const byUpdate = { query: { state: 'open', sort: 'updated' } };
  const rows = asc(1, 10);
  const fresh = { ...firstPage(1, 1, byUpdate), issues: [{ ...rows[7], updatedAt: 5000 }, ...rows.slice(0, 4)] };
  assert.deepStrictEqual(numbers(logic.mergeIssuePages({ ...held, ...byUpdate }, fresh)), [8, 1, 2, 3, 4, 5, 6, 7, 9, 10]);
});

test('another label or order shows the issues held until the forge has answered, another state does not', () => {
  const held = firstPage(20, 16);
  assert.strictEqual(logic.issuePreviewOf(held, { state: 'open', label: 'bug', sort: 'oldest' }).preview, true);
  assert.strictEqual(logic.issuePreviewOf(held, { state: 'closed' }), null);
  assert.strictEqual(logic.issuePreviewOf(held, { state: 'open', author: true }), null);
  assert.strictEqual(logic.issuePreviewOf({ ...held, query: { state: 'open', label: 'bug' } }, { state: 'open' }), null, 'a narrowed list cannot say');
  assert.strictEqual(logic.issuePreviewOf({ ok: false }, {}), null);
  assert.strictEqual(logic.issuePreviewOf(null, {}), null);
});

test('main and the window know the same orders', () => {
  assert.deepStrictEqual(Object.keys(require('../src/app/forge-issues').SORTS), logic.ISSUE_SORT_MODES);
  assert.deepStrictEqual(require('../src/app/forge-issues').normalizeQuery({}), logic.issueQueryOf({}), 'and the same query, key for key');
});
