// search-place.js — from a hit of the sidebar's search to its place in the transcript (#960, spec 54).
//
// The index holds turns, the transcript viewer draws entries of the backend's own normaliser. `placeOf` answers what both know: when the
// turn opened, how its prompt begins, and the text around the hit; `pickTurnEntry` (src/renderer/lib/search-hit.js) finds the entry by
// it. It is asked at the click, so it is as fresh as the index. `markUnreadable` says of the hits of one search which have no transcript
// to open, so the row can say so instead of offering it. It is asked once per search, never per row or render.
//
// Reads the index and stats files. Electron-free and db-free, names no backend; everything arrives through `init`.
'use strict';

const fs = require('fs');
const { findIn } = require('../db/search-query-util');
const { networkShareOf } = require('./network-path');

// A row indexed before provenance existed (#161) was Claude's.
const LEGACY_SESSION_BACKEND = 'claude';
const OPENING_CHARS = 200;
const PASSAGE_CHARS = 120;   // on each side of the hit
const CHECK_MS = 300;        // how long one search waits for its file checks

let ctx = null;
function init(context) { ctx = context; }

const flat = (text) => text.replace(/\s+/g, ' ').trim();
// Half a character at a cut would not be found again.
const openingOf = (turn) => flat(turn.user.slice(0, OPENING_CHARS).replace(/[\uD800-\uDBFF]$/, ''));

/** The text around the hit, line breaks as they are, whole words at both ends: `{ side, passage: { before, hit, after } }` or null. */
function passageIn(turn, query) {
  for (const side of ['user', 'assistant']) {
    const text = turn[side];
    const found = findIn(text, query);
    if (!found) continue;
    const end = found.index + found.length;
    const from = Math.max(0, found.index - PASSAGE_CHARS);
    let before = text.slice(from, found.index);
    let after = text.slice(end, end + PASSAGE_CHARS);
    if (from > 0) before = before.replace(/^\S*(?=\s)/, '');
    if (end + PASSAGE_CHARS < text.length) after = after.replace(/(?<=\s)\S*$/, '');
    return { side, passage: { before, hit: text.slice(found.index, end), after } };
  }
  return null;
}

/**
 * How the openings of these turns are found again: `{ at, opening, repeat }` each. `repeat` is null, but for a turn without a time (a store
 * that keeps none) it is how many earlier prompts begin the same way.
 */
function openingFacts(sessionId, turns) {
  const untimed = turns.filter((t) => t.at === null);
  const prompts = [];
  for (let n = 1; untimed.length && n < untimed.at(-1).n; n++) {
    const known = turns.find((t) => t.n === n) || ctx.getTurn(sessionId, n);
    prompts.push(known ? flat(known.user) : '');
  }
  return turns.map((t) => {
    const opening = openingOf(t);
    return { at: t.at, opening, repeat: t.at === null ? prompts.slice(0, Math.max(0, t.n - 1)).filter((p) => p.startsWith(opening)).length : null };
  });
}

/**
 * Where the hit is: `{ ok: true, turn, at, opening, repeat, side, passage, next }`, `next` the same facts of the turn behind it or null.
 * `{ ok: false }` when the session does not hold the text any more. Turn numbers move when a session is rewritten, so a turn that
 * does not hold the text sends the search into this session again.
 */
async function placeOf(sessionId, query, turn) {
  if (typeof sessionId !== 'string' || typeof query !== 'string' || !Number.isInteger(turn)) return { ok: false };
  let found = ctx.getTurn(sessionId, turn);
  let hit = found && passageIn(found, query);
  if (!hit) {
    const [again] = (await ctx.searchSessionsIn([sessionId], query, 1)) || [];
    found = again && again.turn !== null ? ctx.getTurn(sessionId, again.turn) : null;
    hit = found && passageIn(found, query);
  }
  if (!hit) return { ok: false };
  const next = ctx.getTurn(sessionId, found.n + 1);
  const [own, behind = null] = openingFacts(sessionId, next ? [found, next] : [found]);
  return { ok: true, turn: found.n, ...own, ...hit, next: behind };
}

/**
 * What is known of a hit's transcript without looking, by the way the viewer reads one (`read-session-jsonl`): `{ why: 'gone' | 'none' }`,
 * or `{ store, file }` to look at, or null when the viewer can show it or nobody knows.
 */
function transcriptOf(hit) {
  if (hit.gone) return { why: 'gone' };
  const row = ctx.getCachedSession(hit.id);
  if (!row) return null;
  const store = row.backendId || LEGACY_SESSION_BACKEND;
  const b = ctx.backends.get(store);
  if (!b) return null;
  const file = typeof b.transcriptPathFor === 'function' ? b.transcriptPathFor(row) : null;
  if (!file) return (b.transcriptAccess || 'file') !== 'file' && typeof b.readMessages === 'function' ? null : { why: 'none' };
  // Asked only of a network path: the answer reads the project register, and this runs for every hit.
  return networkShareOf(file) && ctx.isForeignNetworkFile(file) ? null : { store, file };
}

async function isGone(file) {
  try { await fs.promises.access(file); return false; } catch (err) {
    // Only this says that it is not there. A share that does not answer may be back at the click.
    return !!err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
  }
}

// Backends whose store left a check unanswered. Nothing more is asked of one until that check is back: a check that hangs holds one of the
// few threads all file access of this process shares.
const silent = new Set();

/**
 * The hits of a session search, `noTranscript: 'gone' | 'none'` on those whose transcript cannot be opened. The files of one store are
 * looked at one after the other, for `CHECK_MS` at most in all; one that was not looked at by then counts as "nobody knows".
 */
async function markUnreadable(hits) {
  const why = new Map();
  const stores = new Map();
  for (const hit of hits) {
    if (hit.matchIn === 'title') continue;   // nothing to open there in any case
    try {
      const known = transcriptOf(hit);
      if (known && known.why) why.set(hit.id, known.why);
      else if (known) stores.set(known.store, [...(stores.get(known.store) || []), { id: hit.id, file: known.file }]);
    } catch (err) { ctx.log.warn(`[search-place] ${hit.id}: ${err && err.message}`); }
  }
  let over = false;
  const waiting = new Set();
  const look = async (store, files) => {
    for (const { id, file } of files) {
      if (over || silent.has(store)) return;
      waiting.add(store);
      const gone = await isGone(file);
      waiting.delete(store);
      if (over) silent.delete(store);
      else if (gone) why.set(id, 'gone');
    }
  };
  let timer;
  await Promise.race([
    Promise.all([...stores].map(([store, files]) => look(store, files))),
    new Promise((resolve) => { timer = setTimeout(resolve, CHECK_MS); }),
  ]);
  clearTimeout(timer);
  over = true;
  for (const store of waiting) silent.add(store);
  return hits.map((hit) => (why.has(hit.id) ? { ...hit, noTranscript: why.get(hit.id) } : hit));
}

function registerIpc(ipc) {
  ipc.handle('search-place', (_event, sessionId, query, turn) => placeOf(sessionId, query, turn));
}

module.exports = { init, registerIpc, placeOf, markUnreadable };
