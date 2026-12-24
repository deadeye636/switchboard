// --- A hit of the sidebar's search: its line on the row, and its place in a drawn transcript (#960) ---
//
// Pure, no DOM. The search index holds turns, the viewer draws entries of the backend's own normaliser, and the two carry no
// common number. So main answers a neutral place out of the index (`src/app/search-place.js`): when the turn opened, how its
// prompt begins, and the text around the hit. `pickTurnEntry` finds it in what the viewer says it drew
// (`drawnMessage` in jsonl/jsonl-viewer.js). No transcript format is read here.
//
// Loaded as a classic <script> in the renderer (exposes globals) AND require()-d by node tests (module.exports).

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else Object.assign(root, factory());
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // How much of a query the index looks for: FTS_QUERY_MAX_CHARS in src/db/search-query-util.js (test/search-hit.test.js compares them).
  const SEARCH_HIT_QUERY_CHARS = 48;
  // The row shows two short lines, so the hit has to stand near the beginning of the excerpt.
  const LEAD_CHARS = 24;
  const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();

  /** What stands in front of the excerpt, and whether the line opens the transcript. */
  function searchHitLabel(hit) {
    if (hit.matchIn === 'title') return { label: 'Found in the title', opens: false };
    if (hit.noTranscript === 'gone') return { label: 'Transcript is gone', opens: false };
    if (hit.noTranscript) return { label: 'No transcript to open', opens: false };
    // Turn 0 is what was said before the first prompt.
    return { label: hit.turn > 0 ? `Turn ${hit.turn}` : 'Beginning', opens: true };
  }

  /** The excerpt around the first occurrence of the query: `{ before, match, after }`, all of it in `before` when it is not in there. */
  function searchHitParts(snippet, query) {
    const text = String(snippet || '');
    const needle = flat(String(query || '').slice(0, SEARCH_HIT_QUERY_CHARS));
    const hit = needle && new RegExp(needle.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'iu').exec(text);
    if (!hit) return { before: text, match: '', after: '' };
    let before = text.slice(0, hit.index);
    if (before.length > LEAD_CHARS) {
      const cut = before.slice(-LEAD_CHARS).replace(/^[\uDC00-\uDFFF]/, '');
      before = '…' + cut.slice(cut.indexOf(' ') + 1);
    }
    return { before, match: hit[0], after: text.slice(hit.index + hit[0].length) };
  }

  /**
   * The position in `said` of the message that opens a turn, or -1. A known time decides alone: a transcript is not always drawn whole, and
   * another turn can begin with the same words. Without one (`at` null) it is the prompt that begins like it and has `repeat` such in front.
   */
  function findOpening(said, { at, opening, repeat }) {
    const begins = (m) => m.user && !!opening && m.text.startsWith(opening);
    if (at === null) return said.flatMap((m, i) => (begins(m) ? [i] : []))[repeat] ?? -1;
    const exact = said.findIndex((m) => m.at === at && begins(m));
    return exact >= 0 ? exact : said.findIndex((m) => m.user && m.at === at);
  }

  /** The passage and shorter ones, longest first. An empty line can be the border between two messages, so the second stops there. */
  function passagesOf({ before, hit, after }) {
    const b = before.split('\n\n').pop();
    const a = after.split('\n\n')[0];
    return [before + hit + after, b + hit + a, b.slice(-30) + hit + a.slice(0, 30), hit].map(flat).filter(Boolean);
  }

  /**
   * The entry of a drawn transcript that says the passage: `drawn` is what the viewer drew, `[{ index, user, text, at }]`, `place` main's
   * answer. Never one outside the turn. Answers `{ index }`, the turn's first message when the passage is not in the turn, null when the
   * turn is not in what was drawn.
   */
  function pickTurnEntry(drawn, place) {
    const said = drawn.map((m) => ({ ...m, text: flat(m.text) }));
    const next = place.next ? findOpening(said, place.next) : -1;
    let start = -1;
    if (place.turn > 0) {
      start = findOpening(said, place);
      if (start < 0) return null;
    } else if (place.next && next <= 0) return null;   // nothing opens turn 0, it is what was drawn in front of turn 1
    const first = said[Math.max(0, start)];
    if (!first) return null;
    if (place.side === 'user') return { index: first.index };
    // Where the next turn opens. If its prompt is not found, at the next line in the user's role: rather too early than in another turn.
    let end = said.length;
    if (place.next) {
      end = next > start ? next : said.findIndex((m, i) => i > start && m.user);
      if (end < 0) end = said.length;
    }
    const turn = said.slice(start + 1, end);
    for (const passage of passagesOf(place.passage)) {
      const found = turn.find((m) => m.text.includes(passage));
      if (found) return { index: found.index };
    }
    return { index: first.index };
  }

  return { SEARCH_HIT_QUERY_CHARS, searchHitLabel, searchHitParts, pickTurnEntry };
});
