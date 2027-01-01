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
  // A killed child can hold its working folder for a moment (EPERM on Windows).
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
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
  const dir = folder(t, { 'a.md': '# yak, and a heading longer than the other file\n' });
  const outside = folder(t, { 'o.md': '# okapi secret\n' });
  const file = path.join(fs.realpathSync.native(dir), 'a.md');
  const openSync = fs.openSync;
  let swapped = false;
  t.mock.method(fs, 'openSync', (p, ...rest) => {
    if (p === file && !swapped) {
      swapped = true;
      fs.rmSync(file);
      fs.linkSync(path.join(outside, 'o.md'), file);
    }
    return openSync.call(fs, p, ...rest);
  });
  const res = await search(index(t, dir), 'okapi');
  assert.equal(swapped, true);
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
  assert.match(reader.MSG['left-out-overFiles'], /more documentation files than the limit/);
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

// --- G1: repositories inside a repository ---

const commit = (dir) => execFileSync(git.bin, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'x'], { cwd: dir, stdio: 'ignore' });
const add = (dir, rel) => execFileSync(git.bin, ['-c', 'advice.addEmbeddedRepo=false', 'add', rel], { cwd: dir, stdio: 'ignore' });
function repo(dir, files) {
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  gitInit(dir);
  add(dir, '.');
  commit(dir);
}
/** A superproject whose documents are all in other repositories: a gitlink (with one inside it), an untracked one, an ignored one. */
function superproject(t) {
  const dir = folder(t);
  gitInit(dir);
  write(dir, '.gitignore', 'trees/\n');
  repo(path.join(dir, 'sub', 'deep'), { 'd.md': '# yak\n' });
  repo(path.join(dir, 'sub'), { '.gitignore': 'secret.md\n', 's.md': '# yak\n', 'secret.md': '# yak\n' });
  add(dir, 'sub');
  repo(path.join(dir, 'loose'), { 'l.md': '# yak\n' });
  repo(path.join(dir, 'trees', 'one'), { 'w.md': '# yak\n' });
  return dir;
}

test('G1: documents of a submodule and of an untracked inner repository are searched, an ignored one stays out', async (t) => {
  const res = await search(index(t, superproject(t)), 'yak');
  assert.deepEqual(res.hits.map((h) => h.file).sort(), ['loose/l.md', 'sub/deep/d.md', 'sub/s.md']);
  assert.equal(res.notes.reposLeftOut, 0);
});

test('G1: an inner repository past the bound or behind a link is counted; an empty submodule folder is not', async (t) => {
  const dir = superproject(t);
  let res = await search(index(t, dir, { maxNestedRepos: 1 }), 'yak');
  assert.equal(res.notes.reposLeftOut, 1);
  fs.rmSync(path.join(dir, 'sub'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'sub'));
  res = await search(index(t, dir), 'yak');
  assert.deepEqual([res.hits.map((h) => h.file), res.notes.reposLeftOut], [['loose/l.md'], 0]);
  fs.rmdirSync(path.join(dir, 'sub'));
  fs.symlinkSync(path.join(dir, 'trees'), path.join(dir, 'sub'), 'junction');
  res = await search(index(t, dir), 'yak');
  assert.ok(!res.hits.some((h) => h.file.startsWith('sub/')));
  assert.equal(res.notes.reposLeftOut, 1);
});

test('G1: the status line does not say "no Markdown files" when something was left out', () => {
  const { docsStatusText: text } = require('../src/renderer/lib/docs-status-text');
  assert.equal(text({ ok: true, files: 0, notes: {} }), 'This project has no documentation files.');
  for (const notes of [{ reposLeftOut: 1 }, { unreadable: 1 }, { listCut: true }]) {
    assert.match(text({ ok: true, files: 0, notes }), /^No documentation file can be searched\. /);
  }
});

// --- G2: many repositories ---

function manyRepos(t, n) {
  const dir = folder(t);
  for (let i = 0; i < n; i++) {
    write(dir, `r${i}/a.md`, '# yak\n');
    gitInit(path.join(dir, `r${i}`));
  }
  return dir;
}

test('G2: nested lists run a few at a time, and what does not fit the time is counted', async (t) => {
  const dir = manyRepos(t, 6);
  // Each list says it runs and ends only once all six do, so one after the other none of them would get there. A duration would say how
  // fast the machine is (#981). After some 8 s a list gives up, fails, and is counted as left out.
  const seen = folder(t).replace(/\\/g, '/');
  const all = `set -- '${seen}'/*; [ $# -ge 6 ]`;
  const lists = t.mock.method(git, 'listFilesArgs', () => ['-c',
    `alias.x=!: > '${seen}'/$$; i=0; until ${all}; do i=$((i+1)); [ $i -lt 80 ] || exit 1; sleep 0.1; done`, 'x']);
  const res = await search(index(t, dir, { nestedParallel: 6, nestedBudgetMs: 20000 }), 'yak');
  assert.equal(res.notes.reposLeftOut, 0, 'all six ran at the same time');
  lists.mock.mockImplementation(() => ['-c', 'alias.x=!sleep 1', 'x']); // no list can be done within the 1 ms
  const late = await search(index(t, dir, { nestedParallel: 1, nestedBudgetMs: 1 }), 'yak');
  assert.equal(late.notes.reposLeftOut, 6);
  assert.ok(LIMITS.nestedParallel > 1 && LIMITS.nestedBudgetMs > 0);
});

test('G2: requests that wait together share one update', async (t) => {
  const dir = folder(t, { 'a.md': '# yak\n' });
  gitInit(dir);
  const it = index(t, dir);
  const listing = t.mock.method(git, 'listFilesArgs');
  const all = await Promise.all(Array.from({ length: 6 }, () => search(it, 'yak')));
  assert.ok(all.every((r) => r.hits.length === 1));
  assert.ok(listing.mock.callCount() <= 2, `${listing.mock.callCount()} lists`);
  write(dir, 'b.md', '# yak\n');
  assert.equal((await search(it, 'yak')).hits.length, 2);
});

test('G2: a waiting call gets its time from the last answer of the worker', async (t) => {
  // Six answers take 3 s, more than the limit of one call. The space between two answers and that limit is for a slow machine (#981).
  setup(t, { timeoutMs: 2000 }, "const { parentPort } = require('worker_threads'); let q = Promise.resolve(); parentPort.on('message', (m) => { if (m.end) return parentPort.close(); q = q.then(() => new Promise((r) => setTimeout(r, 500))).then(() => parentPort.postMessage({ id: m.id, result: { ok: true, hits: [] } })); })");
  const docs = reader.createDocsReader({ projectPath: folder(t) });
  const all = await Promise.all(Array.from({ length: 6 }, () => docs.search({ query: 'x' })));
  assert.deepEqual(all.map((r) => r.ok), [true, true, true, true, true, true]);
});

// --- G3: a nested repository's config that names a network path ---

test('G3: a nested repository whose config names a network path is not opened', async (t) => {
  const bad = [
    '[core]\n\texcludesFile = //host.invalid/share/x\n',
    '[core]\n\tworktree = "\\\\\\\\host.invalid\\\\share"\n',
    '[include]\n\tpath = \\\\\\\\host.invalid\\\\share\\\\c\n',
    '[core] excludesfile = \\\n//host.invalid/share/x\n',
    '[include]\n\tpath = other\n',
  ];
  const dir = manyRepos(t, bad.length + 1);
  bad.forEach((text, i) => fs.appendFileSync(path.join(dir, `r${i}`, '.git', 'config'), text));
  write(dir, 'gitdir/a.md', '# yak\n');
  write(dir, 'gitdir/.git', 'gitdir: //host.invalid/share/x\n');
  const listing = t.mock.method(git, 'listFilesArgs');
  const res = await search(index(t, dir), 'yak');
  assert.deepEqual(res.hits.map((h) => h.file), [`r${bad.length}/a.md`]);
  assert.equal(res.notes.reposLeftOut, bad.length + 1);
  assert.equal(listing.mock.callCount(), 1);
});

// --- G4: the project folder is looked at on every call ---

test('G4: a project folder that now leads elsewhere gets another worker', async (t) => {
  const one = folder(t, { 'one.md': '# yak\n' });
  const two = folder(t, { 'two.md': '# yak\n' });
  const link = path.join(folder(t), 'link');
  fs.symlinkSync(one, link, 'junction');
  const workers = setup(t);
  const docs = reader.createDocsReader({ projectPath: link });
  assert.deepEqual((await docs.search({ query: 'yak' })).hits.map((h) => h.file), ['one.md']);
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(two, link, 'junction');
  assert.deepEqual((await docs.search({ query: 'yak' })).hits.map((h) => h.file), ['two.md']);
  assert.equal(workers.length, 2);
  await workers[0].ended;
});

// --- G5: the whole argument list ---

test('G5: the file list is asked with these arguments and no others', () => {
  assert.deepEqual(git.listFilesArgs(),
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '-t', '-z', '--stage', '--cached', '--others', '--exclude-standard']);
});

// --- H1, H2: what a nested repository's config may hold ---

function withConfig(t, text) {
  const dir = manyRepos(t, 1);
  fs.appendFileSync(path.join(dir, 'r0', '.git', 'config'), text);
  return git.configNamesNetwork(path.join(dir, 'r0'));
}

test('H1: %(prefix) and an include behind another header are not let through', (t) => {
  assert.equal(withConfig(t, '[core]\n\texcludesFile = %(prefix)///host.invalid/share/x\n'), true);
  assert.equal(withConfig(t, '[core] [include] path = extra\n'), true);
  assert.equal(withConfig(t, '[core] [includeIf "gitdir:x"] path = extra\n'), true);
});

test('#1006: a crafted header is read at once, and an escaped quote stays inside its header', (t) => {
  const from = Date.now();
  assert.equal(withConfig(t, '["' + '\\!'.repeat(20000) + '\n'), false);
  assert.equal(withConfig(t, '[a "x\\"] y"] excludesFile = //host.invalid/share/x\n'), true);
  for (const c of ['\u2028', '\u2029', '\r', '!', '"']) {
    assert.equal(withConfig(t, `[a "=\\${c}"] [core] excludesFile = //host.invalid/share/x\n`), true, JSON.stringify(c));
  }
  assert.ok(Date.now() - from < 2000);
});

test('H2: a remote on a file server does not leave the repository out', (t) => {
  assert.equal(withConfig(t, '[remote "origin"]\n\turl = //nas.invalid/git/x.git\n\tpushURL = //nas.invalid/git/x.git\n'), false);
  assert.equal(withConfig(t, '[url "//nas.invalid/git/"]\n\tinsteadOf = //old.invalid/git/\n\tpushInsteadOf = //old.invalid/git/\n'), false);
  assert.equal(withConfig(t, '[remote "origin"] url = //nas.invalid/git/x.git\n'), false);
});

// --- H3: a file named like a line of the tracked list ---

test('H3: an untracked name is taken as it is, and a stage line needs a full hash', () => {
  const line = (n) => `100644 ${'a'.repeat(n)} 0\tlocal.md`;
  assert.deepEqual(git.parseListEntry(`? ${line(40)}`), { file: line(40) });
  assert.deepEqual(git.parseListEntry(`H ${line(40)}`), { file: 'local.md' });
  assert.deepEqual(git.parseListEntry(`S ${line(64)}`), { file: 'local.md' });
  assert.equal(git.parseListEntry('H 100644 aa 0\tlocal.md'), null);
  assert.equal(git.parseListEntry(line(40)), null);
  assert.deepEqual(git.parseListEntry(`H 160000 ${'a'.repeat(40)} 0\tsub`), { repo: 'sub' });
  assert.deepEqual(git.parseListEntry('? inner/'), { repo: 'inner' });
});

// --- the longest a call waits ---

test('a call that gets no answer ends although the worker keeps answering others', async (t) => {
  // Every answer to the others has to come within the limit, or the worker counts as hung: 300 ms were too few on a busy machine (#981).
  // The call ends after three times the limit; without that bound it would still wait when the loop gives up.
  const workers = setup(t, { timeoutMs: 1500 }, "const { parentPort } = require('worker_threads'); parentPort.on('message', (m) => { if (m.end) return parentPort.close(); if (m.args.query !== 'stuck') parentPort.postMessage({ id: m.id, result: { ok: true, hits: [] } }); })");
  const docs = reader.createDocsReader({ projectPath: folder(t) });
  let stuck = null;
  const from = Date.now();
  docs.search({ query: 'stuck' }).then((r) => { stuck = r; });
  while (!stuck && Date.now() - from < 20000) {
    assert.equal((await docs.search({ query: 'x' })).ok, true);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(stuck, { ok: false, text: reader.MSG.timeout });
  assert.equal(workers.length, 1);
});
