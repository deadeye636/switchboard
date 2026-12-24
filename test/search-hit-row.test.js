'use strict';
// #960: the excerpt under a found session in the sidebar, and the jump from it. The real row builder, click router, search bar,
// transcript viewer and in-viewer search, in one jsdom window; main's answers are stubbed (test/search-place.test.js has the real ones).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { stripComments } = require('./helpers/strip-comments');

const REN = path.join(__dirname, '..', 'src', 'renderer');
const read = (rel) => fs.readFileSync(path.join(REN, rel), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v));

const said = (type, text, timestamp) => ({ type, timestamp, message: { content: [{ type: 'text', text }] } });
const TRANSCRIPT = [
  said('user', 'first walrus', 't1'), said('assistant', 'a walrus', 't2'),
  said('user', 'go on', 't3'),
  { type: 'assistant', timestamp: 't4', message: { content: [{ type: 'thinking', thinking: 'the walrus, hm' }, { type: 'text', text: 'the walrus sleeps' }, { type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'walrus' } }] } },
  said('user', 'last', 't5'), said('assistant', 'walrus again', 't6'),
];
const PLACE = { ok: true, turn: 2, at: 't3', opening: 'go on', repeat: null, side: 'assistant', passage: { before: 'the ', hit: 'walrus', after: ' sleeps' }, next: { at: 't5', opening: 'last', repeat: null } };

function setup() {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div id="search-bar"><input id="search-input"><button id="search-clear"></button><button id="search-titles-toggle"></button><button id="search-refresh-btn"></button></div>
    <div id="search-note"></div><div id="sidebar-content"></div><div id="placeholder"></div><div id="terminal-area"></div>
    <div id="jsonl-viewer" style="display:none"><span id="jsonl-viewer-title"></span><span id="jsonl-viewer-session-id"></span>
      <input id="jsonl-search-input"><select id="jsonl-search-type"><option value="all"></option></select><span id="jsonl-search-count"></span>
      <button id="jsonl-search-prev"></button><button id="jsonl-search-next"></button><button id="jsonl-search-toggle-list"></button><div id="jsonl-search-list"></div>
      <div id="jsonl-viewer-body"></div></div></body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const ctx = dom.getInternalVMContext();
  const calls = { opened: [], refreshed: [], toasts: [], places: [], scrolled: [], read: [] };
  Object.assign(window, {
    activePtyIds: new Set(), attentionSessions: new Set(), responseReadySessions: new Set(), sessionBusyState: new Map(),
    subagentActiveSessions: new Set(), lastActivityTime: new Map(), sessionMap: new Map(),
    formatDate: () => 'just now', getSessionStatus: () => ({ className: 'status-idle', label: 'Idle' }), getSessionRuntimeState: () => ({}),
    getSessionHealth: () => ({ className: 'health-ok', label: 'OK', state: 'healthy' }), getQuietDetailParts: () => ['just now'], getWorktreeLabel: () => '',
    sessionBackendId: () => 'one', _defaultBackendId: 'one', _showAllBadges: false, getBackend: () => null, sessionBadgeBackendId: () => 'one',
    openSession: (s) => calls.opened.push(s.sessionId), showControlToast: ({ message }) => calls.toasts.push(message), hideAllViewers: () => {},
    loadBookmarks: () => vm.runInContext(read('bookmarks/bookmarks-tags.js'), ctx, { filename: 'bookmarks-tags.js' }),
    bookmarksTags: { scrollToJsonlEntry: (i) => calls.scrolled.push(i) },
  });
  const answers = { transcript: async () => ({ entries: TRANSCRIPT }), place: async () => PLACE, search: async () => ({ ok: true, results: [] }) };
  window.api = new Proxy({
    getSetting: async () => false, setSetting: async () => {},
    search: (...a) => answers.search(...a), searchPlace: (...a) => { calls.places.push(a); return answers.place(...a); },
    readSessionJsonl: (id) => { calls.read.push(id); return answers.transcript(id); }, readSubagentJsonl: (...a) => { calls.read.push(a.join('/')); return answers.transcript(a[1]); },
    startSubagentWatch: async () => ({}),
  }, { get: (t, k) => t[k] || (() => {}) });
  // What app.js declares and these files read, as `let` and `const` like there.
  vm.runInContext(`
    let searchMatchIds = null, searchMatchHits = null, searchMatchProjectPaths = null, activeTab = 'sessions', cachedPlans = [], cachedAllProjects = [], activeSessionId = null;
    const byId = (id) => document.getElementById(id);
    const searchInput = byId('search-input'), searchBar = byId('search-bar'), sidebarContent = byId('sidebar-content'), placeholder = byId('placeholder'), terminalArea = byId('terminal-area');
    const jsonlViewer = byId('jsonl-viewer'), jsonlViewerTitle = byId('jsonl-viewer-title'), jsonlViewerSessionId = byId('jsonl-viewer-session-id'), jsonlViewerBody = byId('jsonl-viewer-body');
    function refreshSidebar(o) { refreshed.push(searchMatchHits === null); }
    function renderPlans() {}
  `, Object.assign(ctx, { refreshed: calls.refreshed }));
  for (const rel of ['../shared/partial-args.js', 'lib/utils.js', 'lib/a11y-utils.js', 'lib/icons.js', 'lib/search-hit.js', 'session/subagent-live.js', 'jsonl/jsonl-viewer.js',
    'jsonl/jsonl-search-logic.js', 'jsonl/jsonl-search.js', 'shell/sidebar-session-row.js', 'shell/sidebar-events.js', 'shell/search-bar.js']) vm.runInContext(read(rel), ctx, { filename: rel });
  const run = (code) => vm.runInContext(code, ctx);
  run("sidebarContent.addEventListener('click', dispatchSidebarActivation)");
  // The jumps the clicks start, so that a test waits for them and not for a time.
  run('var jumps = []; { const open = openSearchHit; openSearchHit = (s) => { const jump = open(s); jumps.push(jump); return jump; }; }');
  const doc = window.document;
  return {
    window, doc, calls, answers, run, destroy: () => window.close(),
    build: (session, opts) => ctx.buildSessionItem(session, opts),
    found(hits, query = 'walrus') { ctx.__f = { query, hits: new window.Map(hits.map((h) => [h.id, h])) }; run('searchMatchHits = __f'); },
    row(session, group) {
      window.sessionMap.set(session.sessionId, session);
      const wrap = doc.createElement('div');
      wrap.className = group || 'project-group';
      const item = ctx.buildSessionItem(session);
      wrap.appendChild(item);
      doc.getElementById('sidebar-content').replaceChildren(wrap);
      return item;
    },
    click: (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })),
    settle: () => Promise.all(ctx.jumps),
    active: () => [...doc.querySelectorAll('.jsonl-search-hit-active')].map((m) => [m.closest('[data-entry-index]').dataset.entryIndex, m.parentElement.textContent]),
  };
}
const withPage = (fn) => async () => { const p = setup(); try { await fn(p); } finally { p.destroy(); } };

const SESSION = { sessionId: 's1', name: 'Demo', modified: '2026-07-17T00:00:00Z', type: 'session' };
const HIT = { id: 's1', turn: 12, matchIn: 'text', snippet: '…and there <b>the Walrus</b> sleeps' };
const lineOf = (item) => item.querySelector('.session-search-hit');

test('a found session shows the turn and the excerpt with the query marked, as one button', withPage((p) => {
  p.found([HIT]);
  const line = lineOf(p.build(SESSION));
  assert.equal(line.tagName, 'BUTTON');
  assert.equal(line.type, 'button');
  assert.equal(line.textContent, 'Turn 12 …and there <b>the Walrus</b> sleeps', 'markup in a transcript is text');
  assert.deepEqual([...line.querySelectorAll('mark')].map((m) => m.textContent), ['Walrus']);
  assert.equal(line.querySelector('b'), null);
  assert.equal(line.title, 'Open the transcript here');
  assert.match(line.getAttribute('aria-label'), /^Open the transcript here: Turn 12 /);
  assert.equal(line.parentElement.className, 'session-info');
}));

test('a title hit and a transcript that cannot be opened say so and are no control', withPage((p) => {
  for (const [hit, text] of [[{ matchIn: 'title', turn: null, snippet: 'walrus' }, 'Found in the title'], [{ noTranscript: 'gone' }, 'Transcript is gone …and there <b>the Walrus</b> sleeps'], [{ noTranscript: 'none' }, 'No transcript to open …and there <b>the Walrus</b> sleeps']]) {
    p.found([{ ...HIT, ...hit }]);
    const item = p.row(SESSION);
    assert.equal(lineOf(item).textContent, text);
    assert.equal(lineOf(item).tagName, 'DIV');
    p.click(lineOf(item));
  }
  assert.deepEqual([p.calls.opened, p.calls.read], [['s1', 's1', 's1'], []], 'a click there is a click on the row');
}));

test('without a search, without a hit, and on a copy in a thread, the row is the one it was', withPage((p) => {
  const before = p.build(SESSION).outerHTML;
  assert.doesNotMatch(before, /search-hit/);
  p.found([{ ...HIT, id: 'other' }]);
  assert.equal(p.build(SESSION).outerHTML, before);
  p.found([HIT]);
  assert.equal(lineOf(p.build(SESSION, { ancestorCopy: true })), null);
  assert.notEqual(p.build(SESSION).outerHTML, before);
  p.run('searchMatchHits = null');
  assert.equal(p.build(SESSION).outerHTML, before);
}));

test('a click opens the transcript at the hit of that turn, marked, and does not open the session', withPage(async (p) => {
  p.found([{ ...HIT, turn: 2 }]);
  p.click(lineOf(p.row(SESSION)).querySelector('mark'));
  await p.settle();
  assert.deepEqual([p.calls.opened, p.calls.read, p.calls.toasts], [[], ['s1'], []]);
  assert.deepEqual(plain(p.calls.places), [['s1', 'walrus', 2]]);
  assert.deepEqual(p.active(), [['3', 'the walrus sleeps']], 'what was said, not the thought in front of it');
  assert.equal(p.doc.getElementById('jsonl-search-input').value, 'walrus');
  assert.equal(p.doc.getElementById('jsonl-search-count').textContent, '4/6');
  p.click(p.doc.getElementById('jsonl-search-next'));
  p.click(p.doc.getElementById('jsonl-search-next'));
  assert.deepEqual(p.active().map(([i]) => i), ['5'], 'next goes on from there');
}));

test('a subagent opens its own transcript there, and a session of a missing folder is read the same way', withPage(async (p) => {
  p.found([{ ...HIT, id: 'sub:p:a', turn: 2 }]);
  p.click(lineOf(p.row({ ...SESSION, sessionId: 'sub:p:a', parentSessionId: 'p', agentId: 'a' })));
  await p.settle();
  assert.deepEqual([p.calls.read, p.active()], [['p/a'], [['3', 'the walrus sleeps']]]);
  p.found([{ ...HIT, turn: 2 }]);
  p.click(lineOf(p.row(SESSION, 'project-group missing')));
  await p.settle();
  assert.deepEqual([p.calls.read.at(-1), p.active().length, p.calls.opened], ['s1', 1, []]);
}));

test('a `!` command is marked and opened', withPage(async (p) => {
  p.answers.transcript = async () => ({ entries: [said('user', 'walrus', 't0'), said('user', '<bash-input>git walrus</bash-input>', 't1'), said('user', '<bash-stdout>x</bash-stdout>', 't2')] });
  p.answers.place = async () => ({ ok: true, turn: 2, at: 't1', opening: 'git walrus', repeat: null, side: 'user', passage: { before: 'git ', hit: 'walrus', after: '' }, next: null });
  p.found([{ ...HIT, turn: 2 }]);
  p.click(lineOf(p.row(SESSION)));
  await p.settle();
  assert.deepEqual(p.active(), [['1', 'git walrus']]);
  assert.equal(p.doc.querySelector('.jsonl-tool-collapsed'), null);
}));

test('a hit the drawn text does not hold goes to the entry, and marks no other one', withPage(async (p) => {
  p.answers.place = async () => ({ ...PLACE, passage: { before: '', hit: 'the walrus sleeps\u200b', after: '' } });
  p.found([{ ...HIT, turn: 2 }], 'the walrus sleeps\u200b');
  p.click(lineOf(p.row(SESSION)));
  await p.settle();
  assert.deepEqual([p.calls.scrolled, p.active(), p.calls.toasts], [[2], [], []]);
}));

test('a place that is not found is said, and nothing is jumped to; the viewer says a transcript it cannot read', withPage(async (p) => {
  for (const place of [async () => ({ ok: false }), async () => { throw new Error('gone'); }, async () => ({ ...PLACE, at: 't9', opening: 'nobody' })]) {
    p.answers.place = place;
    p.found([{ ...HIT, turn: 2 }]);
    p.click(lineOf(p.row(SESSION)));
    await p.settle();
    assert.deepEqual([p.active(), p.calls.scrolled], [[], []]);
    assert.equal(p.doc.getElementById('jsonl-search-count').textContent, '0/6');
  }
  assert.deepEqual(p.calls.toasts, Array(3).fill('The place was not found in this transcript.'));
  p.answers.transcript = async () => ({ error: 'It is not there.' });
  p.click(lineOf(p.row(SESSION)));
  await p.settle();
  assert.equal(p.calls.toasts.length, 3);
  assert.match(p.doc.getElementById('jsonl-viewer-body').textContent, /It is not there/);
}));

test('of two clicks the later one wins, whichever transcript is read first', withPage(async (p) => {
  let late;
  p.answers.transcript = (id) => (id === 's1' ? new Promise((r) => { late = () => r({ entries: TRANSCRIPT }); }) : Promise.resolve({ entries: TRANSCRIPT }));
  p.found([{ ...HIT, turn: 2 }, { ...HIT, id: 's2', turn: 2 }]);
  p.click(lineOf(p.row(SESSION)));
  p.click(lineOf(p.row({ ...SESSION, sessionId: 's2' })));
  await p.run('jumps.at(-1)');
  late();
  await p.settle();
  assert.equal(p.doc.getElementById('jsonl-viewer-session-id').textContent, 's2');
  assert.deepEqual([p.active().length, p.calls.toasts], [1, []]);
}));

test('the same for subagents, and an open that fails says so and leaves the view it did not replace alone until then', withPage(async (p) => {
  const late = {};
  const agent = (id) => ({ ...SESSION, sessionId: `sub:p:${id}`, parentSessionId: 'p', agentId: id });
  p.answers.transcript = (id) => new Promise((resolve, reject) => { late[id] = { resolve: () => resolve({ entries: TRANSCRIPT }), reject }; });
  const open = (s) => { p.window.__s = s; return p.run(s.parentSessionId ? 'showSubagentTranscript(__s)' : 'showJsonlViewer(__s)'); };
  const shown = () => p.doc.getElementById('jsonl-viewer-session-id').textContent;
  const [a, b] = [open(agent('a')), open(agent('b'))];
  late.b.resolve();
  assert.equal((await b).length, 6);
  late.a.resolve();
  assert.equal(await a, null);
  assert.equal(shown(), 'sub:p:b');
  // Its tail runs until something else is drawn.
  p.run('var stopped = 0; activeViewerWatches.add(() => { stopped++; })');
  const [c, d] = [open(SESSION), open({ ...SESSION, sessionId: 's2' })];
  assert.equal(p.run('stopped'), 0);
  late.s1.resolve();
  assert.equal(await c, null);
  assert.equal(p.run('stopped'), 0, 'an open that was replaced stops nothing');
  late.s2.reject(new Error('C:/secret'));
  assert.equal(await d, null);
  assert.deepEqual([shown(), p.run('stopped') > 0], ['s2', true]);
  assert.equal(p.doc.getElementById('jsonl-viewer-body').textContent, 'Error loading messages: That transcript could not be read.');
}));

test('a bookmark whose open was replaced does not scroll the view of the other session', withPage(async (p) => {
  p.window.loadBookmarks();
  const flashed = () => p.doc.querySelectorAll('.bm-flash').length;
  let late;
  p.answers.transcript = (id) => (id === 's1' ? new Promise((r) => { late = () => r({ entries: TRANSCRIPT }); }) : Promise.resolve({ entries: TRANSCRIPT }));
  const first = p.window.bookmarksTags.openSessionAt('s1', 2);
  await p.run("showJsonlViewer({ sessionId: 's2' })");
  late();
  await first;
  assert.equal(p.doc.getElementById('jsonl-viewer-session-id').textContent, 's2');
  assert.equal(flashed(), 0);
  await p.window.bookmarksTags.openSessionAt('s2', 2);
  assert.equal(flashed(), 1);
}));

test('the jump waits until the panes have moved the viewer, which they do in microtasks', withPage(async (p) => {
  const order = [];
  // As in views/panes-view.js: an observer on the viewer's style, and a render it queues.
  const moved = (n) => (n ? Promise.resolve().then(() => moved(n - 1)) : order.push('moved'));
  new p.window.MutationObserver(() => moved(20)).observe(p.doc.getElementById('jsonl-viewer'), { attributes: true, attributeFilter: ['style'] });
  const jump = p.window._jsonlSearchAt;
  p.window._jsonlSearchAt = (...a) => { order.push('jump'); return jump(...a); };
  p.found([{ ...HIT, turn: 2 }]);
  p.click(lineOf(p.row(SESSION)));
  await p.settle();
  assert.deepEqual(order, ['moved', 'jump']);
}));

test('the search keeps its hits with the query they belong to, and every reset takes them away', withPage(async (p) => {
  const input = p.doc.getElementById('search-input');
  const search = async (text) => { input.value = text; await p.run('runSearchQuery()'); };
  p.answers.search = async () => ({ ok: true, results: [HIT] });
  await search('walrus');
  input.value = 'walrus and';   // typed on, not searched yet
  assert.equal(p.run("searchMatchHits.query + ' ' + searchMatchHits.hits.get('s1').turn"), 'walrus 12');
  for (const reset of [() => p.run('clearSearch()'), () => search('wa'), () => search(''), () => { p.answers.search = async () => null; return search('walrus'); }]) {
    p.answers.search = async () => ({ ok: true, results: [HIT] });
    await search('walrus');
    assert.equal(p.run('searchMatchHits !== null'), true);
    await reset();
    assert.equal(p.run('searchMatchHits'), null);
    assert.equal(p.calls.refreshed.at(-1), true, 'gone before the list is drawn');
  }
  // The tab switch lives in app.js, which no test loads: every reset of the ids there resets the hits with them.
  const app = stripComments(read('app.js'));
  assert.equal(app.match(/\n\s+searchMatchIds = null;/g).length, app.match(/\n\s+searchMatchHits = null;/g).length);
  // The tab switch empties the field, so the list is drawn again as well.
  assert.match(app, /const wasFiltered = searchMatchIds !== null;\s*searchMatchIds = null;[\s\S]{0,300}if \(wasFiltered\) refreshSidebar\(\{ resort: true \}\);/);
}));
