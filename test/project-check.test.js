'use strict';
// #964 (spec 57), stage 1: the checks that need no model. Dead references and repeated passages over fixture files, and the
// answer of the whole measurement over stub descriptors: no backend id and no limit may come from the core.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const inventory = require('../src/app/resource-inventory');
const skills = require('../src/app/skills');
const check = require('../src/app/project-check');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pcheck-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
const project = path.join(root, 'project');
const write = (rel, text) => { const p = path.join(project, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
write('src/deep/there.js', '');
write('docs/guide.md', '');
write('package.json', '{"scripts":{"build":"x","test:unit":"x"}}');
write('.gitignore', 'dist/\n/docs/generated.md\n');

const file = (rel, text, extra = {}) => ({ path: write(rel, text), name: rel, scope: 'project', load: 'always', text, always: text.length, onDemand: 0, flags: [], kind: 'instructions', ...extra });
const dead = async (text, extra) => (await check._deadReferences([file('CLAUDE.md', text, extra)], project)).rows.map((r) => [r.kind, r.target, r.line]);

test('a missing path, link and script are reported with their line, existing ones are not', async () => {
  assert.deepEqual(await dead('`src/deep/there.js`\n`src/gone.js:12`\n[g](docs/guide.md#part)\n[x](docs/none.md)\n`npm run build`\nnpm run lint:all\n'),
    [['path', 'src/gone.js', 2], ['link', 'docs/none.md', 4], ['script', 'lint:all', 6]]);
});

test('what is no claim about this project is not reported', async () => {
  assert.deepEqual(await dead([
    '`src/**/*.js` `docs/<name>.md` `docs/$NAME.md` `docs/{a,b}.md`', '`https://example.com/a.html` `example.com/a.html` [w](https://x.y/z.md) [a](#part)',
    '`path/to/file.js` `foo/bar.js`', '`docs/YYYY-MM-DD-slug.md`', '`and/or`', '`npm run <name>` npm run build:*', '```', '`src/in-a-fence.js`', '```',
  ].join('\n')), []);
});

test('a path written from a subfolder\'s point of view, and one the ignore file names, count as there', async () => {
  assert.deepEqual(await dead('`deep/there.js` `dist/app.js` `docs/generated.md`'), []);
});

test('a global file is only asked for what does not depend on a project', async () => {
  const text = '`src/gone.js` npm run nope [x](none.md) `~/surely/not/here.md`';
  assert.deepEqual(await dead(text, { scope: 'global' }), [['path', '~/surely/not/here.md', 1], ['link', 'none.md', 1]]);
  assert.deepEqual(await dead(text, { scope: 'global', load: 'listing', kind: 'skill' }), [['link', 'none.md', 1]], 'a skill may name a file its run creates');
});

test('one target is reported once per file', async () => {
  assert.deepEqual(await dead('`src/gone.js`\n`src/gone.js`'), [['path', 'src/gone.js', 1]]);
});

const RULE = 'Never write a file the CLI reads without a baseline check, an atomic rename and the line endings it had before.';
test('a repeated passage is found exactly and nearly, with its places', async () => {
  const a = file('a.md', `# T\n\n- ${RULE}\n`);
  const b = file('b.md', `Text.\n\n${RULE.replace('Never write', 'Do not write')} That is all.\n`, { load: 'on-demand' });
  const [hit, ...rest] = await check._duplicatePassages([a, b]);
  assert.deepEqual(rest, []);
  assert.equal(hit.exact, false);
  assert.deepEqual(hit.places.map((p) => [p.name, p.line, p.always]), [['a.md', 3, true], ['b.md', 3, false]]);
  assert.equal((await check._duplicatePassages([a, file('c.md', `* ${RULE}`)]))[0].exact, true);
});

test('no repeat: short lines, code, tables, different text, and two files that never load at the start', async () => {
  const demand = { load: 'on-demand' };
  assert.deepEqual(await check._duplicatePassages([file('a.md', RULE, demand), file('b.md', RULE, demand)]), []);
  assert.deepEqual(await check._duplicatePassages([file('a.md', 'Use tabs.'), file('b.md', 'Use tabs.')]), []);
  assert.deepEqual(await check._duplicatePassages([file('a.md', '```\n' + RULE + '\n```'), file('b.md', '```\n' + RULE + '\n```')]), []);
  assert.deepEqual(await check._duplicatePassages([file('a.md', `| ${RULE} |`), file('b.md', `| ${RULE} |`)]), []);
  assert.deepEqual(await check._duplicatePassages([file('a.md', RULE), file('b.md', 'The sidebar shows every project with its sessions, the newest first, and folds the older ones away.')]), []);
});

/** The module over stub descriptors: `one` answers, `two` declines, `three` throws. */
function wire({ registered = true } = {}) {
  const warned = [];
  const answer = {
    files: [file('CLAUDE.md', 'x'.repeat(400)), file('r.md', 'y', { scope: 'global', load: 'on-demand', always: 0, onDemand: 41, flags: [{ level: 'limit', text: 'Over 7.' }] })],
    broken: [{ path: path.join(project, 'CLAUDE.md'), line: 3, target: 'gone.md' }], notes: ['A note.'],
  };
  const asked = [];
  const list = [
    { id: 'one', label: 'One', status: 'ready', contextFiles: async (q) => { asked.push(q); return answer; } },
    { id: 'two', label: 'Two', status: 'ready', contextFiles: null },
    { id: 'three', label: 'Three', status: 'ready', contextFiles: async () => { throw new Error('secret detail'); } },
  ];
  const backends = { list: () => list, get: (id) => list.find((b) => b.id === id) };
  const log = { debug() {}, info() {}, warn: (m) => warned.push(m) };
  inventory.init({ backends, log });
  skills.init({ backends, log, projectStates: () => [[project, { registered }]] });
  check.init({ backends, log, configuredModel: (d) => 'model-of-' + d.id });
  return { asked, warned, answers: answer };
}

test('the answer adds up per CLI, passes flags and notes on, and says who declines', async () => {
  const { asked, warned } = wire();
  const r = await check.measureProject({ projectPath: project });
  assert.equal(r.ok, true);
  assert.deepEqual(asked, [{ projectPath: project, model: 'model-of-one' }]);
  assert.deepEqual(r.clis.map((c) => [c.cli, c.totals, c.notes]), [[{ key: 'one', label: 'One' }, { always: 100, global: 0, project: 100, onDemand: 11 }, ['A note.']]]);
  assert.deepEqual(r.clis[0].files.map((f) => [f.name, f.tokens, f.demandTokens, f.flags.length]), [['CLAUDE.md', 100, 0, 0], ['r.md', 0, 11, 1]]);
  assert.ok(!('text' in r.clis[0].files[0]), 'no file text leaves the measurement');
  assert.deepEqual(r.references.map((x) => [x.kind, x.name, x.line, x.target]), [['import', 'CLAUDE.md', 3, 'gone.md']]);
  assert.deepEqual(r.declines.map((d) => d.cli.key), ['two', 'three']);
  assert.ok(!JSON.stringify([r, warned]).includes('secret detail'));
});

test('a project off the register, and one whose folder is gone, are refused', async () => {
  wire({ registered: false });
  assert.deepEqual(await check.measureProject({ projectPath: project }), { ok: false, reason: 'That project is not on the list.' });
  assert.equal((await check.measureProject({})).ok, false);
  wire();
  const gone = path.join(root, 'gone');
  skills.init({ backends: { list: () => [] }, log: {}, projectStates: () => [[gone, { registered: true }]] });
  assert.deepEqual(await check.measureProject({ projectPath: gone }), { ok: false, reason: 'The project folder is not there.' });
});

test('a file that is only in a worktree of the project does not count as there', async () => {
  const { worktreeDirsIn } = require('../src/shared/worktree-path');
  const copy = path.join(worktreeDirsIn(project)[0], 'w', 'lib', 'deep', 'only-there.js');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, '');
  assert.deepEqual(await dead('`lib/deep/only-there.js`'), [['path', 'lib/deep/only-there.js', 1]]);
});

test('no alarm for npm flags, other packages, scoped names, repositories and nested fences', async () => {
  write('web/package.json', '{"scripts":{"dev":"x"},"dependencies":{"lodash":"1"}}');
  assert.deepEqual(await dead([
    'npm run --silent build', '`npm run -s build`', 'npm run elsewhere --prefix web', '`npm run other -w web`', 'npm run dev', 'npm run build.',
    '`vercel/next.js` `lodash/fp.js` `@xterm/xterm/css/xterm.css`', '````', '```', '`src/in-both-fences.js`', '```', '`src/still-inside.js`', '````',
  ].join('\n')), []);
  assert.deepEqual(await dead('npm run --silent gone\n`src/barcode.js`\n`scripts/deploy.sh`'), [['script', 'gone', 1], ['path', 'src/barcode.js', 2], ['path', 'scripts/deploy.sh', 3]]);
});

test('a link to a network path is never touched', async () => {
  const real = fs.promises.stat;
  const lstat = fs.promises.lstat;
  const paths = [];
  fs.promises.stat = (p, ...r) => { paths.push(String(p)); return real(p, ...r); };
  fs.promises.lstat = (p, ...r) => { paths.push(String(p)); return lstat(p, ...r); };
  try { assert.deepEqual(process.platform === 'win32' ? await dead('[a](\\\\srv\\share\\x.md) [b](/\\srv/s/y.md) [c](%5C%5Csrv%5Cs%5Cz.md) [d](//srv/s/w.md)') : [], []); }
  finally { fs.promises.stat = real; fs.promises.lstat = lstat; }
  assert.deepEqual(paths.filter((p) => p.includes('srv')), []);
});

test('a hostile line does not hold the event loop', () => {
  const started = process.hrtime.bigint();
  assert.deepEqual(check._referencesOf('npm run' + ' --a'.repeat(100)), []);
  for (const s of ['](', '`', '[', '@a', 'npm run -a ', 'npm run --a ', ' --a', 'npm run ', 'a/']) { check._referencesOf(s.repeat(100000)); check._referencesOf(s.repeat(9000 / s.length)); }
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 1500);
});

test('a project too large to be seen whole claims nothing is missing, and says so', async () => {
  const contextFiles = require('../src/backends/context-files');
  const reader = contextFiles.createReader([project]);
  assert.equal((await reader.walk(project, () => true, { maxFiles: 1 })).truncated, true);
  const readdir = fs.promises.readdir;
  const many = Array.from({ length: 60001 }, (_, i) => ({ name: `f${i}`, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }));
  fs.promises.readdir = async (p, o) => (path.normalize(p) === project ? many : readdir(p, o));
  try {
    const r = await check._deadReferences([file('CLAUDE.md', '`src/gone.js` npm run nope')], project);
    assert.deepEqual(r, { rows: [], truncated: true, cut: false });
  } finally { fs.promises.readdir = readdir; }
});

test('an exact repeat is found in any number of files', async () => {
  const many = Array.from({ length: 60 }, (_, i) => file(`many/${i}.md`, RULE));
  const hits = await check._duplicatePassages(many);
  assert.deepEqual([hits.length, hits[0].places.length, hits[0].exact], [1, 60, true]);
});

test('every script of a line is looked at, and a sentence is not a script', async () => {
  assert.deepEqual(await dead('npm run build && npm run gone\n`npm run gone2`, or npm run build -w web\nYou can use npm run to start it.\nYou can use npm run to\nUse pnpm run gone3.'),
    [['script', 'gone', 1], ['script', 'gone2', 2]]);
});

test('more references than are looked for: the rest is left out and the answer says so', async (t) => {
  // The missing files are answered from here: thousands of looks at the disk, one after the other, took over a minute on a busy machine (#981).
  for (const name of ['lstat', 'stat']) {
    const real = fs.promises[name];
    t.mock.method(fs.promises, name, async (p, ...rest) => {
      if (/[\\/]gone(?:[\\/]|$)/.test(p)) throw Object.assign(new Error('not there'), { code: 'ENOENT' });
      return real.call(fs.promises, p, ...rest);
    });
  }
  const text = Array.from({ length: 3001 }, (_, i) => `\`src/gone/${i}.js\``).join('\n');
  const r = await check._deadReferences([file('CLAUDE.md', text)], project);
  assert.deepEqual([r.rows.length, r.cut], [3000, true]);
});

test('the text of a skill or an agent is not compared, wherever it lies; one long passage is cut', async () => {
  const { answers } = wire();
  answers.files = [file('CLAUDE.md', RULE), file('web/SKILL.md', RULE, { kind: 'skill', load: 'on-demand' }), file('a.toml', RULE, { kind: 'agent', load: 'on-demand' })];
  assert.deepEqual((await check.measureProject({ projectPath: project })).duplicates, []);
  answers.files.push(file('rule.md', RULE, { kind: 'rule', load: 'on-demand' }));
  assert.equal((await check.measureProject({ projectPath: project })).duplicates[0].places.length, 2);
  assert.ok(check._passagesOf('word '.repeat(100000))[0].words.length <= 4000);
});

test('long lists are cut and the rest is counted', async () => {
  const { answers } = wire();
  const passage = (i) => Array.from({ length: 14 }, (_, k) => `word${i}x${k}`).join(' ');
  const all = Array.from({ length: 210 }, (_, i) => passage(i)).join('\n\n');
  answers.files = [file('CLAUDE.md', all + '\n' + Array.from({ length: 320 }, (_, i) => `\`src/gone/${i}.js\``).join('\n')), file('b.md', all)];
  const r = await check.measureProject({ projectPath: project });
  assert.deepEqual([r.references.length, r.duplicates.length, r.clis[0].more], [300, 200, { references: 21, duplicates: 10 }], 'the stub reports one import too');
});

test('a file full of npm run costs no more than its lines', () => {
  const started = process.hrtime.bigint();
  check._referencesOf(('npm run '.repeat(2490) + '\n').repeat(100));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 500);
});

test('the ignore file is read in one spelling for both sides, comments and blanks left out', () => {
  const { ignoredNames, isIgnored } = require('../src/app/vcs-ignore');
  assert.deepEqual([...ignoredNames('# no\n\n/dist/\r\n.plans\n./docs\\x\n')], ['dist', '.plans', 'docs/x']);
  assert.deepEqual(['dist', './dist/', 'docs/generated.md', 'src', ''].map((d) => isIgnored(project, d)), [true, true, true, false, false]);
});

test('a long list of one CLI leaves the other its own rows, and a shared row counts for both', () => {
  const rows = [...Array(5).fill(['a']), ['a', 'b'], ['b'], ['a']].map((clis) => ({ clis }));
  const r = check._capPerCli(rows, 3, (x) => x.clis);
  assert.deepEqual(r.rows.map((x) => x.clis.join('')), ['a', 'a', 'a', 'ab', 'b']);
  assert.deepEqual([...r.more], [['a', 3]]);
});

test('the share is taken from the window of the CLI\'s newest main session, and from no older one', async () => {
  wire();
  const { backends, log } = check._ctx();
  const rows = [
    { sessionId: 'old', backendId: 'one', modified: '2026-01-01T00:00:00Z' },
    { sessionId: 'child', backendId: 'one', parentSessionId: 'x', modified: '2026-04-01T00:00:00Z' }, { sessionId: 'other', backendId: 'two', modified: '2026-05-01T00:00:00Z' },
    { sessionId: 'new', backendId: 'one', modified: '2026-02-01T00:00:00Z' },
  ];
  const windows = { old: 1, new: 200000, child: 2, other: 3 };
  const measured = async (extra) => { check.init({ backends, log, ...extra }); return (await check.measureProject({ projectPath: project })).clis[0].windowTokens; };
  assert.equal(await measured({ sessionsOf: () => rows, figuresOf: (id) => (windows[id] ? { windowTokens: windows[id] } : null) }), 200000);
  rows.push({ sessionId: 'unknown', backendId: 'one', modified: '2026-06-01T00:00:00Z' });
  assert.equal(await measured({ sessionsOf: () => rows, figuresOf: (id) => (windows[id] ? { windowTokens: windows[id] } : null) }), null);
  assert.equal(await measured({}), null);
  assert.equal(await measured({ sessionsOf: () => { throw new Error('x'); } }), null);
  assert.equal(await measured({ sessionsOf: () => rows, figuresOf: () => { throw new Error('x'); } }), null);
});

test('a dead hook keeps its place and its CLI, although its file costs no context', async () => {
  const { answers } = wire();
  answers.broken.push({ path: path.join(project, 'settings.json'), name: 'settings.json', scope: 'global', kind: 'hook', target: '~/gone.sh', line: 7 });
  const r = await check.measureProject({ projectPath: project });
  assert.deepEqual(r.references.find((x) => x.kind === 'hook'), { path: path.join(project, 'settings.json'), name: 'settings.json', scope: 'global', kind: 'hook', target: '~/gone.sh', line: 7, clis: ['one'] });
});
