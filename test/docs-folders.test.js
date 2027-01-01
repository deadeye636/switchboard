'use strict';
// #974: reStructuredText, and the folders a project names for the documentation tools although git ignores them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const git = require('../src/vcs/git');
const reader = require('../src/app/docs-reader');
const transfer = require('../src/app/settings-transfer');
const { normalizeFolder, normalizeFolders } = require('../src/app/docs-folders');
const { settingsOwnerPath } = require('../src/shared/worktree-path');
const { run } = require('../src/servers/docs-tools');
const { parseSections, createIndex, LIMITS } = require('../src/workers/docs-worker');

const WORKER = path.join(__dirname, '..', 'src', 'workers', 'docs-worker.js');

function folder(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-folders-'));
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
const search = (it, folders, query = 'yak') => it.handle('search', { query }, folders);
const files = (res) => res.hits.map((h) => h.file).sort();
const heads = (text) => parseSections(text, 'x.rst').sections.filter((s) => s.level).map((s) => `${s.line}:${s.level}:${s.title}`);

// --- R1: the parser ---

test('R1: underlined and overlined headings, a level per style in order of appearance', () => {
  const text = ['=====', 'Title', '=====', '', 'intro', '', 'One', '===', '', 'body', '', 'Two', '---', 'Three', '~~~~~', '', 'End', '===', ''].join('\n');
  assert.deepEqual(heads(text), ['1:1:Title', '7:2:One', '12:3:Two', '14:4:Three', '17:2:End']);
  const s = parseSections(text, 'x.rst').sections;
  assert.deepEqual([s[1].line, s[1].end, text.slice(s[1].from, s[1].to)], [7, 11, 'One\n===\n\nbody\n']);
});

test('R1: CRLF, tabs, titles in non-ASCII and wide characters; an underline too short is none', () => {
  assert.deepEqual(heads('Über uns\r\n========\r\n'), ['1:1:Über uns']);
  assert.deepEqual(heads('漢字漢字\n========\n'), ['1:1:漢字漢字']);
  assert.deepEqual(heads('漢字\n===\n'), []);
  assert.deepEqual(heads('e\u0301t\u00e9\n===\n'), ['1:1:e\u0301t\u00e9']);
  assert.deepEqual(heads('a\tb\n=========\n'), ['1:1:a b']);
  assert.deepEqual(heads('a\tb\n===\n'), []);
  assert.deepEqual(heads('Title\n===\n'), []);
  assert.deepEqual(heads('=====\n  In\n=====\n'), ['1:1:In']);
});

test('R1: literal blocks, directives, comments, transitions and tables make no headings', () => {
  const none = [
    'Example::\n\n    Not\n    ===\n',
    'Example::\n\n> Not\n>>>>>\n',
    '.. code-block:: text\n\n   Not\n   ===\n',
    '.. a comment\n\n   Not\n   ---\n',
    'text\n\n----\n\nmore\n',
    '=====  =====\nA      B\n=====  =====\nrow\n-----  -----\nx      y\n=====  =====\n',
    '=====  =====\nA      B\n=====  =====\nx      y\n\nwide cell\n---------\nz      w\n=====  =====\n',
    '+------+\n| head |\n+======+\n| x    |\n+------+\n',
    'a paragraph\nsecond line\n-----------\n',
    '- item\n------\n',
    '  indented\n  --------\n',
  ];
  for (const text of none) assert.deepEqual(heads(text), [], JSON.stringify(text));
  assert.deepEqual(heads('.. _label:\nTitle\n=====\n'), ['2:1:Title']);
  assert.deepEqual(heads('=====  =====\nA      B\n=====  =====\nx      y\n=====  =====\n\nAfter\n=====\n'), ['7:1:After']);
});

test('R1: crafted files are read in linear time and the section bounds hold', () => {
  const n = 200000;
  const from = Date.now();
  for (const l of [`=${' '.repeat(n)}x`, `${'= '.repeat(n)}x`, `${'='.repeat(n)}x`, `a${' '.repeat(n)}\n${'='.repeat(5)}`, `${'\t'.repeat(n)}\n===`,
    `${'= =\n'.repeat(n / 4)}`, `${'x\n'.repeat(n / 4)}`, `a ::\n\n${'>\n'.repeat(n / 4)}`]) parseSections(`${l}\n`, 'x.rst');
  assert.ok(Date.now() - from < 3000, `${Date.now() - from} ms`);
  const many = parseSections('a\n=\n\n'.repeat(5000), 'x.rst');
  assert.deepEqual([many.sections.length, many.cut], [LIMITS.maxFileSections, true]);
});

// --- R2 ---

test('R2: an .rst file answers search, outline and section; the texts name both kinds', async (t) => {
  const dir = folder(t, { 'manual.rst': 'Animals\n=======\n\nYak\n---\n\nThe yak grunts.\n', 'a.md': '# Emu\n' });
  reader.init({ createWorker: (workerData, resourceLimits) => new Worker(WORKER, { workerData, resourceLimits }) });
  t.after(() => reader.stop());
  const docs = reader.createDocsReader({ projectPath: dir });
  const text = async (name, args) => (await run(name, args, { docs })).content[0].text;
  assert.match(await text('searchDocs', { query: 'grunts' }), /^manual\.rst:4 Yak/);
  assert.match(await text('docOutline', { file: 'manual.rst' }), /1 # Animals\n4 ## Yak/);
  assert.match(await text('readDocSection', { file: 'manual.rst', line: 7 }), /manual\.rst:4-7 Yak/);
  assert.match(require('../src/servers/docs-tools').DOCS_TOOLS[0].description, /reStructuredText/);
  assert.match(reader.MSG.badFile, /\.rst/);
});

// --- R3, R4 ---

function project(t) {
  const dir = folder(t, {
    '.gitignore': 'vendor-docs/\nprivate.md\nother/\n',
    'own.md': '# yak\n', 'private.md': '# yak\n', 'other/o.md': '# yak\n',
    'vendor-docs/a.rst': 'yak\n===\n', 'vendor-docs/deep/b.md': '# yak\n', 'vendor-docs/node_modules/n.md': '# yak\n',
    'vendor-docs/repo/.gitignore': 'r.md\n', 'vendor-docs/repo/r.md': '# yak\n',
  });
  gitInit(dir);
  gitInit(path.join(dir, 'vendor-docs', 'repo'));
  write(dir, 'vendor-docs/repo/.git/x.md', '# yak\n');
  return dir;
}

test('R3: a named folder git ignores is searched, a repository inside it too; everything else stays out', async (t) => {
  const it = index(t, project(t));
  assert.deepEqual(files(await search(it)), ['own.md']);
  const res = await search(it, ['vendor-docs']);
  assert.deepEqual(files(res), ['own.md', 'vendor-docs/a.rst', 'vendor-docs/deep/b.md', 'vendor-docs/repo/r.md']);
  assert.deepEqual(res.notes.folders, { read: 1, files: 3, missing: 0, refused: 0, cut: 0 });
  assert.equal((await it.handle('outline', { file: 'private.md' }, ['vendor-docs'])).code, 'not-found');
  assert.equal((await it.handle('outline', { file: 'vendor-docs/a.rst' }, [])).code, 'not-found');
});

test('R4: what a folder name may be, and what a read refuses of a stored one', async (t) => {
  for (const bad of ['', '.', './', '/abs', 'C:\\x', 'C:x', '//host/share', '\\\\host\\share', 'a/../b', '..', '.git', 'a/.GIT/b', '.git.', 'a ./b', 'a::$DATA', 5]) {
    assert.ok(normalizeFolder(bad).problem, String(bad));
  }
  assert.equal(normalizeFolder(' ./docs\\manual/ ').folder, 'docs/manual');
  assert.deepEqual(normalizeFolders(['a', 'a/', '..']), { folders: ['a'], refused: 1 });
  const dir = project(t);
  const outside = folder(t, { 'o.md': '# yak\n' });
  fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
  fs.symlinkSync(outside, path.join(dir, 'vendor-docs', 'inner-link'), 'junction');
  write(dir, 'afile', 'x');
  const res = await search(index(t, dir), ['link', '..', outside, '.git', '.', 'vendor-docs/inner-link', 'gone', 'afile']);
  assert.deepEqual(files(res), ['own.md']);
  assert.deepEqual(res.notes.folders, { read: 0, files: 0, missing: 2, refused: 6, cut: 0 });
});

test('R4: the save refuses with a sentence, and accepts a folder that is not there yet', async (t) => {
  const dir = project(t);
  fs.symlinkSync(folder(t), path.join(dir, 'link'), 'junction');
  reader.init({ projectAllowed: () => true });
  t.after(() => reader.stop());
  assert.deepEqual(await reader.checkFolders(dir, ['vendor-docs/', 'later']), { ok: true, folders: ['vendor-docs', 'later'] });
  for (const bad of ['..', '.', '/x', '\\\\host\\share', 'link', 'link/below', 'own.md', '.git']) {
    const res = await reader.checkFolders(dir, ['vendor-docs', bad]);
    assert.equal(res.ok, false, bad);
    assert.ok(res.text && !res.text.includes(dir), res.text);
  }
  assert.equal((await reader.checkFolders(dir, Array.from({ length: 21 }, (_, i) => `f${i}`))).ok, false);
  reader.init({ projectAllowed: () => false });
  assert.equal((await reader.checkFolders(dir, ['a'])).ok, false);
});

test('a worktree reads its own checkout with the project\'s folders, and a change takes effect at the next call', async (t) => {
  const main = folder(t, { 'vendor-docs/main.md': '# yak\n' });
  const tree = path.join(main, '.claude', 'worktrees', 'w1');
  write(main, '.claude/worktrees/w1/vendor-docs/tree.md', '# yak\n');
  const stored = { [main]: ['vendor-docs'] };
  reader.init({
    docsSettings: (p) => ({ docsFolders: stored[settingsOwnerPath(p)] }),
    createWorker: (workerData, resourceLimits) => new Worker(WORKER, { workerData, resourceLimits }),
  });
  t.after(() => reader.stop());
  const docs = reader.createDocsReader({ projectPath: tree });
  assert.deepEqual(files(await docs.search({ query: 'yak' })), ['vendor-docs/tree.md']);
  assert.equal((await docs.status()).notes.folders.files, 0);
  stored[main] = ['gone'];
  const res = await docs.status();
  assert.deepEqual(res.notes.folders, { read: 0, files: 0, missing: 1, refused: 0, cut: 0 });
});

// --- R5: bounds and order ---

test('R5: the project\'s own files come first, so a bound cuts the named folders and says so', async (t) => {
  const dir = folder(t, { '.gitignore': 'a-docs/\n', 'z.md': '# yak\n', 'a-docs/a.md': '# yak\n', 'a-docs/b.md': '# yak\n' });
  gitInit(dir);
  for (const limits of [{ maxFiles: 2 }, { maxTotalBytes: 12 }, { maxSections: 2 }]) {
    const res = await search(index(t, dir, limits), ['a-docs']);
    assert.ok(files(res).includes('z.md'), JSON.stringify(limits));
    assert.ok(!files(res).includes('a-docs/b.md'), JSON.stringify(limits));
    assert.equal(res.notes.folders.cut, 1, JSON.stringify(limits));
  }
});

test('R5: a settings export or import carries no documentation folders', () => {
  assert.ok(transfer.IMPORT_DROPPED_KEYS.includes('docsFolders'));
  assert.deepEqual(transfer.mergeImport({}, { docsFolders: ['x'], sidebarWidth: 1 }), { sidebarWidth: 1 });
});

// --- what the review found ---

test('J1: a substitution title, an overlined title after `::`, and a short underline from four characters on', () => {
  assert.deepEqual(heads('|project| Guide\n===============\n'), ['1:1:|project| Guide']);
  for (const before of ['.. contents::\n', '   int std::\n', 'Example::\n']) {
    assert.deepEqual(heads(`${before}\n=====\nTitle\n=====\n`), [`${before.split('\n').length + 1}:1:Title`], before);
  }
  assert.deepEqual(heads('A long title\n====\n'), ['1:1:A long title']);
  assert.deepEqual(heads('----\nA long title\n----\n'), ['1:1:A long title']);
  assert.deepEqual(heads('A long title\n===\n'), []);
  assert.deepEqual(heads('| a line block\n--------------\n'), []);
  assert.deepEqual(heads('|\n----\n'), []);
});

test('J2: fields, options, doctest lines and anonymous targets are no titles; a role at the start is', () => {
  for (const text of [':doc: x\n-------\n', ':field name:\n------------\n', '-a  x\n-----\n', '--all=FILE  read it\n-------------------\n',
    '/V  verbose\n-----------\n', '>>> x = 1\n---------\n', '__ http://example.invalid\n-------------------------\n']) {
    assert.deepEqual(heads(text), [], JSON.stringify(text));
  }
  assert.deepEqual(heads(':guilabel:`Save` button\n=======================\n'), ['1:1::guilabel:`Save` button']);
  assert.deepEqual(heads(':py:func:`x`\n============\n'), ['1:1::py:func:`x`']);
  assert.deepEqual(heads('-1 as a result\n==============\n'), ['1:1:-1 as a result']);
});

test('J3: requests share an update only when they name the same folders', async (t) => {
  const dir = folder(t, { '.gitignore': 'manual/\n', 'manual/a.md': '# yak\n', 'own.md': '# yak\n' });
  gitInit(dir);
  const it = index(t, dir);
  const listing = t.mock.method(git, 'listFilesArgs');
  const all = await Promise.all([search(it, ['manual']), search(it, []), search(it, ['manual']), search(it, [])]);
  assert.deepEqual(all.map((r) => r.hits.length), [2, 1, 2, 1]);
  assert.equal(listing.mock.callCount(), 2);
});

test('J4: the folders of a project whose folder is gone are saved when their names are fine', async (t) => {
  reader.init({ projectAllowed: () => true });
  t.after(() => reader.stop());
  const gone = path.join(folder(t), 'gone');
  assert.deepEqual(await reader.checkFolders(gone, ['vendor-docs/']), { ok: true, folders: ['vendor-docs'] });
  assert.equal((await reader.checkFolders(gone, ['..'])).ok, false);
  reader.init({ projectAllowed: () => false });
  assert.equal((await reader.checkFolders(gone, ['a'])).ok, false);
});

test('J5: one folder in another case counts once where the disk ignores case', { skip: process.platform === 'linux' }, async (t) => {
  assert.deepEqual(normalizeFolders(['Manual', 'manual']), { folders: ['Manual'], refused: 0 });
  const dir = folder(t, { 'manual/a.md': '# yak\n' });
  const res = await search(index(t, dir), ['manual', 'MANUAL']);
  assert.equal(res.notes.folders.read, 1);
  reader.init({ projectAllowed: () => true });
  t.after(() => reader.stop());
  assert.deepEqual(await reader.checkFolders(dir, ['manual', 'Manual']), { ok: true, folders: ['manual'] });
});
