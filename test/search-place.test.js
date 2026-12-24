'use strict';
// #960: from a search hit to the entry the transcript viewer draws for it, over the real parsers, the real store on a database in
// memory, the real normalisers and the viewer's own renderer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { JSDOM } = require('jsdom');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
const connection = require.resolve('../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../src/db/schema').applySchema(db);
require('../src/db/migrations').runMigrations(db);
const store = require('../src/db/search-turn-store');
const { searchByType, searchSessionsIn } = require('../src/db/search-store');
const { createTurnIndexRepair } = require('../src/db/search-index-repair');
const backends = require('../src/backends');
const claude = require('../src/backends/claude/session-reader');
const codex = require('../src/backends/codex/parser');
const pi = require('../src/backends/pi/parser');
const agy = require('../src/backends/agy/parser');
const hermes = require('../src/backends/hermes/reader');
const searchPlace = require('../src/app/search-place');
const { pickTurnEntry } = require('../src/renderer/lib/search-hit');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-search-place-'));
test.after(() => { hermes.setHome(null); fs.rmSync(dir, { recursive: true, force: true }); });

const rows = new Map();
const asked = [];
const wire = (over = {}) => searchPlace.init({
  getCachedSession: (id) => rows.get(id) || null, backends, getTurn: store.getTurn,
  searchSessionsIn: async (ids, query, limit) => { asked.push([ids, query, limit]); return searchSessionsIn(JSON.stringify(ids), query, limit); },
  isForeignNetworkFile: () => true, log: { warn(m) { throw new Error(m); } }, ...over,
});
const wipe = () => { db.exec('DELETE FROM search_session; DELETE FROM search_turn; DELETE FROM search_turn_text;'); createTurnIndexRepair(db).clean(true); rows.clear(); asked.length = 0; wire(); };
const index = (sessionId, report, title = '') => {
  assert.equal(store.applyTurnReports([{ sessionId, folder: 'f', source: 'x', title, report }]).results[0].result, 'applied');
  while (createTurnIndexRepair(db).indexNext(1e6)) { /* what waits */ }
};

// The viewer's own reading: the lines a `!` command left become one entry, and an entry that draws nothing is none.
const REN = path.join(__dirname, '..', 'src');
const viewer = (() => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  window.api = new Proxy({}, { get: () => () => {} });
  const ctx = vm.createContext(window);
  for (const f of ['shared/partial-args.js', 'renderer/session/subagent-live.js', 'renderer/lib/utils.js', 'renderer/jsonl/jsonl-viewer.js']) vm.runInContext(fs.readFileSync(path.join(REN, f), 'utf8'), ctx, { filename: f });
  return ctx;
})();
const drawnOf = (entries) => viewer.mergeLocalCommandEntries(entries)
  .flatMap((entry, i) => { const el = viewer.renderJsonlEntry(entry, new Map()); const m = el && viewer.drawnMessage(el, entry, i); return m ? [{ ...m, shown: el.textContent }] : []; });

let clock = Date.parse('2026-01-01T00:00:00Z');
const now = () => new Date(clock += 1000).toISOString();
const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });   // as main reads one
function field1(s) {
  const body = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([0x0a, ...(body.length < 128 ? [body.length] : [(body.length & 127) | 128, body.length >> 7])]), body]);
}
function lineStore(id, head, lineOf, parse) {
  const file = path.join(dir, `${id}.jsonl`);
  const lines = [...head];
  return {
    say: (role, text) => lines.push(lineOf(role, text)), add: (...more) => lines.push(...more),
    report() { fs.writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join('')); return parse(file); },
    entries: () => backends.get(id).normalizeTranscriptEntries?.(readLines(file)) ?? readLines(file),
  };
}
const claudeUser = (content, more) => ({ type: 'user', uuid: `u${clock}`, timestamp: now(), sessionId: 's', cwd: '/work', message: { role: 'user', content }, ...more });
const SESSIONS = {
  claude: () => lineStore('claude', [], (role, text) => (role === 'user' ? claudeUser(text)
    : { type: 'assistant', uuid: `u${clock}`, timestamp: now(), sessionId: 's', cwd: '/work', message: { role, content: [{ type: 'thinking', thinking: text }, { type: 'text', text }] } }),
  (file) => claude.readSessionFileIncremental(file, 'folder', dir, { forceChanges: true }, null).session.searchTurns),
  codex: () => lineStore('codex', [{ type: 'session_meta', timestamp: now(), payload: { id: 'cx', cwd: '/work' } }],
    (role, text) => ({ type: 'response_item', timestamp: now(), payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } }),
    (file) => codex.parseSession({ kind: 'file', path: file }).searchTurns),
  pi() {
    let n = 0;
    return lineStore('pi', [{ type: 'session', id: 'pi', cwd: '/work', timestamp: now() }],
      (role, text) => ({ type: 'message', id: `e${++n}`, parentId: n > 1 ? `e${n - 1}` : null, timestamp: now(), message: { role, content: [{ type: 'text', text }] } }),
      (file) => pi.parseSession({ kind: 'file', path: file }).searchTurns);
  },
  agy() {
    const file = path.join(dir, `agy-${clock++}.db`);
    const conv = new DatabaseSync(file);
    conv.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
    let last = 0;
    return {
      say: (role, text) => conv.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL)').run(++last, role === 'user' ? 14 : 15, field1(text)),
      report: () => agy.parseSession({ kind: 'file', path: file }).searchTurns, entries: () => agy.readMessages(file), close: () => conv.close(),
    };
  },
  hermes() {
    const home = fs.mkdtempSync(path.join(dir, 'home-'));
    hermes.setHome(home);
    const conv = new DatabaseSync(path.join(home, 'state.db'));
    conv.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, ended_at REAL, message_count INTEGER, cwd TEXT, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, finish_reason TEXT, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, display_kind TEXT);
      INSERT INTO sessions (id, source, started_at, cwd) VALUES ('s1', 'cli', 1780000000, 'proj')`);
    return {
      conv, say: (role, text) => conv.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', ?, ?, ?)").run(role, text, (clock += 1000) / 1000),
      report: () => hermes.parseSession({ kind: 'db', ref: path.join(home, 'state.db'), sessionId: 's1' }).searchTurns,
      entries: () => hermes.readMessages('s1'), close: () => conv.close(),
    };
  },
};

/** The text of the entry a search for `query` leads to, through every real step. */
async function follow(s, query) {
  const [hit] = searchByType('session', query, 5);
  assert.equal(hit.matchIn, 'text', query);
  const place = await searchPlace.placeOf(hit.id, query, hit.turn);
  assert.equal(place.ok, true, query);
  const drawn = drawnOf(s.entries());
  const target = pickTurnEntry(drawn, place);
  return target && { turn: hit.turn, index: target.index, text: drawn.find((d) => d.index === target.index).shown };
}

for (const id of Object.keys(SESSIONS)) {
  test(`${id}: every hit leads to the entry that says it, with equal prompts and equal answers around it`, async () => {
    wipe();
    const s = SESSIONS[id]();
    try {
      const wanted = [];
      for (let i = 1; i <= 12; i++) {
        s.say('user', i % 3 ? 'go on' : `prompt${i}x asks`);
        if (i % 3 === 0) wanted.push([`prompt${i}x`, i, `prompt${i}x asks`]);
        s.say('assistant', 'Working on it.');
        s.say('assistant', `the same words as always, then\nanswer${i}x and more`);
        s.say('assistant', `Done with answer${i}x.`);
        wanted.push([`answer${i}x and`, i, 'the same words'], [`with answer${i}x`, i, 'Done with']);
      }
      index('s1', s.report());
      for (const [query, turn, begins] of wanted) {
        const got = await follow(s, query);
        assert.equal(got.turn, turn, query);
        assert.ok(got.text.includes(begins) && got.text.includes(query.match(/\w+\dx/)[0]), `${query}: ${got.text}`);
      }
    } finally { if (s.close) s.close(); }
  });
}

// A turn the index holds and the viewer does not draw, and another one that is drawn and begins with the same words.
test('hermes: a turn older than the messages the viewer reads is not found', async () => {
  wipe();
  const s = SESSIONS.hermes();
  try {
    s.conv.exec('PRAGMA synchronous = OFF; BEGIN');
    s.say('assistant', 'an otter before all'); s.say('user', 'go on'); s.say('assistant', 'the walrus sleeps');
    for (let i = 0; i < 2100; i++) s.say('assistant', `step ${i}`);
    s.say('user', 'go on'); s.say('assistant', 'the walrus sleeps, again'); s.say('assistant', 'a heron');
    s.conv.exec('COMMIT');
    index('s1', s.report());
    const drawn = drawnOf(s.entries());
    assert.equal(drawn.length, 2000);
    const place = await searchPlace.placeOf('s1', 'walrus', 1);
    assert.deepEqual([place.turn, place.opening], [1, 'go on']);
    assert.equal(pickTurnEntry(drawn, place), null);
    assert.equal(pickTurnEntry(drawn, await searchPlace.placeOf('s1', 'otter', 0)), null, 'turn 0 as well');
    assert.match((await follow(s, 'heron')).text, /heron/);
  } finally { s.close(); }
});

test('hermes: a compacted turn is not found', async () => {
  wipe();
  const s = SESSIONS.hermes();
  try {
    s.say('user', 'go on'); s.say('assistant', 'the walrus sleeps');
    s.conv.exec('UPDATE messages SET active = 0, compacted = 1');
    s.say('user', 'go on'); s.say('assistant', 'no walrus here, a heron');
    index('s1', s.report());
    const place = await searchPlace.placeOf('s1', 'walrus sleeps', 1);
    assert.equal(place.turn, 1);
    assert.equal(pickTurnEntry(drawnOf(s.entries()), place), null);
    assert.match((await follow(s, 'heron')).text, /heron/);
  } finally { s.close(); }
});

test('pi: a turn of a branch that was left is not found while the index is behind', async () => {
  wipe();
  const s = SESSIONS.pi();
  s.say('user', 'first'); s.say('assistant', 'one');
  s.say('user', 'go on'); s.say('assistant', 'the walrus sleeps');
  const said = (id, parentId, role, text) => ({ type: 'message', id, parentId, timestamp: now(), message: { role, content: [{ type: 'text', text }] } });
  index('s1', s.report());
  s.add(said('b1', 'e2', 'user', 'go on'), said('b2', 'b1', 'assistant', 'another walrus'));
  s.report();   // the file is written, the index is not
  const drawn = drawnOf(s.entries());
  assert.deepEqual(Array.from(drawn, (m) => m.text), ['first', 'one', 'go on', 'another walrus']);
  assert.equal(pickTurnEntry(drawn, await searchPlace.placeOf('s1', 'walrus', 2)), null);
});

test('claude: a `!` command, a slash command and what it printed, and a prompt that carries shell lines', async () => {
  wipe();
  const s = SESSIONS.claude();
  s.say('user', 'first');
  s.add(claudeUser('<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true }), claudeUser('<bash-input>git walrus --now</bash-input>'), claudeUser('<bash-stdout>printed</bash-stdout><bash-stderr></bash-stderr>'));
  s.say('assistant', 'a heron stands there');
  s.add(claudeUser('<command-name>/otter</command-name>\n<command-message>otter</command-message>\n<command-args>swims far</command-args>'), claudeUser('<local-command-stdout>ibis printed this</local-command-stdout>'));
  s.add(claudeUser([
    { type: 'text', text: '<local-command-caveat>c</local-command-caveat>' }, { type: 'text', text: '<bash-input>ls lynx</bash-input>' },
    { type: 'text', text: '<bash-stdout>out</bash-stdout><bash-stderr></bash-stderr>' }, { type: 'text', text: 'what did the badger see' },
  ]));
  index('s1', s.report());
  assert.match((await follow(s, 'git walrus')).text, /git walrus --now[\s\S]*printed/);
  assert.equal(searchByType('session', 'git walrus', 5)[0].snippet, 'git walrus --now a heron stands there', 'the excerpt shows no markup');
  assert.deepEqual(searchByType('session', 'bash-input', 5), []);
  assert.match((await follow(s, 'heron stands')).text, /a heron stands there$/);
  assert.match((await follow(s, 'swims far')).text, /^\/otter/);
  assert.match((await follow(s, 'ibis printed')).text, /^ibis/);
  assert.match((await follow(s, 'ls lynx')).text, /badger/);
  assert.match((await follow(s, 'badger see')).text, /badger/);
});

for (const [id, parser, fixture] of [['codex', codex, 'codex-session.jsonl'], ['pi', pi, 'pi-session.jsonl']]) {
  test(`${id}: every turn of the fixture is found in its transcript`, async () => {
    wipe();
    const file = path.join(__dirname, 'fixtures', fixture);
    const report = parser.parseSession({ kind: 'file', path: file }).searchTurns;
    index('s1', report);
    const drawn = drawnOf(backends.get(id).normalizeTranscriptEntries?.(readLines(file)) ?? readLines(file));
    let checked = 0;
    for (const t of report.turns) for (const side of ['user', 'assistant']) for (const line of t[side].split('\n').map((l) => l.trim().slice(0, 40).trim()).filter((l) => l.length > 5)) {
      const place = await searchPlace.placeOf('s1', line, t.n);
      const target = pickTurnEntry(drawn, place);
      assert.ok(target && drawn.find((d) => d.index === target.index).shown.replace(/\s+/g, ' ').includes(line), `turn ${t.n}: ${line}`);
      checked++;
    }
    assert.ok(checked >= 2, `${checked} lines`);
  });
}

// ── What main answers ───────────────────────────────────────────────────────────────────────────────────────────────

const turn = (n, user, assistant = '', at = `t${n}`) => ({ n, position: n, at, user, assistant, tools: {} });
const full = (...turns) => ({ from: 0, base: 0, through: 1, turns });

test('the place names the turn, its time, how it begins, the text around the hit and the next turn', async () => {
  wipe();
  index('s1', full(turn(1, 'one'), turn(2, `ask\n ${'x'.repeat(300)}`, `${'left '.repeat(60)}\n\nthe Walrus sleeps\n\n${'right '.repeat(60)}`), turn(3, 'three')));
  const place = await searchPlace.placeOf('s1', 'walrus', 2);
  assert.deepEqual([place.ok, place.turn, place.at, place.repeat, place.side, place.passage.hit, place.next], [true, 2, 't2', null, 'assistant', 'Walrus', { at: 't3', opening: 'three', repeat: null }]);
  assert.equal(place.opening, `ask ${'x'.repeat(195)}`);
  assert.match(place.passage.before, /^\s(?:left )+\n\nthe $/, 'whole words');
  assert.match(place.passage.after, /^ sleeps\n\n(?:right )+$/);
  assert.equal(asked.length, 0);
});

test('a store without times counts the earlier prompts that begin the same', async () => {
  wipe();
  index('s1', full(turn(1, 'go on', 'a', null), turn(2, 'go on then', 'b', null), turn(3, 'go on', 'walrus', null), turn(4, 'go on', 'c', null)));
  const place = await searchPlace.placeOf('s1', 'walrus', 3);
  assert.deepEqual([place.at, place.repeat, place.next.repeat], [null, 2, 3]);
  const read = [];
  wire({ getTurn: (id, n) => { read.push(n); return store.getTurn(id, n); } });
  await searchPlace.placeOf('s1', 'walrus', 3);
  assert.deepEqual(read, [3, 4, 1, 2], 'each turn is read once');
});

test('a session rewritten since the search is searched again, and text that is gone is no place', async () => {
  wipe();
  index('s1', full(turn(1, 'one'), turn(2, 'the walrus')));
  assert.equal((await searchPlace.placeOf('s1', 'walrus', 7)).turn, 2);
  assert.equal((await searchPlace.placeOf('s1', 'walrus', 1)).turn, 2);
  assert.deepEqual(asked, [[['s1'], 'walrus', 1], [['s1'], 'walrus', 1]]);
  assert.deepEqual(await searchPlace.placeOf('s1', 'heron', 2), { ok: false });
  assert.deepEqual(await searchPlace.placeOf('s2', 'walrus', 2), { ok: false });
  assert.deepEqual(await searchPlace.placeOf('s1', 'walrus', null), { ok: false });
  wire({ searchSessionsIn: async () => null });
  assert.deepEqual(await searchPlace.placeOf('s1', 'walrus', 1), { ok: false }, 'a search that failed');
});

test('the search answer: the turn, the side, and a session whose transcript is gone', async () => {
  wipe();
  index('here', full(turn(1, 'one'), turn(2, 'the walrus')));
  index('named', full(turn(1, 'one')), 'walrus');
  store.carryOver([{ sessionId: 'carried', folder: 'f', title: '', body: 'a walrus long ago' }]);
  while (createTurnIndexRepair(db).indexNext(1e6)) { /* what waits */ }
  const hits = Object.fromEntries((await searchPlace.markUnreadable(searchByType('session', 'walrus', 50))).map((h) => [h.id, h]));
  assert.deepEqual(hits.here, { id: 'here', turn: 2, matchIn: 'text', snippet: 'the walrus' });
  assert.deepEqual(hits.named, { id: 'named', turn: null, matchIn: 'title', snippet: 'walrus' });
  assert.deepEqual(hits.carried, { id: 'carried', turn: 0, matchIn: 'text', snippet: 'a walrus long ago', gone: true, noTranscript: 'gone' });
});

test('which transcripts cannot be opened: a missing file, a store that shows nothing, and never on a guess', async () => {
  wipe();
  const file = path.join(dir, 'there.jsonl');
  fs.writeFileSync(file, '');
  const of = { file: { transcriptPathFor: (r) => r.filePath || null }, exports: { transcriptAccess: 'export', readMessages: () => [], transcriptPathFor: () => null }, nothing: { transcriptAccess: 'export', transcriptPathFor: () => null } };
  const warned = [];
  wire({ backends: { get: (id) => of[id] || null }, log: { warn: (m) => warned.push(m) }, getCachedSession: (id) => { if (id === 'broken') throw new Error('locked'); return rows.get(id) || null; } });
  for (const [id, backendId, filePath] of [['there', 'file', file], ['missing', 'file', path.join(dir, 'no', 'such.jsonl')], ['exported', 'exports'], ['nothing', 'nothing'], ['template', 'deleted']]) rows.set(id, { sessionId: id, backendId, filePath });
  const ids = [...rows.keys(), 'unknown', 'broken'];
  const marked = await searchPlace.markUnreadable(ids.map((id) => ({ id, turn: 1, matchIn: 'text' })));
  assert.deepEqual(marked.filter((h) => h.noTranscript).map((h) => [h.id, h.noTranscript]), [['missing', 'gone'], ['nothing', 'none']]);
  assert.deepEqual(warned, ['[search-place] broken: locked']);
});

/** `markUnreadable` over sessions of `stores` (id -> file), with the file check in the test's hands. */
async function withAccess(access, files, fn) {
  wipe();
  wire({ backends: { get: () => ({ transcriptPathFor: (r) => r.filePath }) }, isForeignNetworkFile: (f) => f.includes('foreign') });
  for (const [id, [backendId, filePath]] of Object.entries(files)) rows.set(id, { sessionId: id, backendId, filePath });
  const mark = async (ids = Object.keys(files)) => (await searchPlace.markUnreadable(ids.map((id) => ({ id, turn: 1, matchIn: 'text' })))).filter((h) => h.noTranscript).map((h) => h.id);
  const real = fs.promises.access;
  fs.promises.access = access;
  try { await fn(mark); } finally { fs.promises.access = real; }
}

test('only "not there" is gone, whatever else a file check answers', async () => {
  const codes = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'EIO', undefined];
  await withAccess(async (file) => { throw Object.assign(new Error('x'), { code: codes[file] }); }, Object.fromEntries(codes.map((c, i) => [String(c), ['one', String(i)]])), async (mark) => {
    assert.deepEqual(await mark(), ['ENOENT', 'ENOTDIR']);
  });
});

test('a store that does not answer holds the search for a moment, and is not asked again until it does', async () => {
  const asked = [];
  let answer;
  const access = (file) => {
    asked.push(file);
    if (file.startsWith('dead')) return new Promise((resolve, reject) => { answer = () => reject(Object.assign(new Error('x'), { code: 'ENOENT' })); });
    return Promise.reject(Object.assign(new Error('x'), { code: 'ENOENT' }));
  };
  await withAccess(access, { a: ['slow', 'dead1'], b: ['slow', 'dead2'], c: ['quick', 'gone1'], d: ['quick', 'gone2'] }, async (mark) => {
    const began = Date.now();
    const answered = await Promise.race([mark(), new Promise((r) => setTimeout(r, 5000, 'still waiting'))]);
    assert.deepEqual(answered, ['c', 'd']);
    assert.ok(Date.now() - began >= 250);
    assert.deepEqual(asked, ['dead1', 'gone1', 'gone2'], 'one check of the silent store is out, not two');
    assert.deepEqual(await mark(), ['c', 'd']);
    assert.equal(asked.filter((f) => f.startsWith('dead')).length, 1);
    answer();
    await new Promise((r) => setImmediate(r));
    const again = mark(['a']);
    answer();
    assert.deepEqual(await again, ['a'], 'back again');
  });
});

test('a foreign network share is not touched', async () => {
  const asked = [];
  await withAccess(async (file) => { asked.push(file); throw Object.assign(new Error('x'), { code: 'ENOENT' }); },
    { a: ['one', '//foreign/share/a.jsonl'], b: ['one', '//known/share/b.jsonl'], c: ['one', 'local-foreign.jsonl'] }, async (mark) => {
      assert.deepEqual(await mark(), ['b', 'c'], 'and only a network path is asked about');
      assert.deepEqual(asked, ['//known/share/b.jsonl', 'local-foreign.jsonl']);
    });
});
