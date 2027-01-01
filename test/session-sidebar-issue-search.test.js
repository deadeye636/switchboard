'use strict';
// #950: the session sidebar's text field (its clear button, Escape), the number of rows with "Show more", and the issue
// preview in an overlay. The real files in jsdom, through test/helpers/session-sidebar-dom.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setupSessionSidebar, closeSessionSidebarWindows } = require('./helpers/session-sidebar-dom');

test.after(() => closeSessionSidebarWindows());

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const issue = (n, extra) => ({ number: n, title: `Issue ${n}`, labels: [], author: 'a', state: 'open', body: '', createdAt: n, url: `https://example.org/${n}`, ...extra });
const answer = (issues) => ({ enabled: true, ok: true, provider: 'GitHub', limit: 100, issues, supports: {} });

async function open(issues, settings = {}) {
  const h = setupSessionSidebar({ openGroups: ['tasks'], issues: { list: answer(issues) } });
  h.ctx.__settings = settings;
  h.run('Object.assign(appGlobalSettings, __settings)');
  await settle();
  h.run('sidebarRedrawIssueList(__entry)');
  h.input = () => h.root().querySelector('.ssb-issue-search');
  h.clear = () => h.root().querySelector('.ssb-search-clear');
  h.rows = () => [...h.root().querySelectorAll('.ssb-issue-list .ssb-row')];
  h.more = () => h.root().querySelector('.ssb-issue-list .ssb-more');
  h.type = (text) => { h.input().value = text; h.input().dispatchEvent(new h.w.Event('input', { bubbles: true })); };
  h.key = (el, key) => { const e = new h.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); el.dispatchEvent(e); return e; };
  return h;
}

test('the clear button shows with a text, and it and Escape bring the full list back', async () => {
  const h = await open([issue(1), issue(2)]);
  assert.equal(h.clear().hidden, true);
  for (const how of ['button', 'escape']) {
    h.type('issue 2');
    assert.equal(h.rows().length, 1);
    assert.equal(h.clear().hidden, false);
    if (how === 'button') h.clear().click();
    else assert.equal(h.key(h.input(), 'Escape').defaultPrevented, true);
    assert.equal(h.input().value, '');
    assert.equal(h.rows().length, 2, how);
    assert.equal(h.clear().hidden, true);
    assert.equal(h.w.document.activeElement, h.input(), 'the caret stays in the field');
  }
  assert.equal(h.key(h.input(), 'Escape').defaultPrevented, false, 'an empty field leaves Escape alone');
});

test('a match in the description comes last and says so', async () => {
  const h = await open([issue(9, { body: 'the sidebar search' }), issue(1, { title: 'Search in the sidebar' })]);
  h.type('sidebar search');
  assert.deepEqual(h.rows().map((r) => r.dataset.key), ['issue:1', 'issue:9']);
  assert.deepEqual(h.rows().map((r) => (r.querySelector('.ssb-row-meta') || { textContent: '' }).textContent), ['', 'in description']);
});

test('Show more reaches every row, and another text starts again', async () => {
  const h = await open(Array.from({ length: 13 }, (_, i) => issue(i + 1)), { sessionSidebarTaskRows: 5 });
  assert.equal(h.rows().length, 5);
  assert.match(h.more().textContent, /8 left/);
  h.more().click();
  assert.equal(h.rows().length, 10);
  assert.equal(h.w.document.activeElement, h.rows()[5], 'the caret goes to the first new row');
  h.run('sidebarRedrawIssueList(__entry)');
  assert.equal(h.rows().length, 10, 'a redraw keeps them');
  h.more().click();
  assert.equal(h.rows().length, 13);
  assert.equal(h.more(), null);
  h.type('issue');
  assert.equal(h.rows().length, 5);
});

test('the setting is bounded, defaults to 30 and applies when it changes', async () => {
  const h = await open(Array.from({ length: 40 }, (_, i) => issue(i + 1)));
  assert.equal(h.rows().length, 30);
  h.run('appGlobalSettings.sessionSidebarTaskRows = 7; sessionSidebarRowLimitChanged()');
  assert.equal(h.rows().length, 7);
  for (const [value, limit] of [[1, 5], [999, 200], ['x', 30], [null, 30]]) {
    h.ctx.__v = value;
    assert.equal(h.run('appGlobalSettings.sessionSidebarTaskRows = __v; sidebarTaskRowLimit()'), limit, String(value));
  }
});

// The overlay, with the real focus trap. The sanitizer has its own test (viewer-foreign-preview).
async function openPreview(read) {
  const h = await open([issue(1), issue(2)]);
  const src = (p) => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', p), 'utf8');
  vm.runInContext(src('dialogs/control-dialogs.js'), h.ctx);
  vm.runInContext(src('session/issue-preview-dialog.js'), h.ctx);
  h.tabs = [];
  h.ctx.__tabs = h.tabs;
  h.run('function foreignMarkdownHtml(s) { return "<p>" + escapeHtml(s) + "</p>"; } function openTextInPanel(id, doc) { __tabs.push([id, doc.name]); }');
  h.w.api.forgeIssueRead = read || (() => Promise.resolve({ ok: true, provider: 'GitHub', issue: { ...issue(2), body: 'the text', comments: [] } }));
  h.dialog = () => h.w.document.querySelector('.issue-preview-dialog');
  h.preview = () => h.root().querySelector('[data-act="preview"][data-key="issue:2"]').click();
  return h;
}

test('the preview opens at once, fills, and closes three ways with the caret back on the row', async () => {
  const h = await openPreview();
  const ways = {
    button: () => h.dialog().querySelector('.issue-preview-close').click(),
    escape: () => h.key(h.w.document.activeElement, 'Escape'),
    backdrop: () => {
      const overlay = h.dialog().parentElement;
      overlay.dispatchEvent(new h.w.MouseEvent('mousedown', { bubbles: true }));
      overlay.click();
    },
  };
  for (const [name, close] of Object.entries(ways)) {
    h.preview();
    assert.match(h.dialog().textContent, /Loading/, name);
    assert.equal(h.dialog().querySelector('.issue-preview-tab').disabled, true);
    await settle();
    assert.match(h.dialog().querySelector('.issue-preview-body').textContent, /the text/);
    close();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(h.dialog(), null, name);
    assert.equal(h.w.document.activeElement.dataset.key, 'issue:2', name);
  }
  assert.deepEqual(h.tabs, []);
});

test('a selection dragged out onto the backdrop does not close it', async () => {
  const h = await openPreview();
  h.preview();
  await settle();
  h.dialog().querySelector('.issue-preview-body').dispatchEvent(new h.w.MouseEvent('mousedown', { bubbles: true }));
  h.dialog().parentElement.click();
  assert.ok(h.dialog());
});

test('Open as tab closes the overlay and hands the text to the panel', async () => {
  const h = await openPreview();
  h.preview();
  await settle();
  h.dialog().querySelector('.issue-preview-tab').click();
  assert.equal(h.dialog(), null);
  assert.deepEqual(JSON.parse(JSON.stringify(h.tabs)), [['s1', 'Issue #2.md']]);
});

test('a read that failed says so in the overlay, and one that ends after closing draws nothing', async () => {
  let finish;
  const h = await openPreview(() => Promise.resolve({ ok: false, message: 'Not signed in.' }));
  h.preview();
  await settle();
  assert.match(h.dialog().textContent, /Not signed in\./);
  assert.equal(h.key(h.w.document.activeElement, 'Tab').defaultPrevented, true, 'Tab stays in the dialog');
  assert.equal(h.w.document.activeElement, h.dialog().querySelector('.issue-preview-close'));
  assert.equal(h.dialog().querySelector('.issue-preview-tab').disabled, true);
  h.dialog().querySelector('.issue-preview-close').click();
  h.w.api.forgeIssueRead = () => new Promise((r) => { finish = r; });
  h.preview();
  h.dialog().querySelector('.issue-preview-close').click();
  finish({ ok: true, issue: issue(2) });
  await settle();
  assert.equal(h.dialog(), null);
});

// #1004: the pages after the first. 250 issues on the forge, 100 a page, newest first.
function forge(total = 250) {
  const f = { fail: false, gate: null, all: Array.from({ length: total }, (_, i) => issue(total - i)) };
  f.list = (projectPath, query, options) => {
    const from = options && options.after ? Number(options.after) : 0;
    if (from && f.fail) return { enabled: true, ok: false, message: 'gh did not answer in time.' };
    const rows = f.all.slice(from, from + 100);
    const page = { ...answer(rows), query, source: 's', repo: 'o/r', total: f.all.length, next: from + 100 < f.all.length ? String(from + 100) : null, labels: ['bug', 'later'], readAt: Date.now() };
    return from && f.gate ? f.gate.then(() => page) : page;
  };
  return f;
}
async function openForge(f, rowsPerClick = 60) {
  const h = setupSessionSidebar({ openGroups: ['tasks'], issues: { list: f.list } });
  h.run(`appGlobalSettings.sessionSidebarTaskRows = ${rowsPerClick}`);
  await settle();
  h.run('sidebarRedrawIssueList(__entry)');
  h.rows = () => [...h.root().querySelectorAll('.ssb-issue-list .ssb-row')];
  h.more = () => h.root().querySelector('.ssb-issue-list .ssb-more');
  h.count = () => h.root().querySelector('.ssb-issue-count').textContent;
  h.click = async () => { h.more().click(); await settle(); };
  h.pages = () => h.calls.issueLists.filter((l) => l.after);
  return h;
}

test('Show more reads the next page when the rows need it, to the last issue and each once', async () => {
  const f = forge();
  const h = await openForge(f);
  assert.equal(h.count(), '100 of 250 open');
  assert.match(h.more().textContent, /190 left/);
  const first = h.rows()[0];
  await h.click();
  assert.deepEqual(h.pages().map((p) => p.after), ['100'], '120 rows need the second page');
  assert.equal(h.rows().length, 120);
  assert.equal(h.rows()[0], first, 'the rows on screen were not drawn again');
  assert.equal(h.w.document.activeElement, h.rows()[60], 'the caret is on the first new row');
  assert.equal(h.count(), '200 of 250 open');
  await h.click();
  assert.equal(h.pages().length, 1, '180 rows are read already');
  await h.click();
  await h.click();
  assert.deepEqual(h.pages().map((p) => p.after), ['100', '200']);
  assert.deepEqual(h.rows().map((r) => r.dataset.key), f.all.map((i) => `issue:${i.number}`));
  assert.equal(h.count(), '250 of 250 open');
  assert.equal(h.more(), null);
});

test('while a page is read the button waits, and a second click starts nothing', async () => {
  const f = forge();
  let open;
  f.gate = new Promise((r) => { open = r; });
  const h = await openForge(f);
  await h.click();
  assert.equal(h.rows().length, 100, 'what was read shows at once');
  assert.equal(h.more().textContent, 'Loading…');
  assert.equal(h.more().disabled, true);
  h.run('sidebarShowMore(__entry, "issue")');
  open();
  await settle();
  assert.equal(h.pages().length, 1);
  assert.equal(h.rows().length, 120);
});

test('a page that cannot be read says why, leaves the list, and the click can be repeated', async () => {
  const f = forge();
  const h = await openForge(f);
  f.fail = true;
  await h.click();
  assert.equal(h.rows().length, 100);
  assert.match(h.root().querySelector('.ssb-issue-list .ssb-note').textContent, /did not answer/);
  f.fail = false;
  await h.click();
  assert.equal(h.rows().length, 160);
  assert.equal(h.root().querySelector('.ssb-issue-list .ssb-note'), null);
});

test('the refresh timer reads one page and keeps the others, Reload starts over', async () => {
  const f = forge();
  const h = await openForge(f);
  await h.click();
  const before = h.calls.issueLists.length;
  const kept = h.rows()[0];
  f.all.unshift(issue(251));
  h.calls.issuesListener({ projectPath: '/p', query: h.calls.issueLists[0].query });
  await settle();
  assert.equal(h.calls.issueLists.length, before + 1);
  assert.equal(h.count(), '201 of 251 open');
  assert.equal(h.rows().length, 120);
  assert.equal(h.rows()[0].dataset.key, 'issue:251');
  assert.equal(h.rows()[1], kept, 'a row that did not change is not drawn again');
  f.all[1] = issue(250, { title: 'Renamed' });
  h.calls.issuesListener({ projectPath: '/p', query: h.calls.issueLists[0].query });
  await settle();
  assert.match(h.rows()[1].textContent, /Renamed/);
  assert.equal(h.rows().length, 120);
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  assert.equal(h.count(), '100 of 251 open');
  assert.equal(h.rows().length, 60);
});

test('a text pages nothing, and a filter changed while a page is read keeps that page out', async () => {
  const f = forge();
  const h = await openForge(f);
  const input = h.root().querySelector('.ssb-issue-search');
  input.value = 'issue';
  input.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  await h.click();
  assert.equal(h.more(), null, '100 found, 100 shown: the forge\'s own search has the rest');
  assert.equal(h.pages().length, 0);
  h.root().querySelector('.ssb-search-clear').click();
  let open;
  f.gate = new Promise((r) => { open = r; });
  await h.click();
  await h.run('sidebarChangeIssueFilter(__entry, { state: "closed" })');
  await settle();
  open();
  await settle();
  assert.equal(h.count(), '100 of 250 closed');
  assert.equal(h.rows().length, 60);
  assert.equal(h.more().disabled, false);
});

test('another label or order is asked of the forge, and the issues held stand in until it answers', async () => {
  const f = forge();
  const h = await openForge(f);
  const list = f.list;
  let open;
  const wait = new Promise((r) => { open = r; });
  h.w.api.forgeIssuesList = (p, query, options) => { h.calls.issueLists.push({ query }); return wait.then(() => list(p, query, options)); };
  await h.run('sidebarChangeIssueFilter(__entry, { sort: "oldest" })');
  await settle();
  assert.equal(h.calls.issueLists.at(-1).query.sort, 'oldest');
  assert.equal(h.count(), 'reading…');
  assert.equal(h.rows()[0].dataset.key, 'issue:151', 'the oldest of those held');
  f.all.reverse();
  open();
  await settle();
  assert.equal(h.rows()[0].dataset.key, 'issue:1', 'the project\'s oldest');
  const labels = [...h.root().querySelectorAll('.ssb-issue-label option')].map((o) => o.textContent);
  assert.deepEqual(labels, ['All labels', 'bug', 'later'], 'labels no issue read carries');
});

test('a page that fails after the list has changed says nothing about the new one', async () => {
  for (const change of ['filter', 'reload', 'text']) {
    const f = forge();
    const h = await openForge(f);
    let fail;
    const list = h.w.api.forgeIssuesList;
    h.w.api.forgeIssuesList = (p, q, o) => (o && o.after ? new Promise((r) => { fail = () => r({ enabled: true, ok: false, message: 'gh did not answer in time.' }); }) : list(p, q, o));
    await h.click();
    assert.equal(h.more().textContent, 'Loading…');
    if (change === 'filter') await h.run('sidebarChangeIssueFilter(__entry, { state: "closed" })');
    if (change === 'reload') h.root().querySelector('[data-ssb="issues-refresh"]').click();
    if (change === 'text') h.run('sidebarSetIssueText(__entry, "issue")');
    await settle();
    assert.equal(h.more().disabled, false, change + ': the new list does not wait for the old page');
    fail();
    await settle();
    assert.equal(h.root().querySelector('.ssb-issue-list .ssb-note'), null, change);
  }
});

// #1004: a refresh draws only what changed. Whatever it was before, the list must read as if it had been drawn anew.
test('a list brought up to date reads like one drawn from scratch', async () => {
  const f = forge(60);
  const h = await openForge(f, 30);
  let seed = 11;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const markup = () => h.root().querySelector('.ssb-issue-list').innerHTML;
  for (let round = 0; round < 120; round++) {
    for (let n = rnd(4); n > 0; n--) {
      const at = rnd(f.all.length);
      const how = rnd(5);
      if (how === 0) f.all.splice(at, 1);
      else if (how === 1) f.all.splice(at, 0, issue(1000 + round * 10 + n));
      else if (how === 2) f.all[at] = { ...f.all[at], title: `Renamed ${round}` };
      else if (how === 3) f.all[at] = { ...f.all[at], url: f.all[at].url ? '' : 'https://example.org/back' };
      else f.all.push(...f.all.splice(at, 1));
    }
    h.ctx.__issues = f.all.map((i, n) => ({ ...i, createdAt: 9999 - n }));
    h.run('__entry.sidebarIssueAnswer = { ...__entry.sidebarIssueAnswer, issues: __issues, total: __issues.length, next: null }; sidebarDrawIssues(__entry)');
    const patched = markup();
    h.run('sidebarRedrawIssueList(__entry)');
    assert.equal(patched, markup(), `round ${round}`);
  }
});

test('a refresh of a project without issues leaves the task rows alone', async () => {
  const h = await openForge(forge(0));
  h.run('__entry.sidebarTaskRows = [{ id: 1, title: "A task", status: "open" }]; sidebarRedrawIssueList(__entry)');
  const task = h.root().querySelector('.ssb-task-list .ssb-row');
  h.run('sidebarDrawIssues(__entry)');
  assert.equal(h.root().querySelector('.ssb-task-list .ssb-row'), task);
  assert.match(h.root().querySelector('.ssb-issue-list').textContent, /No open issues/);
});

test('two repositories\' #12 are two rows, and each opens its own issue', async () => {
  const h = await openForge(forge(0));
  const opened = [];
  h.w.api.openExternal = (url) => { opened.push(url); };
  h.ctx.__two = [issue(12, { url: 'https://example.org/o/r/12' }), issue(12, { url: 'https://example.org/x/y/12', repo: 'x/y' })];
  h.run('__entry.sidebarIssueAnswer = { ...__entry.sidebarIssueAnswer, issues: __two, total: 2 }; sidebarDrawIssues(__entry)');
  assert.deepEqual(h.rows().map((r) => r.querySelector('.ssb-row-main').textContent), ['#12 Issue 12', 'x/y#12 Issue 12']);
  h.root().querySelectorAll('.ssb-issue-list [data-act="open"]').forEach((b) => b.click());
  assert.deepEqual(opened, ['https://example.org/o/r/12', 'https://example.org/x/y/12']);
});
