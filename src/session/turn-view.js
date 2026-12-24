'use strict';
// #507 step T1: the turn view, a pure function of neutral messages.
//
// No I/O, no Electron, no db, no model call. A backend's `readTurnDigest` hook (T2+) turns its own transcript
// grammar into the neutral shape below; THIS module groups it into turns and applies every cap, so the bounds are
// identical across backends (plan D9). A summary is deterministic head-and-tail truncation, never a model (D10).
//
// Input message: `{ role: 'user' | 'assistant', text: string, at?: string|number, tools?: Array<string | { name }>, opens?: boolean }`.
// Any other role is ignored. `tools` lists the tool calls an assistant message made; they collapse to a
// name-to-count map and are never expanded (O5).
//
// WHAT A TURN IS (#951, spec 35), once for every backend: a turn opens at a message the user wrote, and everything up to
// the next one belongs to it. User turns count from 1 at the start of the session; text before the first is turn 0. Who read only the
// end of a session says how many turns opened before it (`before`), or that nobody knows: then no turn gets a number. A line that carries the user's role and was not written by the user (a compaction summary, a command's output,
// an interruption) comes with `opens: false` from its backend: it joins the turn it stands in, on the assistant's side,
// because `roles: 'user'` promises the user's own words. `opensTurn` is that rule; nothing else may decide it.
//
// `buildTurnWindow` shows whole turns that are already grouped (the search index holds them) around one of them, with the same caps.
//
// Bounds, all clamped to the maxima below. Order: each text is cut per turn first, then the newest `turns` turns
// are kept, then the oldest turns are dropped until the serialized view fits the ceiling. The NEWEST turns win; in a window the
// ones NEAREST to the named turn.

// Starting values (plan D13). PROVISIONAL: design values, checked against a real session at gate G2.
const DEFAULTS = Object.freeze({ turns: 8, window: 5, maxCharsPerTurn: 1200, ceilingChars: 24000 });
const MAXIMA = Object.freeze({ turns: 30, maxCharsPerTurn: 4000, ceilingChars: 24000 });
const MIN_CEILING = 1000;

function clamp(value, def, max, min = 1) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

const omittedMark = (n) => `[... ${n} characters omitted ...]`;

// Head 2/3 and tail 1/3 of the cap, counted in code points so an emoji or surrogate pair is never split.
// The marker names how many code points were left out; it sits outside the cap.
function cutText(text, cap) {
  const cps = Array.from(typeof text === 'string' ? text : '');
  if (cps.length <= cap) return cps.join('');
  const head = Math.ceil((cap * 2) / 3);
  const tail = cap - head;
  const omitted = cps.length - cap;
  return `${cps.slice(0, head).join('')}\n${omittedMark(omitted)}\n${tail > 0 ? cps.slice(cps.length - tail).join('') : ''}`;
}

// The same cap around a passage of the text (`index` and `length` in UTF-16 units), which stands in the middle where the text allows it.
function cutAround(text, cap, { index, length }) {
  const cps = Array.from(text);
  if (cps.length <= cap) return text;
  const at = Array.from(text.slice(0, index)).length;
  const room = Math.max(0, cap - Array.from(text.slice(index, index + length)).length);
  const start = Math.min(cps.length - cap, Math.max(0, at - Math.floor(room / 2)));
  const behind = cps.length - cap - start;
  return `${start ? `${omittedMark(start)}\n` : ''}${cps.slice(start, start + cap).join('')}${behind ? `\n${omittedMark(behind)}` : ''}`;
}

function addTools(map, tools) {
  if (!Array.isArray(tools)) return;
  for (const t of tools) {
    const name = typeof t === 'string' ? t : t && typeof t.name === 'string' ? t.name : '';
    if (name) map[name] = (map[name] || 0) + 1;
  }
}

/** Does this neutral message begin a turn? */
function opensTurn(message) {
  return message.role === 'user' && message.opens !== false;
}

function group(messages, before) {
  const groups = [];
  let cur = null;
  let n = before;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (opensTurn(m)) {
      if (n !== null) n++;
      cur = { n, at: m.at ?? null, user: [m.text], assistant: [], tools: {} };
      groups.push(cur);
      continue;
    }
    if (!cur) {
      cur = { n, at: m.at ?? null, user: [], assistant: [], tools: {} };
      groups.push(cur);
    }
    cur.assistant.push(m.text);
    addTools(cur.tools, m.tools);
  }
  // Turn 0 exists only if it holds text, as in the search index: tool calls alone do not make one.
  return groups.filter((g) => g.n !== 0 || joinTexts(g.assistant));
}

/** The messages of one side of a turn as one text. */
function joinTexts(parts) {
  return parts.filter((p) => typeof p === 'string' && p).join('\n\n');
}

/**
 * @param {Array} messages neutral messages, oldest first
 * @param {{ turns?: number, roles?: 'both'|'user', maxCharsPerTurn?: number, ceilingChars?: number, partial?: boolean, before?: number|null }} [opts]
 *   `before`: how many turns opened in front of `messages`, 0 by default, null when that is not known
 * @returns {{ turns: Array<{ n: number|null, at: string|number|null, user: string, assistant: string, tools: Object<string, number> }>,
 *             returned: number, omitted: number, partial: boolean }}
 *   `partial` is the reader's flag, passed through unchanged; `omitted` counts turns dropped by the turn cap or the ceiling.
 */
function buildTurnView(messages, opts = {}) {
  const o = opts || {};
  const maxTurns = clamp(o.turns, DEFAULTS.turns, MAXIMA.turns);
  const cap = clamp(o.maxCharsPerTurn, DEFAULTS.maxCharsPerTurn, MAXIMA.maxCharsPerTurn);
  const ceiling = clamp(o.ceilingChars, DEFAULTS.ceilingChars, MAXIMA.ceilingChars, MIN_CEILING);
  const userOnly = o.roles === 'user';
  const partial = o.partial === true;

  const all = group(messages, o.before === undefined ? 0 : o.before).map((g) => ({
    n: g.n,
    at: g.at,
    user: cutText(joinTexts(g.user), cap),
    assistant: userOnly ? '' : cutText(joinTexts(g.assistant), cap),
    tools: g.tools,
  }));

  let kept = all.slice(Math.max(0, all.length - maxTurns));
  const build = () => ({ turns: kept, returned: kept.length, omitted: all.length - kept.length, partial });
  let view = build();
  while (kept.length > 0 && JSON.stringify(view).length > ceiling) {
    kept = kept.slice(1);
    view = build();
  }
  return view;
}

/** The numbers of `size` turns around `n`, moved inwards at either end of `first` to `last`: `{ from, to }`. */
function windowAround(n, size, { first, last }) {
  const turns = clamp(size, DEFAULTS.window, MAXIMA.turns);
  const from = Math.max(first, Math.min(n - Math.floor((turns - 1) / 2), last - turns + 1));
  return { from, to: Math.min(last, from + turns - 1) };
}

/**
 * Whole turns in order, `around` one of them, as a view of the same shape. `focus` (`{ side: 'user'|'assistant', index, length }`) is a
 * passage of the named turn that has to survive the cut. Over the ceiling the turns farthest from the named one go first, of two the
 * older; the named one stays, with a smaller cap if it does not fit alone.
 */
function buildTurnWindow(turns, { around, focus = null, roles, maxCharsPerTurn, ceilingChars, partial = false }) {
  let cap = clamp(maxCharsPerTurn, DEFAULTS.maxCharsPerTurn, MAXIMA.maxCharsPerTurn);
  const ceiling = clamp(ceilingChars, DEFAULTS.ceilingChars, MAXIMA.ceilingChars, MIN_CEILING);
  const side = (t, name) => (focus && t.n === around && focus.side === name ? cutAround(t[name], cap, focus) : cutText(t[name], cap));
  const show = (t) => ({ n: t.n, at: t.at, user: side(t, 'user'), assistant: roles === 'user' ? '' : side(t, 'assistant'), tools: t.tools });
  let kept = turns.map(show);
  const build = () => ({ turns: kept, returned: kept.length, omitted: turns.length - kept.length, partial: partial || kept.length < turns.length });
  while (JSON.stringify(build()).length > ceiling) {
    if (kept.length > 1) kept = kept.at(-1).n - around > around - kept[0].n ? kept.slice(0, -1) : kept.slice(1);
    else if (cap > 1) { cap = Math.floor(cap / 2); kept = turns.filter((t) => t.n === around).map(show); }
    else break;
  }
  return build();
}

// `opensTurn`, `addTools` and `joinTexts` are the grouping, shared with the search accumulator (`src/backends/turn-text.js`).
// `cutText` is also the review runner's cap on an answer (spec 39, O21).
module.exports = { buildTurnView, buildTurnWindow, windowAround, opensTurn, addTools, joinTexts, cutText, DEFAULTS, MAXIMA };
