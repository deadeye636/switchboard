'use strict';
// #973 D9: how much of a project the documentation tools can search — the numbers, who may ask, and the line on the
// project's settings page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');
const { JSDOM } = require('jsdom');
const { pageScripts } = require('./helpers/page-scripts');
const reader = require('../src/app/docs-reader');
const { createIndex } = require('../src/workers/docs-worker');

const WORKER = path.join(__dirname, '..', 'src', 'workers', 'docs-worker.js');
const REN = path.join(__dirname, '..', 'src', 'renderer');

function project(t, files = { 'a.md': '# A\n', 'b.md': '# B\n' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text);
  return dir;
}

function setup(t, over = {}, script = null) {
  const workers = [];
  reader.init({
    projectAllowed: () => true,
    ...over,
    createWorker: (workerData, resourceLimits) => {
      const w = script ? new Worker(script, { eval: true }) : new Worker(WORKER, { workerData, resourceLimits });
      w.ended = new Promise((resolve) => w.once('exit', resolve));
      workers.push(w);
      return w;
    },
  });
  t.after(() => reader.stop());
  return workers;
}

test('status: how many files the search covers and what is left out, numbers only', async (t) => {
  const dir = project(t, { 'a.md': '# A\n', 'big.md': 'x'.repeat(200) });
  const it = createIndex(dir, { maxFileBytes: 100 });
  t.after(() => it.close());
  assert.deepEqual(await it.handle('status'), { ok: true, files: 1, notes: { tooLarge: 1, overTotal: 0, overFiles: 0, unreadable: 0, reposLeftOut: 0, sectionsCut: false, listCut: false } });
});

test('the request of the settings page: counted, then its worker ends', async (t) => {
  const workers = setup(t);
  const handlers = {};
  reader.registerIpc({ handle: (channel, fn) => { handlers[channel] = fn; } });
  assert.deepEqual(Object.keys(handlers), ['get-docs-status', 'get-session-docs-status', 'check-docs-folders', 'check-docs-exclude']);
  const handler = handlers['get-docs-status'];
  const res = await handler({}, project(t));
  assert.equal(res.ok, true);
  assert.equal(res.files, 2);
  await workers[0].ended;
});

test('a worker a session holds outlives the settings page', async (t) => {
  const workers = setup(t);
  const dir = project(t);
  const session = reader.createDocsReader({ projectPath: dir });
  await session.status();
  await reader.projectStatus(dir);
  assert.equal((await session.status()).ok, true);
  assert.equal(workers.length, 1);
});

test('the reader is released when counting fails, and the answer holds no path', async (t) => {
  const workers = setup(t, {}, "require('worker_threads').parentPort.on('message', () => { throw new Error('x'); })");
  const dir = project(t);
  assert.deepEqual(await reader.projectStatus(dir), { ok: false, text: reader.MSG.failed });
  await workers[0].ended;
  setup(t);
  assert.deepEqual(await reader.projectStatus(path.join(dir, 'gone')), { ok: false, text: reader.MSG.failed });
  for (const sentence of Object.values(reader.MSG)) assert.doesNotMatch(sentence, /[\\/]/);
});

test('a project that is not on the list is refused; a network share is refused before the list is asked', async (t) => {
  const asked = [];
  const workers = setup(t, { projectAllowed: (p) => { asked.push(p); return false; } });
  const dir = project(t);
  assert.equal((await reader.projectStatus(dir)).text, reader.MSG.unknownProject);
  for (const bad of ['', 'relative', undefined, 5]) assert.equal((await reader.projectStatus(bad)).text, reader.MSG.unknownProject);
  assert.equal(asked.length, 1);
  setup(t, { isForeignNetworkPath: () => true, projectAllowed: () => assert.fail('asked about a foreign share') });
  assert.equal((await reader.projectStatus(dir)).text, reader.MSG.network);
  assert.equal(workers.length, 0);
  setup(t, { projectAllowed: undefined });
  assert.equal((await reader.projectStatus(dir)).text, reader.MSG.unknownProject);
});

// #996: the session line asks for a running session's own reader.
function sessionHandler() {
  const handlers = {};
  reader.registerIpc({ handle: (channel, fn) => { handlers[channel] = fn; } });
  return (id) => handlers['get-session-docs-status']({}, id);
}

test('session: with the tools it answers from that launch\'s folder, without them null', async (t) => {
  // A project list that knows nothing: a git worktree is not on it, and the answer does not depend on it.
  setup(t, { projectAllowed: () => false });
  const ask = sessionHandler();
  const worktree = project(t, { 'one.md': '# One\n' });
  const given = reader.createDocsReader({ projectPath: worktree, sessionId: () => 's1' });
  assert.equal(await ask('s1'), null, 'a reader whose launch did not get the tools');
  given.offered();
  const res = await ask('s1');
  assert.deepEqual([res.ok, res.files], [true, 1]);
  assert.deepEqual(Object.keys(res), ['ok', 'files', 'notes']);
  for (const other of ['s2', '', undefined]) assert.equal(await ask(other), null);
});

test('session: a re-key moves the answer to the new id; an ended session has none', async (t) => {
  setup(t);
  const ask = sessionHandler();
  let id = 'launch';
  const given = reader.createDocsReader({ projectPath: project(t), sessionId: () => id });
  given.offered();
  id = 'named';
  assert.equal(await ask('launch'), null);
  assert.equal((await ask('named')).files, 2);
  const late = ask('named');
  given.release();
  assert.equal(await late, null, 'released while counting');
  assert.equal(await ask('named'), null);
  given.offered();
  assert.equal(await ask('named'), null, 'a released reader is not offered again');
});

// The real settings window, as test/settings-app-tools.test.js loads it.
async function openProject(t, getDocsStatus, api = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="settings-viewer" style="display:none;">
    <div id="settings-viewer-header"><span id="settings-viewer-title">Settings</span></div>
    <div id="settings-viewer-body"></div></div></body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  const anyCall = () => new Proxy(function () {}, {
    get: (x, p) => (p === 'then' ? undefined : anyCall()),
    apply: () => Promise.resolve({ ok: true }),
  });
  const target = {
    platform: 'linux',
    getSetting: async () => ({}),
    getShellProfiles: async () => [],
    projectTagsGet: async () => [],
    projectTagsListAll: async () => [],
    getAboutInfo: async () => ({}),
    backends: { list: async () => ({ backends: [] }) },
    profiles: { list: async () => ({ profiles: [] }) },
    getDocsStatus,
    ...api,
  };
  window.api = new Proxy(target, { get: (x, p) => (p in x ? x[p] : (p === 'then' ? undefined : anyCall())) });
  window.bookmarksTags = { pickColor: () => '#61afef', palette: ['#e06c75'] };
  window.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
  const ctx = dom.getInternalVMContext();
  for (const rel of pageScripts('settings.html').filter((s) => !s.endsWith('settings-window.js'))) {
    vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  }
  const open = (projectPath) => window.openSettingsViewer('project', projectPath);
  const line = () => window.document.querySelector('#sv-docs-status').textContent;
  await open('/projects/example/alpha');
  await tick();
  return { window, open, line };
}
const tick = () => new Promise((r) => setTimeout(r, 30));
const NOTES = { tooLarge: 0, overTotal: 0, overFiles: 0, sectionsCut: false, listCut: false };

test('the project page: each state of the line', async (t) => {
  for (const [answer, expected] of [
    [{ ok: true, files: 109, notes: NOTES }, '109 documentation files can be searched.'],
    [{ ok: true, files: 1, notes: { ...NOTES, tooLarge: 2 } }, '1 documentation file can be searched, 2 left out (over the size limit).'],
    [{ ok: true, files: 5, notes: { ...NOTES, tooLarge: 1, overFiles: 3, sectionsCut: true, listCut: true } },
      '5 documentation files can be searched, 4 left out (1 over the size limit, 3 over the file limit). Not every section is searched. The folder was not walked completely.'],
    [{ ok: true, files: 0, notes: NOTES }, 'This project has no documentation files.'],
    [{ ok: false, text: reader.MSG.network }, reader.MSG.network],
    [{ ok: true, files: 3, notes: { ...NOTES, unreadable: 2, reposLeftOut: 1 } }, '3 documentation files can be searched. 2 could not be read. 1 repository inside the folder left out.'],
    [null, 'The documentation could not be read.'],
  ]) {
    const page = await openProject(t, async () => answer);
    assert.equal(page.line(), expected);
  }
  const failing = await openProject(t, async () => { throw new Error('secret /path'); });
  assert.equal(failing.line(), 'The documentation could not be read.');
});

test('the line has no control and its help says there is nothing to reindex', async (t) => {
  const page = await openProject(t, async () => ({ ok: true, files: 1, notes: NOTES }));
  const row = page.window.document.querySelector('#sv-docs-status').closest('.settings-field');
  assert.equal(row.querySelectorAll('input, select, button:not(.settings-help)').length, 0);
  assert.match(row.querySelector('.settings-more').textContent, /git ignores are left out.*nothing to reindex/);
});

test('the page is there while counting, and an answer for another project changes nothing', async (t) => {
  const answers = [];
  const page = await openProject(t, () => new Promise((resolve) => answers.push(resolve)));
  assert.equal(page.line(), 'Counting the documentation files…');
  assert.ok(page.window.document.querySelector('#sv-display-name'));
  await page.open('/projects/example/beta');
  answers[1]({ ok: true, files: 2, notes: NOTES });
  await tick();
  answers[0]({ ok: true, files: 99, notes: NOTES });
  await tick();
  assert.equal(page.line(), '2 documentation files can be searched.');
});

test('#974: the line counts the named folders and says when one is missing, refused or cut', async (t) => {
  const folders = { read: 2, files: 7, missing: 1, refused: 1, cut: 1 };
  const page = await openProject(t, async () => ({ ok: true, files: 9, notes: { ...NOTES, folders } }));
  assert.equal(page.line(), '9 documentation files can be searched. 7 files are from 2 named folders. 1 named folder is missing. 1 named folder is not read: a link, or not inside the project. 1 named folder is cut: not everything in it is searched.');
});

test('#974: the folder field shows the stored list, checks it through main before a save, and stores the answer', async (t) => {
  const saved = [];
  const asked = [];
  let answer = { ok: false, text: 'no' };
  const page = await openProject(t, async () => ({ ok: true, files: 1, notes: NOTES }), {
    getSetting: async (key) => (key.startsWith('project:') ? { docsFolders: ['one', 'two'] } : {}),
    checkDocsFolders: async (p, list) => { asked.push(list); return answer; },
    setSetting: async (key, value) => { saved.push(value); return { ok: true }; },
  });
  const doc = page.window.document;
  const input = doc.querySelector('#sv-docs-folders');
  assert.equal(input.value, 'one, two');
  input.value = ' vendor-docs/ , manual ';
  doc.querySelector('#sv-apply-btn').click();
  await tick();
  assert.deepEqual([...asked[0]], ['vendor-docs/', 'manual']);
  assert.equal(saved.length, 0);
  answer = { ok: true, folders: ['vendor-docs', 'manual'] };
  doc.querySelector('#sv-apply-btn').click();
  await tick();
  assert.deepEqual([...saved.at(-1).docsFolders], ['vendor-docs', 'manual']);
});

// --- #1005: the limits and the excluded folders, in both scopes ---

const DOCS_FIELDS = { docsMaxFiles: 'sv-docs-max-files', docsMaxTotalMB: 'sv-docs-max-total', docsMaxSections: 'sv-docs-max-sections', docsExclude: 'sv-docs-exclude' };

test('#1005: a project shows the global values locked, and stores only what it sets itself', async (t) => {
  const saved = [];
  const page = await openProject(t, async () => ({ ok: true, files: 1, notes: NOTES }), {
    getSetting: async (key) => (key === 'global' ? { docsMaxFiles: 700, docsExclude: ['manual'] } : {}),
    checkDocsExclude: async (list) => ({ ok: true, folders: [...list] }),
    setSetting: async (key, value) => { saved.push([key, value]); return { ok: true }; },
  });
  const doc = page.window.document;
  const field = (key) => doc.querySelector(`#${DOCS_FIELDS[key]}`);
  assert.deepEqual(Object.keys(DOCS_FIELDS).map((k) => [field(k).value, field(k).disabled]), [['700', true], ['32', true], ['40000', true], ['manual', true]]);
  for (const key of ['docsMaxFiles', 'docsExclude']) {
    const cb = doc.querySelector(`.use-global-cb[data-field="${key}"]`);
    cb.checked = false;
    cb.dispatchEvent(new page.window.Event('change'));
    assert.equal(field(key).disabled, false, key);
  }
  field('docsMaxFiles').value = '99999';
  field('docsExclude').value = '';
  doc.querySelector('#sv-apply-btn').click();
  await tick();
  const [key, blob] = saved.at(-1);
  assert.match(key, /^project:/);
  assert.equal(blob.docsMaxFiles, 10000);
  assert.deepEqual([...blob.docsExclude], [], 'an empty list of its own is a value: it lifts the global one');
  assert.ok(!('docsMaxTotalMB' in blob) && !('docsMaxSections' in blob));
});

test('#1005: the global page has the same fields, and a refused folder stops the save', async (t) => {
  const saved = [];
  let answer = { ok: false, text: 'no' };
  const page = await openProject(t, async () => null, {
    getSetting: async () => ({}),
    checkDocsExclude: async () => answer,
    tagDefsList: async () => ({ ok: true, tags: [] }),
    setSetting: async (key, value) => { saved.push([key, value]); return { ok: true }; },
    mergeSetting: async (key, value) => { saved.push([key, value]); return { ok: true }; },
  });
  await page.window.openSettingsViewer('global');
  await tick();
  const doc = page.window.document;
  const field = (key) => doc.querySelector(`[data-cat="app-tools"] #${DOCS_FIELDS[key]}`);
  assert.deepEqual(Object.keys(DOCS_FIELDS).map((k) => [field(k).value, field(k).disabled]), [['5000', false], ['32', false], ['40000', false], ['', false]]);
  field('docsExclude').value = '../x';
  field('docsMaxTotalMB').value = '';
  doc.querySelector('#sv-apply-btn').click();
  await tick();
  assert.equal(saved.length, 0);
  assert.ok(doc.querySelector('.settings-cat[data-cat="app-tools"]').classList.contains('active'));
  field('docsExclude').value = 'manual';
  answer = { ok: true, folders: ['manual'] };
  doc.querySelector('#sv-apply-btn').click();
  await tick();
  const blob = saved.find(([key]) => key === 'global')[1];
  assert.deepEqual([blob.docsMaxFiles, blob.docsMaxTotalMB, blob.docsMaxSections, [...blob.docsExclude]], [5000, 32, 40000, ['manual']]);
});
