'use strict';
// #964 (spec 57): what applying the findings of a check changed, and the way back, on real files in a temp folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const changes = require('../src/app/check-changes');
const { unifiedDiff } = require('../src/app/line-diff');

function setup(t, files) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, 'project');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(project);
  const at = (name) => path.join(project, name);
  const h = {
    project, dataDir, run: { owner: project, at: 1 },
    write: (name, text) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), text); },
    read: (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null),
    gone: (name) => fs.unlinkSync(at(name)),
    rows: async () => { const l = await changes.list(h.run); return l && l.files.map((f) => `${f.name} ${f.kind} ${f.state}`); },
    id: async (name) => (await changes.list(h.run)).files.find((f) => f.name === name).id,
    folders: () => (fs.existsSync(path.join(dataDir, changes.DIR_NAME)) ? fs.readdirSync(path.join(dataDir, changes.DIR_NAME)) : []),
  };
  for (const [name, text] of Object.entries(files)) h.write(name, text);
  changes.init({ dataDir, log: { info() {}, warn() {} } });
  return h;
}

test('a changed, a deleted and a new file are listed, shown, taken back and put back, without a repository', async (t) => {
  const h = setup(t, { 'CLAUDE.md': 'one\r\ntwo\r\nthree\r\n', 'rules/a.md': 'old', 'same.md': 'x' });
  await changes.begin(h.run, h.project, { named: ['CLAUDE.md', 'docs/named.md'], loaded: ['rules/a.md', 'same.md'] });
  assert.deepEqual({ ...await changes.list(h.run), mark: '' }, { finished: false, mark: '', files: [], lost: [] });
  h.write('CLAUDE.md', 'one\r\n2\r\nthree\r\n');
  h.gone('rules/a.md');
  h.write('docs/named.md', 'new');
  h.write('rules/unnamed.md', 'moved here');
  h.write('fresh/deep/b.md', 'loaded now');
  await changes.finish(h.run, { named: ['rules/unnamed.md', 'CLAUDE.md'], loaded: [path.join(h.project, 'fresh/deep/b.md'), 'same.md'] });
  const all = ['CLAUDE.md changed', 'docs/named.md new', 'fresh/deep/b.md new', 'rules/a.md deleted', 'rules/unnamed.md new'];
  assert.deepEqual(await h.rows(), all.map((r) => `${r} applied`));
  assert.equal(fs.readdirSync(path.join(h.dataDir, changes.DIR_NAME, h.folders()[0])).length, 7, 'the manifest and one copy per content, none of what stayed as it was');

  assert.equal((await changes.diff(h.run, await h.id('CLAUDE.md'))).text, '@@ -1,3 +1,3 @@\n one\n-two\n+2\n three');
  assert.equal((await changes.diff(h.run, await h.id('rules/a.md'))).text, '@@ -1,1 +0,0 @@\n-old');
  assert.equal((await changes.diff(h.run, 'other')).ok, false);

  assert.deepEqual(await changes.take(h.run, { ids: [await h.id('CLAUDE.md')] }), { ok: true, files: 1 });
  assert.equal(h.read('CLAUDE.md'), 'one\r\ntwo\r\nthree\r\n', 'byte for byte');
  assert.equal(h.read('docs/named.md'), 'new', 'only the one that was picked');
  assert.equal((await changes.take(h.run)).ok, true);
  assert.deepEqual(await h.rows(), all.map((r) => `${r} back`));
  assert.deepEqual(['rules/a.md', 'docs/named.md', 'rules/unnamed.md', 'fresh/deep/b.md'].map(h.read), ['old', null, null, null]);
  assert.equal((await changes.take(h.run, { back: false })).ok, true);
  assert.deepEqual(['CLAUDE.md', 'rules/a.md', 'rules/unnamed.md'].map(h.read), ['one\r\n2\r\nthree\r\n', null, 'moved here']);
});

test('a file somebody changed since is named first, and overwritten only on the answer that named it', async (t) => {
  const h = setup(t, { 'a.md': '1', 'b.md': '1' });
  await changes.begin(h.run, h.project, { named: ['a.md', 'b.md'] });
  h.write('a.md', '2');
  h.write('b.md', '2');
  await changes.finish(h.run);
  h.write('a.md', 'mine');
  assert.deepEqual(await h.rows(), ['a.md changed edited', 'b.md changed applied']);
  const asked = await changes.take(h.run);
  assert.deepEqual([asked.ok, asked.conflicts, h.read('b.md')], [false, ['a.md'], '2'], 'nothing is written before the answer');
  h.write('a.md', 'mine again');
  const again = await changes.take(h.run, { token: asked.token });
  assert.deepEqual([again.ok, again.conflicts], [false, ['a.md']], 'the answer was for another content');
  assert.equal((await changes.take(h.run, { token: again.token })).ok, true);
  assert.deepEqual([h.read('a.md'), h.read('b.md')], ['1', '1']);
});

test('only the project\'s own plain files, and what has no copy is said', async (t) => {
  const h = setup(t, { 'a.md': '1', 'docs/old.md': '1', 'real/x.md': '1' });
  fs.writeFileSync(path.join(h.project, '..', 'out.md'), '1');
  fs.symlinkSync(path.join(h.project, 'real'), path.join(h.project, 'linked'), 'junction');
  await changes.begin(h.run, h.project, { loaded: ['a.md', '../out.md', 'linked/x.md', '.'] });
  fs.writeFileSync(path.join(h.project, '..', 'out.md'), '2');
  for (const name of ['a.md', 'docs/old.md', 'real/x.md']) h.write(name, '2');
  await changes.finish(h.run, { named: ['docs/old.md', '../out.md', 'linked/x.md', 'a.md'] });
  assert.deepEqual([await h.rows(), (await changes.list(h.run)).lost], [['a.md changed applied'], ['docs/old.md']]);

  h.gone('a.md');
  fs.mkdirSync(path.join(h.project, 'a.md'));
  const token = (await changes.take(h.run)).token;
  assert.match((await changes.take(h.run, { token })).reason, /Not written: a\.md/, 'a folder in its place is left alone');
});

test('a link that takes the place of a folder is not written through', async (t) => {
  const h = setup(t, { 'rules/a.md': '1', 'other/a.md': '2' });
  await changes.begin(h.run, h.project, { named: ['rules/a.md'] });
  h.write('rules/a.md', '2');
  await changes.finish(h.run);
  h.gone('rules/a.md');
  fs.rmdirSync(path.join(h.project, 'rules'));
  fs.symlinkSync(path.join(h.project, 'other'), path.join(h.project, 'rules'), 'junction');
  assert.equal((await changes.take(h.run)).ok, false);
  assert.equal(h.read('other/a.md'), '2');
});

test('applying a second time keeps the first state, except of a file the user changed in between', async (t) => {
  const h = setup(t, { 'a.md': '1', 'b.md': '1', 'c.md': '1' });
  await changes.begin(h.run, h.project, { named: ['a.md', 'b.md', 'c.md'] });
  h.write('a.md', '2');
  h.write('b.md', '2');
  await changes.finish(h.run);
  h.write('b.md', 'mine');
  h.write('docs/mine.md', 'mine');
  const other = process.platform === 'win32' ? 'A.MD' : 'a.md';
  await changes.begin(h.run, h.project, { named: [other, 'b.md', 'c.md'] });
  for (const name of ['a.md', 'b.md', 'c.md', 'docs/mine.md']) h.write(name, '3');
  await changes.finish(h.run, { named: ['docs/mine.md'] });
  assert.deepEqual([await h.rows(), (await changes.list(h.run)).lost], [['a.md', 'b.md', 'c.md'].map((n) => `${n} changed applied`), ['docs/mine.md']], 'one entry per file, and the user\'s own one is not called new');
  assert.equal((await changes.take(h.run)).ok, true);
  assert.deepEqual(['a.md', 'b.md', 'c.md', 'docs/mine.md'].map(h.read), ['1', 'mine', '1', '3']);
  assert.ok(fs.readdirSync(h.project).includes('a.md'), 'as the disk spelled it');
});

test('noted only later, what is there may be the user\'s own: asked about, and no new file is claimed', async (t) => {
  const h = setup(t, { 'a.md': '1' });
  await changes.begin(h.run, h.project, { named: ['a.md', 'b.md'] });
  const { mark } = await changes.list(h.run);
  h.write('a.md', 'the check, then mine');
  h.write('b.md', 'mine?');
  h.write('mine.md', 'mine');
  await changes.finish(h.run, { late: 'of another applying' });
  assert.equal((await changes.list(h.run)).finished, false);
  await changes.finish(h.run, { late: mark, loaded: ['mine.md'] });
  assert.deepEqual(await h.rows(), ['a.md changed unsure', 'b.md new unsure']);
  const asked = await changes.take(h.run);
  assert.deepEqual([asked.conflicts, h.read('a.md'), h.read('b.md')], [['a.md', 'b.md'], 'the check, then mine', 'mine?']);
  assert.equal((await changes.take(h.run, { token: asked.token })).ok, true);
  assert.deepEqual([h.read('a.md'), h.read('b.md'), h.read('mine.md')], ['1', null, 'mine']);
});

test('an accepted file that cannot be copied is named when it changed, and not when nothing was sent', async (t) => {
  const h = setup(t, { 'two.md': '1', 'still.md': '1', 'real/x.md': '1' });
  for (const name of ['two', 'still']) fs.linkSync(path.join(h.project, `${name}.md`), path.join(h.project, `${name}-b.md`));
  fs.symlinkSync(path.join(h.project, 'real'), path.join(h.project, 'linked'), 'junction');
  const named = ['two.md', 'still.md', 'linked/x.md'];
  await changes.begin(h.run, h.project, { named });
  await changes.finish(h.run, { unsent: true });
  assert.deepEqual(h.folders(), []);
  await changes.begin(h.run, h.project, { named });
  h.write('two.md', 'changed');
  await changes.finish(h.run);
  assert.deepEqual([await h.rows(), (await changes.list(h.run)).lost], [[], ['two.md', 'linked/x.md']]);
});

test('the copies of one run are kept, not the ones of a run that changed nothing, an earlier or an old one', async (t) => {
  const h = setup(t, { 'a.md': '1' });
  await changes.begin(h.run, h.project, { named: ['a.md'] });
  await changes.finish(h.run);
  assert.deepEqual([h.folders(), await changes.list(h.run)], [[], null], 'nothing changed');
  for (const at of [2, 3]) {
    h.run = { ...h.run, at };
    await changes.begin(h.run, h.project, { named: ['a.md'] });
    h.write('a.md', `v${at}`);
    await changes.finish(h.run);
  }
  assert.equal(h.folders().length, 1);
  assert.deepEqual(await h.rows(), ['a.md changed applied']);
  await changes.sweep();
  assert.equal(h.folders().length, 1);
  changes.init({ dataDir: h.dataDir, now: () => Date.now() + changes.KEEP_MS + 60000, log: { info() {}, warn() {} } });
  await changes.sweep();
  assert.deepEqual(h.folders(), []);
});

test('the diff holds the changed lines with three around them, in hunks', () => {
  const text = (n, extra = {}) => Array.from({ length: n }, (_, i) => extra[i + 1] ?? `l${i + 1}`).join('\n');
  assert.equal(unifiedDiff('a\nb\n', 'a\r\nb'), '', 'how a line ends does not count');
  assert.equal(unifiedDiff('', 'a\nb\n'), '@@ -0,0 +1,2 @@\n+a\n+b');
  assert.equal(unifiedDiff(text(30), text(30, { 5: 'x', 25: 'y' })),
    '@@ -2,7 +2,7 @@\n l2\n l3\n l4\n-l5\n+x\n l6\n l7\n l8\n@@ -22,7 +22,7 @@\n l22\n l23\n l24\n-l25\n+y\n l26\n l27\n l28');
  assert.equal(unifiedDiff(text(9), text(9, { 2: 'x', 8: 'y' })).split('@@ -').length, 2, 'close ones share a hunk');
  const big = Array.from({ length: 2500 }, (_, i) => `a${i}`).join('\n');
  assert.equal(unifiedDiff(big, big.replace(/a/g, 'b')).split('\n').length, 5001, 'too much to compare is one block');
  assert.equal(unifiedDiff('', 'x\n'.repeat(200000)).split('\n').length, 200001);
});
