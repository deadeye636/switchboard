'use strict';
// #1005: the limits of the documentation tools and the folders they leave out, both set globally and per project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const git = require('../src/vcs/git');
const reader = require('../src/app/docs-reader');
const settings = require('../src/app/settings');
const { excludedFolders } = require('../src/app/docs-folders');
const { DOCS_LIMITS, docsLimitValue, docsIndexLimits } = require('../src/shared/docs-limits');
const { run } = require('../src/servers/docs-tools');
const { docsStatusText, docsStatusWarns } = require('../src/renderer/lib/docs-status-text');
const { createIndex, LIMITS } = require('../src/workers/docs-worker');

const WORKER = path.join(__dirname, '..', 'src', 'workers', 'docs-worker.js');
const MB = 1024 * 1024;

function folder(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const gitInit = (dir) => execFileSync(git.bin, ['init', '-q'], { cwd: dir, stdio: 'ignore' });
function index(t, dir, limits) {
  const it = createIndex(dir, limits);
  t.after(() => it.close());
  return it;
}
const YAK = '# yak\n';
const search = (it, more, folders) => it.handle('search', { query: 'yak' }, folders, more);
const files = (res) => res.hits.map((h) => h.file).sort();

// The settings module over a store in memory; `blobs` is keyed like the database.
function store(blobs) {
  settings.init({
    db: { getSetting: (key) => blobs[key], setSetting: (key, value) => { blobs[key] = value; }, listSettings: () => [] },
    log: { info() {}, warn() {}, debug() {} },
    startBackendWatchers() {}, notifyRendererProjectsChanged() {}, indexWorker: { postReconcile() {} },
  });
  const handlers = {};
  settings.registerIpc({ handle: (channel, fn) => { handlers[channel] = fn; } });
  return (key, value) => handlers['set-setting']({}, key, value);
}

// --- L1, L2: the limits ---

test('L1: the defaults, in the worker as in the settings', () => {
  assert.deepEqual([LIMITS.maxFiles, LIMITS.maxTotalBytes, LIMITS.maxSections], [5000, 32 * MB, 40000]);
  assert.deepEqual(docsIndexLimits(), { maxFiles: 5000, maxTotalBytes: 32 * MB, maxSections: 40000 });
  for (const { key, fallback } of DOCS_LIMITS) assert.equal(settings.SETTING_DEFAULTS[key], fallback, key);
});

test('L2: a value is a whole number inside its range, anything else the default', () => {
  for (const { key, fallback, min, max } of DOCS_LIMITS) {
    for (const [given, want] of [[max * 10, max], [-1, min], [0, min], [min + 0.4, min], [String(min + 1), min + 1], ['', fallback], ['x', fallback], [NaN, fallback], [null, fallback], [undefined, fallback], [[7], fallback], [Infinity, fallback]]) {
      assert.equal(docsLimitValue(key, given), want, `${key} ${String(given)}`);
    }
  }
});

test('L2: the project wins over the global value, and both are cut to the range when saved', () => {
  const project = path.resolve(os.tmpdir(), 'docs-limits-example');
  const blobs = {};
  const save = store(blobs);
  const key = `project:${project}`;
  assert.deepEqual(settings.docsSettings(project), { docsFolders: undefined, docsExclude: [], docsMaxFiles: 5000, docsMaxTotalMB: 32, docsMaxSections: 40000 });
  save('global', { docsMaxFiles: 999999, docsMaxTotalMB: 8, docsExclude: ['manual/', '..', 'archive'] });
  assert.deepEqual([blobs.global.docsMaxFiles, blobs.global.docsExclude], [10000, ['manual', 'archive']]);
  assert.ok(!('docsMaxSections' in blobs.global), 'a limit nobody set is not written');
  save(key, { docsMaxTotalMB: 0, docsExclude: [], docsFolders: ['own'] });
  assert.deepEqual(settings.docsSettings(project), { docsFolders: ['own'], docsExclude: [], docsMaxFiles: 10000, docsMaxTotalMB: 1, docsMaxSections: 40000 });
  const tree = path.join(project, '.claude', 'worktrees', 'w1');
  assert.deepEqual(settings.docsSettings(tree), settings.docsSettings(project));
});

test('L2: a changed limit takes effect at the next call, both ways, and is cut again by the worker', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 102 }, (_, i) => [`f${String(i).padStart(3, '0')}.md`, YAK]));
  const dir = folder(t, many);
  let stored = { docsMaxFiles: 1 };
  reader.init({ docsSettings: () => stored, createWorker: (workerData, resourceLimits) => new Worker(WORKER, { workerData, resourceLimits }) });
  t.after(() => reader.stop());
  const docs = reader.createDocsReader({ projectPath: dir });
  const count = async () => { const r = await docs.status(); return [r.files, r.notes.overFiles]; };
  assert.deepEqual(await count(), [100, 2], 'the lowest value is 100');
  stored = { docsMaxFiles: 101 };
  assert.deepEqual(await count(), [101, 1]);
  stored = {};
  assert.deepEqual(await count(), [102, 0]);
  stored = { docsMaxFiles: 100 };
  assert.deepEqual(await count(), [100, 2]);
});

test('L2: the sections limit applies to files that did not change', async (t) => {
  const dir = folder(t, { 'a.md': '# a\n'.repeat(900), 'b.md': '# b\n'.repeat(900) });
  const it = index(t, dir);
  assert.equal((await it.handle('status', {}, [], { limits: { docsMaxSections: 1000 } })).notes.sectionsCut, true);
  assert.equal((await it.handle('status', {}, [], { limits: { docsMaxSections: 2000 } })).notes.sectionsCut, false);
  assert.equal((await it.handle('status', {}, [], { limits: { docsMaxSections: 1000 } })).notes.sectionsCut, true);
});

// --- L4: the excluded folders ---

test('L4: an excluded folder is left out with git and without, and no longer counts against a limit', async (t) => {
  for (const versioned of [true, false]) {
    const dir = folder(t, { 'a-manual/x.md': YAK, 'a-manual/deep/y.md': YAK, 'a-manual2/z.md': YAK, 'docs/own.md': YAK });
    if (versioned) gitInit(dir);
    const it = index(t, dir, { maxFiles: 2 });
    assert.deepEqual(files(await search(it, {})), ['a-manual/deep/y.md', 'a-manual/x.md']);
    const res = await search(it, { exclude: ['a-manual'] });
    assert.deepEqual(files(res), ['a-manual2/z.md', 'docs/own.md']);
    assert.deepEqual([res.notes.excluded, res.notes.overFiles], [1, 0]);
    assert.equal((await search(it, { exclude: ['gone'] })).notes.excluded, undefined);
  }
});

test('L4: an excluded folder is not walked, so it costs nothing of the walk\'s bound', async (t) => {
  const big = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`a/f${i}.md`, YAK]));
  const it = index(t, folder(t, { ...big, 'z.md': YAK }), { maxWalkEntries: 10 });
  assert.equal((await search(it, {})).notes.listCut, true);
  const res = await search(it, { exclude: ['a'] });
  assert.deepEqual([files(res), res.notes.listCut], [['z.md'], false]);
});

test('L4: a nested repository, a folder in one, and a folder inside an extra one', async (t) => {
  const dir = folder(t, { '.gitignore': 'extra/\n', 'own.md': YAK, 'repo/r.md': YAK, 'repo/sub/s.md': YAK, 'extra/e.md': YAK, 'extra/old/o.md': YAK });
  gitInit(dir);
  gitInit(path.join(dir, 'repo'));
  const it = index(t, dir);
  assert.equal((await search(it, {}, ['extra'])).hits.length, 5);
  const sub = await search(it, { exclude: ['repo/sub', 'extra/old'] }, ['extra']);
  assert.deepEqual([files(sub), sub.notes.excluded], [['extra/e.md', 'own.md', 'repo/r.md'], 2]);
  const all = await search(it, { exclude: ['repo', 'extra'] }, ['extra']);
  assert.deepEqual([files(all), all.notes.excluded, all.notes.reposLeftOut], [['own.md'], 2, 0]);
});

test('L4: a name inside another counts once, and case is the disk\'s', () => {
  const e = excludedFolders(['a', 'a/b', 'c']);
  assert.deepEqual([e.has('a/b/x.md'), e.has('ab/x.md'), e.has('a'), e.hits()], [true, false, true, 1]);
  assert.equal(excludedFolders(['Docs']).has('docs/x.md'), process.platform !== 'linux');
});

// --- L5, L6 ---

test('L5: a name that cannot be a folder of a project is refused with a sentence, and ignored when read', async (t) => {
  assert.deepEqual(reader.checkExclude(['vendor/manual/', '.\\b', 'vendor/manual']), { ok: true, folders: ['vendor/manual', 'b'] });
  assert.deepEqual(reader.checkExclude([]), { ok: true, folders: [] });
  for (const bad of ['..', '.', '/x', '\\\\host\\share', 'C:\\x', '.git', 5]) {
    const res = reader.checkExclude(['ok', bad]);
    assert.equal(res.ok, false, String(bad));
    assert.match(res.text, /[Ee]xcluded/, String(bad));
  }
  assert.match(reader.checkExclude(Array.from({ length: 21 }, (_, i) => `f${i}`)).text, /At most 20/);
  assert.equal(reader.checkExclude('a').ok, false);
  const res = await search(index(t, folder(t, { 'a.md': YAK })), { exclude: ['.', '..', '', null] });
  assert.deepEqual([files(res), res.notes.excluded], [['a.md'], undefined]);
});

test('L6: the tools and the status line say what is excluded, without a warning', async (t) => {
  const dir = folder(t, { 'manual/x.md': YAK, 'own.md': YAK });
  reader.init({ docsSettings: () => ({ docsExclude: ['manual'] }), createWorker: (workerData, resourceLimits) => new Worker(WORKER, { workerData, resourceLimits }) });
  t.after(() => reader.stop());
  const docs = reader.createDocsReader({ projectPath: dir });
  const text = async (name, args) => (await run(name, args, { docs })).content[0].text;
  assert.match(await text('searchDocs', { query: 'yak' }), /^own\.md:1 yak\nNote: folders the settings exclude from these tools: 1\./);
  assert.match(await text('docOutline', { file: 'manual/x.md' }), /the settings exclude its folder/);
  assert.match(await text('readDocSection', { file: 'manual/x.md', line: 1 }), /the settings exclude its folder/);
  assert.match(await text('docOutline', { file: 'gone.md' }), /No such documentation file/);
  const status = await docs.status();
  assert.equal(docsStatusText(status), '1 documentation file can be searched. 1 folder is excluded.');
  assert.equal(docsStatusWarns(status), false);
  assert.equal(docsStatusText({ ok: true, files: 0, notes: { excluded: 2 } }), 'No documentation file can be searched. 2 folders are excluded.');
});

// --- L3: what the review found ---

test('L3: a worker that says it is alive is waited for, one that does not is dropped', async (t) => {
  const script = (alive) => `const { parentPort } = require('worker_threads'); parentPort.on('message', (m) => { if (m.end) return parentPort.close();
    const tick = ${alive} ? setInterval(() => parentPort.postMessage({ alive: true }), 100) : null;
    setTimeout(() => { clearInterval(tick); parentPort.postMessage({ id: m.id, result: { ok: true, files: 1, notes: {} } }); }, 1200); });`;
  const dir = folder(t);
  t.after(() => reader.stop());
  for (const alive of [true, false]) {
    reader.init({ timeoutMs: 600, createWorker: () => new Worker(script(alive), { eval: true }) });
    const res = await reader.createDocsReader({ projectPath: dir }).status();
    assert.equal(res.ok, alive);
    if (!alive) assert.equal(res.text, reader.MSG.timeout);
  }
});

test('L3: a long update says it is alive, and texts past Latin-1 are found, read and outlined as they are', async (t) => {
  const dir = folder(t, { 'a.md': '\uFEFF# Größe → 漢字\r\n\r\nyak – eins\r\n\r\n## Zwei\r\n\r\nemu 😀\r\n', 'b.md': YAK });
  let told = 0;
  const now = Date.now;
  let clock = 0;
  t.mock.method(Date, 'now', () => now() + (clock += 2000));
  const it = createIndex(dir, null, () => { told++; });
  t.after(() => it.close());
  const res = await search(it, {});
  assert.ok(told >= 1);
  assert.equal(res.hits.find((h) => h.file === 'a.md').title, 'Größe → 漢字');
  const section = await it.handle('section', { file: 'a.md', line: 6 });
  assert.deepEqual([section.line, section.text], [5, '## Zwei\n\nemu 😀']);
  assert.deepEqual((await it.handle('outline', { file: 'a.md' })).headings.map((h) => h.title), ['Größe → 漢字', 'Zwei']);
});
