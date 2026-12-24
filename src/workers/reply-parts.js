// How many rows go into one message from a scan worker to main (#951).
//
// Main unpacks a message in one piece, and a row carries the whole text of its session. One folder of a real store came to 31 MB, which
// held the main thread for more than 100 ms before the first of its rows was written. So a long list of rows goes in several messages:
// every one but the last says `more`, and what belongs to the list as a whole (stamps, what was seen) travels with the last.
//
// Pure and Electron-free: both workers require it, and their tests.
'use strict';

const PART_CHARS = 1000000;   // of turn text, about 4 MB a message with the rest of the rows
const PART_ROWS = 200;

const textOf = (row) => (row.searchTurns ? row.searchTurns.turns.reduce((n, t) => n + t.user.length + t.assistant.length, 0) : 0);
/** The share of one message these rows take. Over 1 they are too many. */
const loadOf = (rows) => Math.max(rows.length / PART_ROWS, rows.reduce((n, row) => n + textOf(row), 0) / PART_CHARS);

/** The rows in runs of at most one message each, in order. Always at least one run; one row is never split. */
function partsOf(rows) {
  const parts = [[]];
  let chars = 0;
  for (const row of rows) {
    const text = textOf(row);
    const part = parts.at(-1);
    if (part.length && (part.length >= PART_ROWS || chars + text > PART_CHARS)) { parts.push([row]); chars = text; continue; }
    part.push(row);
    chars += text;
  }
  return parts;
}

module.exports = { partsOf, loadOf, PART_CHARS, PART_ROWS };
