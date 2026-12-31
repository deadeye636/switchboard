'use strict';
// #951: no crossing of the lanes loses text for good. Appends, scans, sweeps, failed and lost writes, deletes, moves, copies and relaunches
// in random order over the real stores, sink, client and scans; the two worker threads are played here, so that reading and applying can
// lie apart. WHAT HOLDS AT THE END: after a relaunch with its scan and one quiet sweep the last turn of every living transcript is found, and
// nothing is listed or found of a deleted one. In every other seed the watcher misses no change, and there it holds before the relaunch as well.
//
// SEARCH_RACE_SEEDS=<n> runs more seeds, SEARCH_RACE_SEED=<n> one of them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// The scan worker: it reads a folder when it is told to, and its messages wait to be delivered. Before the indexer loads and takes the class.
let scanWorker = null;
require('node:worker_threads').Worker = class extends EventEmitter {
  constructor(file, options) {
    super();
    if (!options) return;   // the index worker, whose requests go through the machine's transport
    const { workerData } = options;
    this.data = workerData;
    this.folders = fs.readdirSync(workerData.projectsDir).filter((f) => !workerData.skipFolders.includes(f));
    this.out = [];
    scanWorker = this;
  }

  read() {
    const folder = this.folders.shift();
    if (folder === undefined) { this.out.push({ ok: true, folders: 1, skipped: 0 }); this.ended = true; return; }
    const indexMtimeMs = getFolderIndexState(path.join(this.data.projectsDir, folder)).mtimeMs;
    const { projectPath, sessions } = require('../src/backends/claude/folder-reader').readFolderSessions(this.data.projectsDir, folder, {});
    if (!projectPath) return;
    const last = sessions.pop();
    for (const s of sessions) this.out.push({ type: 'folder', result: { folder, projectPath, sessions: [s], indexMtimeMs, more: true } });
    this.out.push({ type: 'folder', result: { folder, projectPath, sessions: last ? [last] : [], indexMtimeMs, ids: [...sessions, last].filter(Boolean).map((s) => s.sessionId) } });
  }

  terminate() { if (scanWorker === this) scanWorker = null; }
};
const {
  sessions, turns, sessionCache, client, storeIndexer, handleReconcile, handleFile, encodeProjectPath, uuid, said, find, rowOf, nextTurn, machine, healthy,
} = require('./helpers/search-machine');

const indexSweep = require('../src/app/index-sweep');
const { getFolderIndexState } = require('../src/index/folder-index-state');

console.error = () => {};   // the indexer's word on every folder that failed

/** A folder with two indexed sessions, and a scan of all of it whose steps the test makes. */
async function scanning(over) {
  const m = machine();
  const files = [1, 2].map((n) => m.write(uuid(n), [said(m.cwd, 'user', `start${n}`)]));
  await m.sweep();
  m.launch(over);
  sessionCache.populateCacheViaWorker();
  const worker = scanWorker;
  m.tell = async (msg) => { worker.emit('message', msg); for (let i = 0; i < 4; i++) await nextTurn(); };
  m.deliverAll = async () => { while (worker.out.length) await m.tell(worker.out.shift()); };
  return { m, worker, files };
}
const later = (file, s) => fs.utimesSync(file, new Date(2e12 + s * 1000), new Date(2e12 + s * 1000));

test('H2: a session that grew while the scan was at its folder keeps its newest turn', async () => {
  const { m, worker, files: [one, two] } = await scanning();
  worker.read();   // the folder as it was
  await m.append(one, said(m.cwd, 'user', 'walrus'));
  worker.read();
  await m.deliverAll();
  assert.deepEqual(find('walrus'), [uuid(1)], 'the older report is refused');
  await m.append(two, said(m.cwd, 'user', 'heron'));
  await m.sweep();
  assert.deepEqual([find('walrus'), find('heron')], [[uuid(1)], [uuid(2)]]);
  assert.deepEqual(storeIndexer.handedOverSnapshot(), [], 'the sweep behind the scan releases it');
});

test('H2: what the live lane could not write while a folder is scanned is not stamped away by a neighbour', async () => {
  let failing = false;
  const { m, worker, files: [one, two] } = await scanning({ applyTurnReports: (e) => { if (failing) throw new Error('SQLITE_FULL'); return turns.applyTurnReports(e); } });
  worker.read();
  worker.read();
  failing = true;
  await m.append(one, said(m.cwd, 'user', 'walrus'));
  failing = false;
  await m.deliverAll();
  await m.append(two, said(m.cwd, 'user', 'heron'));
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
});

test('a transcript that went back in time is not taken for an older reading', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  later(file, 0);
  await m.sweep();
  m.write(uuid(1), [said(m.cwd, 'user', 'heron from the backup')]);
  fs.utimesSync(file, new Date(1e12), new Date(1e12));
  await m.launch();
  storeIndexer.lookAgain(m.folder);
  await m.sweep();
  assert.deepEqual([find('walrus'), find('heron')], [[], [uuid(1)]]);
});

test('what an earlier run lost behind a stamp is found by the first sweep of the next, which reads nothing else', async () => {
  const m = machine();
  const files = [1, 2, 3].map((n) => m.write(uuid(n), [said(m.cwd, 'user', `start${n}`)]));
  await m.sweep();
  fs.appendFileSync(files[0], `${said(m.cwd, 'user', 'walrus')}\n`);
  sessions.setFolderMeta(m.folder, m.cwd, 9e12);
  await m.launch().sweep();
  assert.deepEqual(find('walrus'), [], 'the stamp says that it was read');
  const written = [];
  m.launch({ upsertCachedSessions: (rows) => { written.push(...rows.map((r) => r.sessionId)); sessions.upsertCachedSessions(rows); } });
  const scanned = sessionCache.populateCacheViaWorker({ incremental: true });
  scanWorker.read();
  while (scanWorker && scanWorker.out.length) scanWorker.emit('message', scanWorker.out.shift());
  await scanned;
  await m.sweep();
  assert.deepEqual([find('walrus'), written], [[uuid(1)], [uuid(1)]]);
});

test('A1: a transcript that moved while its new place was being read is not forgotten when the old one is deleted', async () => {
  for (const lane of ['file', 'sweep']) {
    const m = machine();
    const cwds = ['aa', 'bb'].map((n) => path.join(m.root, n));
    const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
    const from = m.write(uuid(1), [said(cwds[0], 'user', 'walrus')], folders[0]);
    m.write(uuid(2), [said(cwds[1], 'user', 'neighbour')], folders[1]);
    await m.sweep();
    const to = path.join(m.store, folders[1], path.basename(from));
    const held = [];
    const hold = (msg) => held.push(structuredClone(msg.type === 'file' ? handleFile(msg) : handleReconcile(msg, msg.type)));
    client._setTransport(hold);
    fs.renameSync(from, to);
    if (lane === 'file') client.postFile(folders[1], path.relative(m.store, to)); else client.postReconcile();
    client.postFile(folders[0], path.relative(m.store, from));
    m.asked = 0;
    for (const reply of held) client._deliverReply(reply);
    await m.settle();
    assert.deepEqual([rowOf(uuid(1)), m.stamp(folders[1])], [null, 0], lane);
    assert.ok(m.asked > 0, 'and a quiet app asks for the sweep itself');
    client._setTransport((msg) => setImmediate(() => client._deliverReply(structuredClone(msg.type === 'file' ? handleFile(msg) : handleReconcile(msg, msg.type)))));
    await m.sweep();
    await m.sweep();
    assert.deepEqual([find('walrus'), rowOf(uuid(1)).folder], [[uuid(1)], folders[1]], lane);
  }
});

test('A2: where two readings have the same file time the one that read less is refused, and a file that is that short is not', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  later(file, 0);
  const read = () => handleFile({ reqId: 0, folder: m.folder, path: file, projectPath: m.cwd, forceChanges: true }).session;
  const apply = (session) => storeIndexer.applyClaudeFileReply(structuredClone(session)).written.length;
  const early = read();
  fs.appendFileSync(file, `${said(m.cwd, 'user', 'heron')}\n`);
  later(file, 0);
  const late = read();
  assert.deepEqual([early.searchTurns.base, late.searchTurns.base, early.modified], [0, 0, late.modified]);
  assert.deepEqual([apply(late), apply(early), find('heron')], [1, 0, [uuid(1)]]);
  assert.equal(apply(late), 1, 'the same reading again is not refused');
  m.write(uuid(1), [said(m.cwd, 'user', 'ibis')]);
  later(file, 0);
  assert.deepEqual([apply(read()), find('ibis'), find('heron')], [1, [uuid(1)], []]);
});

test('A3: an index worker that ends by itself is replaced, whatever its exit code, and the request it had is settled', async () => {
  for (const code of [0, 1]) {
    const { m, files: [one] } = await scanning();
    storeIndexer.terminateScanWorker();
    client._setTransport(() => {});
    const first = client.ensureWorker();
    assert.equal(client.ensureWorker(), first);
    const sent = client.postReconcile();
    client.postFile(m.folder, path.relative(m.store, one));
    first.emit('exit', code);
    await sent;
    assert.deepEqual([client._pendingSize(), client.status().alive, m.stamp()], [0, false, 0], `exit ${code}: nothing is started until something is asked`);
    const second = client.ensureWorker();
    assert.notEqual(second, first);
    first.emit('exit', code);
    assert.equal(client.ensureWorker(), second, 'the old one has no say any more');
    m.quitting = true;
    second.emit('exit', code);
    assert.equal(client.ensureWorker(), second, 'nor is one replaced in a quit');
    client.terminate();
  }
});

test('a sweep that was lost with its worker is asked for again, and a worker that dies every time makes no loop', async () => {
  const { m } = await scanning();
  storeIndexer.terminateScanWorker();
  const posts = [];
  client.init({
    PROJECTS_DIR: m.store, log: { info() {}, debug() {}, warn() {} }, db: sessions, isAppQuitting: () => m.quitting, onReconcileLost: () => indexSweep.queueLater(),
  });
  indexSweep.init({ isAppQuitting: () => m.quitting, lastProjectsPushAt: () => 0, postReconcile: () => client.postReconcile() });
  indexSweep._reset();
  client._setTransport((msg) => { posts.push(msg.type); setImmediate(() => client.ensureWorker().emit('error', new Error('died'))); });
  try {
    client.postReconcile();
    // Until the second one is lost too, however long the machine takes for it (#981); then a moment in which a loop would show.
    for (const end = Date.now() + 20000; !(posts.length >= 2 && client._pendingSize() === 0 && indexSweep._floorArmed()) && Date.now() < end;) await new Promise((done) => setTimeout(done, 5));
    await new Promise((done) => setTimeout(done, 60));
    assert.deepEqual([posts, indexSweep._floorArmed(), client._pendingSize()], [['reconcile', 'reconcile'], true, 0], 'one more at once, the next when the floor is over');
  } finally {
    client.init({ PROJECTS_DIR: m.store, log: { info() {}, debug() {}, warn() {} }, db: sessions, onReconcileLost: () => {} });
    client.terminate();
    indexSweep._reset();
  }
});

test('a folder the scan has read stays the next sweep\'s: a change the watcher missed meanwhile is not stamped away', async () => {
  const { m, worker, files: [one, two] } = await scanning();
  worker.read();
  worker.read();
  fs.appendFileSync(one, `${said(m.cwd, 'user', 'walrus')}\n`);   // no event
  await m.deliverAll();
  assert.deepEqual(storeIndexer.handedOverSnapshot(), [m.folder]);
  await m.append(two, said(m.cwd, 'user', 'heron'));
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
});

test('a folder the scan could not write can be stamped again once a sweep has', async () => {
  let broken = true;
  const { m, worker, files: [one] } = await scanning({ applyTurnReports: (e) => { if (broken) throw new Error('SQLITE_FULL'); return turns.applyTurnReports(e); } });
  worker.read();
  worker.read();
  // In one message, which is the folder's last as well.
  const [part, last, end] = worker.out.splice(0);
  last.result.sessions.push(...part.result.sessions);
  await m.tell(last);
  broken = false;
  await m.tell(end);
  await m.sweep();
  assert.deepEqual(storeIndexer.handedOverSnapshot(), []);
  later(one, 1);
  client.postFile(m.folder, path.relative(m.store, one));
  await m.settle();
  assert.ok(m.stamp() >= 2e12);
});

test('a stamp the database did not take back is taken back at the quit', async () => {
  let broken = false;
  const { m } = await scanning({ setFolderMeta: (...args) => { if (broken) throw new Error('SQLITE_BUSY'); return sessions.setFolderMeta(...args); } });
  storeIndexer.terminateScanWorker();
  assert.ok(m.stamp() > 0);
  broken = true;
  storeIndexer.lookAgain(m.folder);
  broken = false;
  assert.ok(m.stamp() > 0);
  client.terminate();
  assert.equal(m.stamp(), 0);
});

test('a change the database refused before the file was even read is not stamped away by a neighbour', async () => {
  let broken = false;
  const { m, files: [one, two] } = await scanning({ setFolderMeta: (...args) => { if (broken) throw new Error('SQLITE_BUSY'); return sessions.setFolderMeta(...args); } });
  storeIndexer.terminateScanWorker();
  broken = true;
  await m.append(one, said(m.cwd, 'user', 'walrus'));
  broken = false;
  await m.append(two, said(m.cwd, 'user', 'heron'));
  await m.sweep();
  assert.deepEqual([find('walrus'), find('heron')], [[uuid(1)], [uuid(2)]]);
});

test('M1: a session deleted while the scan was at its folder does not come back', async () => {
  const { m, worker, files: [one] } = await scanning();
  worker.read();
  worker.read();
  fs.rmSync(one);
  client.postFile(m.folder, path.relative(m.store, one));
  await m.deliverAll();
  assert.deepEqual([rowOf(uuid(1)), find('start1'), find('start2')], [null, [], [uuid(2)]]);
});

test('a folder the scan sends in parts: one that failed, or has to be read again, keeps the folder from looking read', async () => {
  for (const what of ['failed', 'unsettled']) {
    let broken = false;
    const { m, worker } = await scanning({ applyTurnReports: (e) => { if (broken) throw new Error('SQLITE_FULL'); return turns.applyTurnReports(e); } });
    worker.read();
    worker.read();
    const [part, last, end] = worker.out.splice(0);
    assert.ok(part.result.more && end.ok);
    if (what === 'unsettled') part.result.sessions[0].searchTurns = { from: 3, base: 99999, through: 100000, turns: [] };
    client._setTransport(() => {});   // the full read does not come
    broken = what === 'failed';
    await m.tell(part);
    broken = false;
    last.result.sessions[0].summary = 'written by the last part';
    await m.tell(last);
    await m.tell(end);
    assert.equal(m.stamp(), 0, what);
    assert.equal(rowOf(last.result.sessions[0].sessionId).summary === 'written by the last part', what !== 'failed', what);
    assert.deepEqual(storeIndexer.handedOverSnapshot(), [m.folder], what);
  }
});

test('a scan or an index worker that dies in the middle of a folder leaves it to the next sweep, and it can be stamped again', async () => {
  for (const what of ['scan', 'index worker']) {
    const { m, worker, files: [one] } = await scanning();
    if (what === 'scan') {
      worker.read();
      await m.tell(worker.out[0]);
      worker.emit('error', new Error('died'));
    } else {
      storeIndexer.terminateScanWorker();
      let request;
      const transport = (msg) => { request = msg; };
      client._setTransport(transport);
      client.postReconcile();
      client._deliverReply({ type: 'reply', reqId: request.reqId, kind: 'reconcile', part: true, backends: [], claude: [{ folder: m.folder, projectPath: m.cwd, reply: { sessions: [], more: true } }] });
      client.ensureWorker().emit('error', new Error('died'));
    }
    client._setTransport((msg) => setImmediate(() => client._deliverReply(msg.type === 'file' ? handleFile(msg) : handleReconcile(msg, msg.type))));
    await m.sweep();
    assert.deepEqual(storeIndexer.handedOverSnapshot(), [], what);
    fs.appendFileSync(one, `${said(m.cwd, 'user', 'walrus')}\n`);
    later(one, 1);
    client.postFile(m.folder, path.relative(m.store, one));
    await m.settle();
    assert.ok(m.stamp() >= 2e12, `${what}: the live lane may stamp it`);
  }
});

test('L2: a folder two writers are at is not stamped when the first is through', () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  const [a, b] = [{}, {}];
  for (const state of [a, b]) storeIndexer.claudeFolderSteps(m.folder, { sessions: [], more: true }, { state }).next();
  sessions.setFolderMeta(m.folder, m.cwd, 1);
  const stamp = () => { storeIndexer.stampReadFolder(m.folder, m.cwd, getFolderIndexState(path.dirname(file))); return m.stamp(); };
  storeIndexer.endApplying(m.folder, a);
  storeIndexer.endApplying(m.folder, a);
  assert.equal(stamp(), 1);
  storeIndexer.endApplying(m.folder, b);
  assert.ok(stamp() > 1);
});

function random(seed) {   // mulberry32
  let a = seed;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function run(seed) {
  const next = random(seed);
  const chance = (p) => next() < p;
  const watched = seed % 2 === 1;
  const pick = (list) => list[Math.floor(next() * list.length)];
  const trace = [];
  const m = machine();
  const cwds = ['one', 'two'].map((n) => path.join(m.root, n));
  const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
  const files = new Map();   // file -> { id, at, words, token }
  const gone = [];           // words of what was deleted
  let clock = 1.7e12;
  let words = 0;
  let failing = false;
  let inbox = [];            // requests the index worker has not worked on
  let outbox = [];           // its messages

  const file = (n, id) => path.join(m.store, folders[n], `${id}.jsonl`);
  const event = (f) => client.postFile(path.basename(path.dirname(f)), path.relative(m.store, f));
  const append = (f, n, id, told) => {
    const token = `token${seed}x${++words}end`;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, `${said(cwds[n], files.has(f) && chance(0.5) ? 'assistant' : 'user', token)}\n`);
    clock += 1000;
    fs.utimesSync(f, new Date(clock), new Date(clock));
    const known = files.get(f) || { id, words: [] };
    files.set(f, { ...known, at: clock, token, words: [...known.words, token] });
    if (told) event(f);
  };
  const launch = () => {
    inbox = []; outbox = []; scanWorker = null;
    const may = (fn) => (...args) => { if (failing && chance(0.4)) throw new Error('SQLITE_FULL'); return fn(...args); };
    m.launch({ applyTurnReports: may(turns.applyTurnReports), upsertCachedSessions: may(sessions.upsertCachedSessions), setFolderMeta: may(sessions.setFolderMeta) });
    client._setTransport((msg) => inbox.push(msg));
  };
  const work = () => {
    const msg = inbox.shift();
    if (!msg) return;
    const send = (reply) => outbox.push(structuredClone(reply));
    if (msg.type === 'file') send(handleFile(msg)); else send(handleReconcile(msg, msg.type, send));
  };
  const deliver = () => { const reply = outbox.shift(); if (reply) client._deliverReply(reply); };
  const scan = (incremental) => { sessionCache.populateCacheViaWorker({ incremental }); };
  const scanStep = () => {
    if (!scanWorker) return;
    if (!scanWorker.ended && chance(0.5)) scanWorker.read();
    else if (scanWorker.out.length) scanWorker.emit('message', structuredClone(scanWorker.out.shift()));
  };
  const quiet = async () => {
    for (let calm = 0; calm < 6;) {
      const busy = inbox.length || outbox.length || (scanWorker && storeIndexer.scanInFlight());
      while (inbox.length) work();
      while (outbox.length) deliver();
      while (scanWorker && !scanWorker.ended) scanWorker.read();
      while (scanWorker && scanWorker.out.length) scanWorker.emit('message', structuredClone(scanWorker.out.shift()));
      calm = busy || client._pendingSize() ? 0 : calm + 1;
      await nextTurn();
    }
  };

  launch();
  for (let id = 1; id <= 3; id++) append(file(id % 2, uuid(id)), id % 2, uuid(id), watched || chance(0.5));
  const ops = [
    [30, 'append', () => { const n = chance(0.5) ? 0 : 1; const id = uuid(1 + Math.floor(next() * 4)); append(file(n, id), n, id, watched || chance(0.9)); }],
    [20, 'work', work],
    [25, 'deliver', deliver],
    [8, 'sweep', () => { client.postReconcile(); }],
    [4, 'scan', () => scan(chance(0.5))],
    [25, 'scan step', scanStep],
    [5, 'fail', () => { failing = !failing; }],
    [3, 'lose', () => { const lost = inbox.shift(); if (lost) outbox.push({ type: 'error', reqId: lost.reqId, error: 'lost' }); }],
    [5, 'delete', () => {
      const f = pick([...files.keys()]);
      if (!f) return;
      fs.rmSync(f); gone.push(files.get(f)); files.delete(f);
      if (watched || chance(0.9)) event(f);
    }],
    [3, 'move', () => {
      const f = pick([...files.keys()]);
      const to = f && path.join(m.store, folders[path.basename(path.dirname(f)) === folders[0] ? 1 : 0], path.basename(f));
      if (!f || files.has(to)) return;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(f, to); files.set(to, files.get(f)); files.delete(f);
      for (const e of chance(0.5) ? [f, to] : [to, f]) event(e);
    }],
    [2, 'relaunch', () => { launch(); if (chance(0.7)) scan(true); }],
  ];
  const total = ops.reduce((n, [weight]) => n + weight, 0);
  for (let i = 0; i < 90; i++) {
    let at = next() * total;
    const [, name, act] = ops.find(([weight]) => (at -= weight) < 0);
    trace.push(name);
    try { act(); } catch (err) { if (!/SQLITE_FULL/.test(err.message)) throw err; }   // the watcher's own guard
    if (chance(0.6)) await nextTurn();
  }

  const check = (when) => {
    const living = new Map();   // id -> its transcripts
    for (const [f, s] of files) living.set(s.id, [...(living.get(s.id) || []), { ...s, file: f }]);
    const say = `${when}, seed ${seed}: ${trace.join(', ')}`;
    for (const [id, copies] of living) {
      assert.ok(rowOf(id), `not listed: ${id}, ${say}`);
      const owner = copies.find((c) => c.file === turns.getTurnSession(id).source);
      assert.ok(owner, `owned by a transcript that is gone: ${id}, ${say}`);
      assert.deepEqual(find(owner.token), [id], `the last turn is missing: ${id}, ${say}`);
      // A copy that grew later may have to wait a few minutes, but is not forgotten.
      const newest = copies.reduce((a, b) => (b.at > a.at ? b : a));
      if (newest !== owner) assert.ok(storeIndexer.handedOverSnapshot().includes(path.basename(path.dirname(newest.file))), `a newer copy is forgotten: ${id}, ${say}`);
    }
    for (const { id, words: said_ } of gone) {
      if (!living.has(id)) assert.equal(rowOf(id), null, `a deleted session is listed: ${id}, ${say}`);
      const alive = new Set((living.get(id) || []).flatMap((c) => c.words));
      for (const w of said_) if (!alive.has(w)) assert.deepEqual(find(w), [], `deleted text is found: ${id}, ${say}`);
    }
  };

  failing = false;
  // Where the watcher missed nothing, no relaunch is needed: the sweeps the app asks for by itself are enough.
  if (watched) {
    await quiet();
    for (let i = 0; i < 4; i++) { client.postReconcile(); await quiet(); }
    await healthy();
    check('before the relaunch');
  }
  launch();
  scan(true);
  await quiet();
  client.postReconcile();
  await quiet();
  await healthy();
  check('after a relaunch');
}

test('whatever crosses, after a relaunch and one quiet sweep nothing is missing and nothing deleted is back', async () => {
  const one = Number(process.env.SEARCH_RACE_SEED) || 0;
  const count = Number(process.env.SEARCH_RACE_SEEDS) || 25;
  for (let seed = one || 1; seed <= (one || count); seed++) await run(seed);
});
