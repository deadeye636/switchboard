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
// TWO INDEX SETS (#951): `createSearchIndexRepair` for the tables above, `createTurnIndexRepair` for the sessions by turn
// (`search-turn-store.js`). There the filler is part of every large write and not only a repair: rows wait to be indexed, and the
// text of deleted sessions waits to be taken out, each in slices. Its merge runs in steps too.
//
// Takes the handle, opens nothing and prepares nothing at load, so a test drives it on a database in memory.
'use strict';

const OLD_SET = { fts: 'search_fts', text: 'search_content', map: 'search_map' };
const TURN_SET = { fts: 'search_turn_fts', text: 'search_turn_text', map: 'search_turn' };

/** The half both sets share: what is out of step, and the next slice of the index. */
function createFiller(db, { fts, text, map }) {
  const count = (sql) => db.prepare(`SELECT COUNT(*) FROM ${sql}`).pluck().get();

  /** How many rows are out of step, by kind. All zero on a healthy index. */
  function inspect() {
    return {
      indexWithoutText: count(`${fts}_docsize WHERE id NOT IN (SELECT rowid FROM ${text})`),
      textWithoutEntry: count(`${text} WHERE rowid NOT IN (SELECT rowid FROM ${map})`),
      entryWithoutText: count(`${map} WHERE rowid NOT IN (SELECT rowid FROM ${text})`),
      notIndexed: count(`${text} WHERE rowid IN (SELECT rowid FROM ${map}) AND rowid NOT IN (SELECT id FROM ${fts}_docsize)`),
    };
  }

  /** Index the next rows that are not in the index, about `maxChars` of text. Returns how many; 0 means none is left. */
  const indexNext = db.transaction((maxChars) => {
    const rows = db.prepare(`SELECT rowid FROM ${text}
      WHERE rowid IN (SELECT rowid FROM ${map}) AND rowid NOT IN (SELECT id FROM ${fts}_docsize) ORDER BY rowid LIMIT 50`).pluck().all();
    // One text at a time: a slice of long rows takes two of the fifty.
    const read = db.prepare(`SELECT title, body FROM ${text} WHERE rowid = ?`);
    const insert = db.prepare(`INSERT INTO ${fts}(rowid, title, body) VALUES (?, ?, ?)`);
    let chars = 0;
    let done = 0;
    for (const rowid of rows) {
      const { title, body } = read.get(rowid);
      insert.run(rowid, title, body);
      done += 1;
      chars += title.length + body.length;
      if (chars >= maxChars) break;
    }
    return done;
  });

  return { inspect, indexNext };
}

function createSearchIndexRepair(db) {
  /** Remove what belongs to nothing. With `rebuild` the index is emptied first, and every row then waits for `indexNext`. */
  const clean = db.transaction((rebuild) => {
    if (rebuild) db.exec("INSERT INTO search_fts(search_fts) VALUES('delete-all')");
    // Out of the index while the text is still there, then the text.
    db.exec(`DELETE FROM search_fts WHERE rowid IN (
      SELECT d.id FROM search_fts_docsize d JOIN search_content c ON c.rowid = d.id WHERE d.id NOT IN (SELECT rowid FROM search_map))`);
    db.exec('DELETE FROM search_content WHERE rowid NOT IN (SELECT rowid FROM search_map)');
    db.exec('DELETE FROM search_map WHERE rowid NOT IN (SELECT rowid FROM search_content)');
  });

  return { ...createFiller(db, OLD_SET), clean };
}

function createTurnIndexRepair(db) {
  /**
   * As above, without the texts that belong to nothing: there can be thousands, and `removeNext` takes them in slices. A turn whose
   * text is gone cannot be repaired from here. Its session goes as a whole, and one that is not stored is read again.
   */
  const clean = db.transaction((rebuild) => {
    if (rebuild) db.exec("INSERT INTO search_turn_fts(search_turn_fts) VALUES('delete-all')");
    db.exec('DELETE FROM search_session WHERE id IN (SELECT session FROM search_turn WHERE rowid NOT IN (SELECT rowid FROM search_turn_text))');
    db.exec('DELETE FROM search_turn WHERE session NOT IN (SELECT id FROM search_session)');
  });

  /** Take out the next texts that belong to nothing, about `maxChars` of index work. Returns how many; 0 means none is left. */
  const removeNext = db.transaction((maxChars) => {
    const rows = db.prepare(`SELECT x.rowid AS row, octet_length(x.title) + octet_length(x.body) AS chars, d.id IS NOT NULL AS indexed
      FROM search_turn_text x LEFT JOIN search_turn_fts_docsize d ON d.id = x.rowid
      WHERE x.rowid NOT IN (SELECT rowid FROM search_turn) ORDER BY x.rowid LIMIT 50`).all();
    const unindex = db.prepare('DELETE FROM search_turn_fts WHERE rowid = ?');
    const drop = db.prepare('DELETE FROM search_turn_text WHERE rowid = ?');
    let chars = 0;
    let done = 0;
    for (const { row, chars: size, indexed } of rows) {
      // Out of the index while the text is still there: FTS5 finds the entries to remove by it.
      if (indexed) { unindex.run(row); chars += size; }
      drop.run(row);
      done += 1;
      if (chars >= maxChars) break;
    }
    return done;
  });

  /**
   * One bounded step of what `optimize` does in one statement. `first` takes every segment into the merge, the steps after it go
   * on with that one. Returns whether there was anything to do: FTS5 counts at least two changes then.
   */
  function mergeNext(first, pages) {
    const changes = db.prepare('SELECT total_changes()').pluck();
    const before = changes.get();
    db.prepare("INSERT INTO search_turn_fts(search_turn_fts, rank) VALUES('merge', ?)").run(first ? -pages : pages);
    return changes.get() - before >= 2;
  }

  return { ...createFiller(db, TURN_SET), clean, removeNext, mergeNext };
}

module.exports = { createSearchIndexRepair, createTurnIndexRepair };
