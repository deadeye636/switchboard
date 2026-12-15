'use strict';
// #918 T4: the grant store, its write door, the re-attach on a project Save, and the IPC door.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../src/app/project-access');
const settings = require('../src/app/settings');
const { settingsOwnerPath } = require('../src/shared/worktree-path');
const { _resetPathKeyMemo } = require('../src/app/path-containment');

const ROOT = path.join(os.tmpdir(), 'sb-access-store-fake');
const p = (name) => path.join(ROOT, name);

// One fake database shared by the settings module and the store, so the real write chain runs.
function world(blobs = {}, { names = {}, foreign = [] } = {}) {
  const db = new Map(Object.entries(blobs));
  const pushes = [];
  const states = new Map([
    [p('alpha'), { registered: true }],
    [p('beta'), { registered: true }],
    [p('gamma'), { registered: true }],
    [p('hidden'), { registered: true, hidden: true }],
    [p('gone'), { registered: true }],
  ]);
  const handlers = new Map();
  const notified = [];
  const log = { info() {}, warn() {}, debug() {} };
  settings.init({
    db: {
      getSetting: (k) => (db.has(k) ? JSON.parse(JSON.stringify(db.get(k))) : null),
      setSetting: (k, v) => { db.set(k, JSON.parse(JSON.stringify(v))); },
      deleteSetting: (k) => db.delete(k),
      listSettings: () => [],
      getProjectStates: () => states,
    },
    startBackendWatchers() {},
    indexWorker: { postReconcile() {} },
    notifyRendererProjectsChanged: () => { pushes.push(1); },
    log,
  });
  settings.registerIpc({ handle: (name, fn) => handlers.set(name, fn) });
  const ctx = {
    getProjectBlob: (o) => settings.getProjectBlob(o),
    persistProjectBlob: (o, v) => settings.persistProjectBlob(o, v),
    getGlobalSettings: () => (db.has('global') ? db.get('global') : null),
    projectStates: () => states,
    exists: (x) => x !== p('gone'),
    isForeignNetworkFile: (x) => foreign.some(prefix => String(x).startsWith(prefix)),
    displayNames: () => new Map(Object.entries(names)),
    notifyAccessChanged: () => { notified.push(1); },
    log,
  };
  const store = access.createAccessStore(ctx);
  const ipc = new Map();
  access.init(ctx);
  access.registerIpc({ handle: (name, fn) => ipc.set(name, fn) });
  return { db, pushes, handlers, store, ctx, ipc, states, notified };
}
const key = (name) => 'project:' + settingsOwnerPath(p(name));

test('writeGrant adds one flag and touches no other key of the blob', () => {
  const w = world({ [key('alpha')]: { displayName: 'A', sidebarWidth: 5 } });
  assert.deepEqual(w.store.writeGrant(p('alpha'), p('beta'), { read: true }), { ok: true });
  assert.deepEqual(w.db.get(key('alpha')), { displayName: 'A', sidebarWidth: 5, mcpAccess: { read: [p('beta')], start: [] } });
  assert.deepEqual(w.store.writeGrant(p('alpha'), p('beta'), { start: true }), { ok: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, { read: [p('beta')], start: [p('beta')] });
  assert.deepEqual(w.store.writeGrant(p('alpha'), p('beta'), { read: false }), { ok: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, { read: [], start: [p('beta')] });
  assert.deepEqual(w.store.writeGrant(p('alpha'), p('beta'), { start: false }), { ok: true });
  assert.ok(!('mcpAccess' in w.db.get(key('alpha'))), 'an empty grant removes the key');
  assert.equal(w.db.get(key('alpha')).displayName, 'A');
  assert.ok(w.pushes.length >= 4, 'the write went through persistSettingsBlob (projects-changed push)');
});

test('two sources both survive, and a repeat adds no duplicate', () => {
  const w = world();
  w.store.writeGrant(p('alpha'), p('beta'), { read: true });
  w.store.writeGrant(p('alpha'), p('gamma'), { read: true });
  w.store.writeGrant(p('alpha'), p('beta'), { read: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read, [p('beta'), p('gamma')]);
});

test('writeGrant refuses the target as its own source and a relative path', () => {
  const w = world();
  assert.deepEqual(w.store.writeGrant(p('alpha'), p('alpha'), { read: true }), { ok: false });
  assert.deepEqual(w.store.writeGrant(p('alpha'), 'beta', { read: true }), { ok: false });
  assert.equal(w.db.has(key('alpha')), false);
});

test('a worktree path as target or source writes to / names its owner', () => {
  const w = world();
  const wt = path.join(p('alpha'), '.claude', 'worktrees', 'feat');
  assert.equal(settingsOwnerPath(wt), p('alpha'), 'the layout is one the owner rule recognises');
  w.store.writeGrant(wt, p('beta'), { read: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read, [p('beta')]);
  assert.equal(w.db.has('project:' + wt), false, 'nothing is written under the worktree path');
  w.store.writeGrant(p('gamma'), path.join(p('beta'), '.claude', 'worktrees', 'x'), { start: true });
  assert.deepEqual(w.db.get(key('gamma')).mcpAccess.start, [p('beta')]);
});

test('the grant list is capped', () => {
  const w = world();
  for (let i = 0; i < access.MAX_GRANTS; i++) assert.equal(w.store.writeGrant(p('alpha'), p('s' + i), { read: true }).ok, true);
  assert.equal(w.store.writeGrant(p('alpha'), p('one-more'), { read: true }).ok, false);
  assert.equal(w.db.get(key('alpha')).mcpAccess.read.length, access.MAX_GRANTS);
});

// --- the re-attach (spec 51 P8) ---

test('a whole-blob set-setting for a project keeps the stored grant when the Save omits it', async () => {
  const grant = { read: [p('beta')], start: [] };
  const w = world({ [key('alpha')]: { displayName: 'A', mcpAccess: grant } });
  await w.handlers.get('set-setting')({}, key('alpha'), { displayName: 'B' });
  assert.deepEqual(w.db.get(key('alpha')), { displayName: 'B', mcpAccess: grant });
});

test('a Save that sends its own mcpAccess cannot change the stored one', async () => {
  const grant = { read: [p('beta')], start: [] };
  const w = world({ [key('alpha')]: { mcpAccess: grant } });
  await w.handlers.get('set-setting')({}, key('alpha'), { mcpAccess: { read: [p('gamma')], start: [p('gamma')] } });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, grant);
});

test('a Save for a blob with no stored grant stays without one', async () => {
  const w = world({ [key('alpha')]: { displayName: 'A' } });
  await w.handlers.get('set-setting')({}, key('alpha'), { displayName: 'B', mcpAccess: { read: [p('gamma')], start: [] } });
  assert.deepEqual(w.db.get(key('alpha')), { displayName: 'B' });
  const empty = world();
  await empty.handlers.get('set-setting')({}, key('alpha'), { mcpAccess: { read: [p('gamma')], start: [] } });
  assert.ok(!('mcpAccess' in empty.db.get(key('alpha'))));
});

test('a grant write after a Save is not undone, and a Save after it keeps it', async () => {
  const w = world({ [key('alpha')]: { displayName: 'A' } });
  await w.handlers.get('set-setting')({}, key('alpha'), { displayName: 'B' });
  w.store.writeGrant(p('alpha'), p('beta'), { read: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read, [p('beta')]);
  await w.handlers.get('set-setting')({}, key('alpha'), { displayName: 'C' });
  assert.deepEqual(w.db.get(key('alpha')), { displayName: 'C', mcpAccess: { read: [p('beta')], start: [] } });
});

test('the global key is not touched by the re-attach', async () => {
  const w = world({ global: { mcpAccess: 'keep-me-out', sidebarWidth: 1 } });
  await w.handlers.get('set-setting')({}, 'global', { mcpAccess: 'x', sidebarWidth: 2 });
  assert.deepEqual(w.db.get('global'), { mcpAccess: 'x', sidebarWidth: 2 });
});

test('merge-setting cannot change a project grant either', async () => {
  const grant = { read: [p('beta')], start: [] };
  const w = world({ [key('alpha')]: { displayName: 'A', mcpAccess: grant } });
  await w.handlers.get('merge-setting')({}, key('alpha'), { displayName: 'B', mcpAccess: { read: [], start: [p('x')] } });
  assert.deepEqual(w.db.get(key('alpha')), { displayName: 'B', mcpAccess: grant });
  const none = world({ [key('alpha')]: { displayName: 'A' } });
  await none.handlers.get('merge-setting')({}, key('alpha'), { mcpAccess: { read: [p('x')], start: [] } });
  assert.ok(!('mcpAccess' in none.db.get(key('alpha'))));
});

// --- the IPC door ---

test('mcp-access-projects returns exactly projectList rows as { path, label }', async () => {
  const w = world({}, { names: { [p('beta')]: 'Shown' } });
  const rows = await w.ipc.get('mcp-access-projects')({});
  assert.deepEqual(rows, access.projectList(w.ctx).map(r => ({ path: r.path, label: r.name })));
  assert.ok(rows.some(r => r.label === 'Shown'));
  assert.ok(!rows.some(r => r.path === p('hidden') || r.path === p('gone')));
});

test('a stored grant change tells the windows once (writeGrant and mcp-access-set); a write that changes nothing tells nobody', async () => {
  const w = world({ [key('alpha')]: {} });
  w.store.writeGrant(p('alpha'), p('beta'), { read: true });
  assert.equal(w.notified.length, 1, 'Allow always');
  await w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('gamma'), read: true, start: false });
  assert.equal(w.notified.length, 2, 'the settings door');
  await w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('gone-source'), read: false, start: false });
  assert.equal(w.notified.length, 2, 'a removal of a source that is not there writes nothing');
  w.store.writeGrant(p('alpha'), p('alpha'), { read: true });
  assert.equal(w.notified.length, 2, 'a refused write tells nobody');
  const broken = world({ [key('alpha')]: {} });
  broken.ctx.notifyAccessChanged = () => { throw new Error('window gone'); };
  assert.deepEqual(broken.store.writeGrant(p('alpha'), p('beta'), { read: true }), { ok: true }, 'a failing push never fails the write');
});

test('mcp-access-projects with a projectPath leaves out the project itself and the sources already granted', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta')], start: [] } } });
  const rows = await w.ipc.get('mcp-access-projects')({}, { projectPath: p('alpha') });
  assert.deepEqual(rows.map(r => r.path), [p('gamma')], 'alpha is the project itself, beta is granted');
  const all = await w.ipc.get('mcp-access-projects')({});
  assert.ok(all.some(r => r.path === p('alpha')) && all.some(r => r.path === p('beta')), 'without a projectPath the answer is the whole list');
});

test('mcp-access-projects: two spellings of a granted source are one source', async () => {
  const spelled = p('beta') + path.sep;
  const w = world({ [key('alpha')]: { mcpAccess: { read: [spelled], start: [] } } });
  const rows = await w.ipc.get('mcp-access-projects')({}, { projectPath: p('alpha') });
  assert.ok(!rows.some(r => r.path === p('beta')));
  const upper = p('beta').toUpperCase();
  if (upper !== p('beta')) {
    const w2 = world({ [key('alpha')]: { mcpAccess: { read: [upper], start: [] } } });
    const rows2 = await w2.ipc.get('mcp-access-projects')({}, { projectPath: p('alpha') });
    // pathKey folds case only where the filesystem does; the answer must agree with it, not with a guess.
    const { pathKey } = require('../src/app/path-containment');
    assert.equal(rows2.some(r => r.path === p('beta')), pathKey(upper) !== pathKey(p('beta')));
  }
});

test('mcp-access-projects: an unlisted granted source is not offered, and an unknown projectPath only drops itself', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('hidden')], start: [] } } });
  const rows = await w.ipc.get('mcp-access-projects')({}, { projectPath: p('alpha') });
  assert.ok(!rows.some(r => r.path === p('hidden')), 'a hidden project is never in projectList');
  assert.deepEqual(rows.map(r => r.path).sort(), [p('beta'), p('gamma')].sort());
  const bad = await w.ipc.get('mcp-access-projects')({}, { projectPath: 42 });
  assert.equal(bad.length, (await w.ipc.get('mcp-access-projects')({})).length);
});

test('mcp-access-get lists sources and marks one outside the list listed: false', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta'), p('hidden')], start: [p('beta')] } } });
  const out = await w.ipc.get('mcp-access-get')({}, { projectPath: p('alpha') });
  assert.equal(out.ok, true);
  const by = Object.fromEntries(out.sources.map(s => [s.path, s]));
  assert.deepEqual(by[p('beta')], { path: p('beta'), label: 'beta', read: true, start: true, listed: true });
  assert.equal(by[p('hidden')].listed, false);
  assert.equal(by[p('hidden')].start, false);
  assert.equal((await w.ipc.get('mcp-access-get')({}, { projectPath: p('nowhere') })).ok, false);
});

test('mcp-access-set adds, flips and removes; both flags false removes the entry', async () => {
  const w = world();
  const set = (o) => w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('beta'), ...o });
  assert.deepEqual(await set({ read: true, start: false }), { ok: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, { read: [p('beta')], start: [] });
  await set({ read: false, start: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, { read: [], start: [p('beta')] });
  await set({ read: true, start: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, { read: [p('beta')], start: [p('beta')] });
  await set({ read: false, start: false });
  assert.ok(!('mcpAccess' in w.db.get(key('alpha'))));
});

test('mcp-access-set validates both paths against the register and refuses the target as its own source', async () => {
  const w = world();
  const set = (o) => w.ipc.get('mcp-access-set')({}, { read: true, start: false, ...o });
  assert.equal((await set({ projectPath: p('nowhere'), sourcePath: p('beta') })).ok, false);
  assert.equal((await set({ projectPath: p('alpha'), sourcePath: p('nowhere') })).ok, false);
  assert.equal((await set({ projectPath: p('alpha'), sourcePath: p('hidden') })).ok, false, 'a hidden project is not in the list');
  assert.equal((await set({ projectPath: p('alpha'), sourcePath: p('alpha') })).ok, false);
  assert.equal((await set({ projectPath: 'relative', sourcePath: p('beta') })).ok, false);
  assert.equal((await set({ projectPath: p('alpha'), sourcePath: 42 })).ok, false);
  assert.equal(w.db.has(key('alpha')), false);
});

test('a source no longer in the list can be removed, never added', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('hidden'), p('beta')], start: [] } } });
  const set = (o) => w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('hidden'), ...o });
  assert.equal((await set({ read: true, start: true })).ok, false);
  assert.deepEqual(await set({ read: false, start: false }), { ok: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read, [p('beta')]);
});

test('mcp-access-set stores the owner path of a worktree source, once', async () => {
  const w = world();
  const set = (o) => w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), read: true, start: false, ...o });
  await set({ sourcePath: p('beta') });
  await set({ sourcePath: p('beta') });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read, [p('beta')]);
});

// --- mcpAccessAsk ---

test('mcpAccessAsk reads only ask or refuse; anything else is ask', () => {
  for (const [stored, want] of [['refuse', 'refuse'], ['ask', 'ask'], ['off', 'ask'], [1, 'ask'], [undefined, 'ask']]) {
    const w = world({ global: stored === undefined ? {} : { mcpAccessAsk: stored } });
    assert.equal(w.store.mcpAccessAsk(), want);
    assert.equal(access.mcpAccessAsk(), want);
  }
  assert.equal(settings.SETTING_DEFAULTS.mcpAccessAsk, 'ask');
  assert.equal(access.askModeOf({}), 'ask');
});

test('the picker door and resolve draw from the same projectList call (T2 verifier F4)', async () => {
  const w = world();
  let reads = 0;
  const ctx = { ...w.ctx, projectStates: () => { reads++; return w.states; } };
  const ipc = new Map();
  access.init(ctx);
  access.registerIpc({ handle: (name, fn) => ipc.set(name, fn) });
  const rows = await ipc.get('mcp-access-projects')({});
  assert.equal(reads, 1, 'the picker door asks the register once, through projectList');
  const list = access.projectList(ctx);
  assert.equal(reads, 2);
  assert.deepEqual(rows, list.map(r => ({ path: r.path, label: r.name })));
  const hit = access.resolve('beta', list, Buffer.alloc(32, 3));
  assert.ok(rows.some(r => r.path === hit.path), 'a name resolves to a row the picker shows');
  assert.ok(!access.resolve('hidden', list, Buffer.alloc(32, 3)).ok, 'and a project the picker hides does not resolve');
});

test('mcp-access-set stores the owner of a worktree source once, and caps the list through the door', async () => {
  const w = world();
  const set = (o) => w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), read: true, start: false, ...o });
  const wt = path.join(p('beta'), '.claude', 'worktrees', 'x');
  assert.deepEqual(await set({ sourcePath: wt }), { ok: true });
  assert.deepEqual(await set({ sourcePath: p('beta') }), { ok: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read, [p('beta')]);
  const full = world({ [key('alpha')]: { mcpAccess: { read: Array.from({ length: access.MAX_GRANTS }, (_, i) => p('s' + i)), start: [] } } });
  const out = await full.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('beta'), read: true, start: false });
  assert.equal(out.ok, false);
  assert.equal(full.db.get(key('alpha')).mcpAccess.read.length, access.MAX_GRANTS);
  assert.ok(!full.db.get(key('alpha')).mcpAccess.read.includes(p('beta')));
});

test('a removal that changes nothing writes and pushes nothing', async () => {
  const w = world({ [key('alpha')]: { displayName: 'A', mcpAccess: { read: [p('beta')], start: [] } } });
  const before = w.pushes.length;
  assert.deepEqual(await w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('gamma'), read: false, start: false }), { ok: true });
  assert.equal(w.pushes.length, before);
  assert.deepEqual(await w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('beta'), read: false, start: false }), { ok: true });
  assert.equal(w.pushes.length, before + 1);
});

// --- a stored entry the network guard refuses is never stat-ed (spec 51, T4 verifier) ---

const NET = '//host/share/x';

function spyFs(t) {
  const seen = [];
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (arg, ...rest) => { seen.push(String(arg)); return real(arg, ...rest); });
  for (const name of ['statSync', 'lstatSync', 'existsSync']) {
    const orig = fs[name];
    t.mock.method(fs, name, (arg, ...rest) => { seen.push(String(arg)); return orig.call(fs, arg, ...rest); });
  }
  return seen;
}
const touchedNet = (seen) => seen.filter(x => x.replace(/\\/g, '/').includes('host/share'));

test('a stored network entry: get, add and a write never touch the fs, and the entry stays removable', async (t) => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [NET, p('beta')], start: [NET] } } }, { foreign: ['//host/'] });
  _resetPathKeyMemo();
  const seen = spyFs(t);
  const got = await w.ipc.get('mcp-access-get')({}, { projectPath: p('alpha') });
  const net = got.sources.find(s => s.path === NET);
  assert.deepEqual({ read: net.read, start: net.start, listed: net.listed }, { read: true, start: true, listed: false });
  assert.deepEqual(await w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: p('gamma'), read: true, start: false }), { ok: true });
  assert.deepEqual(w.store.writeGrant(p('alpha'), p('beta'), { start: true }), { ok: true });
  assert.deepEqual(touchedNet(seen), [], 'no stat, lstat, exists or realpath named the share');
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.read.slice(0, 1), [NET], 'the entry was kept through the writes');
  assert.deepEqual(await w.ipc.get('mcp-access-set')({}, { projectPath: p('alpha'), sourcePath: NET, read: false, start: false }), { ok: true });
  assert.ok(!w.db.get(key('alpha')).mcpAccess.read.includes(NET));
  assert.ok(!w.db.get(key('alpha')).mcpAccess.start.includes(NET));
  assert.deepEqual(touchedNet(seen), [], 'nor did the removal');
});

test('a stored network entry never matches as a grant, and the check never stats it', async (t) => {
  const blobs = new Map([[p('alpha'), { mcpAccess: { read: [NET, p('src')], start: [NET] } }]]);
  const mk = (sourceProjectPath) => {
    const ctx = {
      secret: Buffer.alloc(32, 9),
      projectStates: () => new Map(['src', 'alpha'].map(n => [p(n), { registered: true }])),
      exists: () => true,
      isForeignNetworkFile: (x) => String(x).startsWith('//host/'),
      displayNames: () => new Map(),
      getProjectBlob: (o) => blobs.get(o) || {},
      mcpAccessAsk: () => 'refuse',
      windowUsable: () => true,
      isQuitting: () => false,
      writeGrant: () => false,
      askUser: () => { throw new Error('no box expected'); },
      log: { info() {}, warn() {}, debug() {} },
    };
    return access.createProjectAccess(ctx).forCaller({ sourceProjectPath, callerTag: 't', getWindow: () => ({}) });
  };
  _resetPathKeyMemo();
  const seen = spyFs(t);
  const handle = access.handleOf(p('alpha'), Buffer.alloc(32, 9));
  // a live source named in the same blob still passes; the share entry beside it is skipped unseen
  assert.equal((await mk(p('src')).check('read', handle)).ok, true);
  // a source the guard refuses is never granted, even by the identical stored string, and is never stat-ed
  const net = mk(NET);
  assert.equal((await net.check('read', handle)).ok, false);
  assert.equal((await net.check('start', handle)).ok, false);
  const listed = await net.listProjects();
  assert.deepEqual(listed.map(r => r.own), [true], 'no project lists a grant for a refused source');
  assert.deepEqual(touchedNet(seen), []);
});
