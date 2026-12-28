'use strict';
// #973: the documentation index — the section parser, the query, the file list, links, bounds and being current by stat.
// Runs the worker's own functions on this thread; `test/docs-reader.test.js` runs the thread.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const git = require('../src/vcs/git');
const { parseSections, matchQuery, createIndex } = require('../src/workers/docs-worker');

function folder(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-index-'));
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
const where = async (res) => (await res).hits.map((h) => `${h.file}:${h.line}`);

test('sections: fences, front matter, CRLF, a preamble and a file without headings', () => {
  const text = ['---', '# not a heading', '---', '# One', 'a', '```sh', '# comment', '```', '~~~~', '~~~', '## still code', '~~~~', '## Two ##', 'b', ''].join('\r\n');
  const got = parseSections(text, 'x.md').sections.map((s) => [s.line, s.end, s.level, s.title]);
  assert.deepEqual(got, [[1, 3, 0, 'x.md'], [4, 12, 1, 'One'], [13, 14, 2, 'Two']]);
  assert.deepEqual(parseSections('\uFEFF# T\nbody\n', 'b.md').sections.map((s) => [s.line, s.title]), [[1, 'T']]);
  assert.deepEqual(parseSections('just text\nmore\n', 'n.md').sections.map((s) => [s.line, s.end, s.level, s.title]), [[1, 2, 0, 'n.md']]);
  assert.deepEqual(parseSections('\n\n# A\n', 'p.md').sections.map((s) => s.line), [3]);
  assert.deepEqual(parseSections('', 'e.md').sections, []);
  assert.deepEqual(parseSections('#hashtag\n####### seven\n', 'h.md').sections.map((s) => s.level), [0]);
});

test('a query: words quoted and OR-ed, stop words dropped, unicode kept', () => {
  assert.equal(matchQuery('How does the Cache work?').match, '"cache" OR "work"');
  assert.equal(matchQuery('the of and').match, '"the" OR "of" OR "and"');
  assert.equal(matchQuery('Änderung naïve').match, '"änderung" OR "naïve"');
  assert.equal(matchQuery('"*() ^: -').match, '');
  assert.equal(matchQuery('a '.repeat(10) + Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ')).match.split(' OR ').length, 32);
});

test('FTS syntax in a query never raises', async (t) => {
  const it = index(t, folder(t, { 'a.md': '# Alpha\nNEAR the SWITCHBOARD_DEV_HOOK and a "quote"\n' }));
  for (const q of ['"', 'a AND (', 'NEAR(x, 2)', 'title:*', '^alpha', '-alpha +beta', "'; drop table s;--", '{body} : x', '']) {
    assert.equal((await search(it, q)).ok, true, q);
  }
  assert.deepEqual(await where(search(it, 'SWITCHBOARD_DEV_HOOK')), ['a.md:1']);
});

test('ranking: a heading weighs more than the body, at most five hits', async (t) => {
  const files = { 'body.md': '# Other\nretention retention\n', 'head.md': '# Retention\nshort words here\n' };
  for (let i = 0; i < 6; i++) files[`more${i}.md`] = '# Note\nretention\n';
  const res = await search(index(t, folder(t, files)), 'retention');
  assert.equal(res.hits.length, 5);
  assert.equal(res.hits[0].file, 'head.md');
});

test('git: what it knows or would add, dot folders included, ignored files not', async (t) => {
  const dir = folder(t, {
    '.gitignore': 'secret/\n', 'secret/s.md': '# zebra\n', '.claude/rules/r.md': '# zebra rule\n', 'tracked.MD': '# zebra\n',
    'deep/note.markdown': '# zebra\n', 'code.js': '// zebra\n', 'a b/ü ä.md': '# zebra\n',
  });
  gitInit(dir);
  execFileSync(git.bin, ['add', 'tracked.MD'], { cwd: dir, stdio: 'ignore' });
  const it = index(t, dir);
  assert.deepEqual((await where(search(it, 'zebra'))).sort(), ['.claude/rules/r.md:1', 'a b/ü ä.md:1', 'deep/note.markdown:1', 'tracked.MD:1'].sort());
  assert.equal((await it.handle('outline', { file: 'secret/s.md' })).code, 'not-found');
  assert.equal((await it.handle('section', { file: 'code.js', line: 1 })).code, 'not-found');
  fs.rmSync(path.join(dir, 'tracked.MD'));   // still in git's index
  assert.ok(!(await where(search(it, 'zebra'))).includes('tracked.MD:1'));
});

test('without version control: a walk that skips generated folders', async (t) => {
  const it = index(t, folder(t, { 'a.md': '# yak\n', 'sub/b.md': '# yak\n', 'node_modules/x/c.md': '# yak\n', 'dist/d.md': '# yak\n' }));
  assert.deepEqual((await where(search(it, 'yak'))).sort(), ['a.md:1', 'sub/b.md:1']);
});

test('a version control that cannot answer fails: no walk over what it ignores', async (t) => {
  const dir = folder(t, { 'a.md': '# yak\n' });
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: nowhere\n');
  await assert.rejects(search(index(t, dir), 'yak'));
});

test('a linked folder or file is not read, with and without git', async (t) => {
  const outside = folder(t, { 'o.md': '# okapi\n' });
  for (const withGit of [false, true]) {
    const dir = folder(t, { 'in.md': '# okapi\n' });
    if (withGit) gitInit(dir);
    fs.symlinkSync(outside, path.join(dir, 'linked'), 'junction');
    try { fs.symlinkSync(path.join(outside, 'o.md'), path.join(dir, 'file.md'), 'file'); } catch { /* needs a right Windows may not give */ }
    const it = index(t, dir);
    assert.deepEqual(await where(search(it, 'okapi')), ['in.md:1'], `git: ${withGit}`);
    assert.equal((await it.handle('section', { file: 'linked/o.md', line: 1 })).code, 'not-found');
  }
});

test('a tracked file whose folder became a link is not read', async (t) => {
  const outside = folder(t, { 'o.md': '# okapi outside\n' });
  const dir = folder(t, { 'docs/o.md': '# okapi inside\n' });
  gitInit(dir);
  execFileSync(git.bin, ['add', '.'], { cwd: dir, stdio: 'ignore' });
  fs.rmSync(path.join(dir, 'docs'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'docs'), 'junction');
  assert.deepEqual(await where(search(index(t, dir), 'okapi')), []);
});

test('an edited, a new and a deleted file are right on the next call', async (t) => {
  const dir = folder(t, { 'a.md': '# Walrus\n' });
  gitInit(dir);
  const it = index(t, dir);
  assert.deepEqual(await where(search(it, 'walrus')), ['a.md:1']);
  write(dir, 'a.md', 'intro\n# Narwhal\n');
  assert.deepEqual(await where(search(it, 'walrus')), []);
  assert.deepEqual(await where(search(it, 'narwhal')), ['a.md:2']);
  write(dir, 'b.md', '# Narwhal too\n');
  assert.equal((await search(it, 'narwhal')).hits.length, 2);
  fs.rmSync(path.join(dir, 'a.md'));
  assert.deepEqual(await where(search(it, 'narwhal')), ['b.md:1']);
  assert.equal((await it.handle('outline', { file: 'a.md' })).code, 'not-found');
});

test('a section is named by any of its lines; the outline lists the headings', async (t) => {
  const it = index(t, folder(t, { 'a.md': '# One\nx\n\n## Two\ny\n' }));
  const res = (await it.handle('section', { file: 'a.md', line: 5 }));
  assert.deepEqual([res.line, res.end, res.title, res.text, res.cut], [4, 5, 'Two', '## Two\ny', false]);
  assert.equal((await it.handle('section', { file: 'a.md', line: 99 })).code, 'no-section');
  assert.deepEqual((await it.handle('outline', { file: 'a.md' })).headings, [{ line: 1, level: 1, title: 'One' }, { line: 4, level: 2, title: 'Two' }]);
  if (process.platform === 'win32') assert.equal((await it.handle('outline', { file: 'A.MD' })).file, 'a.md');
});

test('bounds: what is cut or left out is said', async (t) => {
  const dir = folder(t, { 'a.md': '# ibis\n# ibis\n', 'big.md': `# ibis\n${'x'.repeat(200)}\n`, 'c.md': '# ibis\n', 'd.md': '# ibis\n' });
  let it = index(t, dir, { maxFileBytes: 100 });
  let res = await search(it, 'ibis');
  assert.equal(res.notes.tooLarge, 1);
  assert.equal((await it.handle('outline', { file: 'big.md' })).code, 'left-out-tooLarge');
  res = await search(index(t, dir, { maxFiles: 1 }), 'ibis');
  assert.equal(res.notes.overFiles, 3);
  res = await search(index(t, dir, { maxFileBytes: 100, maxTotalBytes: 20 }), 'ibis');
  assert.equal(res.notes.overTotal, 2);
  it = index(t, dir, { maxSections: 1 });
  res = await search(it, 'ibis');
  assert.equal(res.notes.sectionsCut, true);
  assert.equal(res.hits.length, 1);
  assert.equal((await it.handle('outline', { file: 'd.md' })).headings.length, 1);
  it = index(t, dir, { maxAnswerChars: 3 });
  assert.equal((await it.handle('section', { file: 'c.md', line: 1 })).cut, true);
  assert.equal((await it.handle('outline', { file: 'a.md' })).cut, true);
  assert.equal((await search(index(t, dir, { maxWalkEntries: 1 }), 'ibis')).notes.listCut, true);
});
