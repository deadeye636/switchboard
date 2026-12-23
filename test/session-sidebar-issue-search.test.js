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
