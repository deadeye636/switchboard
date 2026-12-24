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
    hasOldSessionRows: old.hasSearchSessions,
    sessionsToCheck: turns.cachedWithoutTurns,
    getBackend: (id) => ({ reports: { reportsTurns: true }, silent: { reportsTurns: false } })[id] || null,
    rereadFolder: (folder) => { app.reread.push(folder); },
    isRemovedProject: (p) => p === '/removed',
    markForReread: sessions.forgetParserVersion, markTurnsStale: turns.markTurnsStale, deleteUncached: turns.deleteUncachedTurns,
    indexWaiting: () => app.repair.run({ merge: false }),
    rowsWaiting: () => sets[1].inspect().notIndexed,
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

test('as shipped the state is always filled: nothing is read, marked, deleted or written, and the list waits as before', () => {
  cache('a');
  report('gone');
  const never = () => { throw new Error('asked although the turn tables are not in use'); };
  const { fill } = launch({ inUse: undefined, getSetting: never, setSetting: never, hasOldSessionRows: never, sessionsToCheck: never, deleteUncached: never, markForReread: never, markTurnsStale: never });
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
