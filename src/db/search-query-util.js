'use strict';

// Shared FTS5 query building for the main-thread search (db.js searchByType)
// and the read-only search worker (workers/search-query.js) (#79). Keep this
// module free of Electron and native dependencies — the worker and plain
// node:test both require it.

// FTS_QUERY_MAX_CHARS caps the length of the query string passed to FTS5.
// A trigram-tokenized FTS5 table with tokenize='trigram' builds one trigram per
// 3-char sliding window. When the query is wrapped in double-quotes (phrase query),
// FTS5 intersects ALL trigram doclists in order — a 60-char URL produces ~58
// overlapping trigrams. Common trigrams like "://" or "git" can appear in tens of
// thousands of rows; intersecting all doclists as a contiguous phrase forces FTS5
// to scan enormous intermediate sets and blocks the querying thread for ~60 s.
// Capping the query at 48 chars limits the phrase to ≤46 trigrams (safe upper bound
// for a synchronous main-thread query on a 4000+ session index) while covering any
// plausible hand-typed search string. Longer inputs (pasted URLs, long stack traces)
// are silently truncated — the first 48 chars remain actionable search terms.
const FTS_QUERY_MAX_CHARS = 48;

// Build the FTS5 MATCH expression: truncate first (so escaping cannot extend
// the phrase past the cap), wrap in double quotes for exact substring matching
// with the trigram tokenizer (prevents FTS5 from splitting on punctuation,
// e.g. "spec.md" → "spec" + "md"), and optionally restrict to the title column.
function buildFtsMatch(query, titleOnly) {
  const bounded = (query || '').slice(0, FTS_QUERY_MAX_CHARS);
  const escaped = '"' + bounded.replace(/"/g, '""') + '"';
  return titleOnly ? 'title:' + escaped : escaped;
}

const EXCERPT_CHARS = 200;

/** The first occurrence of `query` in `text` as the search finds it, any case: `{ index, length }`, or null. */
function findIn(text, query) {
  const needle = String(query || '').slice(0, FTS_QUERY_MAX_CHARS);
  if (!needle) return null;
  // A pattern, not two lowercased copies: lowercasing can change a string's length, and the position with it.
  const hit = new RegExp(needle.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'iu').exec(text);
  return hit && { index: hit.index, length: hit[0].length };
}

/** Up to `max` characters of `text` around the first occurrence of `query` on one line, or null when it is not in there. */
function excerptAround(text, query, max = EXCERPT_CHARS) {
  const source = String(text || '');
  const hit = findIn(source, query);
  if (!hit) return null;
  const room = Math.max(0, max - hit.length);
  const end = Math.min(source.length, Math.max(0, hit.index - Math.floor(room / 2)) + max);
  const start = Math.max(0, end - max);
  // A cut through a surrogate pair leaves half a character at either edge.
  const cut = source.slice(start, end).replace(/^[\uDC00-\uDFFF]/, '').replace(/[\uD800-\uDBFF]$/, '');
  return (start > 0 ? '…' : '') + cut.replace(/\s+/g, ' ').trim() + (end < source.length ? '…' : '');
}

// `through` of a session whose transcript is gone (`carryOver` in `search-turn-store.js`).
const CARRIED = 'carried';

// The search over whole sessions, one row per turn (#951). One MATCH, then one result per session: its best row, title included,
// gives the order and the limit, and its best TURN gives the hit. A title row has `turn = -1`. The FTS table is asked once, in a
// CTE of its own: joined directly, the planner may ask it per session. The bound to a set of sessions (#923) is part of the query:
// taking the best rows of every project and filtering afterwards loses a project's hits behind the others'. The text comes with the hit, for the rows returned alone:
// read by a second statement, it could be gone, because main writes between the two.
const turnSearchSql = (scoped) => `
  WITH hit AS MATERIALIZED (SELECT rowid AS row, rank AS score FROM search_turn_fts WHERE search_turn_fts MATCH ?),
  matched AS MATERIALIZED (
    SELECT t.session, t.turn, hit.row, hit.score FROM hit JOIN search_turn t ON t.rowid = hit.row
    ${scoped ? 'WHERE t.session IN (SELECT id FROM search_session WHERE sessionId IN (SELECT value FROM json_each(?)))' : ''}
  ),
  best AS (SELECT session, min(score) AS score, row FROM matched GROUP BY session ORDER BY 2, 1 LIMIT ?),
  inTurn AS (SELECT session, turn, row, min(score) FROM matched WHERE turn >= 0 AND session IN (SELECT session FROM best) GROUP BY session)
  SELECT s.sessionId AS id, inTurn.turn AS turn, s.through, x.title, x.body
  FROM best JOIN search_session s ON s.id = best.session LEFT JOIN inTurn ON inTurn.session = best.session
  LEFT JOIN search_turn_text x ON x.rowid = COALESCE(inTurn.row, best.row)
  ORDER BY best.score, best.session
`;

/**
 * The turn search on one connection, for main and for the read-only worker. `ids` is a JSON array of session ids that bounds it.
 * Answers `[{ id, turn, matchIn, snippet }]`, `turn` null for a hit in the title alone, and `gone: true` beside them where the session's
 * transcript is gone. THROWS on a failure. Prepares on first
 * use, so a database without the turn tables can still be opened.
 */
function createTurnSearch(db) {
  const prepared = {};
  const stmt = (sql) => (prepared[sql] ||= db.prepare(sql));
  return ({ query, limit = 50, titleOnly = false, ids = null }) => {
    const bound = ids === null ? [limit] : [ids, limit];
    return stmt(turnSearchSql(ids !== null)).all(buildFtsMatch(query, titleOnly), ...bound).map(({ id, turn, through, title, body }) => {
      // Damage, not a race: the hit and its text are of one snapshot. The code is what SQLite answers for it, and starts the repair.
      if (body === null) throw Object.assign(new Error('a hit of the turn index has no text'), { code: 'SQLITE_CORRUPT_VTAB' });
      return {
        id, turn, matchIn: turn === null ? 'title' : 'text', snippet: excerptAround(turn === null ? title : body, query) || '',
        ...(through === CARRIED ? { gone: true } : {}),
      };
    });
  };
}

const TYPE_SQL = `
  SELECT search_map.id, snippet(search_fts, 1, '<mark>', '</mark>', '...', 40) as snippet
  FROM search_fts
  JOIN search_map ON search_fts.rowid = search_map.rowid
  WHERE search_map.type = ? AND search_fts MATCH ?
  ORDER BY rank
  LIMIT ?
`;

/**
 * The app's searches on one connection, for main and for the read-only worker: sessions come from the index by turn, everything else
 * from the older one. Both THROW on a failure, "nothing found" would be a false answer (#959).
 */
function createSearch(db) {
  const turns = createTurnSearch(db);
  let byType = null;
  return {
    /** `[{ id, snippet }]`, best first; a session's hit is the turn search's own (#960). */
    searchByType(type, query, limit = 50, titleOnly = false) {
      if (type === 'session') return turns({ query, limit, titleOnly });
      return (byType ||= db.prepare(TYPE_SQL)).all(type, buildFtsMatch(query, titleOnly), limit);
    },
    /** Of these sessions only (#923), `ids` as a JSON array: `[{ id, turn, matchIn, snippet }]`, never the whole text. */
    searchSessionsIn: (ids, query, limit) => turns({ query, limit, ids }),
  };
}

module.exports = { CARRIED, FTS_QUERY_MAX_CHARS, buildFtsMatch, EXCERPT_CHARS, findIn, excerptAround, createTurnSearch, createSearch };
