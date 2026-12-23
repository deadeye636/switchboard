'use strict';
// #938: what an isolated instance's store is given of the user's global Claude instructions, against real files in a
// stand-in home. What Claude itself makes of the result is measured by scripts/measure-claude-config-dir.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gi = require('../src/backends/claude/global-instructions');
const backends = require('../src/backends');

function setup(t, { home: withHome = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-global-instructions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home', '.claude');
  const store = path.join(root, 'store');
  const put = (base, rel, text) => {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  fs.mkdirSync(store);
  if (withHome) {
    put(home, 'CLAUDE.md', 'global\n');
    put(home, 'rules/plain.md', 'plain\n');
    put(home, 'rules/sub/deep.md', 'deep\n');
    put(home, 'rules/scoped.md', '---\r\npaths:\r\n  - "src/**"\r\n---\r\nscoped\r\n');
    put(home, 'rules/with space.md', 'space\n');
    put(home, 'rules/notes.txt', 'no rule\n');
  }
  const run = (level) => gi.apply({ level, store, home });
  const read = (rel) => fs.readFileSync(path.join(store, rel), 'utf8');
  const has = (rel) => fs.existsSync(path.join(store, rel));
  return { home, store, run, read, has, put };
}

// Every path under a folder with its content, to compare before and after.
function snapshot(dir) {
  const out = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }).sort()) {
    const file = path.join(dir, rel);
    out[rel] = fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
  }
  return out;
}
const COPIES = `rules/${gi.RULES_DIR}`;

test('off leaves a store alone that was never given anything', (t) => {
  const s = setup(t);
  s.put(s.store, 'CLAUDE.md', '\n\nmine');
  const before = snapshot(s.store);
  assert.equal(s.run('off'), 'off');
  assert.deepEqual(snapshot(s.store), before);
});

test('read imports the file and the plain rules, copies what an import would change, and refuses edits', (t) => {
  const s = setup(t);
  const real = snapshot(s.home);
  s.run('read');
  const md = s.read('CLAUDE.md');
  assert.deepEqual(md.split('\n').filter(l => l.startsWith('@')),
    ['@~/.claude/CLAUDE.md', '@~/.claude/rules/plain.md', '@~/.claude/rules/sub/deep.md']);
  assert.deepEqual(fs.readdirSync(path.join(s.store, COPIES)).sort(), ['scoped.md', 'with space.md']);
  assert.match(s.read(`${COPIES}/scoped.md`), /^---\npaths:/);
  assert.deepEqual(JSON.parse(s.read('settings.json')).permissions.deny, [gi.DENY]);
  assert.deepEqual(snapshot(s.home), real, 'nothing under the real home changed');
});

test('a second launch at the same level writes nothing; a changed rule comes over and a removed one goes', (t) => {
  const s = setup(t);
  s.run('read');
  const before = snapshot(s.store);
  const mtimes = () => Object.keys(before).map(rel => fs.statSync(path.join(s.store, rel)).mtimeMs);
  const stamps = mtimes();
  s.run('read');
  assert.deepEqual(snapshot(s.store), before);
  assert.deepEqual(mtimes(), stamps);
  s.put(s.home, 'rules/scoped.md', '---\npaths: ["x/**"]\n---\nnew\n');
  fs.unlinkSync(path.join(s.home, 'rules', 'with space.md'));
  s.run('read');
  assert.match(s.read(`${COPIES}/scoped.md`), /new/);
  assert.deepEqual(fs.readdirSync(path.join(s.store, COPIES)), ['scoped.md']);
});

test('shared links the rules folder, imports only the file and lifts the refusal', (t) => {
  const s = setup(t);
  s.run('read');
  s.run('shared');
  assert.ok(fs.lstatSync(path.join(s.store, COPIES)).isSymbolicLink());
  assert.equal(s.has('settings.json') && 'permissions' in JSON.parse(s.read('settings.json')), false);
  assert.deepEqual(s.read('CLAUDE.md').split('\n').filter(l => l.startsWith('@')), ['@~/.claude/CLAUDE.md']);
  s.put(s.store, `${COPIES}/plain.md`, 'edited\n');
  assert.equal(fs.readFileSync(path.join(s.home, 'rules', 'plain.md'), 'utf8'), 'edited\n', 'an edit reaches the real file');
  s.run('shared');
  assert.ok(fs.lstatSync(path.join(s.store, COPIES)).isSymbolicLink());
});

test('leaving shared removes the link and never what it points at', (t) => {
  for (const next of ['off', 'read']) {
    const s = setup(t);
    const real = snapshot(s.home);
    s.run('shared');
    s.run(next);
    assert.deepEqual(snapshot(s.home), real, next);
    const st = fs.lstatSync(path.join(s.store, COPIES), { throwIfNoEntry: false });
    assert.equal(!!st && st.isSymbolicLink(), false, next);
  }
});

test('off after read takes back exactly what was added', (t) => {
  const s = setup(t);
  s.put(s.store, 'CLAUDE.md', '# Mine\n\ntext\n');
  s.put(s.store, 'rules/own.md', 'own\n');
  s.put(s.store, 'settings.json', JSON.stringify({ model: 'haiku', permissions: { deny: ['Bash(rm *)'] } }, null, 2) + '\n');
  const before = snapshot(s.store);
  s.run('read');
  assert.match(s.read('CLAUDE.md'), /^# Mine\n\ntext\n\n<!-- switchboard/);
  assert.deepEqual(JSON.parse(s.read('settings.json')).permissions.deny, ['Bash(rm *)', gi.DENY]);
  s.run('off');
  assert.deepEqual(snapshot(s.store), before);
});

test('a refusal and a folder the user made themselves stay theirs', (t) => {
  const s = setup(t);
  s.put(s.store, 'settings.json', JSON.stringify({ permissions: { deny: [gi.DENY] } }));
  s.put(s.store, `${COPIES}/theirs.md`, 'theirs\n');
  const before = snapshot(s.store);
  assert.throws(() => s.run('read'), /in the way/);
  s.run('off');
  assert.deepEqual(snapshot(s.store), before);
});

test('a settings file that is not JSON stops read before any instruction comes in', (t) => {
  const s = setup(t);
  s.put(s.store, 'settings.json', '{ broken');
  assert.throws(() => s.run('read'));
  assert.equal(s.has('CLAUDE.md'), false);
  assert.equal(s.has(COPIES), false);
  assert.equal(s.read('settings.json'), '{ broken');
});

test('an unreadable settings file does not keep the link to the real rules when shared is left', (t) => {
  for (const next of ['off', 'read']) {
    const s = setup(t);
    s.run('shared');
    s.put(s.store, 'settings.json', '{ broken');
    assert.throws(() => s.run(next));
    assert.equal(fs.lstatSync(path.join(s.store, COPIES), { throwIfNoEntry: false }), undefined, next);
    assert.equal(s.has('CLAUDE.md'), false, next);
    s.put(s.store, 'settings.json', '{}');
    assert.equal(s.run(next), next, 'repaired at the next launch');
  }
});

test('a store whose rules folder is already a link into the real home is refused', (t) => {
  const s = setup(t);
  fs.symlinkSync(path.join(s.home, 'rules'), path.join(s.store, 'rules'), 'junction');
  const real = snapshot(s.home);
  for (const level of ['read', 'shared']) assert.throws(() => s.run(level), /is a link/);
  assert.deepEqual(snapshot(s.home), real);
  assert.deepEqual(fs.readdirSync(s.store), ['rules']);
});

test('a real rules folder that is a link itself is recognised too', (t) => {
  const s = setup(t);
  const dotfiles = path.join(path.dirname(s.store), 'dotfiles');
  fs.renameSync(path.join(s.home, 'rules'), path.join(dotfiles));
  fs.symlinkSync(dotfiles, path.join(s.home, 'rules'), 'junction');
  fs.symlinkSync(dotfiles, path.join(s.store, 'rules'), 'junction');
  const real = snapshot(dotfiles);
  for (const level of ['read', 'shared']) assert.throws(() => s.run(level), /is a link/);
  assert.deepEqual(snapshot(dotfiles), real);
});

test('a settings file that became a link neither keeps the rules link nor is replaced', (t) => {
  for (const next of ['off', 'read']) {
    const s = setup(t);
    s.run('shared');
    const target = path.join(path.dirname(s.store), 'their-settings.json');
    fs.writeFileSync(target, '{}');
    try { fs.symlinkSync(target, path.join(s.store, 'settings.json'), 'file'); }
    catch (err) { if (err.code === 'EPERM') { t.skip('no right to create file links here'); return; } throw err; }
    if (next === 'read') assert.throws(() => s.run(next), /is a link/); else s.run(next);
    assert.equal(fs.lstatSync(path.join(s.store, COPIES), { throwIfNoEntry: false }), undefined, next);
    assert.equal(s.has('CLAUDE.md'), false, next);
    assert.ok(fs.lstatSync(path.join(s.store, 'settings.json')).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), '{}');
  }
});

test('a block behind a byte order mark is found', (t) => {
  const s = setup(t);
  s.run('read');
  s.put(s.store, 'CLAUDE.md', '\uFEFF' + s.read('CLAUDE.md'));
  s.run('read');
  assert.equal(s.read('CLAUDE.md').split('<!-- switchboard:').length, 2);
  s.run('off');
  assert.equal(s.has('CLAUDE.md'), false);
});

test('a link somebody put among the copies is dropped, not followed', (t) => {
  const s = setup(t);
  s.run('read');
  const real = snapshot(s.home);
  fs.symlinkSync(path.join(s.home, 'rules'), path.join(s.store, COPIES, 'link'), 'junction');
  s.run('read');
  assert.deepEqual(snapshot(s.home), real);
  assert.deepEqual(fs.readdirSync(path.join(s.store, COPIES)).sort(), ['scoped.md', 'with space.md']);
});

test('text of the user in and behind the block survives, with a marker missing too', (t) => {
  const s = setup(t);
  s.run('read');
  const block = s.read('CLAUDE.md');
  const end = block.trimEnd().split('\n').at(-1);
  for (const text of [
    `before\n\n${block}\nafter\n`,
    `before\n\n${block.replace(end, '')}\nafter\n`,
    `before\n\n${block.replace(end, `after\n${end}`)}`,
  ]) {
    s.put(s.store, 'CLAUDE.md', text);
    for (const level of ['read', 'read', 'shared']) {
      s.run(level);
      const now = s.read('CLAUDE.md');
      assert.match(now, /before\n\nafter\n/);
      assert.equal(now.split('<!-- switchboard:').length, 2, 'one block');
    }
  }
  s.run('off');
  assert.equal(s.read('CLAUDE.md'), 'before\n\nafter\n');
});

test('off removes a settings file that only read had created', (t) => {
  const s = setup(t);
  s.run('read');
  s.run('off');
  assert.deepEqual(fs.readdirSync(s.store).filter(n => n !== 'rules'), []);
});

test('a home without instructions, and a store that is the home itself', (t) => {
  const s = setup(t, { home: false });
  for (const level of ['read', 'shared', 'off']) assert.equal(s.run(level), level);
  assert.equal(s.has('CLAUDE.md'), false);
  const inside = setup(t);
  const real = snapshot(inside.home);
  assert.throws(() => gi.apply({ level: 'shared', store: inside.home, home: inside.home }), /inside the global/);
  assert.deepEqual(snapshot(inside.home), real);
});

test('the hook and the setting exist only in an isolated instance', (t) => {
  const saved = process.env.SWITCHBOARD_STORE_CLAUDE;
  t.after(() => { if (saved === undefined) delete process.env.SWITCHBOARD_STORE_CLAUDE; else process.env.SWITCHBOARD_STORE_CLAUDE = saved; });
  const claude = backends.get('claude');
  const ids = () => backends.integrationsOf(claude).fields.map(f => f.id);
  delete process.env.SWITCHBOARD_STORE_CLAUDE;
  assert.equal(gi.prepareIsolatedHome({ settings: { [gi.SETTING]: 'shared' } }), null);
  assert.equal(ids().includes(gi.SETTING), false);
  const s = setup(t);
  process.env.SWITCHBOARD_STORE_CLAUDE = path.join(s.store, 'projects');
  assert.equal(ids().includes(gi.SETTING), true);
  assert.equal(gi.prepareIsolatedHome({ settings: {} }), 'off');
  assert.equal(gi.prepareIsolatedHome({ settings: { [gi.SETTING]: 'nonsense' } }), 'off');
  assert.deepEqual(fs.readdirSync(s.store), []);
});
