'use strict';
// The neutral accumulator behind a row's `searchTurns` (#951, plan D2/D3): the text of a session, turn by turn, for the search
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

module.exports = { createTurnText, createFullReadGate, MAX_TURN_CHARS, GATE_MAX };
