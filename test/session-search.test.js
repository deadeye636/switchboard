'use strict';
// #923: finding a session by its text, and the filters of the session list (spec 35). The query runs in the
// real stores on a database in memory. The worker client, the reader and the tool arguments run on plain fakes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { FTS_QUERY_MAX_CHARS, EXCERPT_CHARS, excerptAround } = require('../src/db/search-query-util');
const { createTurnIndexRepair } = require('../src/db/search-index-repair');
const { createSearchWorkerClient } = require('../src/index/search-worker-client');
const { createDiscoveryReader, SEARCH_NOTE, UNAVAILABLE } = require('../src/app/discovery-reader');
const { run, QUERY_MAX } = require('../src/servers/discovery-tools');

// ---- the query --------------------------------------------------------------------------------------------------

// The real stores on a database in memory: `./connection` is replaced before they load.
const db = new Database(':memory:');
const connection = require.resolve('../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../src/db/schema').applySchema(db);
require('../src/db/migrations').runMigrations(db);
const turnStore = require('../src/db/search-turn-store');
const plans = require('../src/db/search-store');

function indexWith(sessions) {
  db.exec('DELETE FROM search_session; DELETE FROM search_turn; DELETE FROM search_turn_text;');
  createTurnIndexRepair(db).clean(true);
  turnStore.applyTurnReports(sessions.map(({ id, title = '', body = '' }) => ({
    sessionId: id, folder: 'f', title, report: { from: 0, base: 0, through: 1, turns: [{ n: 1, position: 0, at: null, user: body, assistant: '', tools: {} }] },
  })));
  while (createTurnIndexRepair(db).indexNext(1e6)) { /* what so many rows at once left waiting */ }
  return (ids, query, limit = 20) => plans.searchSessionsIn(JSON.stringify(ids), query, limit);
}

test('hits outside the scope never take the place of hits inside it', () => {
  // Sixty better-ranked sessions elsewhere: a global top 50 filtered afterwards would find nothing here.
  const others = Array.from({ length: 60 }, (_, i) => ({ id: `other-${i}`, body: 'worktree' }));
  const search = indexWith([...others, { id: 'mine', body: `${'filler text '.repeat(200)} worktree ${'more '.repeat(200)}` }]);
  assert.deepEqual(search(['mine', 'not-indexed'], 'worktree').map((h) => h.id), ['mine']);
  assert.deepEqual(search([], 'worktree'), []);
});

test('sessions and plans are searched apart, the limit holds, and a query with quotes is a phrase and not syntax', () => {
  const search = indexWith([
    { id: 'a', body: 'the "exact phrase" here' }, { id: 'b', body: 'exact but not the phrase' }, { id: 'c', body: 'an EXACT PHRASE too' },
  ]);
  plans.upsertSearchEntries([{ id: 'plan', type: 'plan', title: '', body: 'exact phrase' }]);
  const ids = ['a', 'b', 'c', 'plan'];
  assert.deepEqual(search(ids, 'exact phrase').map((h) => h.id).sort(), ['a', 'c']);
  assert.equal(search(ids, 'exact phrase', 1).length, 1);
  assert.deepEqual(search(ids, '"exact phrase"').map((h) => h.id), ['a']);
  assert.deepEqual(plans.searchByType('plan', 'exact phrase').map((h) => h.id), ['plan']);
  assert.deepEqual(plans.searchByType('session', 'exact phrase').map((h) => Object.keys(h)), [['id', 'turn', 'matchIn', 'snippet'], ['id', 'turn', 'matchIn', 'snippet']], 'the sidebar names the turn (#960)');
});

test('a hit says where the words are, and never carries the whole text', () => {
  const search = indexWith([{ id: 'body', body: `${'x'.repeat(9000)} needle ${'y'.repeat(9000)}` }, { id: 'title', title: 'The needle title', body: 'nothing' }]);
  const hits = Object.fromEntries(search(['body', 'title'], 'needle').map((h) => [h.id, h]));
  assert.equal(hits.body.matchIn, 'text');
  assert.ok(hits.body.snippet.includes('needle') && hits.body.snippet.length <= EXCERPT_CHARS + 2);
  assert.deepEqual(hits.title, { id: 'title', turn: null, matchIn: 'title', snippet: 'The needle title' });
  assert.deepEqual(plans.searchByType('session', 'needle', 50, true).map((h) => h.id), ['title'], 'titles only');
});

test('the excerpt: any case, pattern characters are text, one line, no half characters at the cuts', () => {
  assert.equal(excerptAround('Say HELLO now', 'hello'), 'Say HELLO now');
  assert.equal(excerptAround('call f(x) [a-z] $1.00 \\ end/', 'f(x) [a-z] $1.00 \\ end/'), 'call f(x) [a-z] $1.00 \\ end/');
  assert.equal(excerptAround('aXb', 'a.b'), null);
  assert.equal(excerptAround('one\n\n  two needle\tthree', 'needle'), 'one two needle three');
  assert.equal(excerptAround('', 'needle'), null);
  assert.equal(excerptAround('text', ''), null);
  // A character whose lowercase form is longer sits before the match and must not shift it.
  assert.ok(excerptAround('İ'.repeat(500) + 'needle' + 'z'.repeat(500), 'NEEDLE', 20).includes('needle'));
  for (const lead of ['', 'a']) {
    const cut = excerptAround(lead + '😀'.repeat(300) + 'needle' + '😀'.repeat(300), 'needle', 51);
    assert.ok(cut.isWellFormed(), JSON.stringify(cut));
  }
});

// ---- the worker client --------------------------------------------------------------------------------------------

function clientWith({ online = true, sync = () => [{ id: 'sync' }], timeout } = {}) {
  const on = {};
  const sent = [];
  const client = createSearchWorkerClient({
    workerFactory: () => ({ on(e, fn) { on[e] = fn; if (e === 'online' && online) fn(); return this; }, postMessage: (m) => sent.push(m), removeAllListeners() {}, terminate() {} }),
    searchByType: () => [], searchSessionsIn: sync, log: { warn() {}, error() {} }, dbPath: 'x', maxRestarts: 0, ...(timeout ? { queryTimeoutMs: timeout } : {}),
  });
  client.startWorker();
  return { client, sent, on };
}

test('the scoped search goes to the worker with its ids, and its reply comes back', async () => {
  const { client, sent, on } = clientWith();
  const p = client.searchSessionsIn(['a', 'b'], 'needle', 21);
  assert.deepEqual({ ...sent[0], id: undefined }, { id: undefined, scope: '["a","b"]', query: 'needle', limit: 21 });
  on.message({ id: sent[0].id, results: [{ id: 'a' }] });
  assert.deepEqual(await p, [{ id: 'a' }]);
});

test('the sidebar asks for up to 200 sessions, the Plans tab for 50, with a worker and without one', async () => {
  const { client, sent } = clientWith();
  client.searchViaWorker('session', 'needle', false);
  client.searchViaWorker('plan', 'needle', true);
  assert.deepEqual(sent.map(({ type, limit, titleOnly }) => [type, limit, titleOnly]), [['session', 200, false], ['plan', 50, true]]);
  const limits = [];
  const alone = createSearchWorkerClient({ workerFactory: () => ({ on() {} }), searchByType: (type, q, limit) => { limits.push(limit); return []; }, log: {}, dbPath: 'x' });
  await alone.searchViaWorker('session', 'needle');
  await alone.searchViaWorker('plan', 'needle');
  assert.deepEqual(limits, [200, 50]);
});

test('a scoped search that failed answers null, not "nothing found"', async () => {
  const { client, sent, on } = clientWith();
  const failed = client.searchSessionsIn(['a'], 'needle', 5);
  on.message({ id: sent[0].id, error: 'boom' });
  assert.equal(await failed, null);
  const lost = client.searchSessionsIn(['a'], 'needle', 5);
  const bar = client.searchViaWorker('session', 'needle', false);
  on.exit(11);
  assert.equal(await lost, null);
  assert.equal(await bar, null, 'the search bar says so too (#959)');
  // The timer is unref'd, so something has to keep this process alive until it fires.
  const alive = setTimeout(() => {}, 5000);
  assert.equal(await clientWith({ timeout: 5 }).client.searchSessionsIn(['a'], 'needle', 5), null);
  clearTimeout(alive);
});

test('without a worker the main thread answers; a throw there is null, and nothing runs after the shutdown', async () => {
  let calls = 0;
  const { client } = clientWith({ online: false, sync: (ids) => { calls++; assert.equal(ids, '["a"]'); return [{ id: 'sync' }]; } });
  assert.deepEqual(await client.searchSessionsIn(['a'], 'needle', 5), [{ id: 'sync' }]);
  client.shutdown();
  assert.equal(await client.searchSessionsIn(['a'], 'needle', 5), null);
  assert.equal(calls, 1);
  assert.equal(await clientWith({ online: false, sync: () => { throw new Error('closed'); } }).client.searchSessionsIn(['a'], 'needle', 5), null);
});

// ---- the reader ---------------------------------------------------------------------------------------------------

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function tempProject() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-')));
  dirs.push(d);
  return d;
}

const row = (sessionId, projectPath, extra = {}) => ({ sessionId, projectPath, backendId: 'alpha', summary: `title ${sessionId}`, lastEntryAt: '2026-10-02T10:00:00Z', ...extra });

function readerWith(projectPath, rows, { hits, ...extra } = {}) {
  const asked = [];
  const reader = createDiscoveryReader({
    projectPath, callerSessionId: 'self', getCachedSessions: () => rows, getSessionMeta: () => new Map([['old', { archived: 1 }], ['named', { name: 'Given Name' }]]),
    activeSessions: new Map(), backends: { get: (id) => ({ alpha: { label: 'Alpha CLI' }, beta: { label: 'Beta CLI' } })[id] || null },
    searchSessions: async (ids, query, limit) => { asked.push({ ids, query, limit }); return typeof hits === 'function' ? hits(ids) : hits || []; },
    log: { warn() {}, error() {} }, ...extra,
  });
  return { reader, asked };
}

test('the search is asked only about sessions the list would show, and keeps the order of the hits', async () => {
  const mine = tempProject();
  const rows = [row('a', mine), row('named', mine, { backendId: 'beta' }), row('self', mine), row('old', mine), row('sub', mine, { parentSessionId: 'a' }), row('theirs', tempProject())];
  const { reader, asked } = readerWith(mine, rows, { hits: [{ id: 'named', turn: 3, matchIn: 'text', snippet: 's1' }, { id: 'theirs', turn: 1, matchIn: 'text', snippet: 'SECRET' }, { id: 'a', turn: null, matchIn: 'title', snippet: 's2' }] });
  const res = await reader.searchSessions({ query: 'needle' });
  assert.deepEqual([...asked[0].ids].sort(), ['a', 'named'], 'not the caller itself, which holds the question');
  assert.equal(asked[0].limit, 21, 'one more than the default, to know about more');
  assert.deepEqual(res, {
    ok: true, searched: 2, more: false, note: SEARCH_NOTE,
    sessions: [
      { id: 'named', title: 'Given Name', backend: { id: 'beta', label: 'Beta CLI' }, lastActivity: '2026-10-02T10:00:00.000Z', matchIn: 'text', turn: 3, snippet: 's1' },
      { id: 'a', title: 'title a', backend: { id: 'alpha', label: 'Alpha CLI' }, lastActivity: '2026-10-02T10:00:00.000Z', matchIn: 'title', turn: null, snippet: 's2' },
    ],
  });
  assert.ok(!JSON.stringify(res).includes(path.basename(mine)), 'no path');
});

test('the tool answers the turn of each hit, from the real index', async () => {
  const mine = tempProject();
  const said = (n, user, assistant = '') => ({ n, position: n, at: null, user, assistant, tools: {} });
  const report = (...turns) => ({ from: 0, base: 0, through: 1, turns });
  indexWith([]);
  turnStore.applyTurnReports([
    { sessionId: 'third', title: 'plain', report: report(said(1, 'hello'), said(2, 'more'), said(3, 'the needle is here', 'ok')) },
    { sessionId: 'both', title: 'needle', report: report(said(1, 'hello'), said(2, `far down a needle sleeps ${'filler '.repeat(400)}`)) },
    { sessionId: 'title', title: 'The needle title', report: report(said(1, 'nothing')) },
    { sessionId: 'theirs', title: 'x', report: report(said(1, 'needle SECRET')) },
  ].map((e) => ({ folder: 'f', ...e })));
  turnStore.carryOver([{ sessionId: 'gone', folder: 'f', title: 'x', body: 'an old needle' }, { sessionId: 'bare', folder: 'f', title: 'bare needle', body: '' }]);
  while (createTurnIndexRepair(db).indexNext(1e6)) { /* what so many rows at once left waiting */ }
  const ids = ['third', 'both', 'title', 'gone', 'bare'];
  const { reader } = readerWith(mine, [...ids.map((id) => row(id, mine)), row('theirs', tempProject())], {
    searchSessions: async (scope, query, limit) => plans.searchSessionsIn(JSON.stringify(scope), query, limit),
  });
  const answer = JSON.parse((await run('searchSessions', { query: 'needle' }, { reader })).content[0].text);
  const hits = Object.fromEntries(answer.sessions.map((h) => [h.id, [h.turn, h.matchIn, h.snippet.slice(0, 24)]]));
  assert.deepEqual(hits, {
    third: [3, 'text', 'the needle is here ok'], both: [2, 'text', 'far down a needle sleeps'], title: [null, 'title', 'The needle title'],
    gone: [0, 'text', 'an old needle'], bare: [null, 'title', 'bare needle'],
  });
  assert.deepEqual(Object.keys(answer.sessions[0]), ['id', 'title', 'backend', 'lastActivity', 'matchIn', 'turn', 'snippet']);
});

test('the hit count is clamped, and more says that hits were left out', async () => {
  const mine = tempProject();
  const rows = Array.from({ length: 80 }, (_, i) => row(`s${i}`, mine));
  const { reader, asked } = readerWith(mine, rows, { hits: (ids) => ids.map((id) => ({ id, matchIn: 'text', snippet: '' })) });
  const res = await reader.searchSessions({ query: 'needle', limit: 9999 });
  assert.equal(asked[0].limit, 51);
  assert.equal(res.sessions.length, 50);
  assert.equal(res.more, true);
});

test('while a large write is still on its way into the index the search answers, and says that text may be missing (#951)', async () => {
  const mine = tempProject();
  let partial = true;
  const { reader } = readerWith(mine, [row('a', mine)], { isSearchPartial: () => partial });
  const answer = await reader.searchSessions({ query: 'needle' });
  assert.equal(answer.ok, true);
  assert.equal(answer.note, `${SEARCH_NOTE} The index is being updated right now, so recent text may be missing; ask again in a minute.`);
  partial = false;
  assert.equal((await reader.searchSessions({ query: 'needle' })).note, SEARCH_NOTE);
});

test('while the index is being built the search says so and asks nothing', async () => {
  const mine = tempProject();
  let building = true;
  const { reader, asked } = readerWith(mine, [row('a', mine)], { isSearchBuilding: () => building });
  assert.deepEqual(await reader.searchSessions({ query: 'needle' }), { ok: false, error: 'The search index is being built. Try again in a few minutes.' });
  assert.equal(asked.length, 0);
  building = false;
  assert.equal((await reader.searchSessions({ query: 'needle' })).ok, true);
});

test('a failed search is an error; a project without sessions is an empty answer and asks nothing', async () => {
  const mine = tempProject();
  assert.deepEqual(await readerWith(mine, [row('a', mine)], { hits: () => null }).reader.searchSessions({ query: 'needle' }), { ok: false, error: UNAVAILABLE });
  assert.deepEqual(await readerWith(mine, [row('a', mine)], { searchSessions: undefined }).reader.searchSessions({ query: 'needle' }), { ok: false, error: UNAVAILABLE });
  const empty = readerWith(mine, []);
  const res = await empty.reader.searchSessions({ query: 'needle' });
  assert.deepEqual([res.ok, res.searched, res.sessions.length, empty.asked.length], [true, 0, 0, 0]);
});

test('another project is searched only after the read check passed', async () => {
  const mine = tempProject();
  const other = tempProject();
  const rows = [row('a', mine), row('b', other)];
  const refused = readerWith(mine, rows, { access: { check: async () => ({ ok: false, text: 'No.' }) } });
  assert.deepEqual(await refused.reader.searchSessions({ query: 'needle', project: 'x' }), { ok: false, error: 'No.' });
  assert.equal(refused.asked.length, 0);
  const granted = readerWith(mine, rows, { access: { check: async (kind) => { assert.equal(kind, 'read'); return { ok: true, path: other }; } } });
  await granted.reader.searchSessions({ query: 'needle', project: 'x' });
  assert.deepEqual(granted.asked[0].ids, ['b']);
  // Its own project by name: the caller's session stays out there too.
  const own = readerWith(mine, [...rows, row('self', mine)], { access: { check: async () => ({ ok: true, path: mine }) } });
  await own.reader.searchSessions({ query: 'needle', project: 'mine' });
  assert.deepEqual(own.asked[0].ids, ['a']);
});

test('the filters: backend by id or label, both ends of the time range, part of the full title', () => {
  const mine = tempProject();
  const long = `${'long '.repeat(40)}Tail`;
  const { reader } = readerWith(mine, [
    row('a', mine, { lastEntryAt: '2026-10-01T10:00:00Z' }), row('b', mine, { lastEntryAt: '2026-10-02T23:59:59Z', backendId: 'beta' }),
    row('c', mine, { lastEntryAt: '2026-10-03T00:00:00Z', summary: long }), row('d', mine, { lastEntryAt: null }),
  ]);
  const ids = (args) => reader.listSessions(args).sessions.map((s) => s.id);
  assert.deepEqual(ids({ backend: 'BETA' }), ['b']);
  assert.deepEqual(ids({ backend: 'beta cli' }), ['b']);
  assert.deepEqual(ids({ since: '2026-10-01T10:00:00.000Z', until: '2026-10-02T23:59:59.999Z' }), ['b', 'a']);
  assert.deepEqual(ids({ title: 'tail' }), ['c'], 'past the cut of the shown title');
  assert.equal(reader.listSessions({ backend: 'alpha', limit: 1 }).total, 3, 'total counts what the filters left');
  assert.deepEqual(reader.listSessions({ backend: 'gamma' }), { ok: false, error: 'No session of this project ran on that backend. Backends here: alpha, beta.' });
});

// ---- the tool arguments ----------------------------------------------------------------------------------------------

async function callOf(tool, args) {
  let seen = null;
  const reader = { listSessions: async (c) => { seen = c; return { ok: true }; }, searchSessions: async (c) => { seen = c; return { ok: true }; } };
  const res = await run(tool, args, { reader });
  return res.isError ? res.content[0].text : seen;
}

test('dates reach the reader as full UTC instants, a plain until as the end of its day', async () => {
  assert.deepEqual(await callOf('listSessions', { since: '2026-10-01', until: '2026-10-01' }), { limit: undefined, since: '2026-10-01T00:00:00.000Z', until: '2026-10-01T23:59:59.999Z' });
  assert.equal((await callOf('listSessions', { since: '2026-10-01T10:00' })).since, '2026-10-01T10:00:00.000Z', 'UTC, whatever zone this machine is in');
  assert.equal((await callOf('listSessions', { since: '2026-10-01T10:00:00+02:00' })).since, '2026-10-01T08:00:00.000Z');
  for (const bad of ['yesterday', '2026-02-31', '2026-13-01', '10/01/2026', 5, '2026-10-01T25:00']) assert.equal(typeof await callOf('listSessions', { since: bad }), 'string', String(bad));
  assert.match(await callOf('searchSessions', { query: 'needle', since: '2026-10-02', until: '2026-10-01' }), /since must not be later/);
});

test('a query outside the bounds of the index is refused, not cut', async () => {
  assert.equal(QUERY_MAX, FTS_QUERY_MAX_CHARS, 'the tool states the cap of the index');
  for (const bad of [undefined, '', 'ab', '  ab  ', 7, 'x'.repeat(QUERY_MAX + 1), 'two\nlines', 'nul\0here']) assert.match(await callOf('searchSessions', { query: bad }), /3 to 48 characters/);
  assert.deepEqual(await callOf('searchSessions', { query: ' needle ', backend: 'codex', limit: 3 }), { query: 'needle', limit: 3, backend: 'codex' });
});
