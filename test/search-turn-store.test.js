'use strict';
// #951: the sessions' index by turn. The REAL stores run on a database in memory: `./connection` is replaced before they load,
// because the real one opens the app's own database. Reports are written by hand here, and taken from the real accumulator where
// the two have to agree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
const connection = require.resolve('../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../src/db/schema').applySchema(db);
require('../src/db/migrations').runMigrations(db);
const store = require('../src/db/search-turn-store');
const { createTurnIndexRepair, createSearchIndexRepair } = require('../src/db/search-index-repair');
const { createSearchRepair } = require('../src/app/search-repair');
const { createTurnSearch, FTS_QUERY_MAX_CHARS } = require('../src/db/search-query-util');
const { createTurnText, diffTurns, readStoreTurns, turnsOf } = require('../src/backends/turn-text');

const repair = createTurnIndexRepair(db);
const { PART_CHARS, OVERLAP_CHARS, INLINE_CHARS, INLINE_ROWS } = store;
const NONE = { indexWithoutText: 0, textWithoutEntry: 0, entryWithoutText: 0, notIndexed: 0 };
const TABLES = ['search_session', 'search_turn', 'search_turn_text'];

const turn = (n, user, assistant = '', over) => ({ n, position: n * 100, at: `t${n}`, user, assistant, tools: {}, ...over });
const full = (through, turns) => ({ from: 0, base: 0, through, turns });
const delta = (base, through, from, turns) => ({ from, base, through, turns });
const apply = (sessionId, report, over) => store.applyTurnReports([{ sessionId, folder: 'f', title: `title ${sessionId}`, report, ...over }]);
const outcome = (...args) => apply(...args).results[0].result;
const find = (query, opts) => store.searchTurns({ query, ...opts });
const ids = (query, opts) => find(query, opts).map((h) => h.id).sort();
const filler = (over) => createSearchRepair({ repair, pause: async () => {}, log: { info() {}, warn(l) { throw new Error(l); } }, ...over });
const rowsOf = (sessionId) => db.prepare(`SELECT t.turn, t.part, t.rowid AS row FROM search_turn t JOIN search_session s ON s.id = t.session
  WHERE s.sessionId = ? ORDER BY 1, 2`).all(sessionId);
const dump = () => JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
function healthy() {
  db.prepare("INSERT INTO search_turn_fts(search_turn_fts, rank) VALUES('integrity-check', 1)").run();
  assert.deepEqual(repair.inspect(), NONE);
}
// Text without repetition: every word is its own.
const words = (tag, chars) => { let s = ''; for (let i = 0; s.length < chars; i++) s += `${tag}${i.toString(36)} `; return s.slice(0, chars); };

test.beforeEach(() => {
  db.exec(`${TABLES.map((t) => `DELETE FROM ${t};`).join('')} DELETE FROM session_cache;`);
  repair.clean(true);
});

test('a session without a transcript gets what is known of it, and never over an entry that is there', () => {
  apply('real', full(5, [turn(1, 'walrus')]));
  store.carryOver([['real', 'heron'], ['gone', 'heron'], ['bare', '']].map(([sessionId, body]) => ({ sessionId, folder: 'f', title: 'otter', body })));
  assert.deepEqual([ids('walrus'), ids('heron'), ids('otter')], [['real'], ['gone'], ['bare', 'gone']]);
  assert.deepEqual(['gone', 'bare'].map((id) => [store.getTurnSession(id).through, store.getTurnSession(id).source, store.getTurn(id, 0)?.assistant]),
    [['carried', null, 'heron'], ['carried', null, undefined]]);
  assert.equal(outcome('gone', delta(7, 9, 3, [])), 'gap', 'no report of a parser builds on it');
  assert.equal(outcome('gone', full(9, [turn(1, 'ibis')]), { source: 'back' }), 'applied');
  assert.deepEqual([ids('heron'), ids('ibis')], [[], ['gone']], 'a full one replaces it');
  healthy();
});

test('a full report always applies, any other only on the `through` it builds on', () => {
  assert.equal(outcome('a', delta(10, 20, 1, [turn(1, 'walrus')])), 'gap', 'nothing stored');
  assert.equal(store.getTurnSession('a'), null);
  assert.equal(outcome('a', full(10, [turn(1, 'walrus')])), 'applied');
  assert.equal(outcome('a', delta(10, 20, 1, [turn(1, 'walrus', 'heron'), turn(2, 'ibis')])), 'applied');
  const before = dump();
  assert.equal(outcome('a', delta(10, 30, 2, [turn(2, 'late older delta')]), { title: 'other', folder: 'g' }), 'gap');
  assert.equal(outcome('a', delta(25, 25, 3, [])), 'gap', 'an empty report on another base shows the loss too');
  assert.equal(dump(), before, 'a gap writes nothing, no title and no folder either');
  assert.equal(outcome('a', delta(20, 20, 3, [])), 'applied');
  assert.equal(dump(), before, 'nothing new writes nothing');
  assert.equal(outcome('a', full(5, [turn(1, 'plover')])), 'applied');
  assert.deepEqual([ids('walrus'), ids('ibis'), ids('plover')], [[], [], ['a']]);
  assert.equal(outcome('a', undefined), 'none');
  healthy();
});

test('`through` is compared as given: a number and its digits are two things', () => {
  apply('n', full(5, [turn(1, 'one')]));
  apply('s', full('5', [turn(1, 'one')]));
  assert.deepEqual([store.getTurnSession('n').through, store.getTurnSession('s').through], [5, '5']);
  assert.equal(outcome('n', delta('5', 6, 2, [])), 'gap');
  assert.equal(outcome('s', delta(5, '6', 2, [])), 'gap');
  assert.equal(outcome('n', delta(5, 6, 2, [turn(2, 'two')])), 'applied');
  assert.equal(outcome('s', delta('5', '6', 2, [turn(2, 'two')])), 'applied');
});

test('a read that failed is a gap and its mark is never stored', () => {
  const { report } = readStoreTurns(null, { from() { throw new Error('locked'); }, before() {} });
  assert.equal(outcome('a', report), 'gap');
  apply('a', full(1, [turn(1, 'walrus')]));
  assert.equal(outcome('a', report), 'gap');
  assert.equal(outcome('a', delta(1, report.through, 2, [])), 'gap');
  assert.equal(outcome('a', full(report.through, [])), 'gap');
  assert.equal(store.getTurnSession('a').through, 1);
});

test('a report without turns takes turns away when its `through` moved', () => {
  apply('a', full('x', [turn(1, 'walrus'), turn(2, 'heron'), turn(3, 'ibis')]));
  assert.equal(outcome('a', delta('x', 'y', 2, [])), 'applied');
  assert.deepEqual([ids('walrus'), ids('heron'), ids('ibis')], [['a'], [], []]);
  assert.equal(store.getTurnSession('a').turns, 1);
  apply('a', full('z', []));
  assert.deepEqual([ids('walrus'), store.getTurnSession('a').turns, find('title a')[0].turn], [[], 0, null]);
  healthy();
});

test('another transcript of the same id is neither applied nor a gap, and takes over only when told', () => {
  apply('a', full(10, [turn(1, 'walrus')]), { source: 'one' });
  const before = dump();
  for (let scan = 0; scan < 3; scan++) {
    for (const report of [full(10, [turn(1, 'heron')]), delta(10, 20, 2, [turn(2, 'heron')]), delta(3, 3, 2, [])]) {
      assert.deepEqual(apply('a', report, { source: 'two' }).results, [{ sessionId: 'a', result: 'foreign', source: 'one' }]);
    }
    assert.equal(outcome('a', delta(10, 10, 2, []), { source: 'one' }), 'applied', 'the owner keeps its place over several scans');
  }
  assert.equal(dump(), before);
  assert.equal(outcome('a', delta(10, 20, 2, [turn(2, 'heron')]), { source: 'two', takeOver: true }), 'gap', 'read equally far is not the same text');
  assert.equal(dump(), before);
  assert.equal(outcome('a', full(20, [turn(1, 'heron')]), { source: 'two', takeOver: true }), 'applied');
  assert.deepEqual([ids('walrus'), ids('heron'), store.getTurnSession('a').source], [[], ['a'], 'two']);
  assert.equal(outcome('a', delta(20, 20, 2, [])), 'applied', 'a caller that names no transcript is not asked');
  assert.equal(store.getTurnSession('a').source, 'two');
});

test('a write of many rows leaves the index work to the filler however short they are, and tells who runs it', () => {
  const told = [];
  store.setLeftOverListener((work) => told.push(work));
  try {
    const few = Array.from({ length: INLINE_ROWS - 1 }, (_, i) => turn(i + 1, 'walrus'));   // and the title
    assert.equal(apply('few', full(1, few)).toIndex, 0);
    assert.deepEqual(told, [], 'nothing left, nothing said');
    assert.equal(apply('many', full(1, [...few, turn(INLINE_ROWS, 'walrus')])).toIndex, INLINE_ROWS + 1);
    assert.deepEqual([ids('walrus'), told], [['few'], [{ toIndex: INLINE_ROWS + 1, toRemove: 0 }]]);
    apply('long', full(1, [turn(1, words('w', INLINE_CHARS - 1000))]));
    store.deleteTurnSession('long');
    store.updateTurnTitle('few', 'renamed');
    assert.equal(told.length, 1, 'a delete and a rename that did their own work say nothing');
  } finally { store.setLeftOverListener(() => {}); }
});

test('a cut turn marks its session as long as that turn is stored', () => {
  const cut = (n) => turn(n, 'walrus', '', { truncated: true });
  const mark = () => store.getTurnSession('a').truncated;
  apply('a', full(1, [turn(0, '', 'intro'), cut(1), turn(2, 'heron')]));
  assert.equal(mark(), 1);
  apply('a', delta(1, 2, 2, [turn(2, 'heron'), cut(3)]));
  assert.equal(mark(), 1);
  apply('a', delta(2, 3, 1, [turn(1, 'walrus'), cut(2)]));
  assert.equal(mark(), 2);
  apply('a', delta(3, 4, 2, []));
  assert.equal(mark(), null);
  apply('a', full(1, [{ ...cut(0), user: '' }]));
  assert.equal(mark(), 0, 'turn 0 counts');
});

test('a part whose text did not change keeps its row; its facts are brought up to date', () => {
  const long = words('w', PART_CHARS * 2 + 500);
  apply('a', full(1, [turn(1, 'first'), turn(2, 'q', long, { tools: { Read: 1 } })]));
  const before = rowsOf('a');
  assert.deepEqual(before.map((r) => `${r.turn}/${r.part}`), ['-1/0', '1/0', '2/0', '2/1', '2/2']);
  const answer = apply('a', delta(1, 2, 2, [turn(2, 'q', `${long} walrus`, { tools: { Read: 2 } })]));
  assert.deepEqual([answer.toIndex, answer.toRemove], [0, 0], 'a growing turn is searchable at once');
  assert.deepEqual(rowsOf('a').map((r, i) => r.row === before[i].row), [true, true, true, true, false]);
  assert.deepEqual([store.getTurn('a', 2).tools, find('walrus')[0].turn], [{ Read: 2 }, 2]);
  const again = dump();
  apply('a', full(2, [turn(1, 'first'), turn(2, 'q', `${long} walrus`, { tools: { Read: 2 } })]));
  assert.equal(dump(), again, 'a rebuild of an unchanged session writes nothing');
  healthy();
});

test('both sides come back exactly, over several parts and across a split character', () => {
  const face = '\u{1F600}';
  const texts = ['', 'q', words('u', PART_CHARS), words('u', PART_CHARS * 2 + 10), face.repeat(PART_CHARS), `x${face.repeat(PART_CHARS)}`,
    'a'.repeat(PART_CHARS - 1) + face + 'b'.repeat(50), 'a'.repeat(PART_CHARS - OVERLAP_CHARS - 1) + face + 'b'.repeat(500), '\n\n', 'end\n\n'];
  let n = 0;
  for (const user of texts) {
    for (const assistant of texts) {
      if (!user && !assistant) continue;
      n += 1;
      apply('a', full(n, [turn(1, user, assistant)]));
      const got = store.getTurn('a', 1);
      assert.ok(got.user === user && got.assistant === assistant, `pair ${n}`);
      for (const p of store.splitParts(user + assistant)) assert.ok(p.isWellFormed() && p.length <= PART_CHARS);
    }
  }
  const half = 'broken \ud83d here';
  apply('a', full('h', [turn(1, half)]));
  const before = dump();
  apply('a', full('h', [turn(1, half)]));
  assert.equal(dump(), before, 'half a character does not make every report look new');
});

test('the longest query is found across every cut between two parts, once', async () => {
  const text = words('w', PART_CHARS * 3);
  apply('a', full(1, [turn(1, text)]));
  await filler().run();
  for (let at = PART_CHARS - FTS_QUERY_MAX_CHARS - 2; at <= PART_CHARS + 2; at++) {
    const query = text.slice(at, at + FTS_QUERY_MAX_CHARS);
    assert.deepEqual(find(query).map((h) => [h.id, h.turn]), [['a', 1]], `at ${at}`);
  }
});

test('one result per session, with its best turn, and `title` only when no turn matches', () => {
  apply('a', full(1, [turn(1, `walrus ${words('x', 3000)}`), turn(2, 'walrus'), turn(3, `walrus ${words('y', 3000)}`)]), { title: 'walrus' });
  apply('b', full(1, [turn(1, 'heron')]), { title: 'the walrus and the carpenter' });
  apply('c', full(1, [turn(0, '', 'walrus before the first prompt')]), { title: '' });
  const hits = find('Walrus');
  assert.equal(hits.length, 3);
  const by = Object.fromEntries(hits.map((h) => [h.id, h]));
  assert.deepEqual([by.a.turn, by.a.matchIn, by.a.snippet], [2, 'text', 'walrus']);
  assert.deepEqual([by.b.turn, by.b.matchIn, by.b.snippet], [null, 'title', 'the walrus and the carpenter']);
  assert.deepEqual([by.c.turn, by.c.matchIn], [0, 'text']);
  assert.deepEqual(find('walrus', { titleOnly: true }).map((h) => [h.id, h.turn]).sort(), [['a', null], ['b', null]]);
  assert.deepEqual(find('walrus', { limit: 1 }), hits.slice(0, 1), 'the limit counts sessions and keeps the best');
  assert.deepEqual(ids('walrus', { ids: JSON.stringify(['b', 'c', 'gone']) }), ['b', 'c']);
  assert.deepEqual(ids('walrus', { ids: '[]' }), []);
  assert.deepEqual(find('a "quoted" word'), []);
});

test('the best session comes first and the limit keeps it, whatever was stored first', () => {
  apply('weak', full(1, [turn(1, `walrus ${words('x', 6000)}`)]));
  apply('middle', full(1, [turn(1, `walrus ${words('y', 1000)}`)]));
  apply('best', full(1, [turn(1, 'walrus')]));
  assert.deepEqual(find('walrus').map((h) => h.id), ['best', 'middle', 'weak']);
  assert.deepEqual(find('walrus', { limit: 1 }).map((h) => h.id), ['best']);
});

test('a title that outranks its turn does not replace the turn\'s excerpt', () => {
  apply('a', full(1, [turn(4, `far from the title, a walrus sleeps ${words('x', 3000)}`)]), { title: 'walrus' });
  const [hit] = find('walrus');
  assert.deepEqual([hit.turn, hit.matchIn], [4, 'text']);
  assert.match(hit.snippet, /^far from the title, a walrus sleeps/);
});

test('a hit and its text are one snapshot: a write in between takes nothing away', (t) => {
  apply('a', full(1, [turn(1, 'walrus sleeps')]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-search-'));
  const file = path.join(dir, 'copy.db');
  fs.writeFileSync(file, db.serialize());
  const main = new Database(file);
  main.pragma('journal_mode = WAL');
  const worker = new Database(file, { readonly: true });
  t.after(() => { worker.close(); main.close(); fs.rmSync(dir, { recursive: true }); });
  // Main takes the row away as soon as the worker's first statement is done.
  let written = 0;
  const watched = { prepare(text) {
    const stmt = worker.prepare(text);
    const thenWrite = (method) => (...args) => {
      const answer = stmt[method](...args);
      if (!written) written = main.prepare('DELETE FROM search_turn_text').run().changes;
      return answer;
    };
    return { all: thenWrite('all'), get: thenWrite('get') };
  } };
  assert.deepEqual(createTurnSearch(watched)({ query: 'walrus' }), [{ id: 'a', turn: 1, matchIn: 'text', snippet: 'walrus sleeps' }]);
  assert.equal(written, 2, 'the write did happen');
  // Now the text is really gone, and the same connection says so.
  assert.throws(() => createTurnSearch(worker)({ query: 'walrus' }), { code: 'SQLITE_CORRUPT_VTAB' });
});

test('a hit without its text is damage: the search fails with the code that starts the repair', async () => {
  apply('a', full(1, [turn(1, 'walrus')]));
  apply('b', full(1, [turn(1, 'walrus')]));
  db.prepare('DELETE FROM search_turn_text WHERE rowid = ?').run(rowsOf('a').at(-1).row);
  let code = null;
  try { find('walrus'); } catch (err) { code = err.code; }
  assert.equal(code, 'SQLITE_CORRUPT_VTAB', 'the other hit is not handed out as if it were all');
  const r = filler({ log: { info() {}, warn() {} } });
  r.noteFailure(code);
  await r.run();
  healthy();
  assert.deepEqual(ids('walrus'), ['b']);
});

test('a bound to some sessions is part of the query: others cannot use up the limit', () => {
  for (let i = 0; i < 20; i++) apply(`other${i}`, full(1, [turn(1, 'walrus')]));
  apply('mine', full(1, [turn(1, `walrus ${words('z', 9000)}`)]));
  assert.deepEqual(ids('walrus', { ids: '["mine"]', limit: 1 }), ['mine']);
});

test('a rename moves the title row alone', () => {
  apply('a', full(1, [turn(1, 'heron')]));
  const before = rowsOf('a');
  store.updateTurnTitle('a', 'renamed otter');
  store.updateTurnTitle('nobody', 'renamed otter');
  assert.deepEqual([ids('otter'), ids('title a')], [['a'], []]);
  assert.deepEqual(rowsOf('a').filter((r) => r.turn >= 0), before.filter((r) => r.turn >= 0));
  const same = dump();
  store.updateTurnTitle('a', 'renamed otter');
  assert.equal(outcome('a', delta(1, 1, 2, []), { title: undefined }), 'applied');
  assert.equal(dump(), same, 'the same title, or none given, writes nothing');
  assert.equal(outcome('a', delta(1, 1, 2, []), { title: 'third plover', folder: 'g' }), 'applied');
  assert.deepEqual([ids('plover'), store.getTurnSession('a').folder], [['a'], 'g'], 'an empty report still carries title and folder');
  store.updateTurnTitle('a', '');
  assert.deepEqual(rowsOf('a').map((r) => r.turn), [1]);
  healthy();
});

test('a turn is found by its number and by its position', () => {
  apply('a', full(1, [turn(0, '', 'intro', { position: 0 }), turn(1, 'q', words('w', PART_CHARS + 9), { position: 7, tools: { Bash: 3 } }), turn(2, 'r', '', { position: '7' })]));
  assert.deepEqual([store.findTurnAt('a', 0), store.findTurnAt('a', 7), store.findTurnAt('a', '7'), store.findTurnAt('a', 8), store.findTurnAt('b', 7)], [null, 1, 2, null, null], 'nothing opened turn 0');
  assert.deepEqual([store.findTurnAt('a', 7, 't1'), store.findTurnAt('a', 7, 't9'), store.findTurnAt('a', 7, null)], [1, null, null], 'and its time, when it is given');
  assert.deepEqual([store.hasTurn('a', 0), store.hasTurn('a', 2), store.hasTurn('a', 3), store.hasTurn('b', 1)], [true, true, false, false]);
  assert.deepEqual(store.getTurn('a', 0), { n: 0, position: 0, at: 't0', user: '', assistant: 'intro', tools: {} });
  assert.deepEqual([store.getTurn('a', 1).position, store.getTurn('a', 1).tools, store.getTurn('a', 2).position], [7, { Bash: 3 }, '7']);
  assert.deepEqual([store.getTurn('a', 3), store.getTurn('a', -1), store.getTurn('b', 1)], [null, null, null]);
});

function cached(rows) {
  for (const [id, backend] of rows) db.prepare("INSERT INTO session_cache(sessionId, folder, backendId) VALUES (?, 'f', ?)").run(id, backend);
}

test('deletes by session, folder and scope, an orphan of `except` included', () => {
  const fill = () => { for (const id of ['x', 'y', 'nul', 'orphan']) apply(id, full(1, [turn(1, 'walrus')])); apply('g', full(1, [turn(1, 'walrus')]), { folder: 'g' }); };
  cached([['x', 'codex'], ['y', 'pi'], ['nul', null]]);
  fill();
  store.deleteTurnFolder('f', { only: ['codex'] });
  assert.deepEqual(ids('walrus'), ['g', 'nul', 'orphan', 'y']);
  fill();
  store.deleteTurnFolder('f', { except: ['codex', 'pi'] });
  assert.deepEqual(ids('walrus'), ['g', 'x', 'y']);
  fill();
  store.deleteTurnFolder('f', { only: ['claude'] });
  assert.deepEqual(ids('walrus'), ['g', 'orphan', 'x', 'y'], 'a row without a backend is Claude\'s');
  store.deleteTurnSession('g');
  store.deleteTurnSession('nobody');
  store.deleteTurnFolder('f');
  assert.deepEqual(ids('walrus'), []);
  healthy();
  assert.equal(db.prepare('SELECT count(*) FROM search_turn_text').pluck().get(), 0);
});

const LONG = PART_CHARS * 6;

test('a large write waits for the filler, and a large delete is out of the results at once', async () => {
  const answer = apply('a', full(1, [turn(1, 'walrus', words('w', LONG))]));
  assert.equal(answer.toIndex, rowsOf('a').length);
  assert.deepEqual(ids('walrus'), []);
  const r = filler();
  r.resume();
  assert.equal(r.isIndexing(), true);
  await r.run();
  assert.equal(r.isIndexing(), false);
  healthy();
  assert.deepEqual(ids('walrus'), ['a']);

  assert.ok(store.deleteTurnSession('a').toRemove > 5);
  assert.deepEqual(ids('walrus'), []);
  assert.ok(repair.inspect().textWithoutEntry > 5);
  r.resume();
  assert.equal(r.isIndexing(), false, 'what is left to take out does not make an answer partial');
  // The session comes back while its old rows wait.
  apply('a', full(1, [turn(1, 'walrus again')]));
  assert.deepEqual(ids('walrus'), ['a']);
  await r.run();
  healthy();
  assert.equal(db.prepare('SELECT count(*) FROM search_turn_text').pluck().get(), 2);
});

test('a row that waits is replaced, renamed and deleted without touching the index', async () => {
  const small = (id) => ({ sessionId: id, folder: 'f', title: `title ${id}`, report: full(1, [turn(1, 'heron')]) });
  const { toIndex } = store.applyTurnReports([small('a'), small('b'), { ...small('c'), report: full(1, [turn(1, words('w', LONG))]) }]);
  assert.ok(toIndex > 6);
  assert.equal(outcome('a', delta(1, 2, 1, [turn(1, 'ibis')])), 'applied');
  store.updateTurnTitle('a', 'renamed otter');
  store.deleteTurnSession('b');
  assert.equal(repair.inspect().textWithoutEntry, 0, 'text the index never held goes at once');
  const held = () => db.prepare('SELECT count(*) FROM search_turn_fts_docsize').pluck().get();
  assert.equal(held(), 2, 'the new turn and the new title');
  await filler().run();
  healthy();
  assert.deepEqual([ids('heron'), ids('ibis'), ids('otter')], [[], ['a'], ['a']]);
});

test('a session that comes twice in one call leaves nothing of its first report', () => {
  const entry = (word) => ({ sessionId: 'a', folder: 'f', title: `title ${word}`, report: full(1, [turn(1, word)]) });
  const { results, toIndex } = store.applyTurnReports([entry('walrus'), entry('heron')]);
  assert.deepEqual([results.map((r) => r.result), toIndex], [['applied', 'applied'], 0]);
  assert.deepEqual([ids('walrus'), ids('heron')], [[], ['a']]);
  healthy();
  assert.equal(db.prepare('SELECT count(*) FROM search_turn_fts_docsize').pluck().get(), 2);
});

test('while deleted texts are taken out, a search is not partial', async () => {
  apply('a', full(1, [turn(1, words('w', LONG))]));
  await filler().run();
  store.deleteTurnSession('a');
  const seen = [];
  const set = { ...repair, removeNext: (n) => { seen.push(r.isIndexing()); const done = repair.removeNext(n); seen.push(r.isIndexing()); return done; } };
  const r = filler({ repair: set, pause: async () => { seen.push(r.isIndexing()); } });
  await r.run();
  assert.ok(seen.length > 8);
  assert.ok(seen.every((partial) => partial === false));
  healthy();
});

test('an answer stays partial until every index set is filled', async () => {
  let waiting = 2;
  const still = { inspect: () => ({ ...NONE, notIndexed: waiting }), clean() {}, indexNext: () => (waiting ? (waiting -= 1, 1) : 0) };
  for (const order of ['first', 'last']) {
    waiting = 2;
    const calm = { inspect: () => NONE, clean() {}, indexNext: () => 0 };
    const r = filler({ repair: order === 'first' ? [still, calm] : [calm, still], pause: async () => { if (waiting) assert.equal(r.isIndexing(), true, order); } });
    r.resume();
    assert.equal(r.isIndexing(), true, order);
    await r.run();
    assert.equal(r.isIndexing(), false, order);
  }
});

test('an answer is partial for the index set it came from', () => {
  const waiting = (n) => ({ inspect: () => ({ ...NONE, notIndexed: n }) });
  const [plans, sessions] = [waiting(0), waiting(2)];
  const r = createSearchRepair({ repair: [plans, sessions], pause: () => new Promise(() => {}), log: {} });
  r.resume();
  assert.deepEqual([r.isIndexing(plans), r.isIndexing(sessions), r.isIndexing()], [false, true, true]);
});

test('one slice stays one slice, in and out of the index', () => {
  apply('a', full(1, [turn(1, words('w', LONG))]));
  assert.equal(repair.indexNext(60000), 2);
  while (repair.indexNext(60000)) { /* on */ }
  store.deleteTurnSession('a');
  assert.equal(repair.removeNext(60000), 2);
});

test('a quit between any two slices loses nothing', async () => {
  const load = () => {
    apply('a', full(1, [turn(1, 'walrus', words('w', LONG))]));
    apply('b', full(1, [turn(1, 'heron')]));
    while (repair.indexNext(60000)) { /* on */ }
    store.deleteTurnSession('a');                                       // to take out
    apply('c', full(1, [turn(1, 'plover', words('v', LONG))]));         // to index
  };
  let cuts = 0;
  for (let stop = 1; ; stop++) {
    db.exec(TABLES.map((t) => `DELETE FROM ${t};`).join(''));
    repair.clean(true);
    load();
    let step = 0;
    await filler({ pause: async () => { step += 1; }, getAppQuitting: () => step >= stop }).run();
    if (step < stop) break;
    cuts += 1;
    assert.deepEqual([ids('walrus'), ids('heron')], [[], ['b']], `after ${stop}`);
    assert.equal(repair.inspect().indexWithoutText, 0);
    store.updateTurnTitle('b', 'between two launches');
    await filler().run();
    healthy();
    assert.deepEqual([ids('plover'), ids('between'), ids('walrus')], [['c'], ['b'], []], `after ${stop}`);
  }
  assert.ok(cuts > 8, `${cuts} places to stop at`);
});

test('a write that fails half way changes nothing, and a busy one is tried again as a whole', () => {
  apply('a', full(1, [turn(1, 'walrus'), turn(2, 'heron')]));
  const before = dump();
  for (const [table, event] of [['search_turn_text', 'DELETE'], ['search_turn_text', 'INSERT'], ['search_session', 'UPDATE']]) {
    db.exec(`CREATE TRIGGER boom BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    try { assert.throws(() => apply('a', delta(1, 2, 2, [turn(2, 'ibis')])), /interrupted/); } finally { db.exec('DROP TRIGGER boom'); }
    assert.equal(dump(), before);
    healthy();
  }
  db.exec("CREATE TRIGGER boom BEFORE DELETE ON search_session BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  try {
    assert.throws(() => store.deleteTurnSession('a'), /interrupted/);
    assert.throws(() => store.deleteTurnFolder('f'), /interrupted/);
  } finally { db.exec('DROP TRIGGER boom'); }
  assert.equal(dump(), before);
  let failures = 1;
  db.function('busy_once', { deterministic: false }, () => { if (failures-- > 0) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); return 1; });
  db.exec('CREATE TRIGGER busy BEFORE UPDATE ON search_session BEGIN SELECT busy_once(); END');
  try { assert.equal(outcome('a', delta(1, 2, 2, [turn(2, 'ibis')])), 'applied'); } finally { db.exec('DROP TRIGGER busy'); }
  assert.deepEqual([ids('heron'), ids('ibis')], [[], ['a']]);
  healthy();
});

test('damage in one index set is repaired without touching the other', async () => {
  require('../src/db/search-store').upsertSearchEntries([{ id: 'p', type: 'plan', title: 'plan', body: 'walrus plan' }]);
  apply('a', full(1, [turn(1, 'walrus')]));
  apply('b', full(1, [turn(1, 'heron')]));
  db.prepare('DELETE FROM search_turn_text WHERE rowid = ?').run(rowsOf('a').at(-1).row);
  assert.deepEqual(repair.inspect(), { ...NONE, indexWithoutText: 1, entryWithoutText: 1 });
  const lines = [];
  const old = createSearchIndexRepair(db);
  const cleaned = [];
  const spy = (name, set) => ({ ...set, clean: (whole) => { cleaned.push([name, whole]); return set.clean(whole); } });
  await createSearchRepair({ repair: [spy('plans', old), spy('turns', repair)], pause: async () => {}, log: { info: (l) => lines.push(l), warn: (l) => lines.push(l) } }).run();
  assert.deepEqual(cleaned, [['turns', true]]);
  assert.match(lines.join('\n'), /^\[search-repair\] rebuilt in/);
  healthy();
  assert.deepEqual([ids('heron'), store.getTurnSession('a')], [['b'], null], 'a session with a hole is gone, so it is read again');
});

test('the merge goes in steps, ends, and changes no answer', async () => {
  for (let i = 0; i < 40; i++) apply(`s${i}`, full(1, [turn(1, 'walrus', words(`m${i}`, 20000))]));
  const segments = () => db.prepare('SELECT count(DISTINCT segid) FROM search_turn_fts_idx').pluck().get();
  const before = find('walrus');
  assert.ok(segments() > 1);
  let steps = 0;
  while (repair.mergeNext(steps === 0, 20)) steps += 1;
  assert.ok(steps > 3, `${steps} steps`);
  assert.equal(segments(), 1);
  assert.deepEqual(find('walrus'), before);
  assert.equal(repair.mergeNext(true, 20), false, 'a merged index is left alone');
  healthy();
  let merges = 0;
  const set = { ...repair, mergeNext: () => { merges += 1; return merges < 3; } };
  await filler({ repair: set }).run({ merge: false });
  assert.equal(merges, 0);
  await filler({ repair: set }).run();
  assert.equal(merges, 3);
});

test('the reports of the real accumulator and the real diff keep the store equal to a full read', () => {
  const messages = [];
  for (let i = 0; i < 12; i++) messages.push({ message: { role: i % 3 ? 'assistant' : 'user', text: `line ${i} ${words(`k${i}`, i === 7 ? PART_CHARS : 40)}`, at: i, tools: i % 3 ? ['Read'] : [] }, position: i * 10 });
  const wanted = (n) => turnsOf(messages.slice(0, n)).map(({ truncated, ...t }) => t);
  const acc = createTurnText();
  let sent = null;
  messages.forEach(({ message, position }, i) => {
    acc.add(message, position);
    const byHash = diffTurns(sent, turnsOf(messages.slice(0, i + 1)));
    sent = byHash.sent;
    assert.equal(outcome('bytes', acc.report((i + 1) * 10)), 'applied');
    assert.equal(outcome('hash', byHash.report), 'applied');
    for (const id of ['bytes', 'hash']) {
      const { turns } = store.getTurnSession(id);
      assert.deepEqual(Array.from({ length: turns }, (_, t) => store.getTurn(id, t + 1)), wanted(i + 1));
    }
  });
  const back = diffTurns(sent, turnsOf(messages.slice(0, 5)));
  assert.equal(outcome('hash', back.report), 'applied');
  assert.deepEqual([store.getTurnSession('hash').turns, store.getTurn('hash', 2)], [2, wanted(5)[1]]);
});

test('the search prepares on first use, so a database without the turn tables still opens', () => {
  const old = new Database(':memory:');
  const search = createTurnSearch(old);
  assert.throws(() => search({ query: 'walrus' }), /no such table/);
  old.close();
});
