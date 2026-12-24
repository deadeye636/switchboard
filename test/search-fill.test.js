'use strict';
// #951: when the sessions' index by turn counts as filled, and the check at each launch. The REAL stores run on a database in
// memory (`./connection` is replaced before they load); the pending state is reached through the switch, `inUse`.
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
const connection = require.resolve('../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../src/db/schema').applySchema(db);
require('../src/db/migrations').runMigrations(db);
const sessions = require('../src/db/session-store');
const old = require('../src/db/search-store');
const turns = require('../src/db/search-turn-store');
const settings = require('../src/db/settings-store');
const { createSearchIndexRepair, createTurnIndexRepair } = require('../src/db/search-index-repair');
const { createSearchRepair } = require('../src/app/search-repair');
const { createSearchFill, KEY, UNREAD_READS } = require('../src/app/search-fill');

const sets = [createSearchIndexRepair(db), createTurnIndexRepair(db)];
const VERSION = 7;
const cache = (sessionId, over) => sessions.upsertCachedSessions([{ sessionId, folder: 'f', projectPath: '/p', backendId: 'reports', parserVersion: VERSION, ...over }]);
const report = (sessionId, chars = 20, from = 0) => turns.applyTurnReports([{ sessionId, folder: 'f', title: '', report: { from, base: 0, through: 5, turns: [{ n: 1, user: 'walrus '.repeat(chars / 7 + 1), assistant: '' }] } }]);
const versionOf = (id) => db.prepare('SELECT parserVersion FROM session_cache WHERE sessionId = ?').pluck().get(id);
const stored = () => db.prepare('SELECT sessionId FROM search_session ORDER BY sessionId').pluck().all();

/** One launch of the app over the same database. */
function launch(over = {}) {
  const app = { quitting: false, log: [], reread: [] };
  const log = { info: (l) => app.log.push(l), warn: (l) => app.log.push(`WARN ${l}`) };
  const getAppQuitting = () => app.quitting;
  app.repair = createSearchRepair({ repair: sets, getAppQuitting, log, pause: over.pause || (async () => {}) });
  app.fill = createSearchFill({
    inUse: true,
    getSetting: settings.getSetting, setSetting: settings.setSetting,
    hasOldSessionRows: old.hasSearchSessions, retireOldRows: () => { app.repair.noteWaiting({ toIndex: 1 }, sets[0]); old.emptySearchSessions(); },
    sessionsToCheck: turns.cachedWithoutTurns,
    sessionsWithoutEntry: turns.cachedWithoutEntry, oldEntry: old.getOldSearchSession, titleOf: (row) => row.summary || '', carryOver: turns.carryOver,
    getBackend: (id) => ({ reports: { reportsTurns: true }, silent: { reportsTurns: false },
      files: { reportsTurns: true, transcriptPathFor: (row) => row.filePath, keepOldSearchText: (text) => text.replace('SECRET', '') }, mixed: { reportsTurns: true, transcriptPathFor: (row) => row.filePath, keepOldSearchText: () => '' } })[id] || null,
    rereadFolder: (folder) => { app.reread.push(folder); },
    isRemovedProject: (p) => p === '/removed',
    markForReread: sessions.forgetParserVersion, markTurnsStale: turns.markTurnsStale, deleteUncached: turns.deleteUncachedTurns,
    indexWaiting: () => app.repair.run({ merge: false }),
    rowsWaiting: () => sets[1].inspect().notIndexed, sessionsMissing: () => app.missing || 0,
    getAppQuitting, log, ...over,
  });
  app.fill.start();
  return app;
}
/** The scan and the reconcile after it, both applied. */
async function readAll(app) {
  app.fill.noteScanApplied([]);
  await app.fill.fullReconcilePosted()([]);
}

test.beforeEach(() => {
  db.exec('DELETE FROM search_session; DELETE FROM search_turn; DELETE FROM search_turn_text; DELETE FROM session_cache; DELETE FROM search_map; DELETE FROM search_content;');
  for (const set of sets) set.clean(true);
  settings.deleteSetting(KEY);
});

test('as shipped the switch is on, and with it off nothing is read, marked, deleted or written', () => {
  assert.equal(launch({ inUse: undefined }).fill.isPending(), true);
  cache('a');
  report('gone');
  const never = () => { throw new Error('asked although the turn tables are not in use'); };
  const { fill } = launch({ inUse: false, getSetting: never, setSetting: never, hasOldSessionRows: never, retireOldRows: never, sessionsToCheck: never, sessionsWithoutEntry: never, deleteUncached: never, markForReread: never, markTurnsStale: never });
  assert.equal(fill.isPending(), false);
  fill.noteScanApplied([]);
  assert.equal(fill.fullReconcilePosted(), null);
  fill.noteUnread('a');
  assert.equal(versionOf('a'), VERSION);
  assert.deepEqual([[true, true], [true, false], [false, true], [false, false]]
    .map(([cachePopulated, indexPopulated]) => fill.scanToAwait({ cachePopulated, indexPopulated })), [null, 'full', 'any', 'full']);
});

test('while pending a full cache is shown at once, and an empty one joins the scan in flight', () => {
  const { fill } = launch();
  assert.equal(fill.isPending(), true);
  assert.equal(fill.scanToAwait({ cachePopulated: true, indexPopulated: false }), null);
  assert.equal(fill.scanToAwait({ cachePopulated: false, indexPopulated: false }), 'any');
});

test('it is filled after the scan, a reconcile posted after it, and the filler', async () => {
  const app = launch();
  assert.equal(app.fill.fullReconcilePosted(), null, 'a reconcile posted while the scan still runs proves nothing');
  cache('a');
  report('a', 200000);   // more than a write indexes itself
  assert.ok(sets[1].inspect().notIndexed > 0);
  app.fill.noteScanApplied([]);
  const applied = app.fill.fullReconcilePosted();
  assert.equal(app.fill.isPending(), true, 'posted is not applied');
  await applied([]);
  assert.equal(app.fill.isPending(), false);
  assert.equal(settings.getSetting(KEY), true);
  assert.equal(sets[1].inspect().notIndexed, 0);
  assert.equal(launch().fill.isPending(), false, 'and the next launch starts filled');
});

test('rows the filler could not index keep it pending, and the next full reconcile tries again', async () => {
  let stuck = true;
  const app = launch({ indexWaiting: async () => {}, rowsWaiting: () => { if (stuck === 'broken') throw new Error('malformed'); return stuck ? 3 : 0; } });
  await readAll(app);
  assert.equal(app.fill.isPending(), true);
  stuck = 'broken';
  await app.fill.fullReconcilePosted()([]);
  assert.equal(app.fill.isPending(), true, 'an index that cannot be asked is not a full one');
  stuck = false;
  await app.fill.fullReconcilePosted()([]);
  assert.equal(app.fill.isPending(), false);
});

test('a quit in the scan, between scan and reconcile, and in the filler: the next launch is pending and goes on', async () => {
  cache('a');
  launch();   // in the scan: nothing was reported
  let app = launch();
  assert.equal(app.fill.isPending(), true);

  app.fill.noteScanApplied([]);
  const applied = app.fill.fullReconcilePosted();
  app.quitting = true;   // its reply is dropped; even a call that slips through writes nothing
  await applied([]);
  assert.equal(settings.getSetting(KEY), null);

  let slices = 0;
  app = launch({ pause: async () => { if (++slices === 3) app.quitting = true; } });
  report('a', 400000);
  const waiting = sets[1].inspect().notIndexed;
  await readAll(app);
  const left = sets[1].inspect().notIndexed;
  assert.ok(left > 0 && left < waiting, 'cut short in the middle');
  assert.equal(settings.getSetting(KEY), null);

  app = launch();
  assert.equal(app.fill.isPending(), true);
  await readAll(app);
  assert.equal(app.fill.isPending(), false);
  assert.deepEqual(turns.searchTurns({ query: 'walrus' }).map((h) => h.id), ['a']);
});

test('a quit while the filler works is seen before anything else is asked or written', async () => {
  const app = launch({ indexWaiting: async () => { app.quitting = true; }, rowsWaiting: () => { throw new Error('the database is closed'); } });
  await readAll(app);
  assert.equal(settings.getSetting(KEY), null);
  assert.deepEqual(app.log, []);
});

test('a folder the scan could not write holds the state until a reconcile posted later has written it', async () => {
  cache('a'); report('a'); report('of-the-folder');
  const app = launch();
  app.fill.noteScanApplied([{ folder: 'bad', projectPath: '/bad' }]);
  assert.deepEqual(app.reread, ['bad'], 'asked for once');
  await app.fill.fullReconcilePosted()(['other']);
  assert.equal(app.fill.isPending(), true);
  assert.deepEqual(stored(), ['a', 'of-the-folder'], 'its sessions may be out of the cache for now');
  const early = app.fill.fullReconcilePosted();
  app.fill.noteScanApplied([{ folder: 'bad', projectPath: '/bad' }]);
  await early(['bad']);
  assert.equal(app.fill.isPending(), true, 'built before the last scan failed on it again');
  await app.fill.fullReconcilePosted()(['bad', 'other']);
  assert.equal(app.fill.isPending(), false);
  assert.deepEqual(app.reread, ['bad', 'bad'], 'once per scan, no loop');
});

test('a folder that could not even be marked is marked by the next full reconcile, once per sweep', async () => {
  let busy = true;
  let tries = 0;
  const app = launch({ rereadFolder: () => { tries += 1; if (busy) throw new Error('SQLITE_BUSY'); } });
  app.fill.noteScanApplied([{ folder: 'bad', projectPath: '/bad' }]);
  await app.fill.fullReconcilePosted()(['bad']);
  assert.deepEqual([tries, app.fill.isPending()], [2, true], 'named by a sweep that had no reason to read it whole');
  const unmarked = app.fill.fullReconcilePosted();
  busy = false;
  const marked = app.fill.fullReconcilePosted();
  await unmarked(['bad']);
  assert.equal(app.fill.isPending(), true);
  await marked(['bad']);
  assert.deepEqual([tries, app.fill.isPending()], [4, false]);
});

test('sessions in the old index put a filled state back to pending, before anything else can be cut short', async () => {
  settings.setSetting(KEY, true);
  assert.equal(launch().fill.isPending(), false);
  old.upsertSearchEntries([{ id: 'plan', type: 'plan', title: 'a plan', body: '' }]);
  assert.equal(launch().fill.isPending(), false, 'plans stay in the old index');
  old.upsertSearchEntries([{ id: 'a', type: 'session', folder: 'f', title: 'a session', body: '' }]);
  assert.equal(launch().fill.isPending(), true);
  assert.equal(settings.getSetting(KEY), false);
});

test('the old rows go only once the state is written as not filled, and the plans stay', async () => {
  const oldRows = () => old.upsertSearchEntries([{ id: 'plan', type: 'plan', title: 'a plan', body: 'walrus' }, { id: 'a', type: 'session', folder: 'f', title: 'a session', body: 'walrus' }]);
  oldRows();
  settings.setSetting(KEY, true);
  let app = launch({ setSetting: () => { throw new Error('SQLITE_FULL'); } });
  assert.deepEqual([old.hasSearchSessions(), settings.getSetting(KEY)], [true, true], 'the write failed, so they stay');
  app = launch({ setSetting: () => {} });
  assert.deepEqual([old.hasSearchSessions(), app.fill.isPending()], [true, true], 'a write that did nothing counts as failed');

  const order = [];
  app = launch({
    setSetting: (key, value) => { order.push(['state', value, old.hasSearchSessions()]); settings.setSetting(key, value); },
    retireOldRows: () => { order.push(['empty', settings.getSetting(KEY)]); old.emptySearchSessions(); app = null; },
  });
  assert.deepEqual(order, [['state', false, true], ['empty', false]]);

  oldRows();   // an older version ran again; the state still says not filled
  app = launch();
  assert.equal(old.hasSearchSessions(), false);
  assert.deepEqual([app.repair.isIndexing(sets[0]), app.repair.isIndexing(sets[1])], [true, false], 'a plan search is partial until the filler has run');
  await app.repair.run({ merge: false });
  assert.deepEqual(old.searchByType('plan', 'walrus').map((r) => r.id), ['plan']);
  assert.equal(launch({ retireOldRows: () => { throw new Error('nothing left to take out'); } }).log.some((l) => /WARN/.test(l)), false);
});

test('a session that is owed a full read holds the state until it was read', async () => {
  const app = launch();
  app.missing = 1;
  await readAll(app);
  assert.equal(app.fill.isPending(), true);
  assert.equal(settings.getSetting(KEY), null);
  app.missing = 0;
  await app.fill.fullReconcilePosted()([]);
  assert.equal(app.fill.isPending(), false);
});

test('at launch a cached session without its turns is read again, once, and no other', () => {
  cache('missing');
  cache('stored'); report('stored');
  cache('stale'); report('stale'); turns.markTurnsStale('stale');
  cache('removed', { projectPath: '/removed' });
  cache('silent', { backendId: 'silent' });
  cache('template', { backendId: 'deleted-template' });
  settings.setSetting(KEY, true);
  const app = launch();
  assert.deepEqual(['missing', 'stored', 'stale', 'removed', 'silent', 'template'].map(versionOf), [null, VERSION, null, VERSION, VERSION, null]);
  assert.equal(app.fill.isPending(), false, 'a few missing sessions do not put the state back');

  cache('missing');
  app.fill.start();
  assert.equal(versionOf('missing'), VERSION, 'once per launch');
});

test('turns of a session that is not cached any more go once the stores were read, once per launch', async () => {
  settings.setSetting(KEY, true);
  cache('a'); report('a'); report('gone', 200000);
  const app = launch();
  assert.deepEqual(stored(), ['a', 'gone'], 'not at start: the cache may be half loaded');
  await readAll(app);
  assert.deepEqual(stored(), ['a']);
  assert.equal(db.prepare('SELECT COUNT(*) FROM search_turn_text WHERE rowid NOT IN (SELECT rowid FROM search_turn)').pluck().get(), 0, 'the text of a long one too');
  assert.equal(app.fill.fullReconcilePosted(), null, 'nothing left to do in this launch');
});

test('an empty cache deletes no turns', async () => {
  report('a');
  const app = launch();
  await readAll(app);
  assert.deepEqual(stored(), ['a']);
});

test('a session that cannot be read is asked a few times, then left until the next launch, and holds nothing up', async () => {
  cache('a'); report('a');
  cache('new');
  const app = launch();
  const read = (id) => { cache(id); app.fill.noteUnread(id); return versionOf(id); };   // what a failed read writes
  const asked = Array.from({ length: UNREAD_READS + 2 }, () => [read('a'), read('new')]);
  assert.deepEqual(asked, asked.map((_, i) => (i < UNREAD_READS - 1 ? [null, null] : [VERSION, VERSION])));
  assert.equal(app.log.filter((l) => /^WARN .*could not be read/.test(l)).length, 2, 'said once per session');
  assert.deepEqual(turns.searchTurns({ query: 'walrus' }).map((h) => h.id), ['a'], 'what was indexed stays searchable');
  const delta = { from: 1, base: 5, through: 9, turns: [] };
  assert.equal(turns.applyTurnReports([{ sessionId: 'a', report: delta }]).results[0].result, 'gap', 'no report builds on it');
  report('a');   // it recovers, and fails once more
  assert.equal(read('a'), VERSION);
  assert.equal(app.log.filter((l) => /^WARN .*could not be read/.test(l)).length, 2);
  await readAll(app);
  assert.equal(app.fill.isPending(), false);

  launch();
  assert.deepEqual([versionOf('a'), versionOf('new')], [null, null], 'the next launch asks again');
});

test('large writes in a row ask for one pass of the filler, and a search is partial from the first of them on', async () => {
  settings.setSetting(KEY, true);
  let release;
  const app = launch({ pause: (ms) => (ms === 500 ? new Promise((done) => { release = done; }) : Promise.resolve()) });
  turns.setLeftOverListener((work) => app.repair.noteWaiting(work));
  try {
    report('a', 200000); report('b', 200000); report('c', 200000);
    assert.deepEqual([app.repair.isIndexing(sets[1]), app.repair.isIndexing(sets[0])], [true, false]);
    assert.ok(turns.searchTurns({ query: 'walrus' }).length < 3);
    release();
    for (let i = 0; i < 500 && app.repair.isIndexing(); i++) await new Promise((done) => setImmediate(done));
    assert.equal(app.repair.isIndexing(), false);
    assert.equal(turns.searchTurns({ query: 'walrus' }).length, 3);
    assert.equal(app.log.filter((l) => /repaired/.test(l)).length, 1, 'one pass');
  } finally { turns.setLeftOverListener(() => {}); }
});

// ── A session whose transcript is gone ───────────────────────────────────────────────────────────────────────────────

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const find = (query) => old.searchByType('session', query).map((h) => h.id).sort();
const throughOf = (id) => (turns.getTurnSession(id) || {}).through;

function store() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-gone-'));
  const file = (name) => path.join(root, 'project', name);
  fs.mkdirSync(path.join(root, 'project'));
  return { root, file, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('at the upgrade a session without a transcript keeps its title and its old text, without the text where that held tool output', async () => {
  const s = store();
  try {
    fs.writeFileSync(s.file('here.jsonl'), '');
    cache('here', { backendId: 'files', filePath: s.file('here.jsonl') });
    cache('gone', { backendId: 'files', filePath: s.file('gone.jsonl') });
    cache('nofolder', { backendId: 'files', filePath: path.join(s.root, 'nowhere', 'x.jsonl'), parserVersion: 3 });
    cache('mixed', { backendId: 'mixed', filePath: s.file('mixed.jsonl') });
    cache('told', { backendId: 'files', filePath: s.file('told.jsonl') });
    cache('unasked', { backendId: 'reports' });
    cache('removed', { backendId: 'files', projectPath: '/removed', filePath: s.file('removed.jsonl') });
    report('told');   // it has its real turns
    old.upsertSearchEntries(['here', 'gone', 'nofolder', 'mixed', 'told', 'unasked', 'removed'].map((id) => ({ id, type: 'session', folder: 'f', title: `otter ${id}`, body: 'the old heronSECRET' })));
    const app = launch();
    assert.equal(old.hasSearchSessions(), false);
    await app.repair.run({ merge: false });
    assert.deepEqual([find('otter'), find('old heron')], [['gone', 'mixed', 'nofolder'], ['gone', 'nofolder']]);
    assert.deepEqual([find('walrus'), throughOf('told')], [['told'], 5], 'real turns are never overwritten');
    assert.deepEqual([turns.getTurnSession('gone').source, turns.getTurn('gone', 0).assistant], [null, 'the old heron']);
    assert.deepEqual([versionOf('gone'), versionOf('nofolder'), versionOf('here'), versionOf('unasked')], [VERSION, 3, null, null], 'only what can be read is read again');
    assert.ok(app.log.some((l) => /^\[search-fill\] 3 sessions have no transcript/.test(l)));
    await readAll(app);
    assert.equal(app.fill.isPending(), false);

    // The next launch has nothing to say about them.
    db.prepare('UPDATE session_cache SET parserVersion = ?').run(VERSION);
    for (const id of ['here', 'unasked', 'removed']) report(id);
    const next = launch();
    assert.deepEqual([next.log, versionOf('gone')], [[], VERSION]);

    turns.updateTurnTitle('gone', 'renamed plover');
    assert.deepEqual([find('plover'), find('otter gone')], [['gone'], []]);
    turns.deleteTurnSession('mixed');
    assert.deepEqual(find('otter mixed'), []);

    // The drive is back: read again, and a full report takes its place whole.
    fs.writeFileSync(s.file('gone.jsonl'), '');
    launch();
    assert.equal(versionOf('gone'), null);
    report('gone');
    assert.deepEqual([find('old heron'), throughOf('gone'), turns.getTurn('gone', 0)], [['nofolder'], 5, null]);
  } finally { s.done(); }
});

test('if that cannot be written the old sessions stay, and the next launch tries again', () => {
  const s = store();
  try {
    cache('gone', { backendId: 'files', filePath: s.file('gone.jsonl') });
    old.upsertSearchEntries([{ id: 'gone', type: 'session', folder: 'f', title: 'otter', body: 'the old heron' }]);
    const app = launch({ carryOver: () => { throw new Error('SQLITE_FULL'); } });
    assert.deepEqual([old.hasSearchSessions(), app.fill.isPending(), settings.getSetting(KEY)], [true, true, null]);
    launch();
    assert.deepEqual([old.hasSearchSessions(), find('old heron')], [false, ['gone']]);
  } finally { s.done(); }
});

test('a database that was already updated: the title alone, and a folder that cannot be asked is not gone', () => {
  const s = store();
  const real = fs.readdirSync;
  try {
    cache('gone', { backendId: 'files', filePath: s.file('gone.jsonl'), summary: 'plover summary' });
    cache('stale', { backendId: 'files', filePath: s.file('stale.jsonl') });
    report('stale'); turns.markTurnsStale('stale');
    fs.readdirSync = () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); };
    launch();
    assert.deepEqual([stored(), versionOf('gone')], [['stale'], null]);
    fs.readdirSync = real;
    db.prepare('UPDATE session_cache SET parserVersion = ?').run(VERSION);
    const app = launch();
    assert.deepEqual([find('plover'), turns.getTurn('gone', 0), throughOf('gone')], [['gone'], null, 'carried']);
    assert.deepEqual([find('walrus'), versionOf('stale')], [['stale'], VERSION], 'what is indexed of a session stays, and nothing asks for a file that is not there');
    assert.ok(!app.log.some((l) => /read again/.test(l)));
  } finally { fs.readdirSync = real; s.done(); }
});

test('two large writes in one launch are both indexed', async () => {
  const app = launch();
  turns.setLeftOverListener((work) => app.repair.noteWaiting(work));
  try {
    for (const id of ['one', 'two']) {
      report(id, 100000);
      assert.ok(sets[1].inspect().notIndexed > 0, 'too large to be indexed in the write');
      for (let i = 0; i < 200 && sets[1].inspect().notIndexed; i++) await new Promise(setImmediate);
      assert.deepEqual([sets[1].inspect().notIndexed, app.repair.isIndexing(sets[1])], [0, false], id);
    }
    assert.deepEqual(find('walrus'), ['one', 'two']);
  } finally { turns.setLeftOverListener(() => {}); }
});

test('what a write leaves waiting after a pass has begun gets a pass of its own', async () => {
  let passes = 0;
  const set = { inspect: () => { passes += 1; return { notIndexed: 0 }; }, clean() {}, indexNext: () => 0 };
  const repair = createSearchRepair({ repair: set, pause: async () => {}, log: { info() {}, warn() {} } });
  repair.noteWaiting({ toIndex: 1 });
  repair.noteWaiting({ toIndex: 1 });
  await new Promise(setImmediate);
  await repair.run();
  const before = passes;
  repair.noteWaiting({ toIndex: 1 });
  await new Promise(setImmediate);
  assert.ok(passes > before);
});
