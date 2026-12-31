'use strict';
// #951: sessions are written to and searched in the index by turn, from the transcript to the hit. The machine it runs on is
// `helpers/search-machine.js`: everything is real but the thread.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  db, sessions, turns, plans, meta, repair, createSearchRepair, sessionCache, indexWrites, client, storeIndexer, claudeParse, claudeReader, parse, backends, codex, pi, handleReconcile, handleFile, encodeProjectPath, VERSION, j, uuid, said, find, rowOf, nextTurn, words, machine, readAgain, healthy,
} = require('./helpers/search-machine');
const { partsOf, PART_ROWS, PART_CHARS } = require('../src/workers/reply-parts');
const { splitReport } = require('../src/backends/turn-text');
const { createStepRunner, STEP_CHARS } = require('../src/index/steps');
const { getFolderIndexState } = require('../src/index/folder-index-state');

// ── What is found ───────────────────────────────────────────────────────────────────────────────────────────────────

test('the last turn of a long session is found, a subagent\'s text too, and no tool text', async () => {
  const m = machine({ enabled: { codex: true, pi: true } });
  const filler = Array.from({ length: 60 }, (_, i) => said(m.cwd, i % 2 ? 'assistant' : 'user', words(`f${i}x`, 900)));
  m.write(uuid(1), [...filler,
    said(m.cwd, 'assistant', 'working', [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'SECRETINPUT' } }]),
    j({ type: 'user', cwd: m.cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'SECRETOUTPUT' }] } }),
    said(m.cwd, 'user', 'the claude walrus at the end')]);
  m.write(path.join(uuid(1), 'subagents', 'agent-x1'), [j({ ...JSON.parse(said(m.cwd, 'user', 'subagent heron')), isSidechain: true, agentId: 'x1' }),
    j({ ...JSON.parse(said(m.cwd, 'assistant', 'done')), isSidechain: true, agentId: 'x1' })]);
  const day = path.join(m.root, 'codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });
  const cx = (type, payload) => j({ timestamp: '2026-01-01T10:00:00.000Z', type, payload });
  const cxSaid = (role, text) => cx('response_item', { type: 'message', role, content: [{ type: 'input_text', text }] });
  fs.writeFileSync(path.join(day, `rollout-2026-01-01T10-00-00-${uuid(2)}.jsonl`), [cx('session_meta', { id: uuid(2), cwd: m.cwd }),
    ...Array.from({ length: 40 }, (_, i) => cxSaid(i % 2 ? 'assistant' : 'user', words(`c${i}x`, 1200))),
    cx('response_item', { type: 'function_call', name: 'shell', arguments: 'SECRETINPUT' }), cxSaid('user', 'the codex walrus at the end')].map((l) => `${l}\n`).join(''));
  const piDir = path.join(m.root, 'pi', '--demo--');
  fs.mkdirSync(piDir, { recursive: true });
  const at = '2026-01-01T10:00:00.000Z';
  fs.writeFileSync(path.join(piDir, `2026-01-01T10-00-00-000Z_${uuid(3)}.jsonl`), [{ type: 'session', version: 3, id: uuid(3), timestamp: at, cwd: m.cwd },
    { type: 'message', id: 'u1', parentId: null, timestamp: at, message: { role: 'user', content: 'start' } },
    { type: 'message', id: 't1', parentId: 'u1', timestamp: at, message: { role: 'toolResult', content: [{ type: 'text', text: 'SECRETOUTPUT' }] } },
    { type: 'message', id: 'u2', parentId: 't1', timestamp: at, message: { role: 'user', content: 'the pi walrus at the end' } }].map((l) => `${j(l)}\n`).join(''));

  await sessionCache.populateCacheViaWorker();
  await m.sweep();
  await healthy();   // so many rows at once wait for the filler
  assert.deepEqual(find('walrus at the end'), [uuid(1), uuid(2), uuid(3)]);
  assert.deepEqual(find('subagent heron'), [`sub:${uuid(1)}:x1`]);
  assert.deepEqual([find('SECRETINPUT'), find('SECRETOUTPUT')], [[], []]);
  assert.deepEqual(plans.searchSessionsIn(j([uuid(2)]), 'walrus', 20).map((h) => [h.id, h.matchIn, h.snippet]), [[uuid(2), 'text', 'the codex walrus at the end']]);
});

test('a growing session is found at once, a rename and a delete too, and nothing is read twice', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'first question')]);
  await m.sweep();
  await m.append(file, said(m.cwd, 'assistant', 'an answer about penguins'));
  await m.append(file, said(m.cwd, 'user', 'and what about walruses'));
  assert.deepEqual([find('penguins'), find('walruses'), readAgain(m)], [[uuid(1)], [uuid(1)], 0]);
  assert.deepEqual(turns.getTurn(uuid(1), 1).assistant, 'an answer about penguins');
  turns.updateTurnTitle(uuid(1), 'renamed otter');
  meta.setName(uuid(1), 'renamed otter');
  assert.deepEqual(find('otter'), [uuid(1)]);
  await m.append(file, said(m.cwd, 'assistant', 'more'));
  assert.deepEqual(find('otter'), [uuid(1)], 'the next append keeps the name');
  fs.rmSync(file);
  client.postFile(m.folder, path.relative(m.store, file));
  await m.settle();
  assert.deepEqual([find('otter'), find('walruses'), rowOf(uuid(1))], [[], [], null]);
  await healthy();
});

// ── The order, and what a failure leaves ─────────────────────────────────────────────────────────────────────────────

test('the search is written before the cache row: a write that dies in between is read again, never missing', async () => {
  const m = machine();
  m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  m.launch({ upsertCachedSessions: () => { throw new Error('killed'); } });
  await m.sweep();
  assert.deepEqual([rowOf(uuid(1)), find('walrus')], [null, [uuid(1)]], 'the text is there, the row that would hide its loss is not');
  assert.ok(!m.stamp(), 'and the folder does not count as read');
  m.launch({ applyTurnReports: () => { throw new Error('SQLITE_FULL'); } });
  await m.sweep();
  assert.equal(rowOf(uuid(1)), null, 'no row for a session nobody can find');
  await m.launch().sweep();
  assert.equal(rowOf(uuid(1)).parserVersion, VERSION);
  assert.ok(m.stamp() > 0);
});

test('a delete that fails half way is repeated: the text goes before the row', async () => {
  for (const lane of ['sweep', 'watcher']) {
    for (const broken of ['deleteSearchSession', 'deleteCachedSession']) {
      const m = machine();
      m.write(uuid(2), [said(m.cwd, 'user', 'heron')]);
      const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
      await m.sweep();
      let fail = true;
      const real = { deleteSearchSession: turns.deleteTurnSession, deleteCachedSession: sessions.deleteCachedSession }[broken];
      m.launch({ [broken]: (id) => { if (fail) throw new Error('SQLITE_BUSY'); return real(id); } });
      fs.rmSync(file);
      if (lane === 'watcher') client.postFile(m.folder, path.relative(m.store, file));
      else await m.sweep();
      const what = `${lane}, ${broken}`;
      assert.ok(rowOf(uuid(1)), `${what}: the row is what the next sweep finds it by`);
      fail = false;
      await m.sweep();
      assert.deepEqual([rowOf(uuid(1)), find('walrus'), find('heron')], [null, [], [uuid(2)]], what);
    }
  }
});

test('a folder that cannot be written does not take the others with it, and completes no sweep', async () => {
  const m = machine();
  const other = encodeProjectPath(path.join(m.root, 'other'));
  fs.mkdirSync(path.join(m.root, 'other'));
  m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  m.write(uuid(2), [said(path.join(m.root, 'other'), 'user', 'heron')], other);
  let failing = m.folder;
  m.launch({ applyTurnReports: (entries) => { if (entries.some((e) => e.folder === failing)) throw new Error('busy'); return turns.applyTurnReports(entries); } });
  const applied = [];
  client.init({ PROJECTS_DIR: m.store, log: { info() {}, debug() {}, warn() {} }, db: sessions, isAppQuitting: () => false, fullReconcilePosted: () => (folders) => applied.push(folders) });
  await m.sweep();
  assert.deepEqual([find('walrus'), find('heron'), applied], [[], [uuid(2)], []]);
  failing = null;
  await m.sweep();
  assert.deepEqual([find('walrus'), applied], [[uuid(1)], [[m.folder]]]);
});

test('a file whose reply could not be written, or never came, leaves its folder unstamped', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  await m.sweep();
  let broken = true;
  m.launch({ applyTurnReports: (entries) => { if (broken) throw new Error('SQLITE_FULL'); return turns.applyTurnReports(entries); } });
  await m.append(file, said(m.cwd, 'user', 'heron'));
  assert.equal(m.stamp(), 0, 'the write threw');
  broken = false;
  await m.sweep();
  assert.deepEqual(find('heron'), [uuid(1)], 'and the next sweep reads the file again');
  await m.sweep();
  assert.ok(m.stamp() > 0);

  fs.appendFileSync(file, `${said(m.cwd, 'user', 'ibis')}\n`);
  client._setTransport(() => {});   // the worker never answers
  client.postFile(m.folder, path.relative(m.store, file));
  assert.ok(m.stamp() > 0, 'stamped when it was posted');
  m.quitting = true;
  client.terminate();
  assert.equal(m.stamp(), 0);
  await m.launch().sweep();
  assert.deepEqual(find('ibis'), [uuid(1)]);
});

// ── A folder is looked at again until it was written cleanly ─────────────────────────────────────────────────────────

/** A machine with two sessions in one folder, both indexed. `m.fail` makes a write of the first one throw. */
async function neighbours() {
  const m = machine();
  const files = [1, 2].map((n) => m.write(uuid(n), [said(m.cwd, 'user', `start${n}`)]));
  await m.sweep();
  m.launch({ applyTurnReports: (entries) => { if (m.fail && entries.some((e) => e.sessionId === uuid(1))) throw new Error('SQLITE_FULL'); return turns.applyTurnReports(entries); } });
  return { m, one: files[0], two: files[1] };
}

test('H1: a sweep that could not write a session is not forgotten when its neighbour goes on', async () => {
  const { m, one, two } = await neighbours();
  fs.appendFileSync(one, `${said(m.cwd, 'user', 'walrus')}\n`);
  m.fail = true;
  await m.sweep();
  await m.append(two, said(m.cwd, 'user', 'heron'));
  assert.deepEqual([find('walrus'), find('heron'), m.stamp()], [[], [uuid(2)], 0], 'the neighbour did not stamp the folder');
  m.fail = false;
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
  await m.sweep();
  assert.deepEqual(storeIndexer.handedOverSnapshot(), [], 'and then it is released');
  await m.append(two, said(m.cwd, 'user', 'ibis'));
  assert.ok(m.stamp() > 0);
});

/** Let a file grow without a newer time, as within one tick of the clock (#984). */
function growUnseen(m, file, ...lines) {
  fs.appendFileSync(file, lines.map((l) => `${l}\n`).join(''));
  const at = new Date(Math.floor(m.stamp()) - 1);
  fs.utimesSync(file, at, at);
}

test('a session that grew without a newer time is read by the next sweep, and an unchanged folder is left alone (#984)', async () => {
  const { m, one } = await neighbours();
  growUnseen(m, one, said(m.cwd, 'user', 'walrus'));
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
  await m.sweep();
  const opened = () => handleReconcile(m.posts.findLast((p) => p.type === 'reconcile'), 'reconcile').claude.map((c) => c.folder);
  assert.deepEqual(opened(), [], 'nothing changed: the folder is not opened');
  growUnseen(m, one, said(m.cwd, 'user', 'heron'));
  assert.deepEqual(opened(), [m.folder], 'and opened again when it grew');
});

test('H1: the same where the write that failed was one without a newer time (#984)', async () => {
  const { m, one, two } = await neighbours();
  growUnseen(m, one, said(m.cwd, 'user', 'walrus'));
  m.fail = true;
  await m.sweep();
  await m.append(two, said(m.cwd, 'user', 'heron'));
  assert.deepEqual([find('walrus'), find('heron'), m.stamp()], [[], [uuid(2)], 0]);
  m.fail = false;
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
});

test('H1: nor is a live append that could not be written', async () => {
  const { m, one, two } = await neighbours();
  m.fail = true;
  await m.append(one, said(m.cwd, 'user', 'walrus'));
  m.fail = false;
  await m.append(two, said(m.cwd, 'user', 'heron'));
  assert.deepEqual([find('walrus'), m.stamp()], [[], 0]);
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
});

test('H1: nor is a copy that has to wait for its turn', async () => {
  const m = machine();
  const cwds = ['aa', 'bb'].map((n) => path.join(m.root, n));
  const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
  const copies = folders.map((f, i) => m.write(uuid(1), [said(cwds[i], 'user', `start${i}`)], f));
  const near = m.write(uuid(2), [said(cwds[0], 'user', 'neighbour')], folders[0]);
  let clock = 1.7e12;
  const grow = async (i, file, text) => {
    fs.appendFileSync(file, `${said(cwds[i], 'user', text)}\n`);
    fs.utimesSync(file, new Date(clock += 1000), new Date(clock));
    client.postFile(folders[i], path.relative(m.store, file));
    await m.settle();
  };
  for (const f of [...copies, near]) fs.utimesSync(f, new Date(clock), new Date(clock));
  await m.sweep();
  const other = turns.getTurnSession(uuid(1)).source === copies[0] ? 1 : 0;
  await grow(other, copies[other], 'takes over');
  await grow(1 - other, copies[1 - other], 'plover');
  if (1 - other === 0) await grow(0, near, 'heron');
  assert.deepEqual(find('plover'), [], 'it has to wait');
  assert.equal(m.stamp(folders[1 - other]), 0);
  const now = Date.now;
  try { Date.now = () => now() + 6 * 60000; await m.sweep(); } finally { Date.now = now; }
  assert.deepEqual(find('plover'), [uuid(1)]);
});

test('M2: deleting the copy that does not own the session changes nothing, and a moved transcript is not a deleted one', async () => {
  for (const order of ['new first', 'old first']) {
    const m = machine();
    const cwds = ['aa', 'bb'].map((n) => path.join(m.root, n));
    const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
    const from = m.write(uuid(1), [said(cwds[1], 'user', 'walrus')], folders[1]);
    m.write(uuid(2), [said(cwds[0], 'user', 'neighbour')], folders[0]);
    await m.sweep();
    const to = path.join(m.store, folders[0], path.basename(from));
    fs.renameSync(from, to);
    const events = [[folders[0], to], [folders[1], from]];
    if (order === 'old first') events.reverse();
    for (const [folder, file] of events) { client.postFile(folder, path.relative(m.store, file)); await m.settle(); }
    assert.deepEqual([find('walrus'), rowOf(uuid(1)).folder], [[uuid(1)], folders[0]], order);

    const copy = path.join(m.store, folders[1], path.basename(to));
    fs.copyFileSync(to, copy);
    fs.utimesSync(copy, new Date(1e12), new Date(1e12));
    client.postFile(folders[1], path.relative(m.store, copy));
    await m.settle();
    fs.rmSync(copy);
    client.postFile(folders[1], path.relative(m.store, copy));
    await m.settle();
    assert.deepEqual([find('walrus'), rowOf(uuid(1)).folder], [[uuid(1)], folders[0]], 'the owner lives');
  }
});

test('when the owner is deleted a copy takes its place, whether it lost against the owner or owned the session before', async () => {
  for (const how of ['lost', 'owned before', 'lost, deleted without an event']) {
    const m = machine();
    const cwds = ['aa', 'bb'].map((n) => path.join(m.root, n));
    const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
    const put = (i, text, at) => { const f = m.write(uuid(1), [said(cwds[i], 'user', text)], folders[i]); fs.utimesSync(f, new Date(at), new Date(at)); return f; };
    // 0 is what is left at the end, 1 the owner.
    const first = how === 'owned before' ? 0 : 1;
    const files = [];
    files[first] = put(first, `walrus${first}`, first ? 1.7e12 : 1.6e12);
    m.write(uuid(2), [said(cwds[1], 'user', 'neighbour')], folders[1]);
    await m.sweep();
    files[1 - first] = put(1 - first, `walrus${1 - first}`, first ? 1.6e12 : 1.7e12);
    client.postFile(folders[1 - first], path.relative(m.store, files[1 - first]));
    await m.settle();
    for (let i = 0; i < 2; i++) await m.sweep();
    assert.deepEqual([find('walrus1'), find('walrus0'), storeIndexer.handedOverSnapshot()], [[uuid(1)], [], []], how);
    assert.ok(m.stamp(folders[0]) > 0, 'the folder of the copy rests');
    fs.rmSync(files[1]);
    if (how.endsWith('event')) { sessions.setFolderMeta(folders[1], cwds[1], 0); await m.sweep(); }
    else client.postFile(folders[1], path.relative(m.store, files[1]));
    await m.sweep();
    await m.sweep();
    assert.deepEqual([find('walrus0'), (rowOf(uuid(1)) || {}).folder], [[uuid(1)], folders[0]], how);
  }
});

test('a folder read on the spot that could not be written is not stamped away either', async () => {
  const { m, one, two } = await neighbours();
  fs.appendFileSync(one, `${said(m.cwd, 'user', 'walrus')}\n`);
  m.fail = true;
  assert.throws(() => storeIndexer.refreshFolder(m.folder), /SQLITE_FULL/);
  m.fail = false;
  await m.append(two, said(m.cwd, 'user', 'heron'));
  assert.equal(m.stamp(), 0);
  await m.sweep();
  assert.deepEqual(find('walrus'), [uuid(1)]);
});

test('a session that is given up on for now keeps nothing that would stop the next scan from reading it', async () => {
  const { m, one } = await neighbours();
  indexWrites.applyIndexResults({ sessions: [{ sessionId: uuid(1), folder: m.folder, projectPath: m.cwd, summary: 's', source: one, modified: fs.statSync(one).mtime.toISOString(), parserVersion: VERSION, searchTurns: { from: 3, base: 9999, through: 10000, turns: [] } }] });
  indexWrites.settleMissing(indexWrites.missingSnapshot());
  assert.deepEqual([indexWrites.turnsMissing(), rowOf(uuid(1)).parserVersion], [0, null]);
});

test('a transcript that moved between two launches is taken from its old folder, whichever is swept first', async () => {
  const m = machine();
  const cwds = ['aa', 'bb'].map((n) => path.join(m.root, n));
  const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
  for (const [a, b] of [[0, 1], [1, 0]]) {
    const from = m.write(uuid(1), [said(cwds[a], 'user', 'walrus')], folders[a]);
    m.write(uuid(2), [said(cwds[a], 'user', 'neighbour')], folders[a]);
    await m.sweep();
    fs.mkdirSync(path.join(m.store, folders[b]), { recursive: true });
    fs.renameSync(from, path.join(m.store, folders[b], path.basename(from)));
    await m.launch().sweep();
    assert.deepEqual([find('walrus'), rowOf(uuid(1)).folder], [[uuid(1)], folders[b]]);
    fs.rmSync(path.join(m.store, folders[b], path.basename(from)));
    await m.sweep();
  }
});

test('M3: a session that is owed a full read stops holding the state once a sweep has looked and nothing came', async () => {
  const { m, one } = await neighbours();
  await m.append(one, said(m.cwd, 'user', 'heron'));
  turns.deleteTurnSession(uuid(1));
  client._setTransport((msg) => { m.posts.push(msg); setImmediate(() => client._deliverReply(msg.type === 'file' ? { type: 'reply', reqId: msg.reqId, kind: 'file', session: msg.forceChanges ? null : handleFile(msg).session } : handleReconcile(msg, msg.type))); });
  await m.append(one, said(m.cwd, 'user', 'walrus'));
  assert.equal(indexWrites.turnsMissing(), 1, 'the full read brought nothing');
  fs.writeFileSync(one, '');
  await m.sweep({ backendIds: ['codex'] });
  assert.equal(indexWrites.turnsMissing(), 1, 'a sweep of another store has not looked');
  await m.sweep();
  assert.equal(indexWrites.turnsMissing(), 0);

  const row = (id, searchTurns, over) => ({ sessionId: id, folder: m.folder, projectPath: m.cwd, summary: 's', modified: '2020-01-01T00:00:00.000Z', source: one, parserVersion: 1, searchTurns, ...over });
  const gap = { from: 3, base: 9, through: 10, turns: [] };
  const owe = (id) => { indexWrites.applyIndexResults({ sessions: [row(id, gap)] }); assert.equal(indexWrites.turnsMissing(), 1); };
  owe('unread');
  indexWrites.applyIndexResults({ sessions: [row('unread', { from: 1, base: 'unread', through: 'unread', turns: [] })] });
  assert.equal(indexWrites.turnsMissing(), 0, 'a read that failed is counted by the fill state');
  owe('deleted');
  client.noteDeleted('deleted');
  assert.equal(indexWrites.turnsMissing(), 0, 'a deleted session is owed nothing');
  const full = { from: 0, base: 0, through: 1, turns: [] };
  owe('copy');
  indexWrites.applyIndexResults({ sessions: [row('other', full)] });
  assert.equal(indexWrites.turnsMissing(), 1);
  turns.applyTurnReports([{ sessionId: 'copy', folder: m.folder, source: __filename, title: '', report: full }]);
  indexWrites.applyIndexResults({ sessions: [row('copy', full)] });
  assert.equal(indexWrites.turnsMissing(), 0, 'the transcript that was owed it does not own the session any more');
});

test('M4: a known file that gives no session, or whose read failed, has its folder looked at again, three times', async () => {
  for (const reply of [{ type: 'reply', kind: 'file', session: null }, { type: 'error', error: 'boom' }]) {
    const { m, one } = await neighbours();
    const real = (msg) => { m.posts.push(msg); setImmediate(() => client._deliverReply(handleReconcile(msg, msg.type))); };
    client._setTransport((msg) => (msg.type === 'file' ? setImmediate(() => client._deliverReply({ ...reply, reqId: msg.reqId })) : real(msg)));
    const stamps = [];
    for (let i = 0; i < 5; i++) {
      await m.append(one, said(m.cwd, 'user', `walrus${i}`));
      stamps.push(m.stamp() === 0);
      await m.sweep();
    }
    assert.deepEqual(stamps, [true, true, true, false, false], 'not on every line of a file that never becomes a session');
    assert.deepEqual(find('walrus2'), [uuid(1)]);
    // Another file under this name starts again.
    fs.rmSync(one);
    client.postFile(m.folder, path.relative(m.store, one));
    fs.writeFileSync(one, '');
    await m.sweep();
    await m.append(one, said(m.cwd, 'user', 'back'));
    assert.equal(m.stamp(), 0);
  }
});

// #969: the row keeps the file's time in milliseconds, and some file systems count in seconds. Two writes with one time differ in size.
/** Adds a line and gives the file back the time it had. */
function appendInTheSameTick(file, line) {
  const { atime, mtime } = fs.statSync(file);
  fs.appendFileSync(file, `${line}\n`);
  fs.utimesSync(file, atime, mtime);
}

test('a file that grew without its time moving is read, after a restart too', async () => {
  const { m, one } = await neighbours();
  // The watcher's read brings nothing, so only the sweep can find the line.
  const noFileLane = () => client._setTransport((msg) => setImmediate(() => client._deliverReply(
    msg.type === 'file' ? { type: 'reply', reqId: msg.reqId, kind: 'file', session: null } : handleReconcile(msg, msg.type))));
  // A whole number of milliseconds, so that the time can be put back exactly.
  fs.utimesSync(one, new Date(1767225600000), new Date(1767225600000));
  noFileLane();
  await m.append(one);
  await m.sweep();
  for (const [word, restart] of [['walrus', false], ['heron', true]]) {
    const before = rowOf(uuid(1));
    appendInTheSameTick(one, said(m.cwd, 'user', word));
    client.postFile(m.folder, path.relative(m.store, one));
    await m.settle();
    if (restart) { m.launch(); noFileLane(); }
    await m.sweep();
    const after = rowOf(uuid(1));
    assert.deepEqual([find(word), after.modified, after.fileSize], [[uuid(1)], before.modified, fs.statSync(one).size], word);
    assert.ok(after.fileSize > before.fileSize);
  }
  await healthy();
});

test('the same in a store without folders; a row without a size goes by the time alone', async () => {
  const m = machine({ enabled: { codex: true } });
  const day = path.join(m.root, 'codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-01T10-00-00-${uuid(2)}.jsonl`);
  const line = (type, payload) => j({ timestamp: '2026-01-01T10:00:00.000Z', type, payload });
  const asked = (text) => line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  fs.writeFileSync(file, `${line('session_meta', { id: uuid(2), cwd: m.cwd })}\n${asked('start')}\n`);
  fs.utimesSync(file, new Date(1767225600000), new Date(1767225600000));
  const sweep = () => m.sweep({ backendIds: ['codex'] });
  await sweep();
  appendInTheSameTick(file, asked('walrus'));
  await sweep();
  assert.deepEqual([find('walrus'), rowOf(uuid(2)).fileSize], [[uuid(2)], fs.statSync(file).size]);
  db.prepare('UPDATE session_cache SET fileSize = NULL').run();
  appendInTheSameTick(file, asked('heron'));
  await sweep();
  assert.deepEqual([find('heron'), rowOf(uuid(2)).fileSize], [[], null], 'not read again only because the size is not known');
  fs.utimesSync(file, new Date(1767225601000), new Date(1767225601000));
  await sweep();
  assert.deepEqual([find('heron'), rowOf(uuid(2)).fileSize], [[uuid(2)], fs.statSync(file).size]);
});

// ── What a request of several messages means ─────────────────────────────────────────────────────────────────────────

/** Requests are only noted; the test answers them. */
function byHand(over) {
  const m = machine({ enabled: { codex: true } });
  m.launch(over);
  client._setTransport((msg) => m.posts.push(msg));
  m.row = (id, text, extra) => ({ sessionId: id, folder: m.folder, projectPath: m.cwd, summary: 's', modified: '2026-01-01T00:00:00.000Z', parserVersion: 1,
    searchTurns: { from: 0, base: 0, through: text.length, turns: [{ n: 1, position: 0, at: null, user: text, assistant: '', tools: {} }] }, ...extra });
  m.answer = async (content, more) => {
    client._deliverReply({ type: 'reply', reqId: m.posts.findLast((p) => p.type === 'reconcile').reqId, kind: 'reconcile', claude: [], backends: [], ...content, ...(more ? { part: true } : { examined: [m.folder] }) });
    for (let i = 0; i < 6; i++) await nextTurn();
  };
  m.lastOf = (rows, ids) => ({ folder: m.folder, reply: { sessions: rows, seenIds: ids, seenFiles: [], reReadFiles: [], skippedIds: [], vanishedFolders: [], storeProjects: [],
    folderStamps: [{ folder: m.folder, projectPath: m.cwd, indexMtimeMs: 77 }], changed: true } });
  m.partOf = (rows) => ({ folder: m.folder, projectPath: m.cwd, reply: { sessions: rows, more: true } });
  return m;
}

test('a sweep in several messages is one sweep: settled with the last, and a folder stamped with the last', async () => {
  const m = byHand();
  let settled = false;
  client.postReconcile().then(() => { settled = true; });
  await m.answer({ claude: [m.partOf([m.row('a', 'walrus')])] }, true);
  assert.deepEqual([find('walrus'), settled, client._pendingSize(), m.stamp()], [['a'], false, 1, undefined]);
  await m.answer({ claude: [m.lastOf([m.row('b', 'heron')], ['a', 'b'])] });
  assert.deepEqual([find('walrus'), find('heron'), settled, client._pendingSize(), m.stamp()], [['a'], ['b'], true, 0, 77]);
});

test('a folder that was handed over again while a sweep was out is not released by it', async () => {
  const m = byHand();
  storeIndexer.lookAgain(m.folder, m.cwd);
  client.postReconcile();
  storeIndexer.lookAgain(m.folder, m.cwd);
  await m.answer({});
  assert.deepEqual(storeIndexer.handedOverSnapshot(), [m.folder]);
  client.postReconcile();
  assert.deepEqual(m.posts.at(-1).recheck, [m.folder], 'the next one looks into it');
  await m.answer({});
  assert.deepEqual(storeIndexer.handedOverSnapshot(), []);
});

test('a part that could not be written: nothing more of its folder or store is, and neither looks read', async () => {
  let broken = false;
  const m = byHand({ applyTurnReports: (entries) => { if (broken) throw new Error('SQLITE_FULL'); return turns.applyTurnReports(entries); } });
  client.postReconcile();
  broken = true;
  const cx = (id, text) => m.row(id, text, { backendId: 'codex', filePath: `<store>/${id}` });
  await m.answer({ claude: [m.partOf([m.row('a', 'walrus')])], backends: [{ backendId: 'codex', reply: { more: true, sessions: [cx('x', 'ibis')] } }] }, true);
  broken = false;
  await m.answer({ claude: [m.lastOf([m.row('b', 'heron')], ['a', 'b'])],
    backends: [{ backendId: 'codex', reply: { sessions: [cx('y', 'plover')], seenIds: ['x', 'y'], seenFiles: [], skippedIds: [], storeProjects: [], incomplete: false } }] });
  assert.deepEqual(['walrus', 'heron', 'ibis', 'plover'].map((w) => find(w)), [[], [], [], []]);
  assert.equal(m.stamp(), 0);
  assert.deepEqual(storeIndexer.handedOverSnapshot(), [m.folder]);
});

test('a part with a session that has to be read again: the folder does not look read', async () => {
  const m = byHand();
  client.postReconcile();
  const gap = { from: 3, base: 9, through: 10, turns: [] };
  await m.answer({ claude: [m.partOf([m.row('a', '', { searchTurns: gap, source: __filename })])] }, true);
  await m.answer({ claude: [m.lastOf([m.row('b', 'heron')], ['a', 'b'])] });
  assert.equal(m.stamp(), 0);
});

test('a session that several files of a store hold is not deleted with the one that is gone', async () => {
  const m = byHand();
  const cx = (file) => m.row('x', `text of ${file}`, { backendId: 'codex', filePath: path.join(m.root, file) });
  indexWrites.applyIndexResults({ sessions: [cx('old')], metricsMode: 'if-nonempty' });
  client.postReconcile();
  await m.answer({ backends: [{ backendId: 'codex', reply: { more: true, sessions: [cx('new')] } }] }, true);
  await m.answer({ backends: [{ backendId: 'codex', reply: { sessions: [], seenIds: ['x'], seenFiles: [path.join(m.root, 'new')], skippedIds: [], storeProjects: [], incomplete: false } }] });
  assert.deepEqual([find('text of new'), rowOf('x').filePath], [['x'], path.join(m.root, 'new')]);
});

test('nothing of a request is written once the worker it came from is gone', async () => {
  let writes = 0;
  const m = byHand({ applyTurnReports: (entries) => { if (++writes === 2) client.terminate(); return turns.applyTurnReports(entries); } });
  client.postReconcile();
  await m.answer({ claude: [m.lastOf([1, 2, 3, 4].map((n) => m.row(`s${n}`, words(`m${n}x`, 90000))), [])] });
  assert.equal(writes, 2);
  assert.ok(!m.stamp());
});

test('a long session that is deleted between two of its pieces is not written on, nor one whose piece does not fit', async () => {
  for (const what of ['deleted', 'gap']) {
    const m = machine();
    m.write(uuid(1), Array.from({ length: 6 }, (_, i) => said(m.cwd, 'user', words(`l${i}x`, 60000))));
    let pieces = 0;
    m.launch({ applyTurnReports: (entries) => {
      pieces += 1;
      if (what === 'gap' && pieces === 2) return { results: [{ result: 'gap' }], toIndex: 0, toRemove: 0 };
      const answer = turns.applyTurnReports(entries);
      if (what === 'deleted' && pieces === 2) { client.noteDeleted(uuid(1)); turns.deleteTurnSession(uuid(1)); }
      return answer;
    } });
    client._setTransport((msg) => setImmediate(() => { if (msg.type !== 'file') client._deliverReply(handleReconcile(msg, msg.type)); }));
    client.postReconcile();
    for (let i = 0; i < 40; i++) await nextTurn();
    assert.equal(pieces, 2, what);
    assert.equal(rowOf(uuid(1)) && rowOf(uuid(1)).parserVersion, null, what);
    client.terminate();
  }
});

test('two copies of the same age do not change places, and an owner that cannot be asked keeps its session', () => {
  const m = machine();
  const [a, b] = ['a', 'b'].map((n) => m.write(n, [said(m.cwd, 'user', n)]));
  for (const f of [a, b]) fs.utimesSync(f, new Date(1.7e12), new Date(1.7e12));
  const apply = (source, text, modified = new Date(1.7e12).toISOString()) => indexWrites.applyIndexResults({ sessions: [{ sessionId: 's', folder: m.folder, projectPath: m.cwd, summary: '', source, modified, parserVersion: 1,
    searchTurns: { from: 0, base: 0, through: 1, turns: [{ n: 1, position: 0, at: null, user: text, assistant: '', tools: {} }] } }] }).written.length;
  assert.deepEqual([apply(a, 'walrus'), apply(b, 'heron')], [1, 0]);
  const real = fs.statSync;
  fs.statSync = (f, ...rest) => { if (f === a) throw Object.assign(new Error('no'), { code: 'EACCES' }); return real(f, ...rest); };
  try { assert.equal(apply(b, 'heron', new Date(1.8e12).toISOString()), 0); } finally { fs.statSync = real; }
  assert.equal(apply(b, 'heron', new Date(1.8e12).toISOString()), 1, 'grown since: it takes over');
});

test('metrics a full read of Claude does not report any more are cleared', () => {
  const m = machine();
  const cleared = [];
  m.launch({ replaceSessionMetrics: (id, metrics) => cleared.push([id, metrics]) });
  m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  storeIndexer.refreshFolder(m.folder);
  assert.equal(cleared.length, 1);
  indexWrites.applyIndexResults({ sessions: [{ sessionId: 's', folder: 'f', summary: '', dailyMetrics: [] }] });
  assert.deepEqual(cleared[1], ['s', []]);
});

// ── A report that does not fit ───────────────────────────────────────────────────────────────────────────────────────

test('a lost report shows on the next append: the row loses its parser version, the folder its stamp, and the file is read in full at once', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  await m.sweep();
  let lose = false;
  const seen = [];
  const watched = (entries) => {
    const answer = lose ? { results: entries.map(() => ({ result: 'applied' })), toIndex: 0, toRemove: 0 } : turns.applyTurnReports(entries);
    return answer;
  };
  m.launch({ applyTurnReports: watched, upsertCachedSessions: (rows) => { sessions.upsertCachedSessions(rows); seen.push(rows.map((r) => r.parserVersion)[0]); } });
  await m.append(file, said(m.cwd, 'assistant', 'one'));
  lose = true;
  await m.append(file, said(m.cwd, 'user', 'the lost heron'));
  lose = false;
  assert.deepEqual(find('heron'), []);
  seen.length = 0;
  const stamps = [];
  client._setTransport(((deliver) => (msg) => { if (msg.forceChanges) stamps.push(m.stamp(), rowOf(uuid(1)).parserVersion); deliver(msg); })((msg) => {
    m.posts.push(msg);
    setImmediate(() => client._deliverReply(structuredClone(msg.type === 'file' ? handleFile(msg) : handleReconcile(msg, msg.type))));
  }));
  await m.append(file, said(m.cwd, 'user', 'ibis'));
  assert.deepEqual(seen, [null, VERSION], 'written as unread, then read in full');
  assert.equal(stamps[1], null, 'no scan would have skipped it');
  assert.equal(readAgain(m), 1, 'one full read');
  assert.deepEqual([find('heron'), find('ibis'), indexWrites.turnsMissing()], [[uuid(1)], [uuid(1)], 0]);
});

test('if the full read is lost as well, a sweep heals it: the folder is not stamped as read', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  await m.sweep();
  await m.append(file, said(m.cwd, 'assistant', 'one'));
  turns.deleteTurnSession(uuid(1));   // whatever lost it
  client._setTransport((msg) => { m.posts.push(msg); if (!msg.forceChanges) setImmediate(() => client._deliverReply(handleFile(msg))); });
  fs.appendFileSync(file, `${said(m.cwd, 'user', 'heron')}\n`);
  client.postFile(m.folder, path.relative(m.store, file));
  for (let i = 0; i < 5; i++) await nextTurn();
  assert.deepEqual([m.stamp(), rowOf(uuid(1)).parserVersion, indexWrites.turnsMissing()], [0, null, 1]);
  await m.launch().sweep();
  assert.deepEqual([find('walrus'), find('heron'), rowOf(uuid(1)).parserVersion], [[uuid(1)], [uuid(1)], VERSION]);
});

test('a session that never fits is asked for a few times and then left to the next launch, without another read', async () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  await m.sweep();
  m.launch({ applyTurnReports: (entries) => ({ results: entries.map(() => ({ result: 'gap' })), toIndex: 0, toRemove: 0 }) });
  await m.append(file, said(m.cwd, 'assistant', 'one'));
  assert.equal(readAgain(m), 3);
  assert.equal(indexWrites.turnsMissing(), 0, 'it holds nothing up');
  assert.equal(rowOf(uuid(1)).parserVersion, VERSION, 'no scan reads it for ever');
  assert.deepEqual(turns.cachedWithoutTurns().map((r) => r.sessionId), [uuid(1)], 'the check at the next launch finds it');
  await m.sweep();
  assert.equal(readAgain(m), 3);
});

test('a store without a single-file lane is swept again after a gap, once', async () => {
  const m = machine({ enabled: { codex: true } });
  const day = path.join(m.root, 'codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-01T10-00-00-${uuid(2)}.jsonl`);
  const line = (role, text) => `${j({ timestamp: '2026-01-01T10:00:00.000Z', type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } })}\n`;
  fs.writeFileSync(file, `${j({ timestamp: '2026-01-01T10:00:00.000Z', type: 'session_meta', payload: { id: uuid(2), cwd: m.cwd } })}\n${line('user', 'walrus')}`);
  await m.sweep();
  // Removed and brought back while the reader still remembers the file: it reports only what is new.
  sessions.deleteCachedSession(uuid(2));
  turns.deleteTurnSession(uuid(2));
  m.posts.length = 0;
  await m.sweep();
  assert.deepEqual(m.posts.map((p) => [p.type, p.roster.axisB, p.roster.claudeEnabled]), [['reconcile', ['codex'], true], ['reconcile', ['codex'], false]]);
  assert.deepEqual([find('walrus'), rowOf(uuid(2)).parserVersion], [[uuid(2)], codex.PARSER_SCHEMA_VERSION]);
});

test('a read that failed is noted after its row is written, and is no gap', async () => {
  const m = machine();
  const unread = { from: 1, base: 'unread', through: 'unread', turns: [] };
  indexWrites.applyIndexResults({ sessions: [{ sessionId: 'h', folder: 'f', projectPath: m.cwd, summary: 's', backendId: 'claude', parserVersion: 9, searchTurns: unread }] });
  assert.deepEqual(m.unread, [['h', 9]], 'the row was there when it was told');
  assert.equal(indexWrites.turnsMissing(), 0);
});

// ── Two transcripts of one session ───────────────────────────────────────────────────────────────────────────────────

test('two copies of one transcript: the one that grew last owns the session, whatever the order, and neither is read in full again', async () => {
  const m = machine();
  const cwds = ['aa', 'bb'].map((n) => path.join(m.root, n));
  const folders = cwds.map((c) => { fs.mkdirSync(c); return encodeProjectPath(c); });
  const old = m.write(uuid(1), [said(cwds[0], 'user', 'shared start'), said(cwds[0], 'user', 'walrus')], folders[0]);
  const young = m.write(uuid(1), [said(cwds[1], 'user', 'shared start'), said(cwds[1], 'user', 'heron')], folders[1]);
  const at = (file, s) => fs.utimesSync(file, new Date(1.8e12 + s * 1000), new Date(1.8e12 + s * 1000));
  const real = claudeReader.readSessionFileIncremental;
  let full = 0;
  claudeReader.readSessionFileIncremental = (...args) => { const res = real(...args); if (res && res.session.searchTurns.base === 0) full += 1; return res; };
  const owner = () => [rowOf(uuid(1)).folder, turns.getTurnSession(uuid(1)).source, find('walrus').length, find('heron').length];
  try {
    for (const [first, second] of [[0, 10], [10, 0]]) {
      db.exec('DELETE FROM search_session; DELETE FROM search_turn; DELETE FROM session_cache; DELETE FROM cache_meta;');
      at(old, first); at(young, second);
      const wanted = second > first ? [folders[1], young, 0, 1] : [folders[0], old, 1, 0];
      await m.launch().sweep();
      assert.deepEqual(owner(), wanted);
      full = 0;
      for (let i = 0; i < 4; i++) {
        for (const f of folders) sessions.setFolderMeta(f, null, 0);   // every folder is looked at again
        await m.sweep();
        assert.deepEqual(owner(), wanted, `sweep ${i}`);
      }
      assert.ok(full <= 1, `${full} full reads in four sweeps`);
    }
    // The other one grows: it takes over, with all of its text.
    fs.appendFileSync(young, `${said(cwds[1], 'user', 'ibis')}\n`);
    at(young, 20);
    await m.sweep();
    assert.deepEqual([...owner(), find('ibis').length], [folders[1], young, 0, 1, 1]);
    assert.equal(rowOf(uuid(1)).parserVersion, VERSION);
    // Now the first again, a moment later. Changing places costs a full read each time, so it has to wait, and is not forgotten.
    fs.appendFileSync(old, `${said(cwds[0], 'user', 'plover')}\n`);
    at(old, 30);
    full = 0;
    for (let i = 0; i < 3; i++) await m.sweep();
    assert.deepEqual([...owner(), find('plover').length], [folders[1], young, 0, 1, 0]);
    assert.ok(full <= 1);
    assert.equal(m.stamp(folders[0]), 0, 'every sweep looks at it again');
    const now = Date.now;
    try { Date.now = () => now() + 6 * 60000; await m.sweep(); } finally { Date.now = now; }
    assert.deepEqual([...owner(), find('plover').length], [folders[0], old, 1, 0, 1]);
    // The owner is deleted while the other lives on.
    fs.rmSync(old);
    client.postFile(folders[0], path.relative(m.store, old));
    await m.sweep();
    assert.deepEqual(owner(), [folders[1], young, 0, 1]);
  } finally { claudeReader.readSessionFileIncremental = real; }
  await healthy();
});

test('one transcript spelled in two ways is one transcript', () => {
  const m = machine();
  const file = m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  const row = (source, report) => ({ sessionId: uuid(1), folder: m.folder, projectPath: m.cwd, summary: 's', source, modified: fs.statSync(file).mtime.toISOString(), parserVersion: 1, searchTurns: report });
  const report = (text) => ({ from: 0, base: 0, through: text.length, turns: [{ n: 1, position: 0, at: null, user: text, assistant: '', tools: {} }] });
  indexWrites.applyIndexResults({ sessions: [row(file, report('walrus'))] });
  const respelled = path.join(m.store, m.folder) + path.sep + '.' + path.sep + path.basename(file);
  assert.equal(indexWrites.applyIndexResults({ sessions: [row(respelled, report('heron'))] }).written.length, 1);
  assert.deepEqual([find('walrus'), find('heron')], [[], [uuid(1)]]);
});

// ── Steps ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const inTurns = (tag, count, chars) => Array.from({ length: count }, (_, i) => ({ n: i + 1, position: i, at: null, user: words(`${tag}${i}q`, chars), assistant: '', tools: {} }));

test('a long report is stored in pieces: each replaces only its own turns, and an unfinished one looks unread', () => {
  machine();
  const full = { from: 0, base: 0, through: 77, turns: inTurns('a', 10, 1000) };
  assert.deepEqual(splitReport({ ...full, turns: [] }, 10), [{ ...full, turns: [] }], 'nothing to split');
  assert.equal(splitReport(full, 1e6).length, 1);
  const pieces = splitReport(full, 3000);
  assert.deepEqual(pieces.map((p) => [p.from, p.to, p.base, p.through, p.turns.length]), [[0, 3, 0, '', 3], [4, 6, '', '', 3], [7, 9, '', '', 3], [10, undefined, '', 77, 1]]);
  const store = (report) => turns.applyTurnReports([{ sessionId: 's', folder: 'f', title: 't', report }]).results[0].result;
  assert.equal(store(full), 'applied');
  const rows = () => db.prepare('SELECT rowid FROM search_turn ORDER BY turn').pluck().all();
  const before = rows();
  for (const p of pieces) assert.equal(store(p), 'applied');
  assert.deepEqual(rows(), before, 'the same text again: no row is touched by any piece');
  // Fewer turns than before, and cut short after the first piece.
  const shorter = splitReport({ from: 0, base: 0, through: 88, turns: inTurns('b', 6, 1000) }, 3000);
  assert.equal(store(shorter[0]), 'applied');
  assert.equal(turns.getTurn('s', 10).user, full.turns[9].user, 'what lies behind the piece stays');
  assert.equal(store({ from: 11, base: 77, through: 90, turns: [] }), 'gap', 'no report of a parser builds on it');
  sessions.upsertCachedSessions([{ sessionId: 's', folder: 'f', parserVersion: 1 }]);
  assert.deepEqual(turns.cachedWithoutTurns().map((r) => r.sessionId), ['s'], 'and the check at launch finds it');
  assert.equal(store(shorter[1]), 'applied');
  assert.deepEqual([turns.getTurnSession('s').turns, turns.getTurnSession('s').through], [6, 88]);
});

test('no write is larger than one step allows, whether many sessions or a long one', async () => {
  const m = machine();
  const sizes = [];
  m.launch({ applyTurnReports: (entries) => { sizes.push(entries.reduce((n, e) => n + e.report.turns.reduce((k, t) => k + t.user.length + t.assistant.length, 0), 0)); return turns.applyTurnReports(entries); } });
  for (let i = 1; i <= 12; i++) m.write(uuid(i), [said(m.cwd, 'user', words(`m${i}x`, 30000)), said(m.cwd, 'user', `marker${i}end`)]);
  m.write(uuid(50), Array.from({ length: 20 }, (_, i) => said(m.cwd, 'user', words(`l${i}x`, 30000))).concat(said(m.cwd, 'user', 'the very last walrus')));
  let ticks = 0;
  let ticking = true;
  (function tick() { if (ticking) { ticks++; setImmediate(tick); } })();
  await sessionCache.populateCacheViaWorker();
  ticking = false;
  assert.ok(Math.max(...sizes) <= STEP_CHARS, `largest write ${Math.max(...sizes)}`);
  assert.ok(sizes.length >= 10 && ticks > sizes.length, 'the main thread was free in between');
  await healthy();
  assert.deepEqual([find('very last walrus'), find('marker7end')], [[uuid(50)], [uuid(7)]]);
  assert.ok(m.stamp() > 0);
});

for (const lane of ['scan', 'reconcile', 'file']) {
  test(`a quit between two steps (${lane}): the folder does not look read, and the next launch finishes`, async () => {
    const m = machine();
    const files = Array.from({ length: 9 }, (_, i) => m.write(uuid(i + 1), [said(m.cwd, 'user', words(`m${i}x`, 60000)), said(m.cwd, 'user', `marker${i}end`)]));
    const long = m.write(uuid(50), Array.from({ length: 8 }, (_, i) => said(m.cwd, 'user', words(`l${i}x`, 60000))).concat(said(m.cwd, 'user', 'last walrus')));
    let writes = 0;
    const quit = () => { m.quitting = true; storeIndexer.terminateScanWorker(); client.terminate(); };
    m.launch({ applyTurnReports: (entries) => { const a = turns.applyTurnReports(entries); if (++writes === 3) setImmediate(quit); return a; } });
    if (lane === 'scan') await sessionCache.populateCacheViaWorker();
    else if (lane === 'reconcile') client.postReconcile();
    else client.postFile(m.folder, path.relative(m.store, long));
    for (let i = 0; i < 300 && !m.quitting; i++) await nextTurn();
    for (let i = 0; i < 10; i++) await nextTurn();
    assert.ok(writes >= 3 && writes < 9, `${writes} writes before the quit`);
    assert.ok(!m.stamp(), 'not stamped');
    await healthy();

    m.launch();
    await sessionCache.populateCacheViaWorker({ incremental: true });
    await m.sweep();
    assert.deepEqual([find('last walrus'), find('marker8end'), find('marker0end')], [[uuid(50)], [uuid(9)], [uuid(1)]]);
    assert.equal(sessions.getCachedByFolder(m.folder).length, files.length + 1);
    assert.deepEqual(turns.cachedWithoutTurns(), []);
    await healthy();
  });
}

test('a live append does not stamp a folder whose rows are still being written', async () => {
  const m = machine();
  for (let i = 1; i <= 6; i++) m.write(uuid(i), [said(m.cwd, 'user', words(`m${i}x`, 60000))]);
  let writes = 0;
  m.launch({
    applyTurnReports: (entries) => {
      if (++writes === 2) { storeIndexer.stampReadFolder(m.folder, m.cwd, getFolderIndexState(path.join(m.store, m.folder))); m.during = m.stamp(); }
      return turns.applyTurnReports(entries);
    },
  });
  sessions.setFolderMeta(m.folder, m.cwd, 1);
  await m.sweep();
  assert.equal(m.during, 1);
  assert.ok(m.stamp() > 0, 'and it is stamped once they are');
});

test('what is deleted or removed while its rows wait is not written', async () => {
  const m = machine();
  for (let i = 1; i <= 6; i++) m.write(uuid(i), [said(m.cwd, 'user', `${words(`m${i}x`, 60000)} marker${i}end`)]);
  let writes = 0;
  m.launch({ applyTurnReports: (entries) => { if (++writes === 2) client.noteDeleted(uuid(6)); return turns.applyTurnReports(entries); } });
  await m.sweep();
  assert.deepEqual([find('marker6end'), rowOf(uuid(6)), find('marker5end')], [[], null, [uuid(5)]]);

  db.exec('DELETE FROM session_cache; DELETE FROM cache_meta; DELETE FROM search_session; DELETE FROM search_turn;');
  writes = 0;
  m.launch({ applyTurnReports: (entries) => { if (++writes === 2) meta.setProjectState(m.cwd, { registered: 0, removedAt: new Date().toISOString() }); return turns.applyTurnReports(entries); } });
  await sessionCache.populateCacheViaWorker();
  assert.ok(sessions.getCachedByFolder(m.folder).length < 6);
  assert.equal(writes, 2);
  // Bringing it back reads what is missing: the folder is refreshed on the spot, as the register does it.
  meta.setProjectState(m.cwd, { registered: 1, removedAt: null });
  sessionCache.refreshFolder(m.folder);
  await m.settle();
  assert.deepEqual([find('marker6end'), sessions.getCachedByFolder(m.folder).length], [[uuid(6)], 6]);
});

test('a scan of a folder deletes what it did not find, of its own backend only, and leaves unchanged text alone', async () => {
  const m = machine();
  m.write(uuid(1), [said(m.cwd, 'user', 'walrus')]);
  const gone = m.write(uuid(2), [said(m.cwd, 'user', 'heron')]);
  await sessionCache.populateCacheViaWorker();
  const report = { from: 0, base: 0, through: 1, turns: [{ n: 1, position: 0, at: null, user: 'ibis', assistant: '', tools: {} }] };
  indexWrites.applyIndexResults({ sessions: [{ sessionId: 'cx', folder: m.folder, projectPath: m.cwd, summary: '', backendId: 'codex', parserVersion: 1, searchTurns: report }] });
  fs.rmSync(gone);
  const rows = db.prepare("SELECT t.rowid FROM search_turn t JOIN search_session s ON s.id = t.session WHERE s.sessionId = ?").pluck();
  const before = rows.all(uuid(1));
  await sessionCache.populateCacheViaWorker();
  assert.deepEqual([find('heron'), rowOf(uuid(2)), find('ibis'), find('walrus')], [[], null, ['cx'], [uuid(1)]]);
  assert.deepEqual(rows.all(uuid(1)), before, 'a rebuild compares and rewrites nothing that is the same');
  await healthy();
});

test('a folder that comes in several messages from the real scan worker loses nothing and deletes only what is gone', async () => {
  const m = machine();
  const count = PART_ROWS + 5;
  for (let i = 1; i <= count; i++) m.write(uuid(i), [said(m.cwd, 'user', `marker${i}end`)]);
  await sessionCache.populateCacheViaWorker();
  assert.equal(sessions.getCachedByFolder(m.folder).length, count);
  fs.rmSync(path.join(m.store, m.folder, `${uuid(3)}.jsonl`));
  await sessionCache.populateCacheViaWorker();
  assert.equal(sessions.getCachedByFolder(m.folder).length, count - 1);
  await healthy();
  assert.deepEqual([find('marker3end'), find(`marker${count}end`), find('marker1end')], [[], [uuid(count)], [uuid(1)]]);
});

test('steps: lanes take turns, a lane keeps its order, and a job that is stopped or throws does not hold the others', async () => {
  const runner = createStepRunner();
  const log = [];
  const ends = [];
  const job = (name, n) => (function* () { for (let i = 0; i < n; i++) { log.push(name + i); if (i < n - 1) yield; } })();
  runner.add('a', job('a', 3), { label: 'x', done: (e) => ends.push(['a', e]) });
  runner.add('a', job('b', 1), { label: 'x', done: (e) => ends.push(['b', e]) });
  runner.add('c', job('c', 2), { label: 'x', done: (e) => ends.push(['c', e]) });
  assert.deepEqual(log, [], 'nothing runs at once');
  for (let i = 0; i < 10; i++) await nextTurn();
  assert.deepEqual(log, ['a0', 'c0', 'a1', 'c1', 'a2', 'b0']);
  assert.deepEqual(ends.map(([n]) => n), ['c', 'a', 'b']);
  log.length = ends.length = 0;
  let stop = false;
  runner.add('a', job('d', 3), { label: 'x', now: true, stopped: () => stop, done: (e) => ends.push(['d', e]) });
  assert.deepEqual(log, ['d0'], 'an idle runner starts at once when asked');
  stop = true;
  runner.add('a', (function* () { throw new Error('boom'); })(), { label: 'x', now: true, done: (e) => ends.push(['e', e.error.message]) });
  for (let i = 0; i < 5; i++) await nextTurn();
  assert.deepEqual([log, ends], [['d0'], [['d', { stopped: true }], ['e', 'boom']]]);
});

test('steps: a `done` that throws does not stop the jobs behind it', () => {
  // The throw itself reaches nobody here, so the turns of the event loop are made by hand.
  const real = global.setImmediate;
  const queue = [];
  const ran = [];
  global.setImmediate = (fn) => { queue.push(fn); };
  try {
    const runner = createStepRunner();
    for (const n of [1, 2]) runner.add(`lane${n}`, (function* () { ran.push(n); })(), { label: 'x', done: () => { throw new Error('boom'); } });
    while (queue.length) { try { queue.shift()(); } catch (err) { if (err.message !== 'boom') throw err; } }
  } finally { global.setImmediate = real; }
  assert.deepEqual(ran, [1, 2]);
});

// ── The messages ────────────────────────────────────────────────────────────────────────────────────────────────────

test('no message carries more rows than main can unpack in passing, and what belongs to all of them comes with the last', () => {
  const row = (chars) => ({ searchTurns: { turns: [{ user: 'x'.repeat(chars), assistant: '' }] } });
  assert.deepEqual(partsOf([]).map((p) => p.length), [0], 'an empty list is still answered');
  assert.deepEqual(partsOf(Array.from({ length: PART_ROWS + 1 }, () => row(1))).map((p) => p.length), [PART_ROWS, 1]);
  assert.deepEqual(partsOf([row(10), row(PART_CHARS), row(5), row(5)]).map((p) => p.length), [1, 1, 2], 'one row is never split');

  const m = machine();
  for (let i = 1; i <= 5; i++) m.write(uuid(i), [said(m.cwd, 'user', 'start'), said(m.cwd, 'user', words(`m${i}x`, 400000))]);
  const parts = [];
  const request = { reqId: 7, roster: { claudeEnabled: true, axisB: [] }, roots: { claude: m.store }, folderMeta: {}, removedSet: [], snapshot: {} };
  const last = handleReconcile(request, 'reconcile', (p) => parts.push(p));
  assert.equal(parts.length, 2);
  const all = [...parts, last].flatMap((p) => p.claude);
  assert.deepEqual([...new Set(parts.map((p) => [p.part, p.reqId, p.kind].join()))], ['true,7,reconcile']);
  assert.deepEqual(all.map((c) => !!c.reply.more), [...all.slice(1).map(() => true), false]);
  assert.ok(all.slice(0, -1).every((c) => c.projectPath === m.cwd && !c.reply.folderStamps), 'a part names the project main asks about');
  assert.equal(all.at(-1).reply.seenIds.length, 5);
  assert.equal(all.reduce((n, c) => n + c.reply.sessions.length, 0), 5);
  claudeParse._fileReadState.clear();
  assert.equal(handleReconcile(request, 'reconcile').claude[0].reply.sessions.length, 5, 'without a way to post parts the answer holds everything');
});
