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

// The search bounded to a set of session ids (#923), for the MCP discovery group. The bound is part of the QUERY:
// taking the best rows of every project and filtering afterwards loses a project's hits behind the others'. The
// caller decides which sessions are in scope and hands their ids in as one JSON array.
// Bound parameters, in order: the MATCH expression, the JSON array of ids, the limit.
const SCOPED_SESSION_SQL = `
  SELECT search_map.id AS id, search_content.title AS title, search_content.body AS body
  FROM search_fts
  JOIN search_map ON search_fts.rowid = search_map.rowid
  JOIN search_content ON search_content.rowid = search_map.rowid
  WHERE search_map.type = 'session' AND search_fts MATCH ?
    AND search_map.id IN (SELECT value FROM json_each(?))
  ORDER BY rank
  LIMIT ?
`;

const EXCERPT_CHARS = 200;

/** Up to `max` characters of `text` around the first occurrence of `query` on one line, or null when it is not in there. */
function excerptAround(text, query, max = EXCERPT_CHARS) {
  const source = String(text || '');
  const needle = String(query || '').slice(0, FTS_QUERY_MAX_CHARS);
  if (!needle) return null;
  // A pattern, not two lowercased copies: lowercasing can change a string's length, and the position with it.
  const hit = new RegExp(needle.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'iu').exec(source);
  if (!hit) return null;
  const room = Math.max(0, max - hit[0].length);
  const end = Math.min(source.length, Math.max(0, hit.index - Math.floor(room / 2)) + max);
  const start = Math.max(0, end - max);
  // A cut through a surrogate pair leaves half a character at either edge.
  const cut = source.slice(start, end).replace(/^[\uDC00-\uDFFF]/, '').replace(/[\uD800-\uDBFF]$/, '');
  return (start > 0 ? '…' : '') + cut.replace(/\s+/g, ' ').trim() + (end < source.length ? '…' : '');
}

/** The rows of SCOPED_SESSION_SQL as hits: the id, where the words are, and a short excerpt; never the whole text. */
function scopedHits(rows, query) {
  return rows.map((row) => {
    const inText = excerptAround(row.body, query);
    return { id: row.id, matchIn: inText === null ? 'title' : 'text', snippet: inText === null ? (excerptAround(row.title, query) || '') : inText };
  });
}

module.exports = { FTS_QUERY_MAX_CHARS, buildFtsMatch, SCOPED_SESSION_SQL, EXCERPT_CHARS, excerptAround, scopedHits };
