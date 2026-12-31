'use strict';
// #997: how often a flush of the watcher walks the project folder, and where. For the changed transcripts the index worker walks it once and
// main not at all; a deleted one and a removed project are main's own, with one walk for the whole flush. And what the stamp made from the
// worker's walk may say, whatever comes in between. The real watcher (its `fs.watch` and its timer are played here) over the real client,
// indexer, stores and worker handlers (test/helpers/search-machine.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
// No thread is started: a request goes to the worker's own handlers. Before the client loads and takes the class.
require('node:worker_threads').Worker = class extends EventEmitter { terminate() {} };
const { sessions, client, storeIndexer, indexWrites, claudeParse, uuid, said, find, rowOf, turns, machine, handleFile, handleReconcile, nextTurn } = require('./helpers/search-machine');
const { setSlowWorkLog } = require('../src/perf');
const watcher = require('../src/watch/projects');

/**
 * A folder with three indexed sessions, watched. `flush(...files)` is one flush over these and answers how often main walked the folder for
 * it; `walks()` how often anyone has since. `hold()` keeps the requests back, and `answer(request)` is the worker's answer to one.
 */
async function watched(t, over) {
  const m = machine();
  m.launch(over);
  const files = [1, 2, 3].map((n) => m.write(uuid(n), [said(m.cwd, 'user', `start${n}`)]));
  await m.sweep();
  let changed;
  t.mock.method(fs, 'watch', (_dir, _options, listener) => { changed = listener; return { on() {}, close() {} }; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  watcher.init({ projectsDir: m.store, getAppQuitting: () => false, indexWorker: client, detectSessionTransitions() {}, log: {} });
  watcher.startProjectsWatcher();
  t.after(() => watcher.stopProjectsWatcher());
  let walks = 0;
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => { if (dir === path.join(m.store, m.folder)) walks++; return readdir(dir, ...rest); });
  m.walks = () => walks;
  m.flush = (...list) => {
    for (const file of list) changed('change', path.relative(m.store, file));
    walks = 0;
    t.mock.timers.tick(500);
    return walks;
  };
  m.grow = (file, text) => fs.appendFileSync(file, `${said(m.cwd, 'user', text)}\n`);
  m.hold = () => { const held = []; client._setTransport((msg) => held.push(msg)); return held; };
  m.deliver = async (...replies) => { for (const r of replies) client._deliverReply(structuredClone(r)); for (let i = 0; i < 4; i++) await nextTurn(); };
  m.meta = () => { const { indexMtimeMs, indexSize } = sessions.getFolderMeta(m.folder); return { indexMtimeMs, indexSize }; };
  return { m, files };
}
const answer = (msg) => (msg.type === 'reconcile' ? handleReconcile(msg, msg.type) : handleFile(msg));
const size = (files) => files.reduce((n, f) => n + fs.statSync(f).size, 0);
const later = (file, s) => fs.utimesSync(file, new Date(2e12 + s * 1000), new Date(2e12 + s * 1000));
const died = () => { claudeParse._fileReadState.clear(); client.ensureWorker().emit('error', new Error('died')); };   // the next worker knows nothing

test('a flush of changed transcripts is not walked on main and once in the worker, and the next flush is walked again', async (t) => {
  const { m, files } = await watched(t);
  for (const word of ['walrus', 'heron']) {
    const before = m.meta();
    files.forEach((f, i) => m.grow(f, `${word}${i}`));
    assert.equal(m.flush(...files), 0, word);
    assert.deepEqual(m.meta(), before, 'nothing is stamped before the rows are written');
    await m.settle();
    assert.equal(m.walks(), 1, word);
    assert.equal(m.meta().indexSize, size(files), 'the stamp is of this flush');
    assert.deepEqual([0, 1, 2].flatMap((i) => find(`${word}${i}`)), [1, 2, 3].map(uuid));
  }
});

test('a deleted transcript is walked for on main, once for the flush, and not where the folder may not be stamped', async (t) => {
  const { m, files } = await watched(t);
  fs.rmSync(files[0]);
  fs.rmSync(files[1]);
  assert.equal(m.flush(...files), 1);
  assert.equal(m.meta().indexSize, size([files[2]]));
  await m.settle();
  const state = {};
  storeIndexer.claudeFolderSteps(m.folder, { sessions: [], more: true }, { state }).next();
  assert.equal(m.flush(files[0], files[1]), 0, 'its rows are being written');
  storeIndexer.endApplying(m.folder, state);
  storeIndexer.lookAgain(m.folder);
  assert.equal(m.flush(files[0], files[1]), 0, 'it is handed over');
  assert.equal(m.stamp(), 0);
});

test('a deletion does not stamp a folder whose stamp was taken back in the run before', async (t) => {
  const { m, files } = await watched(t);
  storeIndexer.lookAgain(m.folder);
  storeIndexer.releaseHandedOver([m.folder]);   // the next run knows nothing of it, only the stamp says so
  m.grow(files[1], 'walrus');
  fs.rmSync(files[0]);
  assert.equal(m.flush(files[0]), 0, 'and there is no walk for it');
  assert.equal(m.stamp(), 0);
  await m.sweep();
  assert.deepEqual([find('walrus'), rowOf(uuid(1))], [[uuid(2)], null]);
});

test('a stamp the database refuses does not keep the changed row from the sidebar', async (t) => {
  let refuse = false;
  const pushed = [];
  const { m, files } = await watched(t, { setFolderMeta: (...a) => { if (refuse) throw new Error('SQLITE_BUSY'); return sessions.setFolderMeta(...a); } });
  client.init({ PROJECTS_DIR: m.store, log: { info() {}, debug() {}, silly() {}, warn() {} }, db: sessions, onFileApplied: () => pushed.push(1) });
  t.after(() => client.init({ PROJECTS_DIR: m.store, db: sessions, onFileApplied: () => {} }));
  m.grow(files[0], 'walrus');
  refuse = true;
  m.flush(files[0]);
  await m.settle();
  refuse = false;
  t.mock.timers.tick(5000);
  assert.deepEqual([find('walrus'), pushed.length], [[uuid(1)], 1]);
});

test('a transcript the database refused keeps the rest of its flush from stamping the folder', async (t) => {
  let refuse = 0;
  const { m, files } = await watched(t, { getFolderMeta: (folder) => { if (refuse-- > 0) throw new Error('SQLITE_BUSY'); return sessions.getFolderMeta(folder); } });
  files.forEach((f, i) => m.grow(f, `walrus${i}`));
  refuse = 1;
  m.flush(...files);
  await m.settle();
  assert.deepEqual([find('walrus0'), find('walrus1'), m.stamp(), storeIndexer.handedOverSnapshot()], [[], [uuid(2)], 0, [m.folder]]);
  await m.sweep();
  assert.deepEqual(find('walrus0'), [uuid(1)]);
});

test('a removed project is reported and stamped with one walk for the whole flush', async (t) => {
  let removed = false;
  const { m, files } = await watched(t, { getProjectMeta: () => (removed ? { removedAt: 1, registered: 0 } : null) });
  removed = true;
  indexWrites.getStoreProjectPaths().delete(m.cwd);
  files.forEach((f, i) => m.grow(f, `walrus${i}`));
  const posts = m.posts.length;
  assert.equal(m.flush(...files), 1);
  assert.equal(m.posts.length, posts, 'nothing is read');
  assert.equal(indexWrites.getStoreProjectPaths().get(m.cwd).startedAt, '2026-01-01T10:00:00.000Z');
  assert.equal(m.meta().indexSize, size(files));
});

test('a slow flush says how many files and transcripts it covered, and no name', async (t) => {
  const { m, files } = await watched(t);
  const lines = [];
  setSlowWorkLog({ info: (line) => lines.push(line) }, 0);
  t.after(() => setSlowWorkLog(null, 200));
  fs.rmSync(files[2]);
  m.flush(...files);
  assert.match(lines.find((l) => l.includes('index:file-prepare')), /^\[slow-work\] index:file-prepare held the main thread \d+ms \(files: 3, transcripts walked: 2\)$/);
  await m.settle();
});

test('a line that comes while a file is read is not behind the stamp, and the sweep reads that file alone', async (t) => {
  const { m, files: [one, two, three] } = await watched(t);
  const open = fs.openSync;
  let opened = null;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (opened) opened.push(file);
    else if (file === one) { opened = []; m.grow(two, 'heron'); }   // and no event for it
    return open(file, ...rest);
  });
  m.grow(one, 'walrus');
  m.flush(one);
  await m.settle();
  assert.deepEqual([find('walrus'), find('heron')], [[uuid(1)], []]);
  opened = [];
  await m.sweep();
  assert.deepEqual(find('heron'), [uuid(2)]);
  assert.ok(opened.includes(two) && !opened.includes(one) && !opened.includes(three), 'no unchanged file is read');
  assert.equal(m.meta().indexSize, size([one, two, three]));
});

test('a sweep between the post and the reply looks at the folder, reads no unchanged file and writes no turn twice', async (t) => {
  const told = [];
  const { m, files: [one, two, three] } = await watched(t, { applyTurnReports: (entries) => { for (const e of entries) told.push(...e.report.turns.map((x) => x.user)); return turns.applyTurnReports(entries); } });
  told.length = 0;
  const held = m.hold();
  m.grow(one, 'walrus');
  m.flush(one);
  client.postReconcile();
  const open = fs.openSync;
  const opened = [];
  t.mock.method(fs, 'openSync', (file, ...rest) => { opened.push(file); return open(file, ...rest); });
  await m.deliver(...held.map(answer));
  assert.ok(!opened.includes(two) && !opened.includes(three));
  assert.deepEqual([find('walrus'), told.filter((x) => x.includes('walrus')).length], [[uuid(1)], 1]);
  assert.equal(m.meta().indexSize, size([one, two, three]));
  held.length = opened.length = 0;
  client.postReconcile();
  await m.deliver(...held.map(answer));
  assert.deepEqual(opened, [], 'and the next one finds nothing');
});

test('a folder that is to be looked at again between the post and the reply is not stamped by it', async (t) => {
  const { m, files: [one] } = await watched(t);
  const held = m.hold();
  m.grow(one, 'walrus');
  m.flush(one);
  const reply = answer(held[0]);
  storeIndexer.lookAgain(m.folder);
  await m.deliver(reply);
  assert.deepEqual([find('walrus'), m.stamp(), storeIndexer.handedOverSnapshot()], [[uuid(1)], 0, [m.folder]]);
});

test('what was asked for when the worker died, or the app quit, is not behind a stamp of its neighbour', async (t) => {
  for (const end of ['died', 'quit']) {
    const { m, files: [one, two] } = await watched(t);
    const held = m.hold();
    m.grow(one, 'walrus');
    m.grow(two, 'heron');
    m.flush(one, two);
    const [first, second] = held.map(answer);
    await m.deliver(first);
    assert.equal(m.meta().indexSize, second.folderState.size, 'the walk of the first holds the second as well');
    if (end === 'died') died();
    else { m.quitting = true; await m.deliver(second); client.terminate(); }
    assert.deepEqual([find('heron'), m.stamp(), storeIndexer.handedOverSnapshot(), client._pendingSize()], [[], 0, [m.folder], 0], end);
    if (end === 'quit') m.launch(); else client._setTransport((msg) => setImmediate(() => client._deliverReply(structuredClone(answer(msg)))));
    await m.sweep();
    assert.deepEqual(find('heron'), [uuid(2)], end);
    assert.ok(m.stamp() > 0, end);
    t.mock.restoreAll();
    t.mock.timers.reset();
    watcher.stopProjectsWatcher();
  }
});

test('a request that is lost alone leaves the old stamp, and the folder is looked at', async (t) => {
  const { m, files: [one] } = await watched(t);
  const held = m.hold();
  const before = m.meta();
  m.grow(one, 'walrus');
  m.flush(one);
  assert.equal(held.length, 1);
  assert.deepEqual(m.meta(), before);
  held.length = 0;
  client.postReconcile();   // the request is never answered, and nobody has noticed yet
  await m.deliver(...held.map(answer));
  assert.deepEqual(find('walrus'), [uuid(1)]);
});

test('the stamp does not go back behind a newer one', async (t) => {
  const { m, files: [one, two, three] } = await watched(t);
  for (const by of ['a later flush', 'a deletion']) {
    const held = m.hold();
    m.grow(one, 'walrus');
    later(one, 1);
    m.flush(one);
    const old = answer(held[0]);
    m.grow(two, 'heron');
    later(two, by === 'a deletion' ? 3 : 2);
    if (by === 'a deletion') { fs.rmSync(three); m.flush(two, three); } else { m.flush(two); await m.deliver(answer(held[1])); }
    const newer = m.meta();
    assert.ok(newer.indexMtimeMs > old.folderState.mtimeMs, by);
    await m.deliver(old);
    assert.deepEqual(m.meta(), newer, by);
  }
});

test('one file stamps no folder that nobody has read for this project', async (t) => {
  const { m, files: [one] } = await watched(t);
  const state = { mtimeMs: 9e12, size: 5, complete: true };
  for (const [stored, project] of [[0, m.cwd], [7, `${m.cwd}-moved`]]) {
    sessions.setFolderMeta(m.folder, project, stored);
    storeIndexer.stampReadFolder(m.folder, m.cwd, state);
    const { projectPath, indexMtimeMs } = sessions.getFolderMeta(m.folder);
    assert.deepEqual([projectPath, indexMtimeMs], [project, stored]);
  }
  sessions.deleteCachedFolder(m.folder);
  m.grow(one, 'walrus');
  m.flush(one);
  await m.settle();
  assert.deepEqual([find('walrus'), m.stamp()], [[uuid(1)], undefined], 'the row is written all the same');
  await m.sweep();
  assert.ok(m.stamp() > 0);
});

test('a walk that could not see everything stamps nothing', async (t) => {
  const { m, files: [one, two] } = await watched(t);
  const before = m.meta();
  const stat = fs.statSync;
  const mock = t.mock.method(fs, 'statSync', (file, ...rest) => { if (file === two) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); return stat(file, ...rest); });
  m.grow(one, 'walrus');
  m.flush(one);
  await m.settle();
  mock.mock.restore();
  assert.deepEqual([find('walrus'), m.meta()], [[uuid(1)], before]);
  await m.sweep();
  assert.notDeepEqual(m.meta(), before);
});

test('a transcript that is deleted before its reply comes does not come back, and the stamp of the deletion stays', async (t) => {
  const { m, files: [one, two, three] } = await watched(t);
  const held = m.hold();
  m.grow(one, 'walrus');
  m.flush(one);
  const reply = answer(held[0]);
  fs.rmSync(one);
  assert.equal(m.flush(one), 1);
  const stamped = m.meta();
  await m.deliver(reply);
  assert.deepEqual([rowOf(uuid(1)), find('walrus'), m.meta(), stamped.indexSize], [null, [], stamped, size([two, three])]);
  assert.deepEqual(storeIndexer.handedOverSnapshot(), []);
});

test('the refresh at the end of a turn walks nothing and leaves the stamp to the watcher', async (t) => {
  const { m, files: [one] } = await watched(t);
  const before = m.meta();
  m.grow(one, 'walrus');
  m.flush();
  client.postFile(m.folder, path.relative(m.store, one), { immediate: true });
  await m.settle();
  assert.deepEqual([find('walrus'), m.walks(), m.meta()], [[uuid(1)], 0, before]);
  m.flush(one);
  await m.settle();
  assert.equal(m.meta().indexSize, fs.readdirSync(path.join(m.store, m.folder)).reduce((n, f) => n + fs.statSync(path.join(m.store, m.folder, f)).size, 0));
});

test('a file that never becomes a session has its folder looked at a few times, then it is stamped', async (t) => {
  const { m, files } = await watched(t);
  const odd = m.write(uuid(9), ['{"type":"summary"}']);
  for (let i = 1; i <= 4; i++) {
    fs.appendFileSync(odd, '{"type":"summary"}\n');
    m.flush(odd);
    await m.settle();
    assert.equal(m.stamp() === 0, i <= 3, `read ${i}`);
    if (i <= 3) await m.sweep();
  }
  assert.equal(m.meta().indexSize, size([...files, odd]));
});
