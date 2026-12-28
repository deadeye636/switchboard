'use strict';
// #973: the defects the review of the documentation tools found, one test each, and the gaps its mutations showed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const git = require('../src/vcs/git');
const reader = require('../src/app/docs-reader');
const lifecycle = require('../src/app/lifecycle');
const { run } = require('../src/servers/docs-tools');
const { parseSections, matchQuery, createIndex, LIMITS } = require('../src/workers/docs-worker');
const { stripComments } = require('./helpers/strip-comments');

const WORKER = path.join(__dirname, '..', 'src', 'workers', 'docs-worker.js');

function folder(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-findings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  return dir;
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
const gitInit = (dir) => execFileSync(git.bin, ['init', '-q'], { cwd: dir, stdio: 'ignore' });
function index(t, dir, limits) {
  const it = createIndex(dir, limits);
  t.after(() => it.close());
  return it;
}
const search = (it, query) => it.handle('search', { query });
const where = async (it, query) => (await search(it, query)).hits.map((h) => h.file).sort();

function setup(t, over = {}, script = null) {
  const workers = [];
  reader.init({
    ...over,
    createWorker: (workerData, resourceLimits) => {
      const w = script ? new Worker(typeof script === 'function' ? script(workerData) : script, { eval: true, workerData, resourceLimits })
        : new Worker(WORKER, { workerData, resourceLimits });
      w.ended = new Promise((resolve) => w.once('exit', resolve));
      workers.push(w);
      return w;
    },
  });
  t.after(() => reader.stop());
  return workers;
}

// --- F1: repositories inside a folder that is none ---

function repoInFolder(t) {
  const dir = folder(t, { 'top.md': '# yak\n', 'app/.gitignore': 'secret.md\n', 'app/secret.md': '# yak\n', 'app/open.md': '# yak\n', 'bare/x.md': '# yak\n' });
  gitInit(path.join(dir, 'app'));
  return dir;
}

test('F1: a repository inside a plain folder is read through its own list', async (t) => {
  assert.deepEqual(await where(index(t, repoInFolder(t)), 'yak'), ['app/open.md', 'bare/x.md', 'top.md']);
});

test('F1: a repository past the bound, or one that cannot answer, is left out and counted', async (t) => {
  const dir = repoInFolder(t);
  let res = await search(index(t, dir, { maxNestedRepos: 0 }), 'yak');
  assert.deepEqual(res.hits.map((h) => h.file).sort(), ['bare/x.md', 'top.md']);
  assert.equal(res.notes.reposLeftOut, 1);
  write(dir, 'broken/.git', 'gitdir: nowhere\n');
  write(dir, 'broken/b.md', '# yak\n');
  res = await search(index(t, dir), 'yak');
  assert.ok(!res.hits.some((h) => h.file.startsWith('broken/')));
  assert.equal(res.notes.reposLeftOut, 1);
});

// --- F2: a root that is a link into a repository ---

test('F2: a root that is a link to a folder of a repository obeys what the repository ignores', async (t) => {
  const repo = folder(t, { '.gitignore': 'secret.md\n', 'sub/secret.md': '# yak\n', 'sub/open.md': '# yak\n' });
  gitInit(repo);
  const link = path.join(folder(t), 'link');
  fs.symlinkSync(path.join(repo, 'sub'), link, 'junction');
  assert.deepEqual(await where(index(t, link), 'yak'), ['open.md']);
  const workers = setup(t);
  const res = await reader.createDocsReader({ projectPath: link }).search({ query: 'yak' });
  assert.deepEqual(res.hits.map((h) => h.file), ['open.md']);
  assert.equal(workers.length, 1);
});

test('F2: a link that leads to a share nobody added is refused before any worker', async (t) => {
  const target = folder(t, { 'a.md': '# yak\n' });
  const link = path.join(folder(t), 'link');
  fs.symlinkSync(target, link, 'junction');
  // Stands for a share: the question main answers says no for the target, yes for nothing else.
  const workers = setup(t, { isForeignNetworkPath: (p) => path.resolve(p) === path.resolve(target), projectAllowed: () => assert.fail('asked') });
  assert.equal((await reader.createDocsReader({ projectPath: link }).search({ query: 'yak' })).text, reader.MSG.network);
  assert.equal((await reader.createDocsReader({ projectPath: path.join(link, 'deeper') }).search({ query: 'yak' })).text, reader.MSG.network);
  assert.equal((await reader.projectStatus(link)).text, reader.MSG.network);
  assert.equal(workers.length, 0);
});

// --- F3: a .git that cannot be looked at ---

test('F3: a .git that is there but cannot be read is a failure, not a walk', async (t) => {
  const dir = folder(t, { '.gitignore': 'secret.md\n', 'secret.md': '# yak\n', 'sub/a.md': '# yak\n' });
  fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, '.git'), 'junction');
  await assert.rejects(async () => search(index(t, dir), 'yak'));
  await assert.rejects(async () => search(index(t, path.join(dir, 'sub')), 'yak'));
});

// --- F4: one crafted file ---

test('F4: long lines of one character are read in linear time', async (t) => {
  const n = 200000;
  const lines = [`#${' '.repeat(n)}\u2028x`, `# ${'#'.repeat(n)}x`, `# a${' #'.repeat(n / 2)}x`, `${' '.repeat(n)}\u2028`, `\`\`\`${'`'.repeat(n)}x\``, `b${' \t'.repeat(n / 2)}c`];
  const from = Date.now();
  for (const l of lines) parseSections(`${l}\n`, 'x.md');
  const it = index(t, folder(t, { 'a.md': `# yak\n${' '.repeat(n)}x\n` }));
  assert.equal((await it.handle('section', { file: 'a.md', line: 1 })).ok, true);
  assert.ok(Date.now() - from < 3000, `${Date.now() - from} ms`);
  assert.equal(parseSections('# Two ##\n', 'x.md').sections[0].title, 'Two');
  assert.equal(parseSections('# C#\n', 'x.md').sections[0].title, 'C#');
  assert.equal(parseSections('# ##\n', 'x.md').sections[0].title, '');
});

test('F4: sections are bounded per file and in total, and the text stays readable', async (t) => {
  const dir = folder(t, { 'a.md': '# one\n# two\n# three yak\n', 'b.md': '# four yak\n' });
  let it = index(t, dir, { maxFileSections: 2 });
  let res = await search(it, 'yak');
  assert.equal(res.notes.sectionsCut, true);
  assert.deepEqual(res.hits.map((h) => `${h.file}:${h.line}`).sort(), ['a.md:2', 'b.md:1']);
  assert.equal((await it.handle('outline', { file: 'a.md' })).cut, true);
  it = index(t, dir, { maxSections: 3 });
  assert.equal((await search(it, 'yak')).notes.sectionsCut, true);
  assert.equal((await it.handle('section', { file: 'b.md', line: 1 })).title, 'four yak');
  // Room that is freed is used again.
  write(dir, 'a.md', '# one\n');
  res = await search(it, 'yak');
  assert.deepEqual([res.hits.length, res.notes.sectionsCut], [1, false]);
});

test('F4: sixteen files full of short headings do not end the worker', async (t) => {
  const files = {};
  const body = '# a\n'.repeat(Math.floor(LIMITS.maxFileBytes / 4));
  for (let i = 0; i < 16; i++) files[`f${i}.md`] = body;
  setup(t, { timeoutMs: 120000 });
  const res = await reader.createDocsReader({ projectPath: folder(t, files) }).status();
  assert.deepEqual([res.ok, res.files, res.notes && res.notes.sectionsCut], [true, 16, true]);
});

// --- F5: check, then read ---

test('F5: a file swapped between the check and the read is not read', async (t) => {
  const dir = folder(t, { 'a.md': '# yak\n' });
  const outside = folder(t, { 'o.md': '# okapi secret\n' });
  const file = path.join(fs.realpathSync.native(dir), 'a.md');
  const real = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    const st = real.call(fs, p, ...rest);
    if (p === file) { fs.rmSync(file); fs.linkSync(path.join(outside, 'o.md'), file); }
    return st;
  });
  const res = await search(index(t, dir), 'okapi');
  assert.deepEqual(res.hits, []);
  assert.equal(res.notes.unreadable, 1);
});

// --- F6: what is left out is said ---

test('F6: an unreadable file and folder are counted and named as such', async (t) => {
  const dir = folder(t, { 'a.md': '# yak\n', 'b.md': '# yak\n', 'sub/c.md': '# yak\n' });
  const root = fs.realpathSync.native(dir);
  const openSync = fs.openSync;
  const readdirSync = fs.readdirSync;
  const denied = () => Object.assign(new Error('denied'), { code: 'EACCES' });
  t.mock.method(fs, 'openSync', (p, ...rest) => { if (p === path.join(root, 'b.md')) throw denied(); return openSync.call(fs, p, ...rest); });
  t.mock.method(fs, 'readdirSync', (p, ...rest) => { if (p === path.join(root, 'sub')) throw denied(); return readdirSync.call(fs, p, ...rest); });
  const it = index(t, dir);
  const res = await search(it, 'yak');
  assert.deepEqual(res.hits.map((h) => h.file), ['a.md']);
  assert.equal(res.notes.unreadable, 2);
  assert.deepEqual(await it.handle('outline', { file: 'b.md' }).then((r) => [r.ok, r.code]), [false, 'left-out-unreadable']);
});

test('F6: a cut query says so, and stop words do not use up the words', async (t) => {
  const words = Array.from({ length: 40 }, (_, i) => `w${i}`);
  assert.equal(matchQuery(words.join(' ')).cut, true);
  assert.equal(matchQuery('one two').cut, false);
  assert.deepEqual(matchQuery(`${'the '.repeat(600)}yak`), { match: '"yak"', cut: false });
  assert.equal(matchQuery(`yak ${'x'.repeat(2000)}`).cut, true);
  setup(t);
  const docs = reader.createDocsReader({ projectPath: folder(t, { 'a.md': '# w1\n' }) });
  const answer = await run('searchDocs', { query: words.join(' ') }, { docs });
  assert.match(answer.content[0].text, /only the first words of the query/);
});

// --- F7: a version control that hangs ---

test('F7: ending the worker ends the program it waits for', async (t) => {
  const dir = folder(t, { 'a.md': '# yak\n' });
  gitInit(dir);
  const pidFile = path.join(folder(t), 'pid');
  const hang = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`;
  const workers = setup(t, {}, () => `
    const git = require(${JSON.stringify(require.resolve('../src/vcs/git'))});
    Object.defineProperty(git, 'bin', { get: () => process.execPath });
    git.listFilesArgs = () => ['-e', ${JSON.stringify(hang)}];
    require(${JSON.stringify(WORKER)});`);
  const docs = reader.createDocsReader({ projectPath: dir });
  const open = docs.search({ query: 'yak' });
  while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) await new Promise((r) => setTimeout(r, 20));
  const from = Date.now();
  docs.release();
  await workers[0].ended;
  assert.ok(Date.now() - from < 4000, `${Date.now() - from} ms`);
  assert.equal((await open).text, reader.MSG.closed);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(), false);
});

// --- F8: wording ---

test('F8: an empty file says it is empty; a left-out file says why', async (t) => {
  setup(t);
  const dir = folder(t, { 'e.md': '\n', 'n.md': 'text\n' });
  const docs = reader.createDocsReader({ projectPath: dir });
  assert.equal((await run('docOutline', { file: 'e.md' }, { docs })).content[0].text, 'e.md is empty.');
  assert.match((await run('docOutline', { file: 'n.md' }, { docs })).content[0].text, /no headings/);
  const it = index(t, dir, { maxFiles: 1 });
  assert.equal((await it.handle('outline', { file: 'n.md' })).code, 'left-out-overFiles');
  assert.match(reader.MSG['left-out-overFiles'], /more Markdown files than the limit/);
  assert.match(reader.MSG['left-out-overTotal'], /total size/);
  assert.match(reader.MSG['left-out-tooLarge'], /size limit for one file/);
});

// --- F9: nothing on the disk, on the main thread ---

test('F9: the reader resolves no path synchronously', async (t) => {
  setup(t, {}, "const { parentPort } = require('worker_threads'); parentPort.on('message', (m) => m.end ? parentPort.close() : parentPort.postMessage({ id: m.id, result: { ok: true, hits: [] } }))");
  const dir = folder(t);
  const calls = [];
  for (const name of ['realpathSync', 'statSync', 'lstatSync', 'existsSync']) t.mock.method(fs, name, () => { calls.push(name); throw new Error('sync'); });
  const real = fs.realpathSync;
  t.mock.method(real, 'native', () => { calls.push('native'); throw new Error('sync'); });
  const res = await reader.createDocsReader({ projectPath: dir }).search({ query: 'x' });
  t.mock.restoreAll();
  assert.equal(res.ok, true);
  assert.deepEqual(calls, []);
});

// --- gaps the mutations showed ---

test('a same-size edit is seen', async (t) => {
  const dir = folder(t, { 'a.md': '# yak\n' });
  const it = index(t, dir);
  assert.deepEqual(await where(it, 'yak'), ['a.md']);
  write(dir, 'a.md', '# emu\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, 'a.md'), later, later);
  assert.deepEqual(await where(it, 'emu'), ['a.md']);
});

test('the walk stops at its depth limit and says so', async (t) => {
  const deep = (n) => `${Array.from({ length: n }, (_, i) => `d${i}`).join('/')}/x.md`;
  const res = await search(index(t, folder(t, { [deep(12)]: '# yak\n', [deep(13)]: '# emu\n' })), 'yak emu');
  assert.equal(res.hits.length, 1);
  assert.equal(res.notes.listCut, true);
});

test('a failed reply of the worker is a plain sentence, and the worker stays', async (t) => {
  const workers = setup(t, {}, "const { parentPort } = require('worker_threads'); let n = 0; parentPort.on('message', (m) => m.end ? parentPort.close() : parentPort.postMessage(n++ ? { id: m.id, result: { ok: true, hits: [] } } : { id: m.id, failed: true }))");
  const docs = reader.createDocsReader({ projectPath: folder(t) });
  assert.deepEqual(await docs.search({ query: 'x' }), { ok: false, text: reader.MSG.failed });
  assert.equal((await docs.search({ query: 'x' })).ok, true);
  assert.equal(workers.length, 1);
});

test('the teardown ends the documentation workers before the database closes, and main.js hands that step over', () => {
  const called = [];
  const handlers = {};
  const app = { on: (name, fn) => { handlers[name] = fn; }, quit() {} };
  const ctx = new Proxy({ app, log: { info() {}, warn() {}, error() {}, debug() {} } }, {
    get: (t, p) => (p in t ? t[p] : () => { called.push(p); }),
  });
  lifecycle.registerQuitHandlers(ctx);
  handlers['will-quit']();
  assert.ok(called.indexOf('stopDocsReader') >= 0 && called.indexOf('stopDocsReader') < called.indexOf('closeDb'), called.join(' '));
  const main = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'));
  assert.match(main, /stopDocsReader: \(\) => docsReader\.stop\(\)/);
});
