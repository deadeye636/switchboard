'use strict';
// #918 T2: the pure core of cross-project access: the project-list rule, grants, handles, resolution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { projectList, readGrants, handleSecret, handleOf, resolve, SECRET_FILE } = require('../src/app/project-access');
const { stripComments } = require('./helpers/strip-comments');

const ROOT = path.join(os.tmpdir(), 'sb-project-access-fake');
const p = (name) => path.join(ROOT, name);
const SECRET = Buffer.alloc(32, 7);
const hnd = (x) => handleOf(x, SECRET);
const res = (ref, rows) => resolve(ref, rows, SECRET);

function ctxOf(states, { missing = [], foreign = [], names = {} } = {}) {
  const stat = [];
  return {
    stat,
    projectStates: () => new Map(Object.entries(states)),
    exists: (x) => { stat.push(x); return !missing.includes(x); },
    isForeignNetworkFile: (x) => foreign.includes(x),
    displayNames: () => new Map(Object.entries(names)),
  };
}

test('handle is stable, prefixed, and says nothing about the path', () => {
  const a = hnd(p('alpha'));
  assert.equal(a, hnd(p('alpha')));
  assert.match(a, /^p-[0-9a-f]{12}$/);
  assert.ok(!a.toLowerCase().includes('alpha'));
  assert.notEqual(a, hnd(p('beta')));
});

test('projectList keeps an auto-hidden project and drops hidden, unregistered, missing, foreign and worktree rows', () => {
  const wt = path.join(p('alpha'), '.worktrees', 'feat');
  const ctx = ctxOf({
    [p('alpha')]: { registered: true },
    [p('auto')]: { registered: true, autoHidden: true },
    [p('hid')]: { registered: true, hidden: true },
    [p('unreg')]: { registered: false },
    [p('gone')]: { registered: true },
    [p('net')]: { registered: true },
    [wt]: { registered: true },
  }, { missing: [p('gone')], foreign: [p('net')] });
  const rows = projectList(ctx);
  assert.deepEqual(rows.map(r => r.path).sort(), [p('alpha'), p('auto')].sort());
  assert.ok(!ctx.stat.includes(p('net')), 'a foreign path is never stat-ed');
});

test('a foreign network path in worktree layout is refused before anything touches the disk', () => {
  const share = '\\\\host\\share\\proj';
  const wtShare = share + '\\.worktrees\\x';
  const asked = [];
  const ctx = ctxOf({ [share]: { registered: true }, [wtShare]: { registered: true } });
  ctx.isForeignNetworkFile = (x) => { asked.push(x); return x.startsWith('\\\\'); };
  assert.deepEqual(projectList(ctx), []);
  assert.deepEqual(asked.sort(), [share, wtShare].sort(), 'the guard is asked about every registered row');
  assert.deepEqual(ctx.stat, [], 'exists is never asked about a share');
});

test('projectList asks the network guard before any disk-touching call', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'project-access.js'), 'utf8'));
  const body = src.slice(src.indexOf('function projectList'), src.indexOf('function readGrants'));
  const guard = body.indexOf('ctx.isForeignNetworkFile(p)');
  assert.ok(guard > 0);
  for (const call of ['pathKey(', 'ctx.exists(', 'worktreeRootOf(']) {
    const at = body.indexOf(call);
    assert.ok(at === -1 || at > guard, `${call} comes after the guard`);
  }
});

test('projectList lists nothing when the network guard is missing', () => {
  const ctx = ctxOf({ [p('alpha')]: { registered: true } });
  delete ctx.isForeignNetworkFile;
  assert.deepEqual(projectList(ctx), []);
  assert.deepEqual(ctx.stat, []);
});

test('projectList names a row by display name, else folder name, and answers [] on a register error', () => {
  const rows = projectList(ctxOf({ [p('one')]: { registered: true }, [p('two')]: { registered: true } }, { names: { [p('two')]: 'Zed' } }));
  assert.deepEqual(rows.map(r => r.name), ['one', 'Zed']);
  let asked = false;
  assert.deepEqual(projectList({ projectStates() { asked = true; throw new Error('x'); }, exists: () => true, isForeignNetworkFile: () => false }), []);
  assert.ok(asked, 'the register error path is reached');
});

test('a name that is also another project folder name is ambiguous', () => {
  const rows = projectList(ctxOf({
    [p('one')]: { registered: true }, [p('two')]: { registered: true },
  }, { names: { [p('one')]: 'two' } }));
  assert.equal(res('two', rows).ok, false);
  assert.equal(res('one', rows).ok, true);
  assert.equal(res('nothing', rows).ok, false);
});

test('resolve matches a handle and a name, case-insensitively, and returns the owner', () => {
  const rows = projectList(ctxOf({ [p('alpha')]: { registered: true } }, { names: { [p('alpha')]: 'Alpha App' } }));
  const byName = res('alpha app', rows);
  const byFolder = res('ALPHA', rows);
  const byHandle = res(hnd(p('alpha')), rows);
  for (const r of [byName, byFolder, byHandle]) {
    assert.equal(r.ok, true);
    assert.equal(r.owner, p('alpha'));
    assert.equal(r.handle, hnd(p('alpha')));
  }
});

test('a worktree path as ref does not resolve, and a worktree is not in the list', () => {
  const wt = path.join(p('alpha'), '.worktrees', 'feat');
  const rows = projectList(ctxOf({ [p('alpha')]: { registered: true }, [wt]: { registered: true } }));
  assert.deepEqual(rows.map(r => r.path), [p('alpha')]);
  assert.equal(res(wt, rows).ok, false);
  assert.equal(res(p('alpha'), rows).ok, false, 'a path of any kind is not a ref');
});

test('resolve answers over the rows it is given, the same list the picker draws from', () => {
  const ctx = ctxOf({ [p('alpha')]: { registered: true }, [p('beta')]: { registered: true } });
  const rows = projectList(ctx);
  assert.equal(res('beta', rows).ok, true);
  assert.equal(res('beta', rows.filter(r => r.name !== 'beta')).ok, false);
});

test('two spellings of one directory give the same handle', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pa-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proj = path.join(dir, 'Proj');
  fs.mkdirSync(proj);
  assert.equal(hnd(proj), hnd(proj + path.sep));
  assert.equal(hnd(proj), hnd(path.join(proj, '..', 'Proj')));
  const insensitive = fs.existsSync(path.join(dir, 'proj'));
  if (insensitive) assert.equal(hnd(proj), hnd(path.join(dir, 'proj')));
  const link = path.join(dir, 'link');
  try { fs.symlinkSync(proj, link, 'junction'); } catch { return; }
  assert.equal(hnd(link), hnd(proj));
});

test('readGrants reads a valid value and grants nothing for a malformed one', () => {
  assert.deepEqual(readGrants({ mcpAccess: { read: ['/a'], start: ['/b', '/c'] } }), { read: ['/a'], start: ['/b', '/c'] });
  const none = { read: [], start: [] };
  for (const blob of [null, undefined, {}, { mcpAccess: null }, { mcpAccess: 'x' }, { mcpAccess: [] },
    { mcpAccess: { read: 'a' } }, { mcpAccess: { read: [1, null, {}], start: 5 } }]) {
    assert.deepEqual(readGrants(blob), none);
  }
  assert.deepEqual(readGrants({ mcpAccess: { read: ['/a', 3] } }), { read: ['/a'], start: [] });
  assert.deepEqual(readGrants({ mcpAccess: { read: ['.', 'proj', '/a'], start: ['..'] } }), { read: ['/a'], start: [] },
    'a relative entry is dropped');
});

test('the module never builds project:<path> by hand', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'project-access.js'), 'utf8'));
  assert.ok(!/project:/.test(src));
  assert.ok(/settingsOwnerPath/.test(src));
});

test('a handle depends on the per-install secret and cannot be made without one', () => {
  const other = Buffer.alloc(32, 9);
  assert.notEqual(handleOf(p('alpha'), SECRET), handleOf(p('alpha'), other));
  assert.throws(() => handleOf(p('alpha')));
  assert.throws(() => handleOf(p('alpha'), Buffer.alloc(0)));
  const rows = projectList(ctxOf({ [p('alpha')]: { registered: true } }));
  assert.equal(resolve(handleOf(p('alpha'), other), rows, SECRET).ok, false, 'a handle under another secret does not resolve');
  assert.equal(resolve('alpha', rows).ok, false, 'no secret, no resolution');
});

test('handleSecret makes the key once, keeps it, and replaces an unusable file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pa-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = handleSecret(dir);
  assert.equal(first.length, 32);
  assert.deepEqual(handleSecret(dir), first, 'the same key on the next start');
  fs.writeFileSync(path.join(dir, SECRET_FILE), 'not a key');
  const replaced = handleSecret(dir);
  assert.equal(replaced.length, 32);
  assert.notDeepEqual(replaced, first);
  assert.deepEqual(handleSecret(dir), replaced);
});

test('handleSecret: an empty key file is replaced, temp files do not stay, a directory in the way throws', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pa-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, SECRET_FILE), '');
  const key = handleSecret(dir);
  assert.equal(key.length, 32);
  assert.deepEqual(fs.readdirSync(dir), [SECRET_FILE], 'no temp file is left behind');
  const blocked = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pa-key-'));
  t.after(() => fs.rmSync(blocked, { recursive: true, force: true }));
  fs.mkdirSync(path.join(blocked, SECRET_FILE));
  assert.throws(() => handleSecret(blocked));
});

test('handleSecret: a process that loses the race takes the winner\'s key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pa-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const winner = 'ab'.repeat(32);
  const racing = {
    ...fs,
    linkSync(from, to) {
      fs.writeFileSync(to, winner);            // the other process placed its key just before us
      const err = new Error('exists'); err.code = 'EEXIST'; throw err;
    },
  };
  assert.equal(handleSecret(dir, racing).toString('hex'), winner);
  assert.deepEqual(fs.readdirSync(dir), [SECRET_FILE]);
});
