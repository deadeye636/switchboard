'use strict';
// #964 (spec 57), stage 1: the project row's "more" menu and the page it opens, over jsdom with a stubbed answer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const settle = () => new Promise((r) => setImmediate(r));

function setup(globals = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><body><div id="project-check-viewer" style="display:none"></div>
    <div class="project-group" data-project-path="/p/one"><button class="project-more-btn"></button></div>
    <div class="project-group" data-project-path="/p/two"><button class="project-more-btn"></button></div></body>`,
  { url: 'http://localhost/', runScripts: 'outside-only' });
  const { window } = dom;
  const calls = [];
  const log = (name) => (...args) => { calls.push([name, ...args]); };
  Object.assign(window, {
    calls, api: { openSettingsWindow: log('settings'), openInEditor: async (p) => { calls.push(['editor', p]); return { ok: true }; } },
    sidebarShortName: (p) => p, sidebarProjects: [],
    remapProject: log('remap'), archiveProjectGroup: log('archive'), hideAllViewers: log('hideAllViewers'), returnToTerminal: log('close'),
    showControlToast: log('toast'), checkBar: () => window.document.createElement('span'), placeholder: { style: {} }, terminalArea: { style: {} }, ...globals,
  });
  for (const f of ['lib/icons.js', 'lib/project-name.js', 'views/project-check-view.js', 'shell/project-menu.js']) {
    vm.runInContext(fs.readFileSync(path.join(RENDERER, f), 'utf8'), dom.getInternalVMContext(), { filename: f });
  }
  return { window, document: window.document, calls };
}

const PROJECT = { projectPath: '/p/one', displayName: 'One', sessions: [{ archived: false }] };
const open = (h, project, i = 0) => {
  h.window.sidebarProjects = [project];
  h.window.toggleProjectMenu(project, h.document.querySelectorAll('.project-more-btn')[i]);
  return [...h.document.querySelectorAll('.project-menu [role="menuitem"]')];
};
const labels = (rows) => rows.map((r) => r.textContent + (r.disabled ? ' (off)' : ''));

test('the menu holds the check, the settings and archive all; the path only for a missing project', () => {
  const h = setup();
  assert.deepEqual(labels(open(h, PROJECT)), ['Project check', 'Project settings', 'Archive all sessions…']);
  h.window.closeProjectMenu();
  assert.deepEqual(labels(open(h, { ...PROJECT, missing: true, sessions: [{ archived: true }] })),
    ['Project check (off)', 'Project settings', 'Change project path', 'Archive all sessions… (off)']);
});

test('each row does its own thing, on the project as the list has it at the click', () => {
  const h = setup({ openProjectCheck: () => {} });
  h.window.openProjectCheck = (p, label) => h.calls.push(['check', p, label]);
  const now = { ...PROJECT, displayName: 'Renamed', missing: true };
  for (const id of ['settings', 'remap', 'archive']) {
    open(h, { ...PROJECT, missing: true });
    h.window.sidebarProjects = [now];
    h.document.querySelector(`[data-action="${id}"]`).click();
    assert.equal(h.document.querySelector('.project-menu'), null, 'the menu is gone');
  }
  open(h, PROJECT);
  h.window.sidebarProjects = [now];
  h.document.querySelector('[data-action="check"]').click();
  assert.deepEqual(h.calls, [['settings', 'project', '/p/one'], ['remap', now], ['archive', now], ['check', '/p/one', 'Renamed']]);
});

test('the button closes its own menu, another project\'s button and a click elsewhere do too, Escape gives the focus back', () => {
  const h = setup();
  const { document, window } = h;
  const [one, two] = document.querySelectorAll('.project-more-btn');
  const press = (el) => el.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  open(h, PROJECT);
  assert.equal(one.getAttribute('aria-expanded'), 'true');
  press(one);
  assert.ok(document.querySelector('.project-menu'), 'the press on its own button leaves it to the click');
  window.toggleProjectMenu(PROJECT, one);
  assert.equal(document.querySelector('.project-menu'), null);
  assert.equal(one.getAttribute('aria-expanded'), 'false');
  open(h, PROJECT);
  press(two);
  assert.equal(document.querySelector('.project-menu'), null);
  const rows = open(h, PROJECT);
  assert.equal(document.activeElement, rows[0]);
  rows[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  assert.equal(document.activeElement, rows[2]);
  rows[2].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.querySelector('.project-menu'), null);
  assert.equal(document.activeElement, one);
});

const file = (name, extra) => ({ path: `/p/one/${name}`, name, scope: 'project', kind: 'instructions', load: 'always', tokens: 10, demandTokens: 0, flags: [], ...extra });
const cli = (key, files, references = 0) => ({ windowTokens: key === 'a' ? 200000 : null, more: { references, duplicates: 0 }, cli: { key, label: key.toUpperCase() }, files, notes: [`${key} note`], totals: { always: 1234, global: 1000, project: 234, onDemand: 5 } });
const ANSWER = {
  ok: true, notes: [], declines: [{ sentence: 'C does not say.' }],
  clis: [
    cli('a', [file('A.md', { flags: [{ level: 'advice', text: 'long' }] }), file('rule.md', { load: 'on-demand', demandTokens: 70, flags: [{ level: 'limit', text: 'cut' }] }), file('g.md', { scope: 'global', load: 'listing' })], 1),
    cli('b', [file('B.md')]),
  ],
  references: [
    { path: '/p/one/A.md', name: 'A.md', line: 3, kind: 'path', target: 'src/<img src=x onerror=boom>.js', clis: ['a'] },
    { path: '/p/one/B.md', name: 'B.md', line: 9, kind: 'script', target: 'lint', clis: ['b'] },
  ],
  duplicates: [{ cli: { key: 'a' }, text: 'Say it once.', tokens: 3, exact: true, places: [{ path: '/p/one/A.md', name: 'A.md', line: 5, always: true }, { path: '/p/one/g.md', name: 'g.md', line: 1 }] }],
};
const sectionText = (h, title) => [...h.document.querySelectorAll('.pc-section')].find((s) => s.querySelector('.pc-section-title').textContent === title);

test('the page shows one CLI at a time: its totals, limits first, its references, repeats and files', async () => {
  const h = setup();
  h.window.api.measureProject = async () => ANSWER;
  await h.window.openProjectCheck('/p/one', 'One');
  const viewer = h.document.getElementById('project-check-viewer');
  assert.deepEqual([h.window.__tasksReturnTarget, h.window.__bookmarksReturnTarget], [null, null], 'closing goes to the terminal');
  assert.equal(viewer.style.display, 'flex');
  assert.equal(viewer.querySelector('.tv-heading').textContent, 'Project check · One');
  assert.deepEqual([...viewer.querySelectorAll('.pc-cli-total')].map((e) => e.textContent), ['≈ 1,234 tokens', '≈ 1,234 tokens']);
  const share = '% of the 200K context window of the last session here';
  assert.deepEqual([...viewer.querySelectorAll('.pc-cli')].map((c) => c.textContent.includes('0.6 ' + share)), [true, false]);
  assert.deepEqual([...sectionText(h, 'Size').querySelectorAll('.pc-level')].map((e) => e.textContent), ['Over the limit', 'Advice']);
  const refs = sectionText(h, 'References that lead nowhere');
  assert.deepEqual([...refs.querySelectorAll('.pc-target')].map((e) => e.textContent), ['src/<img src=x onerror=boom>.js'], 'as text');
  assert.equal(viewer.querySelector('img'), null);
  refs.querySelector('.pc-file').click();
  await settle();
  assert.deepEqual(h.calls.at(-1), ['editor', '/p/one/A.md']);
  assert.equal(sectionText(h, 'Passages that stand more than once').querySelectorAll('.pc-file').length, 2);
  assert.ok([...viewer.querySelectorAll('.pc-section')].every((s) => !s.open), 'the counts first, the lists on a click');
  assert.equal(refs.querySelector('.pc-count').textContent, '2');
  assert.match(viewer.querySelector('.pc-notes').textContent, /a note.*1 more reference is not listed\..*C does not say\./);

  viewer.querySelector('[data-cli="b"]').click();
  assert.deepEqual([...sectionText(h, 'References that lead nowhere').querySelectorAll('.pc-target')].map((e) => e.textContent), ['lint']);
  assert.match(sectionText(h, 'Size').textContent, /No file is over a limit of B\./);
  assert.equal(h.document.activeElement.dataset.cli, 'b', 'the keyboard stays where it was');
  assert.doesNotMatch(viewer.querySelector('.pc-notes').textContent, /not listed/, 'what was left out of A is not said of B');
});

test('the parts keep one order, and the cards say what the run says about their figures', async () => {
  const h = setup();
  const part = h.document.createElement('section');
  part.innerHTML = '<button></button>';
  part.steps = h.document.createElement('ol');
  part.again = h.document.createElement('div');
  Object.assign(h.window, { openCheckRun: () => part });
  h.window.api.measureProject = async () => ANSWER;
  await h.window.openProjectCheck('/p/one', 'One');
  assert.ok(h.document.querySelector('.tv-header').contains(part.steps));
  const cards = () => h.document.querySelector('.pc-clis');
  const order = () => [...h.document.querySelector('.pc-body').children].map((el) => (el === part ? 'run' : el === part.again ? 'again' : el.className));
  const fixed = ['pc-clis', 'run', 'pc-checks', 'pc-section', 'pc-section', 'again', 'pc-notes'];
  assert.deepEqual(order().map((c) => c.split(' ')[0]), fixed);
  part.firstChild.focus();
  const change = (key) => { const c = cards().querySelector(`[data-cli="${key}"] .pc-cli-change`); return c && c.textContent; };
  const tell = (figures) => { part.figures = figures; part.dispatchEvent(new h.window.CustomEvent('check-run-figures', { bubbles: true })); };
  tell({ compact: true, of: { a: { saved: 1200 } } });
  assert.deepEqual([change('a'), change('b'), cards().classList.contains('pc-clis-compact')], ['≈ 1,200 less with the ticked findings', null, true]);
  assert.equal(h.document.activeElement, part.firstChild, 'the keyboard stays');
  await h.window.measureProjectCheck();
  assert.deepEqual(order().map((c) => c.split(' ')[0]), fixed, 'measured again');
  assert.deepEqual([h.document.activeElement, change('a')], [part.firstChild, '≈ 1,200 less with the ticked findings']);
  cards().querySelector('[data-cli="b"]').focus();
  tell({ compact: true, of: { a: { was: 1000, is: 900 }, b: { was: 0, is: 300 } } });
  assert.deepEqual([change('a'), change('b')], ['10 % less than before the check (≈ 1,000, then ≈ 900)', '≈ 300 more than before the check']);
  assert.equal(h.document.activeElement.dataset.cli, 'b');
  tell({ compact: false, of: { a: { was: 1000, is: 1001 } } });
  assert.match(change('a'), /^Under 1 % more/);
});

test('a refusal is said, a failed call too, and a late answer of another project is dropped', async () => {
  const h = setup();
  const body = () => h.document.querySelector('.pc-body').textContent;
  h.window.api.measureProject = async () => ({ ok: false, reason: 'The project folder is not there.' });
  await h.window.openProjectCheck('/p/one', 'One');
  assert.equal(body(), 'The project folder is not there.');
  h.window.api.measureProject = async () => { throw new Error('x'); };
  await h.window.openProjectCheck('/p/one', 'One');
  assert.equal(body(), 'The project could not be measured.');

  const answers = {};
  h.window.api.measureProject = (p) => new Promise((r) => { answers[p] = r; });
  const first = h.window.openProjectCheck('/p/one', 'One');
  const second = h.window.openProjectCheck('/p/two', 'Two');
  assert.equal(body(), 'Measuring…');
  answers['/p/two']({ ok: false, reason: 'two' });
  await second;
  answers['/p/one']({ ok: false, reason: 'one' });
  await first;
  assert.equal(body(), 'two');
});

test('an open menu keeps its keys when the focus went elsewhere, and gives them back when it closes', () => {
  const h = setup();
  const { document, window } = h;
  const terminal = document.body.appendChild(document.createElement('textarea'));
  const got = [];
  terminal.addEventListener('keydown', (e) => got.push(e.key));
  const press = (key) => terminal.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
  open(h, PROJECT);
  terminal.focus();
  press('ArrowDown');
  assert.equal(document.activeElement.dataset.action, 'check');
  terminal.focus();
  press('Escape');
  assert.equal(document.querySelector('.project-menu'), null);
  assert.deepEqual(got, [], 'an Escape for the menu never reaches the CLI');
  press('Escape');
  assert.deepEqual(got, ['Escape']);
});

test('a dialog that opens over the menu keeps its focus and its keys', () => {
  const h = setup();
  const { document, window } = h;
  document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"><button id="cancel"></button></div>');
  const cancel = document.getElementById('cancel');
  let got = 0;
  cancel.addEventListener('keydown', () => { got += 1; });
  open(h, PROJECT);
  cancel.focus();
  cancel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(got, 1);
  assert.equal(document.activeElement, cancel);
  assert.equal(document.querySelector('.project-menu'), null);
});
