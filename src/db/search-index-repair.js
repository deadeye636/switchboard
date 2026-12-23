// Finding and repairing a full-text index that is out of step with its tables (#959).
//
// `search_fts` is an external-content index: `search_content` holds the text, `search_map` says what a row is, and SQLite
// keeps none of the three in step (`search-store.js`). An interrupted write of an older version left rows in one table and
// not in the others, and an index row without its text makes a query that matches it fail with SQLITE_CORRUPT_VTAB.
//
// `search_fts_docsize` holds one row per INDEXED row, so "is this row in the index" is a plain lookup. That is what makes
// the check cheap (three anti-joins, 4 ms on 3 500 rows, against 2 s for FTS5's own integrity-check) and the re-index
// resumable: a row that has text and no docsize row is the work left, whoever interrupted it.
//
// An index row whose text is gone cannot be taken out one by one: FTS5 needs the old text for that. So the index is
// emptied in one statement and filled again in slices; the caller decides when each slice runs.
//
// What the check cannot see: a row id an older version had already used again for another session. Its old words stay in
// the index until it is rebuilt. New writes avoid such an id (`search-store.js`).
//
// Takes the handle, opens nothing and prepares nothing at load, so a test drives it on a database in memory.
'use strict';

const INDEXED = 'SELECT id FROM search_fts_docsize';

function createSearchIndexRepair(db) {
  const count = (sql) => db.prepare(`SELECT COUNT(*) FROM ${sql}`).pluck().get();

  /** How many rows are out of step, by kind. All zero on a healthy index. */
  function inspect() {
    return {
      indexWithoutText: count('search_fts_docsize WHERE id NOT IN (SELECT rowid FROM search_content)'),
      textWithoutEntry: count('search_content WHERE rowid NOT IN (SELECT rowid FROM search_map)'),
      entryWithoutText: count('search_map WHERE rowid NOT IN (SELECT rowid FROM search_content)'),
      notIndexed: count(`search_content WHERE rowid IN (SELECT rowid FROM search_map) AND rowid NOT IN (${INDEXED})`),
    };
  }

  /** Remove what belongs to nothing. With `rebuild` the index is emptied first, and every row then waits for `indexNext`. */
  const clean = db.transaction((rebuild) => {
    if (rebuild) db.exec("INSERT INTO search_fts(search_fts) VALUES('delete-all')");
    // Out of the index while the text is still there, then the text.
    db.exec(`DELETE FROM search_fts WHERE rowid IN (
      SELECT d.id FROM search_fts_docsize d JOIN search_content c ON c.rowid = d.id WHERE d.id NOT IN (SELECT rowid FROM search_map))`);
    db.exec('DELETE FROM search_content WHERE rowid NOT IN (SELECT rowid FROM search_map)');
    db.exec('DELETE FROM search_map WHERE rowid NOT IN (SELECT rowid FROM search_content)');
  });

  /** Index the next rows that are not in the index, about `maxChars` of text. Returns how many; 0 means none is left. */
  const indexNext = db.transaction((maxChars) => {
    const rows = db.prepare(`SELECT rowid, title, body FROM search_content
      WHERE rowid IN (SELECT rowid FROM search_map) AND rowid NOT IN (${INDEXED}) ORDER BY rowid LIMIT 50`).all();
    const insert = db.prepare('INSERT INTO search_fts(rowid, title, body) VALUES (?, ?, ?)');
    let chars = 0;
    let done = 0;
    for (const row of rows) {
      insert.run(row.rowid, row.title, row.body);
      done += 1;
      chars += row.title.length + row.body.length;
      if (chars >= maxChars) break;
    }
    return done;
  });

  return { inspect, clean, indexNext };
}

module.exports = { createSearchIndexRepair };
