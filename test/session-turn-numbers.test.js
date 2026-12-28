'use strict';
// #951: a turn has ONE number, whoever says it: the search, `readSession` around a turn (both from the index) and `readSession` at the
// end of a session (from the transcript). Real parsers, real digests, the real store on a database in memory, the real reader. What
// a full read of the transcript says at that moment is the truth; a number that is not known is null, never another one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const Database = require('better-sqlite3');

const db = new Database(':memory:');
const connection = require.resolve('../src/db/connection');
require.cache[connection] = { id: connection, filename: connection, loaded: true, exports: { db } };
require('../src/db/schema').applySchema(db);
require('../src/db/migrations').runMigrations(db);
const store = require('../src/db/search-turn-store');
const { searchSessionsIn } = require('../src/db/search-store');
const { createTurnIndexRepair } = require('../src/db/search-index-repair');
const { splitReport } = require('../src/backends/turn-text');
const fileStore = require('../src/backends/file-store');
const backends = require('../src/backends');
const claude = require('../src/backends/claude/session-reader');
const codex = require('../src/backends/codex/parser');
const pi = require('../src/backends/pi/parser');
const agy = require('../src/backends/agy/parser');
const hermes = require('../src/backends/hermes/reader');
const { createDiscoveryReader, NO_SUCH_SESSION } = require('../src/app/discovery-reader');
const { run } = require('../src/servers/discovery-tools');

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-turn-numbers-')));
const WINDOW = fileStore.MAX_TAIL_BYTES;
hermes.setHome(dir);
test.after(() => { fileStore.MAX_TAIL_BYTES = WINDOW; hermes.setHome(null); fs.rmSync(dir, { recursive: true, force: true }); });

const BUILDING = 'The search index is being built. Try again in a few minutes.';
const NOT_COMPLETE = 'The search index does not hold this session completely. Leave aroundTurn out to read its end.';
const j = JSON.stringify;
function random(seed) {
  let s = seed;
  const next = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  return { below: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}
let files = 0;
let clock = Date.parse('2026-01-01T00:00:00Z');
const now = () => new Date(clock += 1000).toISOString();

// ── One growing session per backend ─────────────────────────────────────────────────────────────────────────────────
//
// `say(role, text)` adds a message, `tools()` a tool call without text, `change(rnd)` what else can happen to the past in this store.

function fileSession(id, lineOf, parse, head = []) {
  const file = path.join(dir, `${id}-${files++}.jsonl`);
  let lines = head.map(j);
  // Written when somebody is about to read it, not once per line: the tests add 80 lines and more in between. Asking for `file` or
  // calling `read` writes what is new. A line added after the last of these is not on disk yet, and a reader given the path earlier misses it.
  let changed = true;
  const put = () => { if (changed) fs.writeFileSync(file, lines.map((l) => `${l}\n`).join('')); changed = false; return file; };
  const add = (line) => { lines.push(j(line)); changed = true; };
  return {
    get file() { return put(); }, lines: () => lines, add,
    say: (role, text) => add(lineOf(role, text)),
    tools: () => add(lineOf('tool')),
    // A rewritten file: a line in the middle is gone, so later lines can stand where others stood.
    change(rnd) { if (lines.length > head.length + 3) { lines.splice(head.length + rnd.below(lines.length - head.length - 1), 1); changed = true; } },
    read: (prev) => parse(put(), prev),
  };
}

const incremental = (parser) => (file, prev) => { const r = parser.parseSessionIncremental({ kind: 'file', path: file }, prev ? {} : { forceChanges: true }, prev); return { report: r.row && r.row.searchTurns, prev: r.parseState }; };
const claudeLine = (role, text) => ({
  type: role === 'user' ? 'user' : 'assistant', uuid: `u${clock}`, timestamp: now(), sessionId: 's', cwd: '/work',
  message: role === 'user' ? { role, content: text } : { role: 'assistant', content: role === 'tool' ? [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'SECRET-INPUT' } }] : [{ type: 'text', text }] },
});
const codexLine = (role, text) => ({
  type: 'response_item', timestamp: now(),
  payload: role === 'tool' ? { type: 'function_call', name: 'shell', arguments: 'SECRET-INPUT' }
    : { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
function field1(s) {
  const body = Buffer.from(s, 'utf8');
  const size = body.length < 128 ? [body.length] : [(body.length & 127) | 128, body.length >> 7];
  return Buffer.concat([Buffer.from([0x0a, ...size]), body]);
}

const SESSIONS = {
  claude: () => fileSession('claude', claudeLine, (file, prev) => {
    const r = claude.readSessionFileIncremental(file, 'folder', dir, prev ? {} : { forceChanges: true }, prev);
    return r ? { report: r.session && r.session.searchTurns, prev: r.next } : { report: null, prev: null };
  }),
  codex: () => fileSession('codex', codexLine, incremental(codex), [{ type: 'session_meta', timestamp: now(), payload: { id: 'cx', cwd: dir } }]),
  pi() {
    const ids = [];
    let from = null;
    const entry = (extra) => { const id = `e${ids.length}`; const e = { id, parentId: from, timestamp: now(), ...extra }; ids.push(id); from = id; return e; };
    const lineOf = (role, text) => entry({ type: 'message', message: role === 'tool' ? { role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'bash', arguments: { command: 'SECRET-INPUT' } }] } : { role, content: [{ type: 'text', text }] } });
    const s = fileSession('pi', lineOf, incremental(pi), [{ type: 'session', id: 'pi', cwd: dir, timestamp: now() }]);
    // A branch change, or a compaction that repeats two messages: one line that opens a turn or two.
    s.change = (rnd) => {
      if (rnd.below(2) && ids.length) { from = rnd.pick(ids); return; }
      const kept = ['answer', 'prompt', 'again'].map((t, i) => ({ role: i ? 'user' : 'assistant', content: [{ type: 'text', text: `${t} ${mark()}` }] }));
      s.add(entry({ type: 'compaction', summary: 'SECRET-SUMMARY', retainedTail: kept.slice(rnd.below(2)) }));
    };
    return s;
  },
  agy() {
    const file = path.join(dir, `conv-${files++}.db`);
    const conv = new DatabaseSync(file);
    conv.exec('PRAGMA synchronous = OFF; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
    let last = -1;
    const add = (type, text) => conv.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL)').run(++last, type, field1(text));
    return {
      file, close: () => conv.close(),
      say: (role, text) => add(role === 'user' ? 14 : 15, text),
      tools: () => add(9, 'SECRET-INPUT'),
      change() { if (last >= 0) conv.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?').run(field1(`rewritten ${mark()}`), last); },
      read: (prev) => incremental(agy)(file, prev),
    };
  },
  hermes() {
    const home = fs.mkdtempSync(path.join(dir, 'home-'));
    hermes.setHome(home);
    const conv = new DatabaseSync(path.join(home, 'state.db'));
    conv.exec(`PRAGMA synchronous = OFF; CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, ended_at REAL, message_count INTEGER, cwd TEXT, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, finish_reason TEXT, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, display_kind TEXT);
      INSERT INTO sessions (id, source, started_at, cwd) VALUES ('hm', 'cli', 1780000000, 'proj')`);
    const add = (role, text) => conv.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('hm', ?, ?, ?)").run(role, text, (clock += 1000) / 1000);
    return {
      id: 'hm', close: () => { conv.close(); hermes.setHome(dir); },
      say: add, tools: () => add('tool', 'SECRET-OUTPUT'),
      change(rnd) {   // a rewind, or a summary in the user's role
        const live = conv.prepare('SELECT id FROM messages WHERE active = 1 ORDER BY id').all();
        if (rnd.below(2) && live.length) conv.prepare('UPDATE messages SET active = 0 WHERE id >= ?').run(live[Math.floor(live.length * 0.8)].id);
        else add('user', '[CONTEXT COMPACTION — REFERENCE ONLY] what happened\n--- END OF CONTEXT SUMMARY');
      },
      read(prev) { const r = hermes.parseSessionIncremental({ kind: 'db', ref: path.join(home, 'state.db'), sessionId: 'hm' }, prev ? {} : { forceChanges: true }, prev); return { report: r.row.searchTurns, prev: r.parseState }; },
    };
  },
};

let marks = 0;
/** A word no other message of this file holds. */
const mark = () => `mark${String(marks++).padStart(6, '0')}x`;
const markOf = (text) => (/mark\d{6}x/.exec(text) || [])[0];

const project = path.join(dir, 'project');
fs.mkdirSync(project);
const wipe = () => { db.exec('DELETE FROM search_session; DELETE FROM search_turn; DELETE FROM search_turn_text;'); createTurnIndexRepair(db).clean(true); };

function readerOn(rows, extra = {}) {
  return createDiscoveryReader({
    projectPath: project, getCachedSessions: () => rows, getSessionMeta: () => new Map(), activeSessions: new Map(), backends, turnIndex: store,
    searchSessions: async (ids, query, limit) => { while (createTurnIndexRepair(db).indexNext(1e6)) { /* what waits */ } return searchSessionsIn(j(ids), query, limit); },
    log: { warn(m) { throw new Error(m); }, error(m) { throw new Error(m); } }, ...extra,
  });
}
const rowFor = (id, s) => ({ sessionId: s.id || 's1', projectPath: project, backendId: id, filePath: s.file });
const applyReport = (s, report, extra = {}) => store.applyTurnReports([{ sessionId: s.id || 's1', folder: 'f', source: s.file || 'store', title: '', report, ...extra }]).results[0].result;

for (const id of Object.keys(SESSIONS)) {
  test(`${id}: the search, the read around a turn and the read of the end give one number`, async () => {
    wipe();
    fileStore.MAX_TAIL_BYTES = 6000;
    const s = SESSIONS[id]();
    try {
      const prompts = [];
      s.tools();   // before the first prompt: no turn 0, in neither
      for (let i = 0; i < 40; i++) {
        prompts.push(mark());
        s.say('user', `${prompts[i]} question`);
        s.tools();
        s.say('assistant', `the answer to ${prompts[i]}`);
      }
      assert.equal(applyReport(s, s.read(null).report), 'applied');
      const row = rowFor(id, s);
      const reader = readerOn([row]);
      const sessionId = row.sessionId;
      const tail = await reader.readSession({ sessionId, turns: 6 });
      assert.deepEqual(tail.turns.map((t) => t.n), [35, 36, 37, 38, 39, 40]);
      assert.equal(tail.partial, true);
      for (const t of tail.turns) assert.equal(markOf(t.user), prompts[t.n - 1]);
      for (const [n, turn] of [[1, null], [17, null], ...tail.turns.map((t) => [t.n, t])]) {
        const answer = JSON.parse((await run('searchSessions', { query: prompts[n - 1] }, { reader })).content[0].text);
        assert.deepEqual(answer.sessions.map((h) => [h.id, h.turn]), [[sessionId, n]]);
        const around = JSON.parse((await run('readSession', { sessionId, aroundTurn: answer.sessions[0].turn, turns: 3 }, { reader })).content[0].text);
        assert.deepEqual(around.turns.map((t) => t.n), n === 1 ? [1, 2, 3] : n === 40 ? [38, 39, 40] : [n - 1, n, n + 1]);
        for (const t of around.turns) assert.equal(markOf(t.user), prompts[t.n - 1]);
        if (turn) assert.deepEqual(around.turns.find((t) => t.n === n), turn, 'and the same turn: text, time, tools');
        assert.ok(!j(around).includes('SECRET'), 'no tool input or output');
      }
      assert.match((await reader.readSession({ sessionId, aroundTurn: 0 })).error, /has no turn 0 of this session. It has turns 1 to 40\./, 'the tool calls before the first prompt are no turn');
      // The whole session in one read: it counts by itself, without the index.
      fileStore.MAX_TAIL_BYTES = WINDOW;
      const alone = await readerOn([row], { turnIndex: undefined }).readSession({ sessionId, turns: 30 });
      assert.deepEqual([alone.turns[0].n, alone.turns.at(-1).n], [11, 40]);
    } finally { if (s.close) s.close(); }
  });

  test(`${id}: whatever happens between the reads, a number of the end is the one a full read gives, or null`, async () => {
    let known = 0;
    let unknown = 0;
    let stale = 0;
    for (let seed = 1; seed <= 8; seed++) {
      wipe();
      const rnd = random(seed);
      const s = SESSIONS[id]();
      try {
        const row = rowFor(id, s);
        const reader = readerOn([row]);
        let prev = null;
        for (let i = 0; i < 60; i++) {
          const what = rnd.below(12);
          if (what === 0) s.change(rnd);
          else if (what < 3) s.tools();
          else s.say(rnd.pick(['user', 'assistant']), `${mark()}${rnd.pick(['', ' é😀 words', ` ${'x'.repeat(300)}`])}`);
          // The index is now and then behind, as it is for a moment after every write.
          if (rnd.below(3) === 0) {
            const r = s.read(prev);
            prev = r.prev;
            if (r.report && applyReport(s, r.report) === 'gap') { const full = s.read(null); prev = full.prev; applyReport(s, full.report); }
          } else stale++;
          const full = s.read(null).report;
          if (!full) continue;
          const truth = new Map(full.turns.filter((t) => markOf(t.user)).map((t) => [markOf(t.user), t.n]));
          fileStore.MAX_TAIL_BYTES = 300 + rnd.below(6000);
          const res = await reader.readSession({ sessionId: row.sessionId, turns: 1 + rnd.below(8) });
          if (!res.available) continue;
          for (const t of res.turns) {
            if (t.n === null) { unknown++; assert.match(res.note, /n is null/); continue; }
            known++;
            if (t.n === 0) assert.equal(full.turns[0].n, 0, 'no turn 0 the index does not have');
            if (t.user) assert.equal(t.n, truth.get(markOf(t.user)), `seed ${seed}, step ${i}`);
            else if (markOf(t.assistant)) assert.ok(full.turns.find((x) => x.n === t.n).assistant.includes(markOf(t.assistant)), `seed ${seed}, step ${i}: the turn the read began in`);
          }
          const ns = res.turns.map((t) => t.n);
          assert.ok(ns.every((n, k) => n === null || k === 0 || n === ns[k - 1] + 1), 'one after the other');
        }
      } finally { if (s.close) s.close(); }
    }
    assert.ok(known > 500 && stale > 100, `${known} numbers, ${stale} steps behind`);
    if (['agy', 'hermes'].includes(id)) assert.equal(unknown, 0, 'a store counts by itself');
    else assert.ok(unknown > 0 && unknown < known, `${unknown} without a number`);
  });
}

test('claude: a `!` command reads as the command, at the end of the session and around its turn', async () => {
  wipe();
  const s = SESSIONS.claude();
  s.say('user', 'first'); s.say('assistant', 'one');
  s.say('user', '<bash-input>git walrus</bash-input>'); s.say('user', '<bash-stdout>PRINTED</bash-stdout><bash-stderr></bash-stderr>');
  s.say('user', 'last');
  assert.equal(applyReport(s, s.read(null).report), 'applied');
  const reader = readerOn([rowFor('claude', s)]);
  for (const args of [{}, { aroundTurn: 2, find: 'git walrus' }]) {
    const res = await reader.readSession({ sessionId: 's1', ...args });
    assert.deepEqual([res.turns.map((t) => [t.n, t.user]), res.note], [[[1, 'first'], [2, 'git walrus'], [3, 'last']], undefined]);
  }
});

// ── What a cut window can and cannot say ────────────────────────────────────────────────────────────────────────────

/** Forty turns of Claude's, `indexed` of them in the index, and the read of the last bytes. */
async function claudeTail({ indexed = 40, window = 3000, more = () => {}, extra = {} } = {}) {
  wipe();
  const s = SESSIONS.claude();
  for (let i = 1; i <= 40; i++) {
    s.say('user', `question ${i}`);
    s.say('assistant', `answer ${i}`);
    if (i === indexed) applyReport(s, s.read(null).report);
  }
  more(s);
  fileStore.MAX_TAIL_BYTES = typeof window === 'function' ? window(s.lines().map((l) => Buffer.byteLength(l) + 1)) : window;
  const reader = readerOn([rowFor('claude', s)], extra);
  return { s, reader, res: await reader.readSession({ sessionId: 's1' }) };
}

test('a window whose first turn is not in the index has no numbers and says so; the turns are still there', async () => {
  const { res } = await claudeTail({ indexed: 20 });
  assert.ok(res.turns.length > 2 && res.turns.every((t) => t.n === null));
  assert.match(res.turns.at(-1).user, /question 40/);
  assert.equal(res.note, 'Older history exists that this call did not return. The turns have no number here (n is null), because it is not known how many turns come before them. The search index has this session up to turn 20: aroundTurn 20 reads there.');
  const none = await claudeTail({ indexed: 0 });
  assert.ok(none.res.turns.every((t) => t.n === null));
  assert.doesNotMatch(none.res.note, /up to turn/);
});

test('a session that grew since it was indexed keeps its numbers, and the new turns count on from there', async () => {
  const { res } = await claudeTail({ indexed: 38 });
  assert.deepEqual(res.turns.map((t) => [t.n, t.user]).slice(-3), [[38, 'question 38'], [39, 'question 39'], [40, 'question 40']]);
});

test('a window inside one long turn has no number; one that begins inside a turn names it', async () => {
  const inside = await claudeTail({ more: (s) => { for (let i = 0; i < 40; i++) s.say('assistant', `step ${i}`); } });
  assert.deepEqual(inside.res.turns.map((t) => t.n), [null]);
  assert.match(inside.res.note, /has this session up to turn 40/);
  const cut = await claudeTail({ window: (bytes) => bytes.slice(-3).reduce((a, b) => a + b) + 9 });
  assert.deepEqual(cut.res.turns.map((t) => [t.n, t.user, t.assistant]), [[39, '', 'answer 39'], [40, 'question 40', 'answer 40']]);
  assert.match(cut.res.note, /The beginning of turn 39 was not read; aroundTurn 39 returns it\./);
});

test('a line at the same byte of a rewritten file is not taken for the one that was indexed', async () => {
  // All lines of a kind are equally long, so without turn 5 every later turn stands where the one before it stood.
  const { s, res } = await claudeTail({ indexed: 40, more: (x) => { x.lines().splice(20, 2); x.say('user', 'question 41'); } });
  assert.ok(s.lines().length === 79 && res.turns.every((t) => t.n === null), j(res.turns.map((t) => t.n)));
});

test('text that is stored in part numbers nothing and is not read around', async () => {
  const { s, reader } = await claudeTail();
  const [first] = splitReport(s.read(null).report, 60);
  assert.equal(applyReport(s, first), 'applied');
  assert.equal(store.getTurnSession('s1').through, '');
  assert.deepEqual(await reader.readSession({ sessionId: 's1', aroundTurn: 3 }), { ok: false, error: NOT_COMPLETE });
  assert.ok((await reader.readSession({ sessionId: 's1' })).turns.every((t) => t.n === null));
});

test('text of several bytes a character in front of the first prompt of the window does not move its place', async () => {
  const { res } = await claudeTail({
    more(s) {
      s.say('user', 'question 41'); s.say('assistant', 'é😀文字'.repeat(50)); s.say('user', 'question 42'); s.say('assistant', 'answer 42');
      applyReport(s, s.read(null).report);
    },
    window: (bytes) => bytes.slice(-3).reduce((a, b) => a + b) + 9,
  });
  assert.deepEqual(res.turns.map((t) => [t.n, t.user]), [[41, ''], [42, 'question 42']]);
});

test('hermes: a rewind between the read of the end and the count of the prompts leaves no number', async () => {
  wipe();
  const s = SESSIONS.hermes();
  const count = hermes.promptsBefore;
  try {
    for (let i = 1; i <= 50; i++) { s.say('user', `q${i}`); s.say('assistant', `a${i}`); }
    const read = () => readerOn([rowFor('hermes', s)]).readSession({ sessionId: 'hm', turns: 1 });
    assert.deepEqual((await read()).turns.map((t) => t.n), [50]);
    hermes.promptsBefore = (...args) => { s.change({ below: () => 1 }); return count(...args); };
    const res = await read();
    assert.deepEqual(res.turns.map((t) => [t.n, t.user]), [[null, 'q50']]);
  } finally { hermes.promptsBefore = count; s.close(); }
});

// ── What an answer says to do next ──────────────────────────────────────────────────────────────────────────────────

/** Does what the answers say until they say nothing more, as an agent would. The same refusal twice is a dead end. */
async function follow(reader, args, onWait) {
  const refused = [];
  for (let step = 0; step < 6; step++) {
    const res = await reader.readSession({ sessionId: 's1', ...args });
    if (res.ok && res.available) {
      const next = /aroundTurn (\d+) (?:reads there|returns it)/.exec(res.note || '');
      if (args.aroundTurn !== undefined || !next) return { res, refused };
      const then = await reader.readSession({ sessionId: 's1', aroundTurn: Number(next[1]) });
      assert.ok(then.ok && then.turns.some((t) => t.n === Number(next[1])), `the note promised turn ${next[1]}: ${j(then.error)}`);
      return { res, refused };
    }
    const said = res.error || res.reason;
    assert.ok(!refused.includes(said), `refused twice: ${said}`);
    refused.push(said);
    const turn = /read it with aroundTurn (\d+)|has (?:only turn|turns) (\d+)/.exec(said);
    if (/Try again in a few minutes/.test(said)) onWait();
    else if (/Leave aroundTurn out/.test(said)) args = {};
    else if (turn) args = { aroundTurn: Number(turn[1] || turn[2]) };
    else return { res, refused };   // a last word
  }
  return assert.fail('no end');
}

test('whatever the state, doing what the answer says ends in turns, or in a last word where nothing is left', async () => {
  let building = false;
  const extra = { isSearchBuilding: () => building };
  const done = () => { building = false; };
  const partly = (s) => assert.equal(applyReport(s, splitReport(s.read(null).report, 60)[0]), 'applied');
  const long = (s) => { for (let i = 0; i < 40; i++) s.say('assistant', `step ${i}`); };
  const states = {
    complete: {}, 'no entry': { indexed: 0 }, partly: { more: partly }, behind: { indexed: 20 },
    'behind, inside a turn': { indexed: 38, window: (bytes) => bytes.slice(-3).reduce((a, b) => a + b) + 9 },
    'one long turn': { more: long }, 'one long turn, partly': { more: (s) => { long(s); partly(s); } }, 'one long turn, no entry': { indexed: 0, more: long },
    'nothing but a part of a line': { window: 20 },
    'counted by itself, past the index': { indexed: 20, window: WINDOW, more: (s) => { long(s); long(s); } },
  };
  for (const [name, state] of Object.entries(states)) for (const waits of [false, true]) for (const args of [{}, { aroundTurn: 0 }, { aroundTurn: 2, find: 'question 2' }, { aroundTurn: 999 }]) {
    const { reader } = await claudeTail({ ...state, extra });
    building = waits;
    const { res } = await follow(reader, args, done);
    building = false;
    assert.ok(res.ok && res.available, `${name}, ${j(args)}`);
    if (state.window !== 20 || args.aroundTurn !== undefined) assert.ok(res.turns.length > 0, `${name}, ${j(args)}`);
    assert.doesNotMatch(res.note || '', /undefined/);
  }
  const past = await claudeTail(states['counted by itself, past the index']);
  assert.deepEqual([past.res.turns[0].n, past.res.note], [40, 'Older history exists that this call did not return. The beginning of turn 40 was not read.']);
  // Building: the end is read all the same, and nothing is promised that is refused at that moment.
  const inBuild = await claudeTail({ more: long, extra: { isSearchBuilding: () => true } });
  assert.doesNotMatch(inBuild.res.note, /aroundTurn/);

  for (const [body, left] of [['an old needle', 1], ['', 0]]) for (const waits of [false, true]) for (const args of [{}, { aroundTurn: 0 }, { aroundTurn: 5 }]) {
    const reader = indexed(null, { ...extra, backends: { get: () => ({ readTurnDigest: async () => null }) } });
    store.carryOver([{ sessionId: 's1', folder: 'f', title: 'x', body }]);
    building = waits;
    const { res, refused } = await follow(reader, args, done);
    building = false;
    if (left && (!waits || args.aroundTurn !== undefined)) assert.equal(res.turns[0].assistant, body);
    else if (!waits || args.aroundTurn !== undefined) assert.match(refused.at(-1), /Only its title was kept\.$/);
    else assert.equal(refused.at(-1), 'No transcript view is available for this session.');
  }
});

test('a transcript that cannot be read, of a session the index holds: the answer names the turn to read instead', async () => {
  const turns = [1, 2, 3].map((n) => ({ n, position: n, at: `t${n}`, user: `q${n}`, assistant: `a${n}`, tools: {} }));
  for (const readTurnDigest of [async () => null, async () => { throw new Error('locked'); }]) {
    let building = false;
    const reader = indexed(turns, { isSearchBuilding: () => building, backends: { get: () => ({ readTurnDigest }) } });
    const res = await reader.readSession({ sessionId: 's1' });
    assert.equal(res.available, false);
    assert.match(res.reason, / The search index has this session up to turn 3: aroundTurn 3 reads there\.$/);
    assert.deepEqual((await reader.readSession({ sessionId: 's1', aroundTurn: 3 })).turns.map((t) => t.n), [1, 2, 3]);
    building = true;
    assert.doesNotMatch((await reader.readSession({ sessionId: 's1' })).reason, /aroundTurn/, 'it would be refused now');
  }
});

test('a hit in a session that is held in part: the note of the search leads to its end', async () => {
  const { s, reader } = await claudeTail();
  applyReport(s, splitReport(s.read(null).report, 60)[0]);
  const found = await reader.searchSessions({ query: 'question 7' });
  assert.match(found.note, /call readSession with its id as sessionId and its turn as aroundTurn/);
  const { res, refused } = await follow(reader, { aroundTurn: found.sessions[0].turn }, () => assert.fail('nothing to wait for'));
  assert.deepEqual(refused, [NOT_COMPLETE]);
  assert.match(res.turns.at(-1).user, /question 40/);
  assert.doesNotMatch(res.note, /aroundTurn/, 'and does not send back');
});

// ── Around a turn ───────────────────────────────────────────────────────────────────────────────────────────────────

const said = (n, user, assistant = '', extra = {}) => ({ n, position: n, at: `t${n}`, user, assistant, tools: {}, ...extra });
const report = (turns) => ({ from: 0, base: 0, through: 1, turns });
/** A session that is in the index only: its transcript is nowhere, and asking for it fails the test. */
function indexed(turns, { rows, ...extra } = {}) {
  wipe();
  if (turns) assert.equal(applyReport({}, report(turns)), 'applied');
  const row = { sessionId: 's1', projectPath: project, backendId: 'x' };
  return readerOn(rows || [row], { backends: { get: () => ({ readTurnDigest() { throw new Error('the transcript was opened'); } }) }, ...extra });
}
const around = (reader, aroundTurn, more = {}) => reader.readSession({ sessionId: 's1', aroundTurn, ...more });
const many = (count, body = () => 'answer') => Array.from({ length: count }, (_, i) => said(i + 1, `q${i + 1}`, body(i + 1), { tools: { Read: 2 } }));

test('the window: five turns, moved inwards at the ends, at most thirty; the shape is the one of the other read', async () => {
  const reader = indexed(many(3000));
  const ns = async (n, turns) => (await around(reader, n, { turns })).turns.map((t) => t.n);
  assert.deepEqual(await ns(1500), [1498, 1499, 1500, 1501, 1502]);
  assert.deepEqual(await ns(1), [1, 2, 3, 4, 5]);
  assert.deepEqual(await ns(3000), [2996, 2997, 2998, 2999, 3000]);
  assert.deepEqual(await ns(1500, 2), [1500, 1501], 'what follows is worth more than what was before');
  assert.equal((await ns(1500, 999)).length, 30);
  const res = await around(reader, 1500, { turns: 1 });
  assert.deepEqual(res, {
    ok: true, session: res.session, available: true, turns: [{ n: 1500, at: 't1500', user: 'q1500', assistant: 'answer', tools: { Read: 2 } }],
    returned: 1, omitted: 0, partial: true, note: 'The session has turns 1 to 3000. Use another aroundTurn to read the others.',
  });
  assert.equal((await around(reader, 1500, { turns: 1, roles: 'user' })).turns[0].assistant, '');
  const all = await around(indexed(many(2)), 2);
  assert.deepEqual([all.partial, all.note, all.returned], [false, undefined, 2]);
});

test('over the ceiling the turns farthest from the named one go first, and the named one stays', async () => {
  const reader = indexed(many(20, () => 'a'.repeat(4000)));
  const res = await around(reader, 10, { turns: 9, maxCharsPerTurn: 4000 });
  assert.deepEqual(res.turns.map((t) => t.n), [8, 9, 10, 11, 12], 'not 10 to 14, and not 6 to 10');
  assert.deepEqual([res.returned, res.omitted, res.partial], [5, 4, true]);
  assert.deepEqual((await around(reader, 20, { turns: 9, maxCharsPerTurn: 4000 })).turns.map((t) => t.n), [16, 17, 18, 19, 20]);
  // One turn that does not fit alone, because every character takes six in JSON.
  const wide = await around(indexed([said(1, 'q', '\u001b'.repeat(9000)), said(2, 'r')]), 1, { maxCharsPerTurn: 4000 });
  assert.deepEqual(wide.turns.map((t) => t.n), [1]);
  assert.ok(j(wide.turns).length < 24000);
  assert.equal(wide.turns[0].assistant.split('\u001b').length - 1, 2000, 'half the cap');
  // Four of five fit: of the two that are equally far the older one goes.
  const tie = await around(indexed(many(20, () => 'a'.repeat(4000)).map((t) => ({ ...t, user: 'q'.repeat(1000) }))), 10, { maxCharsPerTurn: 4000 });
  assert.deepEqual(tie.turns.map((t) => t.n), [9, 10, 11, 12]);
});

test('find moves the cut to its first occurrence, in any case, on either side; without it the passage can be hidden', async () => {
  const long = `${'b'.repeat(50000)} The Needle is here ${'c'.repeat(50000)} needle ${'d'.repeat(9000)}`;
  const reader = indexed([said(1, 'q1', 'z'.repeat(120000)), said(2, 'short', long), said(3, `${'😀'.repeat(3000)}needle`, 'plain needle')]);
  const plain = await around(reader, 2, { maxCharsPerTurn: 100 });
  assert.ok(!/needle is/i.test(j(plain)));
  const res = await around(reader, 2, { maxCharsPerTurn: 100, find: 'nEEDLE' });
  const text = res.turns.find((t) => t.n === 2).assistant;
  assert.match(text, /^\[\.\.\. 49\d{3} characters omitted \.\.\.\]\nb+ The Needle is here c+\n\[\.\.\. 58\d{3} characters omitted \.\.\.\]$/);
  assert.equal(text.split('\n')[1].length, 100);
  assert.equal(res.turns.find((t) => t.n === 3).user, plain.turns.find((t) => t.n === 3).user, 'the other turns are cut as always');
  assert.deepEqual(res.turns[0], plain.turns[0], 'also one that is longer than the place of the passage');
  const edge = (await around(reader, 3, { maxCharsPerTurn: 50, find: 'needle' })).turns.find((t) => t.n === 3);
  assert.equal(edge.user, `[... 2956 characters omitted ...]\n${'😀'.repeat(44)}needle`, 'at the end the whole cap is used, and no character is split');
  assert.equal(edge.assistant, 'plain needle');
  // The same occurrence the search showed.
  while (createTurnIndexRepair(db).indexNext(1e6)) { /* what waits */ }
  const [hit] = searchSessionsIn(j(['s1']), 'The Needle is here', 5);
  assert.equal(hit.turn, 2);
});

test('find that is not in the turn, or only on the side that was left out, is said', async () => {
  const reader = indexed([said(1, 'q1', 'an answer with a needle'), said(2, 'q2')]);
  const miss = await around(reader, 2, { find: 'needle' });
  assert.deepEqual([miss.ok, miss.turns.length], [true, 2]);
  assert.equal(miss.note, 'The text of find is not in turn 2. Turn numbers can change when a session is rewritten, so search again.');
  assert.equal((await around(reader, 1, { find: 'needle' })).note, undefined);
  assert.equal((await around(reader, 1, { find: 'needle', roles: 'user' })).note, 'The text of find is in what the agent wrote in turn 1, which roles "user" leaves out.');
});

test('a turn of several parts comes back whole on both sides, and one that was cut in the index says so', async () => {
  const user = Array.from({ length: 9000 }, (_, i) => `w${i}`).join(' ');
  const assistant = Array.from({ length: 9000 }, (_, i) => `😀${i}`).join(' ');
  const reader = indexed([said(1, user, assistant), said(2, 'next', 'x', { truncated: true })]);
  assert.ok(db.prepare('SELECT count(*) FROM search_turn WHERE turn = 1').pluck().get() > 3);
  assert.deepEqual([store.getTurn('s1', 1).user, store.getTurn('s1', 1).assistant], [user, assistant]);
  const [t] = (await around(reader, 1, { turns: 1, maxCharsPerTurn: 300 })).turns;
  assert.ok(user.startsWith(t.user.split('\n')[0]) && user.endsWith(t.user.split('\n')[2]));
  assert.ok(assistant.startsWith(t.assistant.split('\n')[0]) && assistant.endsWith(t.assistant.split('\n')[2]));
  assert.equal((await around(reader, 2)).note, 'Turn 2 is very long and stored without its end; a later one may be too.');
});

test('a turn that is not there names the range; what is not indexed, or is being built, says so', async () => {
  const reader = indexed(many(214));
  assert.deepEqual(await around(reader, 500), { ok: false, error: 'The search index has no turn 500 of this session. It has turns 1 to 214.' });
  assert.equal((await around(indexed([said(0, '', 'intro'), said(1, 'q')]), 2)).error, 'The search index has no turn 2 of this session. It has turns 0 to 1.');
  assert.equal((await around(indexed([said(1, 'q')]), 0)).error, 'The search index has no turn 0 of this session. It has only turn 1.');
  assert.equal((await around(indexed([]), 1)).error, 'The search index has no turns of this session. Leave aroundTurn out to read its end.');
  assert.equal((await around(indexed(null), 1)).error, NOT_COMPLETE);
  assert.equal((await around(indexed(many(3), { isSearchBuilding: () => true }), 1)).error, BUILDING);
  // Rows that wait for the filler: the text is there, and that is all this needs.
  assert.equal(createTurnIndexRepair(db).inspect().missing === 0, false);
  assert.equal((await around(indexed(many(40), { isSearchPartial: () => true }), 30)).ok, true);
});

test('a session whose transcript is gone: turn 0 is its beginning, and both reads say that there is no more', async () => {
  const GONE = 'The transcript of this session is gone.';
  const reader = indexed(null, { backends: { get: () => ({ readTurnDigest: async () => null }) } });
  store.carryOver([{ sessionId: 's1', folder: 'f', title: 'x', body: 'an old needle' }]);
  const [hit] = searchSessionsIn(j(['s1']), 'old needle', 5);
  const res = await around(reader, hit.turn, { find: 'old needle' });
  assert.deepEqual(res.turns, [{ n: 0, at: null, user: '', assistant: 'an old needle', tools: {} }]);
  assert.equal(res.note, `${GONE} Only its beginning was kept, as turn 0. There is nothing else to read.`);
  assert.equal((await around(reader, 3)).error, `${GONE} Only its beginning was kept: read it with aroundTurn 0.`);
  const end = await reader.readSession({ sessionId: 's1' });
  assert.deepEqual([end.ok, end.available, end.reason], [true, false, `${GONE} Only its beginning was kept: read it with aroundTurn 0.`]);
  wipe();
  store.carryOver([{ sessionId: 's1', folder: 'f', title: 'x', body: '' }]);
  assert.equal((await around(reader, 0)).error, `${GONE} Only its title was kept.`);
});

test('nothing outside the scope is read around, and the index is not even asked about it', async () => {
  const other = path.join(dir, 'other');
  fs.mkdirSync(other, { recursive: true });
  const row = (sessionId, extra) => ({ sessionId, projectPath: project, backendId: 'x', ...extra });
  const rows = [row('mine'), row('theirs', { projectPath: other }), row('old'), row('sub', { parentSessionId: 'mine' })];
  const asked = [];
  const watched = Object.fromEntries(['getTurnSession', 'getTurn', 'hasTurn', 'findTurnAt'].map((f) => [f, (...a) => { asked.push(a[0]); return store[f](...a); }]));
  const reader = indexed(null, { rows, turnIndex: watched, getSessionMeta: () => new Map([['old', { archived: 1 }]]) });
  for (const { sessionId } of rows) store.applyTurnReports([{ sessionId, folder: 'f', source: 's', title: '', report: report([said(1, `SECRET ${sessionId}`)]) }]);
  const missing = await reader.readSession({ sessionId: 'nobody', aroundTurn: 1, find: 'SECRET' });
  assert.deepEqual(missing, { ok: false, error: NO_SUCH_SESSION });
  for (const sessionId of ['theirs', 'old', 'sub']) for (const aroundTurn of [1, 99]) {
    assert.deepEqual(await reader.readSession({ sessionId, aroundTurn, find: 'SECRET' }), missing);
  }
  // Another project: refused before anything is read, and with the grant only what is in that project.
  const refused = createReaderWithAccess(rows, watched, { ok: false, text: 'No.' });
  assert.deepEqual(await refused.readSession({ sessionId: 'theirs', aroundTurn: 1, project: 'x' }), { ok: false, error: 'No.' });
  assert.deepEqual(asked, []);
  const granted = createReaderWithAccess(rows, watched, { ok: true, path: other });
  assert.equal((await granted.readSession({ sessionId: 'theirs', aroundTurn: 1, project: 'x' })).turns[0].user, 'SECRET theirs');
  assert.deepEqual(await granted.readSession({ sessionId: 'mine', aroundTurn: 1, project: 'x' }), missing);
  assert.deepEqual([...new Set(asked)], ['theirs']);
});
function createReaderWithAccess(rows, turnIndex, answer) {
  return readerOn(rows, { turnIndex, access: { check: async () => answer } });
}

test('the arguments: a whole number, a phrase as the search takes it, and find only with a turn', async () => {
  const calls = [];
  const reader = { readSession: async (c) => { calls.push(c); return { ok: true }; } };
  const errorOf = async (args) => { const r = await run('readSession', { sessionId: 's', ...args }, { reader }); return r.isError ? r.content[0].text : null; };
  for (const bad of [-1, 1.5, '3', NaN, {}]) assert.equal(await errorOf({ aroundTurn: bad }), 'aroundTurn must be a whole number from 0');
  for (const bad of ['ab', 'x'.repeat(49), 'two\nlines', 7]) assert.equal(await errorOf({ aroundTurn: 1, find: bad }), 'find must be one word or phrase of 3 to 48 characters on one line');
  assert.equal(await errorOf({ find: 'needle' }), 'find needs aroundTurn. To find a text in a session, use searchSessions.');
  assert.equal(calls.length, 0);
  const plain = { sessionId: 's', turns: undefined, roles: undefined, maxCharsPerTurn: undefined };
  assert.equal(await errorOf({ aroundTurn: null, find: null }), null, 'the turn of a title hit');
  assert.equal(await errorOf({ aroundTurn: 0, find: ' needle ' }), null);
  assert.equal(await errorOf({ turns: null, maxCharsPerTurn: null }), null);
  assert.deepEqual(calls, [plain, { ...plain, aroundTurn: 0, find: 'needle' }, plain], 'null is an argument that was left out');
});
