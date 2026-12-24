'use strict';
// What a store does with a parser's `searchTurns` (#951, plan D3), for the suites that check the parsers: a full report always
// applies, any other only on the `through` it builds on.
const assert = require('node:assert/strict');

const GAP = 'gap: a full read is due';

function consume(stored, report) {
  if (report.from === 0 && report.base === 0) return { through: report.through, turns: report.turns };
  if (!stored || report.base !== stored.through) return GAP;
  if (report.turns.length) assert.equal(report.turns[0].n, report.from);
  else if (report.through === report.base) assert.ok(stored.turns.every((t) => t.n < report.from), 'an empty report changes nothing');
  else assert.ok(stored.turns.some((t) => t.n >= report.from), 'a report without turns and a new `through` takes some away');
  return { through: report.through, turns: [...stored.turns.filter((t) => t.n < report.from), ...report.turns] };
}

function apply(stored, report) {
  const next = consume(stored, report);
  assert.notEqual(next, GAP);
  return next;
}

/** What a row reports of its session's text, one message per line. */
const textOf = (row) => row.searchTurns.turns.flatMap((t) => [t.user, t.assistant]).filter(Boolean).join('\n').replace(/\n\n/g, '\n');

/** `applyTurnReports` for a fake database that only wants to know what is searchable: everything fits. */
const fakeTurnReports = (search) => (entries) => {
  for (const e of entries) search.set(e.sessionId, { folder: e.folder, title: e.title, body: e.report ? textOf({ searchTurns: e.report }) : '' });
  return { results: entries.map((e) => ({ sessionId: e.sessionId, result: e.report ? 'applied' : 'none' })), toIndex: 0, toRemove: 0 };
};

module.exports = { GAP, consume, apply, textOf, fakeTurnReports };
