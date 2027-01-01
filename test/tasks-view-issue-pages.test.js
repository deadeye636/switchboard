'use strict';
// #1004: the pages of a project's forge issues in the Tasks & notes view. The real files in jsdom, 250 issues on a fake
// forge, 100 a page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const windows = [];
test.after(() => windows.forEach((w) => w.close()));
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

async function open({ total = 250 } = {}) {
  const dom = new JSDOM('<div id="tasks-viewer"></div>', { runScripts: 'outside-only', url: 'http://localhost/' });
  windows.push(dom.window);
  const w = dom.window;
  const h = { w, asked: [], fail: false, all: Array.from({ length: total }, (_, i) => ({ number: total - i, title: 'T', labels: [], author: 'a', state: 'open', body: `text ${total - i}`, createdAt: total - i, url: `https://example.org/${total - i}` })) };
  w.api = {
    taskList: () => Promise.resolve({ tasks: [] }),
    taskOpenCounts: () => Promise.resolve({}),
    getEffectiveSettings: () => Promise.resolve({ forgeIssuesEnabled: true }),
    getSetting: () => Promise.resolve(null),
    mergeSetting: () => Promise.resolve(),
    forgeIssuesList: (project, query, options) => {
      const after = options && options.after;
      h.asked.push({ query: { ...query }, after });
      if (after && h.fail) return Promise.resolve({ enabled: true, ok: false, message: 'gh did not answer in time.' });
      const from = Number(after || 0);
      const next = from + 100 < h.all.length ? String(from + 100) : null;
      return Promise.resolve({ enabled: true, ok: true, provider: 'GitHub', repo: 'o/r', source: 's', limit: 100, query, supports: {}, labels: ['bug'], issues: h.all.slice(from, from + 100), total: h.all.length, next });
    },
  };
  const ctx = dom.getInternalVMContext();
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8');
  vm.runInContext('function escapeHtml(s) { const d = document.createElement("div"); d.textContent = s == null ? "" : String(s); return d.innerHTML; } function formatDate() { return ""; }', ctx);
  vm.runInContext(src('views/tasks-logic.js'), ctx);
  vm.runInContext(src('views/tasks-view.js'), ctx);
  vm.runInContext('(window.openTasksView || openTasksView)({ projectPath: "/p" }, "P")', ctx);
  await settle();
  h.cards = () => [...w.document.querySelectorAll('.tv-issue')];
  h.more = () => w.document.querySelector('[data-action="issues-more"]');
  h.count = () => w.document.querySelector('.tv-issues-count').textContent;
  h.click = async () => { h.more().click(); await settle(); };
  return h;
}

test('Show more adds the next page under the cards, to the last issue and each once', async () => {
  const h = await open();
  assert.equal(h.count(), '100 of 250 open');
  assert.match(h.more().textContent, /150 left/);
  const first = h.cards()[0];
  await h.click();
  assert.equal(h.cards().length, 200);
  assert.equal(h.cards()[0], first, 'the cards on screen were not drawn again');
  await h.click();
  assert.deepEqual(h.asked.map((a) => a.after), [undefined, '100', '200']);
  assert.equal(new Set(h.cards().map((c) => c.querySelector('.tv-title').textContent)).size, 250);
  assert.equal(h.count(), '250 of 250 open');
  assert.equal(h.more(), null);
});

test('a page that cannot be read says why, and the click can be repeated', async () => {
  const h = await open();
  h.fail = true;
  await h.click();
  assert.equal(h.cards().length, 100);
  assert.match(h.w.document.querySelector('.tv-issues-list').textContent, /did not answer/);
  h.fail = false;
  await h.click();
  assert.equal(h.cards().length, 200);
  assert.doesNotMatch(h.w.document.querySelector('.tv-issues-list').textContent, /did not answer/);
});

test('a description is drawn when it is opened', async () => {
  const h = await open({ total: 3 });
  const details = h.cards()[1].querySelector('.tv-issue-body');
  assert.equal(details.querySelector('.tv-note').textContent, '');
  details.open = true;
  details.dispatchEvent(new h.w.Event('toggle'));
  assert.equal(details.querySelector('.tv-note').textContent, 'text 2');
});

test('a label is asked of the forge, and the list starts over', async () => {
  const h = await open();
  await h.click();
  const label = h.w.document.querySelector('.tv-issues-label');
  assert.deepEqual([...label.options].map((o) => o.textContent), ['All labels', 'bug']);
  h.w.api.getSetting = () => Promise.resolve({ label: 'bug' });
  label.value = 'bug';
  label.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual([h.asked.at(-1).query.label, h.asked.at(-1).query.sort, h.asked.at(-1).after], ['bug', 'newest', undefined]);
  assert.match(h.count(), /^0 of 250/, 'none of the fake issues carries it');
});
