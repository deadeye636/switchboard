'use strict';
// #997: a flush of the watcher walks the project folder at most once, however many transcripts in it changed. The real watcher (its
// `fs.watch` and its timer are played here) over the real client, indexer and stores (test/helpers/search-machine.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sessions, client, storeIndexer, indexWrites, uuid, said, find, machine } = require('./helpers/search-machine');
const { setSlowWorkLog } = require('../src/perf');
const watcher = require('../src/watch/projects');

/** A folder with three indexed sessions, watched. `flush(...files)` is one flush over these; it answers how often it walked the folder. */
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
  m.flush = (...list) => {
    for (const file of list) changed('change', path.relative(m.store, file));
    walks = 0;
    t.mock.timers.tick(500);
    return walks;
  };
  m.grow = (file, text) => fs.appendFileSync(file, `${said(m.cwd, 'user', text)}\n`);
  return { m, files };
}
const size = (files) => files.reduce((n, f) => n + fs.statSync(f).size, 0);

test('one flush walks a folder once for all its changed transcripts, and the next one walks it again', async (t) => {
  const { m, files } = await watched(t);
  for (const word of ['walrus', 'heron']) {
    files.forEach((f, i) => m.grow(f, `${word}${i}`));
    assert.equal(m.flush(...files), 1, word);
    assert.equal(sessions.getFolderMeta(m.folder).indexSize, size(files), 'the stamp is of this flush');
    await m.settle();
    assert.deepEqual([0, 1, 2].flatMap((i) => find(`${word}${i}`)), [1, 2, 3].map(uuid));
  }
});

test('a folder that may not be stamped is not walked', async (t) => {
  const { m, files } = await watched(t);
  const state = {};
  storeIndexer.claudeFolderSteps(m.folder, { sessions: [], more: true }, { state }).next();
  assert.equal(m.flush(...files), 0, 'its rows are being written');
  storeIndexer.endApplying(m.folder, state);
  storeIndexer.lookAgain(m.folder);
  assert.equal(m.flush(...files), 0, 'it is handed over');
  assert.equal(m.stamp(), 0);
  await m.settle();
});

test('a transcript the database refused keeps the rest of its flush from stamping the folder', async (t) => {
  let refuse = 0;
  const { m, files } = await watched(t, { setFolderMeta: (...args) => { if (refuse-- > 0) throw new Error('SQLITE_BUSY'); return sessions.setFolderMeta(...args); } });
  files.forEach((f, i) => m.grow(f, `walrus${i}`));
  refuse = 1;
  assert.equal(m.flush(...files), 1);
  assert.deepEqual([m.stamp(), storeIndexer.handedOverSnapshot()], [0, [m.folder]]);
  await m.settle();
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
  assert.equal(sessions.getFolderMeta(m.folder).indexSize, size(files));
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
