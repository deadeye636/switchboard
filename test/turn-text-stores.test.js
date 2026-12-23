'use strict';
// #951 T4: the text per turn where the PAST of a session can change. Pi's transcript is a tree, Hermes rewinds and compacts, agy
// rewrites its last step. Whatever happens in between, applying the reports gives what one full read gives.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { turnsOf, diffTurns, readStoreTurns } = require('../src/backends/turn-text');
const { driver } = require('../src/backends/sqlite-driver');
const { withMemoryFile } = require('./helpers/memory-file');
const { GAP, consume, apply } = require('./helpers/turn-reports');

// Counted before the parser takes it (on first use): how many of agy's steps a read decodes.
const agyDigest = require('../src/backends/agy/turn-digest');
let agyDecoded = 0;
const agyMessageOf = agyDigest.messageOf;
agyDigest.messageOf = (e) => { agyDecoded++; return agyMessageOf(e); };

const pi = require('../src/backends/pi/parser');
const piDigest = require('../src/backends/pi/turn-digest');
const agy = require('../src/backends/agy/parser');
const hermes = require('../src/backends/hermes/reader');
const hermesDigest = require('../src/backends/hermes/turn-digest');
const { parseBackendSessions, _dbReadState, FILE_READ_STATE_MAX } = require('../src/backends/parse');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-text-stores-'));
hermes.setHome(dir);
test.after(() => { hermes.setHome(null); fs.rmSync(dir, { recursive: true, force: true }); });

const j = JSON.stringify;
const user = (text) => ({ role: 'user', text });
const agent = (text) => ({ role: 'assistant', text });
const turns = (...messages) => turnsOf(messages.map((message, i) => ({ message, position: i })));
const brief = (report) => report.turns.map((t) => [t.n, t.user, t.assistant]);
const quiet = (r) => r.turns.length === 0 && r.base === r.through;

/** The same numbers on every run. */
function random(seed) {
  let s = seed;
  const next = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  return { next, below: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)] };
}

// ── The comparison ──────────────────────────────────────────────────────────────────────────────────────────────────

test('diffTurns: from the first different turn on, removals included, and nothing for nothing', () => {
  const three = turns(user('one'), agent('a'), user('two'), user('three'));
  const first = diffTurns(null, three);
  assert.deepEqual([first.report.from, first.report.base, first.report.turns], [0, 0, three]);
  assert.deepEqual(diffTurns(first.sent, three).report, { from: 4, base: first.report.through, through: first.report.through, turns: [] });

  const fewer = diffTurns(first.sent, three.slice(0, 1));
  assert.deepEqual([fewer.report.from, fewer.report.base, fewer.report.turns], [2, first.report.through, []]);
  assert.notEqual(fewer.report.through, fewer.report.base, 'turns went, so this is not "nothing new"');
  assert.deepEqual(apply({ through: first.report.through, turns: three }, fewer.report).turns, three.slice(0, 1));

  const other = turns(user('one'), agent('a'), user('zwei'), user('three'));
  assert.deepEqual(diffTurns(first.sent, other).report.turns, other.slice(1));
  const grown = turns(user('three'), agent('c')).map((t) => ({ ...t, n: 3 }));
  assert.deepEqual([diffTurns(first.sent, grown, 2).report.from, diffTurns(first.sent, grown, 2).report.turns], [3, grown]);

  // Nothing in common is a full report, which always applies; a turn 0 that appears moves nothing but comes first.
  const zero = turns(agent('before'), user('one'));
  assert.deepEqual([diffTurns(first.sent, zero).report.from, diffTurns(first.sent, zero).report.base], [0, 0]);
  assert.deepEqual(diffTurns(first.sent, []).report.turns, []);
  assert.equal(diffTurns(first.sent, []).report.base, 0);
  assert.equal(quiet(diffTurns(diffTurns(null, []).sent, []).report), true);
});

test('diffTurns: `through` names the turns, whoever read them and in however many steps', () => {
  const all = turns(user('one'), agent('a'), user('two'));
  const steps = diffTurns(diffTurns(null, all.slice(0, 1)).sent, all);
  assert.equal(steps.report.through, diffTurns(null, all).report.through);
  assert.notEqual(diffTurns(null, turns(user('one'), agent('b'), user('two'))).report.through, steps.report.through, 'rewritten in place');
});

test('a read that failed is a gap for every store and leaves no memo; a store without the table is an empty session', () => {
  const broken = (message) => ({ before: () => { throw new Error(message); }, from: () => { throw new Error(message); } });
  const ok = readStoreTurns(null, { before: () => null, from: () => [{ position: 1, bytes: 1, message: user('one') }] });
  for (const prev of [null, ok.state]) {
    const failed = readStoreTurns(prev, broken('database is locked'));
    assert.equal(consume({ through: ok.report.through, turns: ok.report.turns }, failed.report), GAP);
    assert.equal(consume(null, failed.report), GAP);
    assert.equal(failed.state, null);
    assert.deepEqual(readStoreTurns(prev, broken('no such table: messages')).report.turns, []);
    assert.equal(readStoreTurns(prev, broken('no such table: messages')).report.base, 0);
  }
});

// ── The three backends ──────────────────────────────────────────────────────────────────────────────────────────────
//
// Each gives: `session(fn)`, which runs `fn` with a session that can `grow()` (a random step from `rnd`), and reads it with
// `full()` and `read(prev, opts)`; `said()` is what the digest's own reading makes of it.

const piFile = path.join(os.tmpdir(), 'in-memory-stores', 's-1.jsonl');
const piHead = { type: 'session', id: 's-1', cwd: '/work/<project>', timestamp: '2026-01-01T00:00:00Z' };
const piEntry = (id, parentId, message, extra) => ({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:01Z', message, ...extra });
const text = (t) => [{ type: 'text', text: t }];
const jsonl = (lines) => Buffer.from(lines.map((l) => `${typeof l === 'string' ? l : j(l)}\n`).join(''));

const BACKENDS = {
  pi: {
    session(fn) {
      withMemoryFile(piFile, (set) => {
        const lines = [piHead];
        const ids = [];
        const put = () => set(jsonl(lines));
        put();
        fn({
          grow(rnd) {
            const id = `e${lines.length}`;
            // Mostly on from the last entry, now and then from an older one: that is a branch change.
            const parent = ids.length ? (rnd.below(5) ? ids.at(-1) : rnd.pick(ids)) : null;
            const say = `words ${rnd.below(1000)} é😀`;
            lines.push(rnd.pick([
              () => piEntry(id, parent, { role: 'user', content: text(say) }),
              () => piEntry(id, parent, { role: 'user', content: say }),
              () => piEntry(id, parent, { role: 'assistant', content: [{ type: 'thinking', thinking: 'SECRET-THOUGHT' }, ...text(say)] }),
              () => piEntry(id, parent, { role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'bash', arguments: { command: 'SECRET-INPUT' } }] }),
              () => piEntry(id, parent, { role: 'toolResult', toolCallId: 't', content: text('SECRET-OUTPUT') }),
              () => ({ type: 'compaction', id, parentId: parent, summary: 'SECRET-SUMMARY' }),
              () => ({ type: 'label', id, parentId: parent, label: 'x' }),
            ])());
            ids.push(id);
            put();
          },
          full: () => pi.parseSession({ kind: 'file', path: piFile }).searchTurns,
          read: (prev, opts = {}) => { const r = pi.parseSessionIncremental({ kind: 'file', path: piFile }, opts, prev); return { report: r.row.searchTurns, prev: r.parseState }; },
          said: () => piDigest.messagesFromTail(jsonl(lines).toString('utf8')),
        });
      });
    },
  },
  agy: {
    session(fn) {
      const file = path.join(dir, `conv-${n++}.db`);
      const db = agyStore(file);
      let last = -1;
      try {
        fn({
          grow(rnd) {
            const say = `words number ${'abcdefghij'[rnd.below(10)]} ${'x'.repeat(rnd.below(30))}`;
            if (last >= 0 && !rnd.below(3)) db.prepare('UPDATE steps SET step_payload = ? WHERE idx = ?').run(field1(say), last);
            else db.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL)').run(++last, rnd.pick([14, 15, 15, 9, 23]), field1(say));
          },
          full: () => agy.parseSession({ kind: 'file', path: file }).searchTurns,
          read: (prev, opts = {}) => { const r = agy.parseSessionIncremental({ kind: 'file', path: file }, opts, prev); return { report: r.row.searchTurns, prev: r.parseState }; },
          said: () => agy.readMessages(file).map(agyMessageOf).filter(Boolean),
        });
      } finally { db.close(); }
    },
  },
};
for (const schema of ['old', 'archive', 'slots']) {
  BACKENDS[`hermes (${schema})`] = {
    session: (fn) => withHermes(schema, (store) => fn({
      grow: (rnd) => store.step(rnd),
      full: () => hermes.parseSession(store.handle).searchTurns,
      read: (prev, opts = {}) => { const r = hermes.parseSessionIncremental(store.handle, opts, prev); return { report: r.row.searchTurns, prev: r.parseState }; },
      said: () => hermes.readMessages('s1', { limit: 1e6, turns: true }).map(hermesDigest.messageOf).filter(Boolean),
    })),
  };
}

let n = 0;
const FAST = 'PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY; ';   // a throwaway store
/** A string field small enough for a one-byte length, as agy's own short ones. */
function field1(s) {
  const body = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([0x0a, body.length]), body]);
}
function agyStore(file, steps = []) {
  const db = new DatabaseSync(file);
  db.exec(FAST + 'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
  steps.forEach(([type, say], i) => db.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL)').run(i, type, field1(say)));
  return db;
}

const COLUMNS = {
  old: [],
  // From 2026-06 on: rows are archived, but nothing names the copies of one message.
  archive: ['active INTEGER', 'compacted INTEGER NOT NULL DEFAULT 0', 'display_kind TEXT'],
  slots: ['active INTEGER NOT NULL DEFAULT 1', 'compacted INTEGER NOT NULL DEFAULT 0', 'display_kind TEXT', 'display_metadata TEXT',
    '_compressed_summary INTEGER NOT NULL DEFAULT 0', 'display_order INTEGER'],
};
const SUMMARY = '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted:\nwhat happened\n\n'
  + '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---';

/** A Hermes store with one session, and what Hermes does to it. */
function withHermes(schema, fn) {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  hermes.setHome(home);
  const db = new DatabaseSync(path.join(home, 'state.db'));
  const has = (c) => COLUMNS[schema].some((x) => x.startsWith(`${c} `));
  db.exec(`${FAST} CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at REAL, ended_at REAL, message_count INTEGER, cwd TEXT, title TEXT);
    CREATE TABLE messages (${['id INTEGER PRIMARY KEY AUTOINCREMENT', 'session_id TEXT', 'role TEXT', 'content TEXT', 'timestamp REAL', 'finish_reason TEXT', ...COLUMNS[schema]].join(', ')});
    CREATE INDEX idx_messages_session_id ON messages(session_id);
    ${has('active') ? 'CREATE INDEX idx_messages_session_active ON messages(session_id, active, timestamp);' : ''}
    ${has('display_order') ? 'CREATE INDEX idx_messages_display_page ON messages(session_id, display_order, active DESC, id DESC) WHERE active = 1 OR compacted = 1;' : ''}
    INSERT INTO sessions (id, source, started_at, cwd) VALUES ('s1', 'cli', 1780000000, 'proj'), ('s2', 'cli', 1780000000, 'proj')`);
  let clock = 1780000000;
  const store = {
    db,
    handle: { kind: 'db', ref: path.join(home, 'state.db'), sessionId: 's1' },
    live: () => db.prepare(`SELECT * FROM messages WHERE session_id = 's1' ${has('active') ? 'AND active = 1' : ''} ORDER BY id`).all(),
    add(role, content, extra = {}) {
      const row = { session_id: 's1', role, content, timestamp: ++clock, ...(has('active') ? { active: 1 } : {}), ...extra };
      const keys = Object.keys(row);
      const id = Number(db.prepare(`INSERT INTO messages (${keys.join()}) VALUES (${keys.map(() => '?').join()})`).run(...Object.values(row)).lastInsertRowid);
      if (has('display_order') && !row.display_order) db.prepare('UPDATE messages SET display_order = id WHERE id = ?').run(id);
      return id;
    },
    /** Undo from this row on: soft-deleted, or deleted where the store cannot say so. */
    rewind(id) {
      db.prepare(has('active') ? "UPDATE messages SET active = 0 WHERE session_id = 's1' AND active = 1 AND id >= ?" : "DELETE FROM messages WHERE session_id = 's1' AND id >= ?").run(id);
    },
    /** `archive_and_compact`: archive all, take the tail's originals out, insert head copies, the summary and tail copies. */
    compact({ head = 1, tail = 1, role = 'user', summary = SUMMARY, merge = (content) => content } = {}) {
      const rows = store.live();
      const kept = tail ? rows.slice(-tail) : [];
      db.exec("UPDATE messages SET active = 0, compacted = 1 WHERE session_id = 's1' AND active = 1");
      for (const r of kept) db.prepare('UPDATE messages SET compacted = 0 WHERE id = ?').run(r.id);
      const copy = (r, extra) => store.add(r.role, r.content, { timestamp: r.timestamp, ...(r.display_kind ? { display_kind: r.display_kind } : {}), ...extra });
      for (const r of rows.slice(0, head)) copy(r, has('display_order') ? { display_order: r.display_order } : {});
      const flag = has('_compressed_summary') ? { _compressed_summary: 1 } : {};
      if (role) store.add(role, summary, flag);
      kept.forEach((r, i) => (!role && i === 0 ? store.add(r.role, merge(r.content), { timestamp: r.timestamp, ...flag }) : copy(r)));
    },
    step(rnd) {
      const live = store.live();
      const say = `words ${rnd.below(1000)}`;
      const what = rnd.below(12);
      if (what === 0 && live.length) store.rewind(rnd.pick(live).id);
      else if (what === 1 && live.length > 3 && has('compacted')) store.compact({ role: rnd.pick(['user', 'assistant']) });
      else if (what === 2 && live.length) db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(`${live.at(-1).content} and more`, live.at(-1).id);
      else if (what === 3) store.add('tool', 'SECRET-OUTPUT');
      else if (what === 4) store.add('user', 'another session', { session_id: 's2' });
      else if (what === 5 && has('display_kind')) store.add('user', 'SECRET-SCAFFOLD', { display_kind: 'hidden' });
      else store.add(rnd.pick(['user', 'assistant']), say);
    },
  };
  try { return fn(store); } finally { db.close(); hermes.setHome(dir); }
}

for (const [id, backend] of Object.entries(BACKENDS)) {
  test(`${id}: any way a session changes, in any splits, gives the turns of one full read`, () => {
    let removed = 0;
    for (let seed = 1; seed <= (id === 'pi' ? 20 : 6); seed++) {
      const rnd = random(seed);
      backend.session((s) => {
        let prev = null;
        let stored = null;
        for (let i = 0; i < 45; i++) {
          s.grow(rnd);
          if (rnd.below(3) === 0) continue;   // several changes in one read
          const r = s.read(prev);
          prev = r.prev;
          stored = apply(stored, r.report);
          if (!r.report.turns.length && r.report.base !== r.report.through) removed++;
          const full = s.full();
          assert.deepEqual([full.from, full.base], [0, 0]);
          assert.deepEqual(stored, { through: full.through, turns: full.turns }, `seed ${seed}, step ${i}`);
          assert.ok(!j(full).includes('SECRET'), 'no tool text, no thinking, no scaffolding');
          const plain = (list) => list.map(({ position, ...t }) => t);
          assert.deepEqual(plain(full.turns), plain(turnsOf(s.said().map((message) => ({ message, position: 0 })))), 'the digest reads the same turns');
          assert.ok(quiet(s.read(prev).report), 'unchanged: an empty report');
        }
      });
    }
    if (id !== 'agy') assert.ok(removed > 0, 'turns also went without new ones coming');
  });

  test(`${id}: a dropped reply and an older full report that came late show on the next row, and one full read heals`, () => {
    // A seed whose second report is a delta: a change that reaches the first turn is reported in full and shows nothing here.
    let checked = 0;
    for (let seed = 1; seed <= 20; seed++) backend.session((s) => {
      const rnd = random(seed);
      for (let i = 0; i < 12; i++) s.grow(rnd);
      const older = s.full();
      const first = s.read(null);
      const stored = apply(null, first.report);
      s.grow(rnd);
      const second = s.read(first.prev);
      if (quiet(second.report) || second.report.base === 0) return;
      checked++;
      const current = apply(stored, second.report);
      const third = s.read(second.prev);
      assert.ok(quiet(third.report));
      assert.deepEqual(apply(current, third.report), current, 'nothing lost: no gap');
      assert.equal(consume(stored, third.report), GAP, 'the second report was dropped');
      assert.equal(consume(apply(current, older), third.report), GAP, 'the older scan came last');
      assert.equal(consume(null, third.report), GAP, 'no stored session');
      const healed = s.read(third.prev, { forceChanges: true });
      assert.deepEqual(healed.report, s.full(), 'a forced read is a full one');
      assert.deepEqual(apply(stored, healed.report), current);
      assert.deepEqual(apply(current, s.read(healed.prev).report), current, 'and the next one goes on from it');
      assert.ok(quiet(s.read(healed.prev, { forceChanges: true, turnsAsDelta: true }).report), 'turnsAsDelta spares it');
      assert.deepEqual(s.read(first.prev).report, second.report, 'a state used twice gives the same report twice');
    });
    assert.ok(checked > 2, `${checked} seeds checked`);
  });
}

// ── Pi ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('pi: a branch change replaces the turns from the first different one, or only takes them away', () => {
  withMemoryFile(piFile, (set) => {
    const lines = [piHead,
      piEntry('a', null, { role: 'user', content: text('one') }),
      piEntry('b', 'a', { role: 'assistant', content: text('first') }),
      piEntry('c', 'b', { role: 'user', content: text('two') }),
      piEntry('d', 'c', { role: 'user', content: text('three') })];
    const read = (prev) => { set(jsonl(lines)); const r = pi.parseSessionIncremental({ kind: 'file', path: piFile }, {}, prev); return { report: r.row.searchTurns, prev: r.parseState }; };
    const first = read(null);
    assert.deepEqual(brief(first.report), [[1, 'one', 'first'], [2, 'two', ''], [3, 'three', '']]);
    const bytes = jsonl(lines);
    for (const t of first.report.turns) assert.ok(bytes.toString('utf8', t.position, bytes.indexOf(0x0a, t.position)).includes(t.user), 'the byte its line starts at');

    // Back to `b` with an entry that says nothing: two turns go, none comes.
    lines.push({ type: 'label', id: 'e', parentId: 'b', label: 'x' });
    const back = read(first.prev);
    assert.deepEqual([back.report.from, back.report.turns, back.report.base], [2, [], first.report.through]);
    assert.notEqual(back.report.through, back.report.base);
    lines.push(piEntry('f', 'e', { role: 'user', content: text('zwei') }));
    const on = read(back.prev);
    assert.deepEqual([on.report.from, brief(on.report)], [2, [[2, 'zwei', '']]]);
    // And to the old branch again: the turns come back whole.
    lines.push({ type: 'label', id: 'g', parentId: 'd', label: 'y' });
    const again = read(on.prev);
    assert.deepEqual([again.report.from, brief(again.report), again.report.through], [2, [[2, 'two', ''], [3, 'three', '']], first.report.through]);
  });
});

test('pi: cut at every byte, and rewritten or shrunk, the file gives the turns of a full read', () => {
  withMemoryFile(piFile, (set) => {
    const bytes = jsonl([piHead, piEntry('a', null, { role: 'user', content: text('erste Fräge 😀') }), '{"broken', '7',
      piEntry('b', 'a', { role: 'assistant', content: text('文字') }), piEntry('c', 'a', { role: 'user', content: text('neu') })]);
    const read = (b, prev) => { set(b); return pi.parseSessionIncremental({ kind: 'file', path: piFile }, {}, prev); };
    const { row: whole, parseState } = read(bytes, null);
    for (let cut = 1; cut < bytes.length; cut++) {
      const first = read(bytes.subarray(0, cut), null);
      const second = read(bytes, first.parseState);
      assert.deepEqual(apply(first.row ? apply(null, first.row.searchTurns) : null, second.row.searchTurns).turns, whole.searchTurns.turns, `cut ${cut}`);
    }
    const shorter = bytes.subarray(0, bytes.lastIndexOf(0x0a, bytes.length - 2) + 1);
    const got = read(shorter, parseState).row.searchTurns;
    assert.deepEqual([got.from, got.base, brief(got)], [0, 0, [[1, 'erste Fräge 😀', '文字']]]);
  });
});

// ── Hermes ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const readHermes = (store, prev = null, opts = {}) => { const r = hermes.parseSessionIncremental(store.handle, opts, prev); return { report: r.row.searchTurns, prev: r.parseState }; };

/** The message rows the turns were read from, by id, while `fn` runs. */
function rowsRead(fn) {
  const d = driver();
  const open = d.open;
  const ids = [];
  d.open = (...a) => {
    const db = open(...a);
    return { ...db, all: (sql, ...p) => { const rows = db.all(sql, ...p); if (/ AS summary/.test(sql)) ids.push(...rows.map((r) => r.id)); return rows; } };
  };
  try { fn(); } finally { d.open = open; }
  return ids;
}

test('hermes: an append reads the open turn and the new rows only, a rewind reads all', () => {
  withHermes('slots', (store) => {
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push(store.add('user', `q${i}`), store.add('assistant', `a${i}`));
    let state;
    assert.deepEqual(rowsRead(() => { state = readHermes(store); }), ids);
    const more = store.add('assistant', 'more');
    assert.deepEqual(rowsRead(() => { state = readHermes(store, state.prev); }), [...ids.slice(-2), more]);
    assert.deepEqual([state.report.from, brief(state.report)], [20, [[20, 'q19', 'a19\n\nmore']]]);
    const next = store.add('user', 'q20');
    assert.deepEqual(rowsRead(() => { state = readHermes(store, state.prev); }), [...ids.slice(-2), more, next]);
    assert.deepEqual(brief(state.report), [[21, 'q20', '']], 'the turn that did not change is not sent again');
    assert.deepEqual(rowsRead(() => { state = readHermes(store, state.prev); }), [next]);
    assert.ok(quiet(state.report));

    store.rewind(ids[37]);   // behind q18: its answer and two turns go
    const answer = store.add('assistant', 'other');
    assert.deepEqual(rowsRead(() => { state = readHermes(store, state.prev); }), [...ids.slice(0, 37), answer]);
    assert.deepEqual([state.report.from, brief(state.report)], [19, [[19, 'q18', 'other']]]);

    // The open turn loses its prompt and nothing comes: only a removal.
    store.rewind(ids[36]);
    state = readHermes(store, state.prev);
    assert.deepEqual([state.report.from, state.report.turns, quiet(state.report)], [19, [], false]);
    assert.ok(quiet(readHermes(store, state.prev).report));
  });
});

test('hermes: text that joined a turn already closed is not lost when the open prompt goes', () => {
  withHermes('slots', (store) => {
    store.add('user', 'one');
    const two = store.add('user', 'two');
    store.add('assistant', 'kept');
    const state = readHermes(store);
    store.db.prepare('UPDATE messages SET active = 0 WHERE id = ?').run(two);
    assert.deepEqual(brief(readHermes(store, state.prev).report), [[1, 'one', 'kept']]);
  });
});

for (const schema of ['archive', 'slots']) {
  test(`hermes (${schema}): a compaction moves no turn, counts none twice, and its summary joins`, async () => {
    let digest;
    let twice;
    withHermes(schema, (store) => {
      for (const i of [1, 2, 3, 4]) { store.add('user', `q${i}`); store.add('assistant', `a${i}`); }
      const before = readHermes(store);
      store.compact({ head: 2, tail: 2 });
      const after = readHermes(store, before.prev);
      const expected = [[1, 'q1', 'a1'], [2, 'q2', 'a2'], [3, 'q3', `a3\n\n${SUMMARY}`], [4, 'q4', 'a4']];
      assert.deepEqual(brief(hermes.parseSession(store.handle).searchTurns), expected);
      assert.deepEqual(after.report.from, 3, 'the turns before the summary stand');
      // Again, on top: head copies are archived beside their originals.
      store.add('user', 'q5');
      store.compact({ head: 2, tail: 1, role: 'assistant' });
      twice = apply(apply(apply(null, before.report), after.report), readHermes(store, after.prev).report);
      assert.deepEqual(twice.turns.map((t) => [t.n, t.user]), [[1, 'q1'], [2, 'q2'], [3, 'q3'], [4, 'q4'], [5, 'q5']]);
      digest = hermesDigest.readTurnDigest('s1');   // reads before its first await
      // What this must not touch: the viewer shows the live rows, the body of today's index the archived ones too.
      assert.equal(hermes.readMessages('s1').length, store.live().length);
      assert.ok(hermes.parseSession(store.handle).textContent.includes('q3'));
    });
    const { messages } = await digest;
    assert.deepEqual(brief({ turns: turnsOf(messages.map((message) => ({ message, position: 0 }))) }), brief(twice));
  });
}

test('hermes: a summary merged into a prompt opens its turn with the user\'s words; one merged into an answer joins', () => {
  const END = SUMMARY.slice(SUMMARY.indexOf('--- END'));
  const forms = {
    'in front': (c) => `${SUMMARY}\n\n${c}`,
    behind: (c) => `[PRIOR CONTEXT — for reference only; not a new message]\n${c}\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n${SUMMARY}`,
  };
  for (const schema of ['archive', 'slots']) {
    for (const [name, merge] of Object.entries(forms)) {
      withHermes(schema, (store) => {
        store.add('user', 'q1'); store.add('assistant', 'a1'); store.add('user', 'q2\nwith a line');
        store.compact({ head: 0, tail: 1, role: null, merge });
        assert.deepEqual(brief(readHermes(store).report), [[1, 'q1', 'a1'], [2, 'q2\nwith a line', '']], `${schema}, ${name}`);
      });
      withHermes(schema, (store) => {
        store.add('user', 'q1'); store.add('assistant', 'a1');
        store.compact({ head: 0, tail: 1, role: null, merge });
        assert.deepEqual(brief(readHermes(store).report), [[1, 'q1', merge('a1')]], `${schema}, ${name}, assistant`);
      });
    }
  }
  const m = (content, summary) => hermesDigest.messageOf({ message: { role: 'user', content }, ...(summary ? { summary } : {}) });
  assert.equal(m(SUMMARY).opens, false, 'known by its head where the column is missing');
  assert.equal(m(`an odd summary\n${END}`, true).opens, false, 'and by the flag where the head is not known');
  assert.equal(m(`${SUMMARY}\n\n[STILL IN PROGRESS — this is the active request]\nq1`, true).opens, false, 'the prompt has its turn already');
  assert.equal(m('[STILL IN PROGRESS — this is the active request]\nq1').opens, false);
  assert.deepEqual(m('What does [CONTEXT COMPACTION mean?'), { role: 'user', text: 'What does [CONTEXT COMPACTION mean?' });
});

test('hermes: a row that joins two prompts for the model is not a third one', () => {
  withHermes('slots', (store) => {
    store.add('user', 'q1');
    store.add('user', 'q2');
    store.add('user', 'q1\n\nq2', { display_metadata: '{"model_only": true}' });
    store.add('user', 'q3', { display_metadata: 'not json' });
    assert.deepEqual(brief(readHermes(store).report), [[1, 'q1', ''], [2, 'q2', ''], [3, 'q3', '']]);
  });
});

const TASKS = '[Your active task list was preserved across context compression]\n- [>] 1. do it (in_progress)';

test('hermes: what the runtime writes in the user\'s role joins, alone or behind a prompt', () => {
  for (const schema of ['old', 'archive', 'slots']) {
    withHermes(schema, (store) => {
      store.add('user', 'q1');
      store.add('assistant', 'a1');
      store.add('user', TASKS);
      store.add('user', `q2\n\n${TASKS}`);
      assert.deepEqual(brief(readHermes(store).report), [[1, 'q1', `a1\n\n${TASKS}`], [2, 'q2', '']], schema);
    });
  }
  const m = (content) => hermesDigest.messageOf({ message: { role: 'user', content } });
  for (const head of ['[System: Your previous response was truncated by the output length limit.', '[System: The previous response was cut off by a network error',
    '[System: Your previous tool call (x) was too large', '[IMPORTANT: Background process p1 finished', 'Continue from the compressed conversation context above. This marker exists because no human',
    "You've reached the maximum number of tool-calling iterations allowed. Please provide a final response", '[System: Your previous response contained only internal reasoning and',
    '[System: Continue now. Execute the required tool calls and', '[System: Your previous message ended the turn with a fragment that',
    'Your previous turn indicated a tool call but none was included. Do', 'You just executed tool calls but returned an empty response. Please']) {
    assert.deepEqual([m(head).opens, m(head).text], [false, head]);
    assert.equal(m(`Why does it say "${head}"?`).opens, undefined);
  }
  const quoted = 'What is this?\n\n[Your active task list was preserved across context compression]';
  assert.equal(m(quoted).text, quoted);
  // Hermes joins the next prompt to the row that holds the list (`_merge_consecutive_users`): what the user wrote stays, on their side.
  const nested = `${TASKS}\n  - [ ] 2. more (pending)\n\n[Skills pruned during compression \u2014 reload before acting on these tasks]\nThe task list above`;
  for (const list of [TASKS, nested]) {
    assert.equal(m(list).opens, false);
    for (const [row, said] of [[`${list}\n\nnext\n\nmore`, 'next\n\nmore'], [`q1\n\n${list}\n\nq2`, 'q1\n\nq2'], [`q1\n\n${list}\n\nq2\n\n${list}`, 'q1\n\nq2']]) {
      assert.deepEqual([m(row).opens, m(row).text], [undefined, said]);
    }
  }
});

for (const schema of ['archive', 'slots']) {
  test(`hermes (${schema}): undoing the copy of an archived prompt takes the prompt away, a carried copy does not`, () => {
    withHermes(schema, (store) => {
      store.add('user', 'q1'); store.add('assistant', 'a1');
      for (const i of [2, 3]) { store.add('user', `q${i}`); store.add('assistant', `a${i}`); }
      store.compact({ head: 2, tail: 2 });
      const before = readHermes(store);
      const prompts = (report) => report.turns.map((t) => t.user);
      assert.deepEqual(prompts(before.report), ['q1', 'q2', 'q3']);
      // Compacted once more with everything carried as tail: the copies of the first round are cleared, but newer ones stand behind.
      store.compact({ head: 0, tail: store.live().length, role: null, merge: (c) => c });
      assert.deepEqual(prompts(hermes.parseSession(store.handle).searchTurns), ['q1', 'q2', 'q3']);
      // Undone from the copy of q1 on. q2 was archived without a copy and stays; its answer too.
      store.rewind(store.live().find((r) => r.content === 'q1').id);
      const after = readHermes(store, before.prev).report;
      const full = hermes.parseSession(store.handle).searchTurns;
      assert.deepEqual(brief(full), [[1, 'q2', 'a2']]);
      assert.deepEqual(apply(apply(null, before.report), after), { through: full.through, turns: full.turns });
    });
  });
}

test('hermes: a carrier with other text in the slot of its archived original is not a second turn', () => {
  withHermes('slots', (store) => {
    const q1 = store.add('user', 'q1');
    store.add('assistant', 'a1');
    store.db.exec('UPDATE messages SET active = 0, compacted = 1');
    store.add('user', `${SUMMARY}\n\nq1`, { display_order: q1, _compressed_summary: 1 });
    store.add('user', 'q2');
    assert.deepEqual(brief(readHermes(store).report), [[1, 'q1', 'a1'], [2, 'q2', '']]);
  });
});

test('hermes: the looks for other copies of a row go by slot or timestamp, never along the row ids', () => {
  for (const schema of ['archive', 'slots']) {
    withHermes(schema, (store) => {
      store.add('user', 'q1');
      const { prev } = readHermes(store);
      const asked = [];
      const d = driver();
      const { open } = d;
      d.open = (...a) => {
        const db = open(...a);
        const note = (call) => (sql, ...p) => { if (/ messages [orn] /.test(sql)) asked.push([sql, p]); return call(sql, ...p); };
        return { ...db, all: note(db.all), get: note(db.get) };
      };
      try { readHermes(store, prev); hermes.readMessages('s1', { turns: true }); } finally { d.open = open; }
      assert.equal(asked.length, 3, 'the check, the rows, the digest');
      for (const [sql, p] of asked) {
        const looks = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p).map((r) => r.detail).filter((x) => /^(SEARCH|SCAN) [orn]\b/.test(x));
        assert.equal(looks.length, schema === 'slots' ? 4 : 3);
        for (const look of looks) assert.match(look, /\(session_id=\? AND (display_order=\?|active=\? AND timestamp=\?)/);
      }
    });
  }
});

// ── agy ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('agy: a changed last step is reported, and only the open turn is decoded again', () => {
  const file = path.join(dir, `conv-${n++}.db`);
  const db = agyStore(file, [[14, 'first question'], [15, 'first answer'], [14, 'second question'], [9, 'list_dir'], [15, 'partial answer']]);
  try {
    const read = (prev) => { agyDecoded = 0; const r = agy.parseSessionIncremental({ kind: 'file', path: file }, {}, prev); return { report: r.row.searchTurns, prev: r.parseState, decoded: agyDecoded }; };
    const first = read(null);
    assert.deepEqual(first.report.turns.map((t) => [t.n, t.position, t.at, t.user, t.assistant]),
      [[1, 0, null, 'first question', 'first answer'], [2, 2, null, 'second question', 'partial answer']]);
    assert.equal(first.decoded, 4);
    db.prepare('UPDATE steps SET step_payload = ? WHERE idx = 4').run(field1('partial answer, now whole'));
    const second = read(first.prev);
    assert.deepEqual([second.report.from, brief(second.report), second.decoded], [2, [[2, 'second question', 'partial answer, now whole']], 2]);
    // The plan assumes agy leaves older steps alone. If it does not, all are decoded.
    db.prepare('UPDATE steps SET step_payload = ? WHERE idx = 1').run(field1('first answer, edited'));
    const third = read(second.prev);
    assert.deepEqual([third.report.from, third.decoded], [0, 4]);
    assert.deepEqual(apply(null, third.report).turns, agy.parseSession({ kind: 'file', path: file }).searchTurns.turns);
  } finally { db.close(); }
});

test('agy: steps that cannot be read are a gap, not an empty session', () => {
  const file = path.join(dir, `conv-${n++}.db`);
  const db = agyStore(file, [[14, 'first question']]);
  try {
    const { row, parseState } = agy.parseSessionIncremental({ kind: 'file', path: file }, {}, null);
    db.exec('ALTER TABLE steps RENAME COLUMN metadata TO other');
    for (const prev of [null, parseState]) {
      const { searchTurns } = agy.parseSessionIncremental({ kind: 'file', path: file }, {}, prev).row;
      assert.equal(consume({ through: row.searchTurns.through, turns: row.searchTurns.turns }, searchTurns), GAP);
    }
  } finally { db.close(); }
});

// ── The scan loop ───────────────────────────────────────────────────────────────────────────────────────────────────

test('the scan loop keeps a memo for a db session too: a lost row is read in full once, then only its news', () => {
  withHermes('slots', (store) => {
    store.add('user', 'one');
    store.add('user', 'two');
    const b = { id: 'hermes', ...hermes };
    const version = hermes.PARSER_SCHEMA_VERSION;
    const scan = (parserVersion, { force = false, marker = 'new' } = {}) => {
      const row = parserVersion === undefined ? null : { sessionId: 's1', changeMarker: 'old', parserVersion };
      const { sessions } = parseBackendSessions(b, { handles: [{ ...store.handle, marker }], cachedByFile: new Map(), cachedById: new Map(row ? [['s1', row]] : []), force });
      return sessions.length ? sessions[0].searchTurns.turns.length : 'skipped';
    };
    assert.equal(scan(), 2, 'first read');
    assert.equal(scan(), 0, 'no row yet, already read in full');
    assert.equal(scan(version), 0, 'stored');
    store.add('user', 'three');
    assert.equal(scan(version), 1, 'only the new turn');
    assert.equal(scan(), 3, 'the row was lost');
    assert.equal(scan(), 0, 'and is not taken again');
    assert.equal(scan(version - 1), 3, 'a row of an older parser');
    assert.equal(scan(version, { marker: 'old' }), 'skipped');
    assert.equal(scan(version, { force: true }), 3, 'a rebuild repairs');
    scan();
    assert.equal(scan(undefined, { force: true }), 3);
  });
});

test('the memo for db sessions is bounded, and apart for two stores', () => {
  const seen = [];
  const b = {
    id: 'x',
    parseSessionIncremental: (h, opts, prev) => { seen.push(prev); return { row: { sessionId: h.sessionId, cwd: dir }, parseState: `${h.ref}/${h.sessionId}` }; },
  };
  const scan = (handles) => parseBackendSessions(b, { handles: handles.map((h) => ({ kind: 'db', ...h })), cachedByFile: new Map(), cachedById: new Map() });
  scan([{ ref: 'A', sessionId: '1' }, { ref: 'B', sessionId: '1' }]);
  scan([{ ref: 'B', sessionId: '1' }]);
  assert.deepEqual(seen, [null, null, 'B/1']);
  scan(Array.from({ length: FILE_READ_STATE_MAX + 5 }, (_, i) => ({ ref: 'C', sessionId: String(i) })));
  assert.equal(_dbReadState.size, FILE_READ_STATE_MAX);
});
