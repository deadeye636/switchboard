'use strict';
// The neutral accumulator behind a row's `searchTurns` (#951, docs/specs/54-search-index.md): the text of a session, turn by turn, for the search
// index. A backend's parser feeds it the neutral messages of its own `messageOf` (`<backend>/turn-digest.js`) and asks for a
// report when it builds a row. It knows no backend id and no transcript format (CLAUDE.md reflex 5). Where a turn opens is
// `opensTurn`'s answer (`src/session/turn-view.js`), never this file's.
//
// The report: { from, base, through, turns: [{ n, position, at, user, assistant, tools, truncated? }] }. It means REPLACE every
// turn numbered `from` or higher with these. `base` is the `through` of the report it builds on; a full one has `from: 0, base: 0`.
// With nothing new the report is EMPTY: no turns, `from` behind the last one, `base` and `through` both the last reported
// `through`. It goes on every row all the same, because it is how a store that missed a report finds out:
//   `from: 0, base: 0` always applies; any other report applies only if `base` is the stored `through`, else a full read is due.
//
// What is kept: the open turn, and the turns that closed since the last report. A reported turn that closed is gone, so a caller
// whose store lost the session needs a new accumulator and a full read (`reported` says when that is so).
//
// A LONG report can be stored in pieces, so that no single write holds the main thread for long: `splitReport`. A piece names its last
// turn (`to`) and replaces only what lies between, and what it leaves behind is `UNFINISHED`, on which no parser's report builds.
//
// That is for a file that only grows. Where the PAST can change (Pi's tree, a rewind in Hermes, a step agy rewrites) the turns are
// built again and compared with what was sent: `turnsOf`, `diffTurns` and, for a store asked by position, `readStoreTurns`.
const crypto = require('crypto');
const { opensTurn, addTools, joinTexts } = require('../session/turn-view');

// A guard against a pasted dump, not a cap anyone should meet. Such a turn keeps its beginning and says `truncated`.
const MAX_TURN_CHARS = 1048576;
const SEPARATOR_CHARS = joinTexts(['a', 'b']).length - 2;

const hasText = (t) => t.user.length > 0 || t.assistant.length > 0;
// Turn 0 is what comes before the first prompt, and exists only if it holds text.
const exists = (t) => t.n > 0 || hasText(t);

function createTurnText(from = null) {
  let open = from && from.open ? { ...from.open, user: from.open.user.slice(), assistant: from.open.assistant.slice(), tools: { ...from.open.tools } } : null;
  let next = from ? from.next : 1;
  let closed = from ? from.closed.slice() : [];
  let sent = from ? from.sent : null;     // `through` of the last report, null before the first
  let dirty = from ? from.dirty : false;

  function push(side, text) {
    if (!text || open.truncated) return;
    const room = MAX_TURN_CHARS - open.chars - (hasText(open) ? SEPARATOR_CHARS : 0);
    let kept = text;
    if (text.length > room) {
      open.truncated = true;
      kept = text.slice(0, Math.max(0, room));
      if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);   // never half a character
      if (!kept) return;
    }
    open.chars += kept.length + (hasText(open) ? SEPARATOR_CHARS : 0);
    side.push(kept);
  }

  return {
    /** One neutral message, in order. `position` is where its line starts; the turn it opens keeps it. */
    add(message, position) {
      if (!message || (message.role !== 'user' && message.role !== 'assistant')) return;
      const opens = opensTurn(message);
      if (opens || !open) {
        if (open && exists(open)) closed.push(open);
        open = { n: opens ? next++ : 0, position, at: message.at ?? null, user: [], assistant: [], tools: {}, chars: 0, truncated: false };
      }
      push(opens ? open.user : open.assistant, message.text);
      if (!opens) addTools(open.tools, message.tools);
      dirty = true;
    },

    /**
     * What changed since the last report, empty when nothing did. The first one is full. Call it only for a row that is handed
     * on: it counts as sent. `through` is how far the transcript was read.
     */
    report(through) {
      const first = sent === null;
      const nothingNew = () => ({ from: next, base: sent, through: sent, turns: [] });
      if (!first && !dirty) return nothingNew();
      const turns = [...closed, ...(open && exists(open) ? [open] : [])];
      dirty = false;
      if (!first && !turns.length) return nothingNew();
      const answer = {
        from: first ? 0 : turns[0].n,
        base: first ? 0 : sent,
        through,
        turns: turns.map((t) => ({
          n: t.n, position: t.position, at: t.at, user: joinTexts(t.user), assistant: joinTexts(t.assistant), tools: { ...t.tools },
          ...(t.truncated ? { truncated: true } : {}),
        })),
      };
      closed = [];
      sent = through;
      return answer;
    },

    /** Has a report gone out? From then on this accumulator can no longer give a full one. */
    get reported() { return sent !== null; },

    /** An independent copy, for a parser that leaves the state it was handed untouched. As large as the open turn's parts list. */
    clone: () => createTurnText({ open, next, closed, sent, dirty }),
  };
}

const shortHash = (text) => crypto.createHash('sha1').update(text).digest('base64url').slice(0, 16);

/** `[{ message, position }]` as the turns of a report. `next` is the number of the first turn that opens. */
function turnsOf(messages, next = 1) {
  const acc = createTurnText({ open: null, next, closed: [], sent: null, dirty: false });
  for (const { message, position } of messages) acc.add(message, position);
  return acc.report(0).turns;
}

/**
 * The report that turns what was sent into `turns`. `prev` is the `sent` of the last call, null for a full report. `keep` is how many
 * of the turns sent then still stand, unread, in front of `turns`. Answers `{ report, sent }` and changes nothing it was given.
 *
 * `through` is a hash over every turn, not a place: after a rewind the same place can hold other turns, and an answer rewritten in
 * place does not move it. Equal means the same turns, so a delta applies exactly where it fits, also on another process's report.
 *
 * Turns can go without new ones coming (a branch change, a rewind): then `turns` is empty and `through` is not `base`.
 */
function diffTurns(prev, turns, keep = 0) {
  const marks = [...(prev ? prev.marks.slice(0, keep) : []), ...turns.map((t) => ({ n: t.n, hash: shortHash(JSON.stringify(t)) }))];
  const sent = { marks, through: shortHash(marks.map((m) => m.hash).join()) };
  if (prev && sent.through === prev.through) {
    return { sent: prev, report: { from: marks.length ? marks.at(-1).n + 1 : 1, base: prev.through, through: prev.through, turns: [] } };
  }
  let same = 0;
  while (prev && same < marks.length && same < prev.marks.length && marks[same].hash === prev.marks[same].hash) same++;
  // Nothing in common: `turns` is the whole session, so the report is a full one.
  const report = same === 0 ? { from: 0, base: 0, through: sent.through, turns }
    : { from: marks[same - 1].n + 1, base: prev.through, through: sent.through, turns: turns.slice(same - keep) };
  return { sent, report };
}

// What `through` says while a report is stored in pieces: read again in full unless the next piece comes. The store marks a session
// whose reads all failed the same way (`STALE` in `src/db/search-turn-store.js`), and the check at each launch looks for it.
const UNFINISHED = '';

/** A report as pieces of about `maxChars` of text, to be stored in order. A short one is its own only piece. A turn is never split. */
function splitReport(report, maxChars) {
  const pieces = [];
  let { from, base } = report;
  let turns = [];
  let chars = 0;
  for (const t of report.turns) {
    if (turns.length && chars + t.user.length + t.assistant.length > maxChars) {
      const to = turns.at(-1).n;
      pieces.push({ from, to, base, through: UNFINISHED, turns });
      from = to + 1;
      base = UNFINISHED;
      turns = [];
      chars = 0;
    }
    turns.push(t);
    chars += t.user.length + t.assistant.length;
  }
  return pieces.length ? [...pieces, { from, base, through: report.through, turns }] : [report];
}

// A read that failed must not pass for an empty session, nor for one with nothing new: its `base` is no `through` anyone stored.
const UNREAD = Object.freeze({ from: 1, base: 'unread', through: 'unread', turns: [] });

/**
 * The turns of a session in a store without byte offsets, read from the open turn on. `prev` is the `state` of the last call, null
 * to report in full. The store answers two questions, positions ascending:
 *   `from(position)`: its lines from there on (null: all), as `[{ position, bytes, message }]`, `message` null for no message;
 *   `before(position)`: `{ count, last, bytes }` of the lines in front of it, without reading their text.
 * If the lines before the open turn are not the ones read then (a rewind), or the open turn lost its prompt, all are read.
 * Answers `{ report, state }`; without a state the next call reads all.
 */
function readStoreTurns(prev, store) {
  try {
    let open = (prev && prev.open) || null;
    let lines = null;
    let turns;
    if (open) {
      const now = store.before(open.position);
      if (now.count === open.before.count && now.last === open.before.last && now.bytes === open.before.bytes) {
        lines = store.from(open.position);
        turns = turnsOf(lines, open.n || 1);
        if (open.keep && turns.length && turns[0].n === 0) lines = null;
      }
    }
    if (!lines) {
      open = { keep: 0, before: { count: 0, last: null, bytes: 0 } };
      lines = store.from(null);
      turns = turnsOf(lines);
    }
    const { report, sent } = diffTurns(prev && prev.sent, turns, open.keep);
    let next = null;
    if (turns.length) {
      const { n, position } = turns.at(-1);
      const before = { ...open.before };
      for (const l of lines) if (l.position < position) { before.count++; before.last = l.position; before.bytes += l.bytes; }
      next = { n, position, keep: sent.marks.length - 1, before };
    }
    return { report, state: { sent, open: next } };
  } catch (err) {
    // A store without the table holds no turns, now and later. Anything else may pass, so it is a gap.
    if (/no such table/i.test(err && err.message)) return { report: diffTurns(null, []).report, state: null };
    return { report: { ...UNREAD, turns: [] }, state: null };
  }
}

/**
 * The end of a conversation as a `readTurnDigest` answers it: the newest `maxMessages` of `said` (`[{ message, place }]`, oldest first),
 * and what the core needs to number their turns as a report does. `opened` says how many turns open in front of the first message:
 *   from the start of the session, where `said` reaches back to it;
 *   where it does not (`partial`), from the turn on that opens at `since`, the first one in `said` whose prompt was read. The search
 *   index knows its number. `positionOf(place)` is its position there. `at` belongs to it: a rewritten file can have another line at that place;
 *   null, when no prompt was read. Nobody can say the number then.
 */
function digestOf(said, { maxMessages, partial = false, positionOf } = {}) {
  const cap = Math.floor(Number(maxMessages));
  const cut = Number.isFinite(cap) && cap > 0 ? Math.max(0, said.length - cap) : 0;
  const digest = {
    messages: said.slice(cut).map((s) => s.message),
    partial: partial || cut > 0,
    opened: said.slice(0, cut).filter((s) => opensTurn(s.message)).length,
  };
  if (!partial) return digest;
  const first = said.find((s) => opensTurn(s.message));
  if (!first) return { ...digest, opened: null };
  return { ...digest, since: { position: positionOf(first.place), at: first.message.at ?? null } };
}

/** The same for the tail of a file, `place` being the index in its text at which the line begins. */
const digestOfTail = (tail, said, maxMessages) => digestOf(said, {
  maxMessages, partial: tail.partial === true, positionOf: (place) => tail.start + Buffer.byteLength(tail.text.slice(0, place)),
});

/** The lines of a tail that are JSON: `[{ entry, place }]`. */
function entriesOf(text) {
  const out = [];
  let place = 0;
  for (const raw of String(text || '').split('\n')) {
    if (raw.trim()) try { out.push({ entry: JSON.parse(raw), place }); } catch { /* a cut or live-written line */ }
    place += raw.length + 1;
  }
  return out;
}

// A file whose row the store never takes (its project was removed, another file answers to the same id) comes back without a
// stored row on every scan. The first time it is read in full; after that the reader is told `turnsAsDelta` and reads only what is
// new. Whoever stores such a row finds its `base` missing and asks again.
const GATE_MAX = 512;   // the parse memos' own size: a file they forgot is read in full anyway
function createFullReadGate() {
  const asked = new Set();
  return {
    /** Is this file's missing row old news? Call for a file that is READ, not for one the scan skips: two files of one id take
     *  turns at owning the stored row, and clearing the entry on the skip would read both in full on every scan. */
    asDelta(file, hasRow) {
      if (hasRow) { asked.delete(file); return false; }
      if (asked.has(file)) return true;
      asked.add(file);
      if (asked.size > GATE_MAX) asked.delete(asked.values().next().value);
      return false;
    },
  };
}

module.exports = { createTurnText, turnsOf, diffTurns, readStoreTurns, splitReport, digestOf, digestOfTail, entriesOf, createFullReadGate, MAX_TURN_CHARS, GATE_MAX };
