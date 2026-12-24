// Full-text search — the FTS5 index over PLANS, its two backing tables, and the app's searches on main's connection
// (#217 step 11). It held the sessions too until #951: they are in `search-turn-store.js` now, and `emptySearchSessions` takes the
// rows of an older version out.
//
// THE DDL IS HERE, NOT IN schema.js, AND THE ORDER IS WHY. Migration v6 DROPS search_fts and
// search_content to rebuild them contentless; the statements below then recreate whatever is missing. So
// this must run AFTER the migrations, while schema.js runs BEFORE them. db.js requires this module below
// runMigrations, which is what keeps that sequence — moving these CREATEs into schema.js would have them
// recreate the tables that v6 is about to drop, on the one run where v6 fires.
//
// THE EXTERNAL-CONTENT PROTOCOL is the thing to understand before touching anything here. search_fts
// stores ONLY the trigram index; it holds no copy of title/body and reads them from search_content at
// query time via content='search_content'. That is what removed the ~14x size amplification of the old
// plain fts5 table. The cost is that the two tables are no longer kept in sync by SQLite: every write has
// to touch search_content AND search_fts, in the right order, or snippet() reads a row that is not there.
// search_map is the third leg — id/type/folder per rowid — so a delete can find its rows without scanning.
//
// EVERY WRITE IS ONE TRANSACTION, AND A ROW LEAVES THE INDEX ONLY IF IT IS IN IT (#959). The deletes used to be three
// statements of their own, and a process that ended between them left the tables apart. `search_fts_docsize` has one row
// per indexed row, so the deletes ask it: FTS5 takes a row out by its text and does not notice one it never held. That keeps
// them correct while `search-index-repair.js` fills the index again.
//
// db.js re-exports these names unchanged; nothing outside src/db/ knows this file exists.
'use strict';

const { db } = require('./connection');
const { runWithBusyRetry } = require('./sqlite-busy-retry');

//
// Body is capped at FTS_BODY_MAX_CHARS before being stored. This bounds the
// content table size independently of raw transcript length, while keeping
// enough text for useful snippet() previews.
const FTS_BODY_MAX_CHARS = 32768; // 32 768 JS characters (UTF-16 code units); surrogate-pair split at the boundary is negligible for ASCII transcripts

// The query length cap, the MATCH building and the searches are shared with the search worker — rationale
// lives in search-query-util.js (#79).
const { createSearch } = require('./search-query-util');

// search_content holds the plaintext the fts5 index reads columns from.
// It is the single authoritative copy: title is full-length; body is
// truncated to FTS_BODY_MAX_CHARS. Keeping this separate from search_map
// (which stores only id/type/folder) lets us JOIN on rowid cheaply.
db.exec(`
  CREATE TABLE IF NOT EXISTS search_content (
    rowid INTEGER PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    body  TEXT NOT NULL DEFAULT ''
  )
`);

// search_fts is an external-content fts5 table: it stores only the trigram
// index, not a copy of title/body. snippet()/highlight() work by reading
// the corresponding row from search_content at query time (zero extra copy).
// This eliminates the ~14x amplification of the old plain fts5 table.
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    title, body,
    content='search_content',
    tokenize='trigram case_sensitive 0'
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS search_map (
    rowid INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    folder TEXT
  )
`);

db.exec('CREATE INDEX IF NOT EXISTS idx_search_map_type_id ON search_map(type, id)');

const stmts = {
  // FTS search statements
  // External-content protocol: search_content is the authoritative column store;
  // search_fts holds only the trigram index and reads columns from search_content
  // at query time. Delete/insert must keep both tables in sync.
  searchDeleteContentByType: db.prepare('DELETE FROM search_content WHERE rowid IN (SELECT rowid FROM search_map WHERE type = ?)'),
  searchDeleteByType: db.prepare('DELETE FROM search_fts WHERE rowid IN (SELECT m.rowid FROM search_map m JOIN search_fts_docsize d ON d.id = m.rowid WHERE m.type = ?)'),
  searchMapDeleteByType: db.prepare('DELETE FROM search_map WHERE type = ?'),
  // Insert: search_content row first (external-content protocol requires the
  // content row to exist before the fts5 shadow row is written).
  searchInsertContent: db.prepare('INSERT OR REPLACE INTO search_content(rowid, title, body) VALUES (?, ?, ?)'),
  searchInsertFts: db.prepare('INSERT OR REPLACE INTO search_fts(rowid, title, body) VALUES (?, ?, ?)'),
  searchInsertMap: db.prepare('INSERT OR REPLACE INTO search_map(id, type, folder) VALUES (?, ?, ?)'),
  searchMapLookup: db.prepare('SELECT rowid FROM search_map WHERE id = ? AND type = ?'),
  searchDeleteContentByRowid: db.prepare('DELETE FROM search_content WHERE rowid = ?'),
  searchDeleteByRowid: db.prepare('DELETE FROM search_fts WHERE rowid = ?'),
  searchIsIndexed: db.prepare('SELECT 1 FROM search_fts_docsize WHERE id = ?').pluck(),
  searchMapMove: db.prepare('UPDATE search_map SET rowid = (SELECT MAX(id) + 1 FROM search_fts_docsize) WHERE rowid = ?'),
  searchMapDeleteByRowid: db.prepare('DELETE FROM search_map WHERE rowid = ?'),
};


const upsertSearchEntriesBatch = db.transaction((entries) => {
  for (const e of entries) {
    // Delete any existing FTS + content rows for this (id, type) pair before
    // inserting. search_map uses INSERT OR REPLACE which deletes the old row
    // and creates a new one with a new rowid, but the orphaned search_fts and
    // search_content rows keyed to the old rowid would never be cleaned up —
    // causing duplicate search results and unbounded table growth.
    const existing = stmts.searchMapLookup.get(e.id, e.type);
    if (existing) {
      if (stmts.searchIsIndexed.get(existing.rowid)) stmts.searchDeleteByRowid.run(existing.rowid);
      stmts.searchDeleteContentByRowid.run(existing.rowid);
      stmts.searchMapDeleteByRowid.run(existing.rowid);
    }
    const result = stmts.searchInsertMap.run(e.id, e.type, e.folder || null);
    let rid = result.lastInsertRowid;
    // A new row id can be one a damaged index still holds (#959). Its old words would then find this session.
    if (stmts.searchIsIndexed.get(rid)) {
      stmts.searchMapMove.run(rid);
      rid = stmts.searchMapLookup.get(e.id, e.type).rowid;
    }
    const title = e.title || '';
    // Truncate body to FTS_BODY_MAX_CHARS: bounds search_content size and
    // keeps the fts5 index compact without sacrificing meaningful snippets
    // (the first 32 KB of a plan covers the most-relevant content).
    const body = (e.body || '').slice(0, FTS_BODY_MAX_CHARS);
    // External-content protocol: search_content row must exist before the
    // fts5 shadow row so that fts5 can read columns for snippet() at insert.
    stmts.searchInsertContent.run(rid, title, body);
    stmts.searchInsertFts.run(rid, title, body);
  }
});

// One write to the three tables: all of it or nothing, and a busy database retries the whole of it.
function writeWhole(fn) {
  // `immediate`: a transaction that reads first is refused at once by a busy database instead of waiting for it.
  runWithBusyRetry(() => db.transaction(fn).immediate());
}

function deleteSearchType(type) {
  // Same external-content FTS5 ordering: FTS delete before content delete.
  writeWhole(() => {
    stmts.searchDeleteByType.run(type);
    stmts.searchDeleteContentByType.run(type);
    stmts.searchMapDeleteByType.run(type);
  });
}

function upsertSearchEntries(entries) {
  runWithBusyRetry(() => upsertSearchEntriesBatch(entries));
}

/** Whether a session is still in here (#951): an upgrade, or an older version ran in between. */
function hasSearchSessions() {
  return db.prepare("SELECT EXISTS (SELECT 1 FROM search_map WHERE type = 'session')").pluck().get() === 1;
}

/** What this index held of a session: `{ title, body }`, the body being its beginning, or null. */
function getOldSearchSession(sessionId) {
  return db.prepare("SELECT c.title, c.body FROM search_map m JOIN search_content c ON c.rowid = m.rowid WHERE m.type = 'session' AND m.id = ?").get(sessionId) || null;
}

/**
 * Take every session out of here (#951), in one transaction. The index is emptied whole, because taking a session's entries out one by
 * one needs its text and held the main thread for seconds. The plans keep their text and wait for the filler (`search-repair.js`).
 */
function emptySearchSessions() {
  writeWhole(() => {
    db.exec("INSERT INTO search_fts(search_fts) VALUES('delete-all')");
    db.exec("DELETE FROM search_content WHERE rowid NOT IN (SELECT rowid FROM search_map WHERE type <> 'session')");
    db.exec("DELETE FROM search_map WHERE type = 'session'");
  });
}

module.exports = {
  upsertSearchEntries, deleteSearchType, hasSearchSessions, getOldSearchSession, emptySearchSessions,
  ...createSearch(db),
};
