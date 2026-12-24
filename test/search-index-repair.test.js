'use strict';
// #959: the search tables stay in step whatever interrupts a write, a damaged index is found and repaired, and a repair
// that is running gets along with ordinary writes. The REAL store runs on a database in memory: `./connection` is replaced
// before it loads, because the real one opens the app's own database.
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { createSearchIndexRepair } = require('../src/db/search-index-repair');
const { createSearchRepair } = require('../src/app/search-repair');

const db = new Database(':memory:');
const stub = (file, exports) => { const f = require.resolve(file); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
stub('../src/db/connection', { db });
const store = require('../src/db/search-store');
const repair = createSearchIndexRepair(db);

const NONE = { indexWithoutText: 0, textWithoutEntry: 0, entryWithoutText: 0, notIndexed: 0 };
const entry = (id, body, over) => ({ id, type: 'plan', folder: 'f', title: `title ${id}`, body, ...over });
const ids = (query) => store.searchByType('plan', query).map((r) => r.id).sort();
const healthy = () => { db.prepare("INSERT INTO search_fts(search_fts, rank) VALUES('integrity-check', 1)").run(); assert.deepEqual(repair.inspect(), NONE); };
const rowOf = (id) => db.prepare('SELECT rowid FROM search_map WHERE id = ?').pluck().get(id);

test.beforeEach(() => {
  repair.clean(true);
  db.exec('DELETE FROM search_map; DELETE FROM search_content;');
  store.upsertSearchEntries([entry('a', 'alpha walrus'), entry('b', 'bravo walrus'), entry('c', 'charlie penguin', { folder: 'g' })]);
});

test('ordinary writes keep the three tables in step', () => {
  store.upsertSearchEntries([entry('a', 'alpha again'), entry('n', 'november walrus', { type: 'note' })]);
  healthy();
  assert.deepEqual([ids('walrus'), ids('again')], [['b'], ['a']]);
  store.deleteSearchType('plan');
  healthy();
  assert.deepEqual([ids('walrus'), store.searchByType('note', 'walrus').map((r) => r.id)], [[], ['n']]);
});

test('the sessions of an older version go in one piece; the plans stay and are indexed again by the filler (#951)', async () => {
  assert.equal(store.hasSearchSessions(), false);
  store.upsertSearchEntries([entry('s1', 'sierra walrus', { type: 'session' }), entry('s2', 'sierra heron', { type: 'session' })]);
  db.prepare("INSERT INTO search_content(rowid, body) VALUES (900, 'text nothing points at')").run();
  assert.equal(store.hasSearchSessions(), true);
  store.emptySearchSessions();
  assert.equal(store.hasSearchSessions(), false);
  assert.deepEqual(repair.inspect(), { ...NONE, notIndexed: 3 }, 'nothing but plans, all of them waiting');
  await createSearchRepair({ repair, pause: async () => {}, log: { info() {}, warn() {} } }).run({ merge: false });
  healthy();
  assert.deepEqual([ids('walrus'), ids('sierra'), ids('penguin')], [['a', 'b'], [], ['c']]);
});

test('a write that fails half way changes nothing, in every kind of write', () => {
  store.upsertSearchEntries([entry('s', 'sierra walrus', { type: 'session' })]);
  for (const table of ['search_content', 'search_map']) {
    db.exec(`CREATE TRIGGER boom BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    try {
      assert.throws(() => store.emptySearchSessions(), /interrupted/);
      assert.throws(() => store.deleteSearchType('plan'), /interrupted/);
      assert.throws(() => store.upsertSearchEntries([entry('a', 'other')]), /interrupted/);
    } finally { db.exec('DROP TRIGGER boom'); }
    healthy();
    assert.deepEqual([ids('walrus'), store.hasSearchSessions()], [['a', 'b'], true]);
  }
});

test('a busy database retries the whole write, not the half that was left', () => {
  let failures = 1;
  db.function('maybe_busy', { deterministic: false }, () => { if (failures-- > 0) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); return 1; });
  db.exec('CREATE TRIGGER busy BEFORE DELETE ON search_content BEGIN SELECT maybe_busy(); END');
  try { store.deleteSearchType('plan'); } finally { db.exec('DROP TRIGGER busy'); }
  healthy();
  assert.deepEqual(ids('walrus'), []);
});

// The damage found on a real database: an index row whose text is gone, and text that nothing points at.
function damage() {
  const [a, b] = [rowOf('a'), rowOf('b')];
  db.prepare('DELETE FROM search_content WHERE rowid = ?').run(a);
  db.prepare('DELETE FROM search_map WHERE rowid IN (?, ?)').run(a, b);
}

test('a damaged index is recognised, and after the repair every search answers', async () => {
  damage();
  assert.deepEqual(repair.inspect(), { ...NONE, indexWithoutText: 1, textWithoutEntry: 1 });
  const lines = [];
  const r = createSearchRepair({ repair, pause: async () => {}, log: { info: (l) => lines.push(l), warn: (l) => lines.push(l) } });
  await r.run();
  healthy();
  assert.deepEqual(ids('walrus'), []);
  assert.deepEqual(ids('penguin'), ['c']);
  assert.match(lines.join('\n'), /rebuilt in .* 1 rows indexed/);
  await r.run();
  assert.equal(lines.length, 1, 'a healthy index is left alone and says nothing');
});

test('writes during a rebuild are safe, and a rebuild cut short goes on at the next launch', async () => {
  damage();
  store.upsertSearchEntries([entry('d', 'delta heron'), entry('e', 'echo heron'), entry('g', 'golf heron'), entry('h', 'hotel heron')]);
  let quitting = false;
  let step = 0;
  const log = { info() {}, warn(l) { throw new Error(l); } };
  const make = (pause) => createSearchRepair({ repair: { ...repair, indexNext: () => repair.indexNext(1) }, getAppQuitting: () => quitting, log, pause });
  const first = make(async () => {
    step += 1;
    if (step === 1) {
      assert.equal(first.isIndexing(), true);
      store.upsertSearchEntries([entry('d', 'delta gone'), entry('e', 'echo heron', { title: 'renamed plover' })]);   // not indexed yet
      store.upsertSearchEntries([entry('g', 'golf ibis')]);        // replaced while waiting
    }
    if (step === 2) quitting = true;
  });
  await first.run();
  assert.equal(first.isIndexing(), true, 'cut short: a search is partial until the next launch is done');
  assert.ok(repair.inspect().notIndexed > 0, 'cut short');
  quitting = false;
  await make(async () => {}).run();
  healthy();
  assert.deepEqual([ids('heron'), ids('plover'), ids('ibis'), ids('penguin')], [['e', 'h'], ['e'], ['g'], ['c']]);
});

test('a busy database is waited for, and a pass that gave up still counts as partial', async () => {
  damage();
  const busy = () => { throw Object.assign(new Error('x'), { code: 'SQLITE_BUSY_SNAPSHOT' }); };
  let left = 2;
  const waits = [];
  const log = { info() {}, warn() {} };
  const patient = createSearchRepair({ repair: { ...repair, indexNext: (n) => (left-- > 0 ? busy() : repair.indexNext(n)) }, pause: async (ms) => { waits.push(ms); }, log });
  await patient.run();
  healthy();
  assert.equal(waits.filter((ms) => ms === 500).length, 2);
  damage2();
  const stuck = createSearchRepair({ repair: { ...repair, indexNext: busy }, pause: async () => {}, log });
  await stuck.run();
  assert.equal(stuck.isIndexing(), true, 'rows are missing, so a search says it is partial');
  await patient.run();
  healthy();
});
function damage2() { db.prepare('DELETE FROM search_content WHERE rowid = ?').run(rowOf('c')); store.upsertSearchEntries([entry('d', 'delta heron')]); }

test('a rebuild the last quit cut short is announced at start and goes on', async () => {
  repair.clean(true);
  const pauses = [];
  const r = createSearchRepair({ repair, pause: async (ms) => { pauses.push(ms); }, log: { info() {}, warn() {} } });
  r.resume();
  assert.equal(r.isIndexing(), true, 'before anything was indexed');
  for (let i = 0; i < 200 && r.isIndexing(); i++) await new Promise((done) => setImmediate(done));
  assert.equal(r.isIndexing(), false);
  assert.equal(pauses[0], 10000);
  healthy();
  assert.deepEqual(ids('walrus'), ['a', 'b']);
  const calm = createSearchRepair({ repair, pause: () => { throw new Error('nothing to resume'); }, log: {} });
  calm.resume();
  assert.equal(calm.isIndexing(), false);
});

test('a new session never takes over the words of a leftover index row', async () => {
  const c = rowOf('c');   // the highest row id, which the next insert would use again
  db.prepare('DELETE FROM search_content WHERE rowid = ?').run(c);
  db.prepare('DELETE FROM search_map WHERE rowid = ?').run(c);
  store.upsertSearchEntries([entry('new', 'november heron')]);
  assert.notEqual(rowOf('new'), c);
  assert.equal(repair.inspect().indexWithoutText, 1, 'the leftover stays visible to the check');
  await createSearchRepair({ repair, pause: async () => {}, log: { info() {}, warn() {} } }).run();
  healthy();
  assert.deepEqual([ids('penguin'), ids('heron')], [[], ['new']]);
});

test('a failed query rebuilds a corrupt index once per launch, and nothing else', async () => {
  let rebuilds = 0;
  const r = createSearchRepair({ repair: { inspect: () => NONE, clean: (all) => { if (all) rebuilds += 1; }, indexNext: () => 0 }, pause: async () => {}, log: { info() {}, warn() {} } });
  r.noteFailure('SQLITE_ERROR');
  r.noteFailure('SQLITE_CORRUPT');
  r.noteFailure(undefined);
  await r.run();
  assert.equal(rebuilds, 0);
  r.noteFailure('SQLITE_CORRUPT_VTAB');
  r.noteFailure('SQLITE_CORRUPT_VTAB');
  await r.run();
  assert.equal(rebuilds, 1);
});

test('a repair that throws says so and leaves the app running', async () => {
  const warned = [];
  const r = createSearchRepair({ repair: { inspect: () => { throw Object.assign(new Error('x'), { code: 'SQLITE_BUSY' }); } }, log: { info() {}, warn: (l) => warned.push(l) } });
  await r.run();
  assert.deepEqual(warned, ['[search-repair] failed: SQLITE_BUSY']);
  assert.equal(r.isIndexing(), false);
});
