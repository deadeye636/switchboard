// The search index over whole sessions, one entry per turn (#951): applying what a parser reports, the deletes, the title and the
// lookups. The query is `createTurnSearch` in `search-query-util.js`, shared with the search worker; the filler that indexes what
// a large write left waiting is `search-index-repair.js`. Plans stay in the tables of `search-store.js`.
//
//   search_session   one row per session: how far its transcript was read, and whose transcript that was
//   search_turn      one row per PART of a turn (`turn = -1` is the title), with the turn's facts
//   search_turn_text the text of that row, same rowid
//   search_turn_fts  the trigram index over it, external content
//
// THE RULES OF `search-store.js` HOLD (#959): every write is one transaction, retried as a whole, and a row leaves the index only
// if `search_turn_fts_docsize` says it is in it.
//
// A ROW IS NEVER REWRITTEN, IT IS REPLACED UNDER A NEW ID. That is what lets a large write skip the index: the new row waits for
// the filler, and the old one, without its `search_turn` row, is out of every result at once and taken out of the index later.
// AUTOINCREMENT keeps an id from coming back while the index may still hold its words.
//
// THE DDL IS HERE AND NOT IN schema.js OR A MIGRATION: like `search-store.js` this file loads below `runMigrations`. Statements are
// prepared on first use, so a read-only database without these tables still opens.
'use strict';

const { db } = require('./connection');
const { runWithBusyRetry } = require('./sqlite-busy-retry');
const { backendScopeClause, prepScoped: sql } = require('./session-store');
const { FTS_QUERY_MAX_CHARS, createTurnSearch } = require('./search-query-util');

// `through`, `position` and `at` have no type on purpose: they are a number or a string, and a typed column would turn '5' into 5.
// `body` is the FIRST column of the index: FTS5 marks every entry of a later column with two bytes, which for the text came to a
// quarter of the index (measured: 67 MB with the title first, 51 without a title column).
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_session (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL UNIQUE,
      folder TEXT,
      source TEXT,
      through NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0,
      truncated INTEGER
    );
    CREATE TABLE IF NOT EXISTS search_turn (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      session INTEGER NOT NULL,
      turn INTEGER NOT NULL,
      part INTEGER NOT NULL,
      position,
      at,
      userChars INTEGER NOT NULL DEFAULT 0,
      tools TEXT,
      UNIQUE (session, turn, part)
    );
    CREATE TABLE IF NOT EXISTS search_turn_text (
      rowid INTEGER PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      body  TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS search_turn_fts USING fts5(
      body, title,
      content='search_turn_text',
      tokenize='trigram case_sensitive 0'
    );
  `);
} catch (err) {
  if (!/^SQLITE_READONLY/.test((err && err.code) || '')) throw err;
}

const TITLE = -1;
const PART_CHARS = 32768;
const OVERLAP_CHARS = FTS_QUERY_MAX_CHARS - 1;   // the longest query lies whole in one of two neighbours
const SEPARATOR = '\n\n';
// The most index work one write does itself: a growing turn replaces its last part, so one part out and one in. More waits for the filler.
const INLINE_CHARS = 2 * PART_CHARS + 8192;
// And the most rows. A session that is being worked in adds a few; more means a scan, and its many rows cost more than their length says
// (measured: 20 sessions with 45,000 characters took 90 to 130 ms with their index work and 10 to 30 without).
const INLINE_ROWS = 8;
// What a parser reports for a read that failed (`turn-text.js`).
const UNREAD = 'unread';
// `through` of a session whose last reads all failed, or whose report is being stored in pieces (`splitReport` in `turn-text.js`). No
// parser's report builds on it, so only a full one or the next piece applies.
const STALE = '';
// `through` of a session whose transcript is gone (`carryOver`). No parser reports it either, so a transcript that comes back is read in full.
const CARRIED = 'carried';

// --- a turn as parts, and back --------------------------------------------------------------------------------------------

/** Is there a surrogate pair across `at`? */
const splitsPair = (text, at) => /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(at - 1, at + 1));
const overlapBefore = (text, end) => OVERLAP_CHARS + (splitsPair(text, end - OVERLAP_CHARS) ? 1 : 0);

function splitParts(text) {
  const parts = [];
  for (let start = 0; ;) {
    let end = Math.min(start + PART_CHARS, text.length);
    if (end < text.length && splitsPair(text, end)) end -= 1;
    parts.push(text.slice(start, end));
    if (end === text.length) return parts;
    start = end - overlapBefore(text, end);
  }
}

const joinParts = (parts) => parts.map((p, i) => (i < parts.length - 1 ? p.slice(0, p.length - overlapBefore(p, p.length)) : p)).join('');

/** What is stored of a reported turn. SQLite keeps no half surrogate pair, so the text is made whole before it is compared. */
function toStored(t) {
  const user = (t.user || '').toWellFormed();
  const assistant = (t.assistant || '').toWellFormed();
  return {
    parts: splitParts(user + (user && assistant ? SEPARATOR : '') + assistant),
    facts: [t.position ?? null, t.at ?? null, user.length, JSON.stringify(t.tools || {})],
  };
}

// --- writing --------------------------------------------------------------------------------------------------------------

/** One write: all of it or nothing, and a busy database retries the whole of it. */
const writeWhole = (fn) => runWithBusyRetry(() => db.transaction(fn).immediate());

// Who runs the filler is told about every write that left it something, whoever made the write.
let onLeftOver = () => {};
function setLeftOverListener(fn) { onLeftOver = fn; }
function told(answer) {
  if (answer.toIndex || answer.toRemove) onLeftOver({ toIndex: answer.toIndex, toRemove: answer.toRemove });
  return answer;
}

/** Collects the rows a write adds and takes away; `settle` does their index work, or leaves it to the filler. */
function indexWork() {
  const added = new Map();
  const retired = new Map();
  const isIndexed = (row) => sql('SELECT 1 FROM search_turn_fts_docsize WHERE id = ?').pluck().get(row) === 1;
  const dropText = (row) => sql('DELETE FROM search_turn_text WHERE rowid = ?').run(row);
  const sum = (chars) => { let n = 0; for (const c of chars) n += c; return n; };
  return {
    add(session, turn, part, facts, title, body) {
      const row = sql('INSERT INTO search_turn(session, turn, part, position, at, userChars, tools) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(session, turn, part, ...facts).lastInsertRowid;
      sql('INSERT INTO search_turn_text(rowid, title, body) VALUES (?, ?, ?)').run(row, title, body);
      added.set(row, { title, body });
    },
    /** Out of every result now. Its text goes with it unless the index still needs it. */
    retire(row) {
      sql('DELETE FROM search_turn WHERE rowid = ?').run(row);
      added.delete(row);
      if (!isIndexed(row)) { dropText(row); return; }
      // Bytes, which SQLite knows without reading the text. For most text that is the number of characters.
      retired.set(row, sql('SELECT octet_length(title) + octet_length(body) FROM search_turn_text WHERE rowid = ?').pluck().get(row) || 0);
    },
    /** `{ toIndex, toRemove }`: the rows left for the filler. Only the first makes an answer partial. */
    settle() {
      let left = INLINE_CHARS - sum([...added.values()].map((t) => t.title.length + t.body.length));
      const index = left >= 0 && added.size <= INLINE_ROWS;
      if (!index) left = INLINE_CHARS;
      const remove = sum(retired.values()) <= left;
      if (index) for (const [row, t] of added) sql('INSERT INTO search_turn_fts(rowid, title, body) VALUES (?, ?, ?)').run(row, t.title, t.body);
      // Out of the index while the text is still there: FTS5 finds the entries to remove by it.
      if (remove) for (const row of retired.keys()) { sql('DELETE FROM search_turn_fts WHERE rowid = ?').run(row); dropText(row); }
      return { toIndex: index ? 0 : added.size, toRemove: remove ? 0 : retired.size };
    },
  };
}

function writeTitle(work, session, title) {
  const old = sql(`SELECT t.rowid AS row, x.title FROM search_turn t JOIN search_turn_text x ON x.rowid = t.rowid
    WHERE t.session = ? AND t.turn = ${TITLE}`).get(session);
  const wanted = (title || '').toWellFormed();
  if ((old ? old.title : '') === wanted) return;
  if (old) work.retire(old.row);
  if (wanted) work.add(session, TITLE, 0, [null, null, 0, null], wanted, '');
}

/** Turns `from` to `to` become `turns`. A part whose text is the stored one keeps its row. */
function writeTurns(work, session, from, to, turns) {
  const stored = new Map();
  for (const r of sql(`SELECT rowid AS row, turn, part, position, at, userChars, tools FROM search_turn
    WHERE session = ? AND turn BETWEEN ? AND ?`).all(session, Math.max(0, from), to)) stored.set(`${r.turn}/${r.part}`, r);
  const bodyOf = sql('SELECT body FROM search_turn_text WHERE rowid = ?').pluck();
  for (const t of turns) {
    const { parts, facts } = toStored(t);
    parts.forEach((body, part) => {
      const key = `${t.n}/${part}`;
      const old = stored.get(key);
      stored.delete(key);
      if (old && bodyOf.get(old.row) === body) {
        if ([old.position, old.at, old.userChars, old.tools].some((v, i) => v !== facts[i])) {
          sql('UPDATE search_turn SET position = ?, at = ?, userChars = ?, tools = ? WHERE rowid = ?').run(...facts, old.row);
        }
        return;
      }
      if (old) work.retire(old.row);
      work.add(session, t.n, part, facts, '', body);
    });
  }
  for (const r of stored.values()) work.retire(r.row);
}

/** One rule: a full report always fits, any other only on the `through` it builds on. See `applyTurnReports`. */
function applyOne(work, { sessionId, folder, source, takeOver, title, report }) {
  if (!report) return { sessionId, result: 'none' };
  const stored = sql('SELECT * FROM search_session WHERE sessionId = ?').get(sessionId);
  const sameSource = !stored || !source || !stored.source || source === stored.source;
  if (!sameSource && !takeOver) return { sessionId, result: 'foreign', source: stored.source };
  const full = report.from === 0 && report.base === 0;
  // Two copies of a transcript can have read equally far, so another file's delta never fits.
  const fits = full || (stored && sameSource && report.base === stored.through);
  if (!fits || report.through === UNREAD) return { sessionId, result: 'gap' };

  const session = stored ? stored.id
    : sql('INSERT INTO search_session(sessionId, through) VALUES (?, ?)').run(sessionId, report.through).lastInsertRowid;
  // An empty list can still take turns away; only a `through` that did not move means nothing new.
  if (full || report.turns.length || report.through !== report.base) writeTurns(work, session, report.from, report.to ?? Number.MAX_SAFE_INTEGER, report.turns);
  if (title !== undefined) writeTitle(work, session, title);

  const cut = report.turns.find((t) => t.truncated);
  const cutBefore = !full && stored.truncated !== null && stored.truncated < report.from ? stored.truncated : null;
  const last = sql('SELECT max(turn) FROM search_turn WHERE session = ?').pluck().get(session);
  const now = [folder === undefined ? (stored ? stored.folder : null) : folder, source || (stored ? stored.source : null),
    report.through, Math.max(0, last ?? 0), cutBefore ?? (cut ? cut.n : null)];
  if (!stored || [stored.folder, stored.source, stored.through, stored.turns, stored.truncated].some((v, i) => v !== now[i])) {
    sql('UPDATE search_session SET folder = ?, source = ?, through = ?, turns = ?, truncated = ? WHERE id = ?').run(...now, session);
  }
  return { sessionId, result: 'applied' };
}

/**
 * Apply what the parsers report, all entries in one transaction. An entry is `{ sessionId, folder, source, title, report }`:
 * `report` the row's `searchTurns` or a piece of it (`to` names its last turn, those behind it stay), `source` the transcript it was
 * read from (an opaque name), `title` left out to keep the stored one.
 *
 * Answers `{ results: [{ sessionId, result, source? }], toIndex, toRemove }`, `result` being
 *   'applied'
 *   'gap'      it does not build on what is stored. Nothing was written, and a full read is due
 *   'foreign'  the session belongs to another transcript, named by `source`. Neither applied nor a gap. Only the caller can see
 *              whether that file still exists: if not, it sends the entry again with `takeOver: true`
 *   'none'     the entry carries no report
 * and the rows left for the filler: with `toIndex` a search is partial, `toRemove` are only leftovers.
 */
function applyTurnReports(entries) {
  return told(writeWhole(() => {
    const work = indexWork();
    return { results: entries.map((e) => applyOne(work, e)), ...work.settle() };
  }));
}

/** A rename. A session that is not stored gets its title with its first report. */
function updateTurnTitle(sessionId, title) {
  return told(writeWhole(() => {
    const work = indexWork();
    const session = sql('SELECT id FROM search_session WHERE sessionId = ?').pluck().get(sessionId);
    if (session !== undefined) writeTitle(work, session, title);
    return work.settle();
  }));
}

// A deleted session is out of every result at once; the text of a long one leaves the index in slices.
function deleteSessions(select, params) {
  return told(writeWhole(() => {
    const work = indexWork();
    for (const id of sql(select).pluck().all(...params)) {
      for (const row of sql('SELECT rowid FROM search_turn WHERE session = ?').pluck().all(id)) work.retire(row);
      sql('DELETE FROM search_session WHERE id = ?').run(id);
    }
    return work.settle();
  }));
}

const deleteTurnSession = (sessionId) => deleteSessions('SELECT id FROM search_session WHERE sessionId = ?', [sessionId]);

/**
 * `scope` (optional): only the sessions of some backends, resolved through `session_cache`, because a folder is shared between them.
 * `{ only: [a, b] }` deletes theirs, `{ except: [a, b] }` everything but theirs, a session no cache row owns included.
 */
function deleteTurnFolder(folder, scope) {
  const select = 'SELECT id FROM search_session WHERE folder = ?';
  if (!scope) return deleteSessions(select, [folder]);
  const only = Array.isArray(scope.only);
  const c = backendScopeClause({ only: only ? scope.only : scope.except }, 'sc.backendId');
  return deleteSessions(`${select} AND sessionId ${only ? 'IN' : 'NOT IN'} (SELECT sc.sessionId FROM session_cache sc WHERE 1 = 1${c.sql})`,
    [folder, ...c.params]);
}

// --- the check of each launch (`src/app/search-fill.js`) ---------------------------------------------------------------------

// What the check needs of a cached session: whose it is, where its transcript would lie, and its title.
const CACHED = `SELECT sc.sessionId, sc.folder, sc.projectPath, sc.filePath, sc.parentSessionId, sc.agentId, sc.summary, sc.aiTitle,
    COALESCE(sc.backendId, 'claude') AS backendId
  FROM session_cache sc LEFT JOIN search_session s ON s.sessionId = sc.sessionId`;

/** Cached sessions without usable turns. One without a parser version is read again anyway. */
function cachedWithoutTurns() {
  return sql(`${CACHED} WHERE sc.parserVersion IS NOT NULL AND (s.id IS NULL OR s.through IN ('${STALE}', '${CARRIED}'))`).all();
}

/** Cached sessions this index has never heard of, those without a parser version included. */
const cachedWithoutEntry = () => sql(`${CACHED} WHERE s.id IS NULL`).all();

/**
 * Sessions whose transcript is gone (#951): `{ sessionId, folder, title, body }`, all in one transaction. `body` is what the old index
 * held, the beginning of the session, or empty. It becomes turn 0, and there is no `source`, so any full report replaces it whole. A session that
 * has an entry keeps it.
 */
function carryOver(entries) {
  return told(writeWhole(() => {
    const work = indexWork();
    for (const { sessionId, folder, title, body } of entries) {
      if (sql('SELECT 1 FROM search_session WHERE sessionId = ?').get(sessionId)) continue;
      const turns = body ? [{ n: 0, position: null, at: null, user: '', assistant: body, tools: {} }] : [];
      applyOne(work, { sessionId, folder, title, report: { from: 0, base: 0, through: CARRIED, turns } });
    }
    return work.settle();
  }));
}

/** The other way: turns of sessions that are not cached. An empty cache says nothing about what exists, so nothing goes then. */
const deleteUncachedTurns = () => deleteSessions(`SELECT id FROM search_session
  WHERE sessionId NOT IN (SELECT sessionId FROM session_cache) AND EXISTS (SELECT 1 FROM session_cache)`, []);

/** What is stored of this session stays, and the next launch has it read again. */
function markTurnsStale(sessionId) {
  runWithBusyRetry(() => sql('UPDATE search_session SET through = ? WHERE sessionId = ?').run(STALE, sessionId));
}

/** Whether this index holds a session at all. */
const hasTurnSessions = () => sql('SELECT EXISTS (SELECT 1 FROM search_session)').pluck().get() === 1;

// --- reading --------------------------------------------------------------------------------------------------------------

/** What is stored of a session, or null: `turns` is the number of its last turn, `truncated` that of the first one cut, or null. */
function getTurnSession(sessionId) {
  return sql('SELECT folder, source, through, turns, truncated FROM search_session WHERE sessionId = ?').get(sessionId) || null;
}

/** One turn by its number, both sides as they were written, or null. */
function getTurn(sessionId, n) {
  if (!(n >= 0)) return null;
  const rows = sql(`SELECT t.position, t.at, t.userChars, t.tools, x.body FROM search_session s JOIN search_turn t ON t.session = s.id
    JOIN search_turn_text x ON x.rowid = t.rowid WHERE s.sessionId = ? AND t.turn = ? ORDER BY t.part`).all(sessionId, n);
  if (!rows.length) return null;
  const { position, at, userChars, tools } = rows[0];
  const text = joinParts(rows.map((r) => r.body));
  return {
    n, position, at, user: text.slice(0, userChars),
    assistant: text.slice(userChars && text.length > userChars ? userChars + SEPARATOR.length : userChars), tools: JSON.parse(tools),
  };
}

/**
 * The number of the turn that opens at `position`, or null. With `at` its time has to be the same as well: in a rewritten transcript another
 * line can stand there. Turn 0 is no answer, nothing opened it. One line can open several turns (a compaction of Pi's repeats the last
 * messages): the first.
 */
function findTurnAt(sessionId, position, at) {
  const found = sql(`SELECT t.turn, t.at FROM search_session s JOIN search_turn t ON t.session = s.id
    WHERE s.sessionId = ? AND t.turn > 0 AND t.part = 0 AND t.position = ? ORDER BY t.turn LIMIT 1`).get(sessionId, position);
  return found && (at === undefined || at === found.at) ? found.turn : null;
}

/** Whether a session has this turn. Turn 0 exists only if there is text before the first prompt. */
const hasTurn = (sessionId, n) => sql(`SELECT EXISTS (SELECT 1 FROM search_session s JOIN search_turn t ON t.session = s.id
  WHERE s.sessionId = ? AND t.turn = ?)`).pluck().get(sessionId, n) === 1;

module.exports = {
  setLeftOverListener, hasTurnSessions,
  applyTurnReports, updateTurnTitle, deleteTurnSession, deleteTurnFolder,
  cachedWithoutTurns, cachedWithoutEntry, carryOver, deleteUncachedTurns, markTurnsStale,
  getTurnSession, getTurn, hasTurn, findTurnAt, searchTurns: createTurnSearch(db),
  splitParts, joinParts, PART_CHARS, OVERLAP_CHARS, INLINE_CHARS, INLINE_ROWS,
};
