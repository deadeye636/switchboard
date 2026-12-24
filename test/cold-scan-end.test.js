'use strict';
// #951: which ends of the cold scan count as "the stores were read". The worker is replaced before the indexer loads, so a test
// sends exactly the messages it is about; the last test asks the real worker for them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const threads = require('worker_threads');

const RealWorker = threads.Worker;
let worker;
threads.Worker = class extends EventEmitter { constructor() { super(); worker = this; } terminate() {} };
const storeIndexer = require('../src/backends/claude/store-indexer');
threads.Worker = RealWorker;

const ends = [];
require('../src/index/index-writes').init({ getMainWindow: () => null, log: { info() {} }, db: {} });
storeIndexer.init({ PROJECTS_DIR: 'none', log: { info() {} }, db: {}, onScanApplied: (failed) => { ends.push(failed); } });

/** One scan: `drive` sends the worker's messages. Answers what it reported. */
async function scan(drive) {
  const realError = console.error;
  console.error = () => {};
  try {
    ends.length = 0;
    const done = storeIndexer.populateCacheViaWorker();
    drive(worker);
    await done;
    return [...ends];
  } finally { console.error = realError; }
}

test('a root that cannot be listed counts, an error in the middle or a crash does not', async () => {
  assert.deepEqual(await scan((w) => w.emit('message', { ok: false, status: 'x', rootUnreadable: true })), [[]]);
  assert.deepEqual(await scan((w) => w.emit('message', { ok: false, status: 'x', rootUnreadable: false })), []);
  assert.deepEqual(await scan((w) => w.emit('error', new Error('x'))), []);
  assert.deepEqual(await scan((w) => w.emit('exit', 1)), []);
});

test('an unreadable root said after the cancel counts for nothing', async () => {
  assert.deepEqual(await scan((w) => {
    storeIndexer.terminateScanWorker();
    w.emit('message', { ok: false, status: 'x', rootUnreadable: true });
  }), []);
});

test('the real worker says it of a root it cannot list, not of an error further on', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-scanend-'));
  try {
    const store = path.join(root, 'store');
    fs.mkdirSync(path.join(store, 'folder'), { recursive: true });
    const broken = path.join(root, 'broken.js');
    fs.writeFileSync(broken, `require(${JSON.stringify(require.resolve('../src/workers/scan-gate'))}).shouldSkipFolder = () => { throw new Error('x'); };`);
    const lastOf = (projectsDir, execArgv) => new Promise((resolve, reject) => {
      const w = new RealWorker(require.resolve('../src/workers/scan-projects'), { workerData: { projectsDir }, execArgv, stderr: true });
      let last;
      w.on('message', (m) => { last = m; });
      w.on('error', reject);
      w.on('exit', () => resolve(last));
    });
    const away = await lastOf(path.join(root, 'away'), []);
    assert.deepEqual([away.ok, away.rootUnreadable], [false, true]);
    const middle = await lastOf(store, ['--require', broken]);
    assert.deepEqual([middle.ok, middle.rootUnreadable], [false, false]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
