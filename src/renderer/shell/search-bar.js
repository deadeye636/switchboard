// --- The sidebar search bar (debounced, per-tab FTS) (#218, #228) ---
//
// The search-as-you-type box above the sidebar: the debounce, the 3-char floor, the per-tab dispatch
// (sessions / plans), and the Enter/refresh reindex. Came out of app.js.
//
// A PLAIN CLASSIC SCRIPT — no IIFE, no UMD factory — that reads app.js's bindings at call time through the
// shared global scope. Three of them it WRITES: `searchMatchIds`, `searchMatchHits` and `searchMatchProjectPaths` (declared in
// app.js), the filter state app.js's own sidebar render reads. They stay in app.js because that
// reader is there — the counting-readers rule — and this file assigns them the way sidebar.js assigns
// `sortedOrder`: same lexical binding, at call time, never wrapped.
//
// LOAD ORDER: this file must load AFTER app.js, and it is the first #218/#228 cut that does. It has six
// parse-time side effects (five addEventListener calls, one getSetting IIFE). Exactly one of them reaches
// a foreign binding at parse time: `searchInput.addEventListener(...)` reads app.js's `searchInput` const
// (app.js:11). `searchInput` and `searchBar` stay in app.js because app.js's own tab-placeholder logic
// uses them (app.js ~2107) — all at call time, so it is placement not a parse-time need, but they stay
// regardless. Parsed BEFORE app.js this file would die where it first touches `searchInput` — the const
// binding would not yet exist (a ReferenceError), and the listeners bound above that point would have
// attached to nothing useful. Loaded after app.js, the const is bound. app.js needs nothing from this file
// at its own parse time, so after-app.js is safe. The one external caller this file has is
// `reapplyActiveSearch`, called from views/plans-memory-view.js at run time after a list reloads.
//
// What it reaches into, by file (searchClear/searchTitlesToggle/searchRefreshBtn are this file's OWN consts,
// not app.js's — they are not listed):
//   app.js                     searchInput, searchBar (DOM handles), activeTab, cachedAllProjects,
//                              cachedPlans, refreshSidebar, and it WRITES searchMatchIds /
//                              searchMatchHits / searchMatchProjectPaths
//   views/plans-memory-view.js  renderPlans
//   openSearchHit (#960, called by shell/sidebar-events.js on a click): lib/search-hit.js pickTurnEntry,
//   jsonl/jsonl-viewer.js showJsonlViewer / showSubagentTranscript / currentViewerSessionId, jsonl/jsonl-search.js
//   window._jsonlSearchAt, bookmarks/bookmarks-tags.js scrollToJsonlEntry, dialogs/control-dialogs.js showControlToast

// --- Search (debounced, per-tab FTS) ---
// Trigram tokenizer makes 1-2 char queries the most expensive (they match
// enormous row sets). Treat any query shorter than this as "no filter".
const MIN_SEARCH_CHARS = 3;

let searchDebounceTimer = null;
const searchClear = document.getElementById('search-clear');
const searchTitlesToggle = document.getElementById('search-titles-toggle');
let searchTitlesOnly = false;
const searchNote = document.getElementById('search-note');

// One line under the search field (#959). Empty hides it.
function setSearchNote(text) {
  if (searchNote.textContent !== text) searchNote.textContent = text;
  searchNote.hidden = !text;
}

// The hits of one query. A search that failed throws, so the list is shown unfiltered instead of empty. Null when the field
// holds another query by now: its own answer is on the way, or it was cleared.
const stillAsked = (query) => searchInput.value.trim() === query;
async function searchHits(type, query) {
  let answer = null;
  try { answer = await window.api.search(type, query, searchTitlesOnly); } catch { /* said below */ }
  if (!stillAsked(query)) return null;
  if (!answer || !answer.ok) throw new Error('search failed');
  // `building` is the first fill of the session index (#951), `partial` a repair or the rest of a large write.
  const why = answer.building ? 'built' : (answer.partial ? 'updated' : '');
  setSearchNote(why && `The search index is being ${why}. Some matches may be missing.`);
  return answer.results;
}

// Load persisted preference
(async () => {
  const saved = await window.api.getSetting('searchTitlesOnly');
  if (saved) {
    searchTitlesOnly = true;
    searchTitlesToggle.classList.add('active');
  }
})();

searchTitlesToggle.addEventListener('click', async () => {
  searchTitlesOnly = !searchTitlesOnly;
  searchTitlesToggle.classList.toggle('active', searchTitlesOnly);
  await window.api.setSetting('searchTitlesOnly', searchTitlesOnly);
  // Re-run current search if there's a query
  const query = searchInput.value.trim();
  if (query) {
    searchInput.dispatchEvent(new Event('input'));
  }
});

function clearSearch() {
  setSearchNote('');
  searchInput.value = '';
  searchBar.classList.remove('has-query');
  if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  if (activeTab === 'sessions') {
    searchMatchIds = null;
    searchMatchHits = null;
    searchMatchProjectPaths = null;
    // resort: true — sortedOrder was overwritten during the search render to
    // contain only matched projects; resorting from data is required to restore
    // the correct full-list order.
    refreshSidebar({ resort: true });
  } else if (activeTab === 'plans') {
    renderPlans(cachedPlans);
  }
}

// Reset search filter state without clearing the input text.
// Used when the query drops below MIN_SEARCH_CHARS while the user is still
// typing — we want no results filter applied, but we must not wipe the
// partially-typed text.
function resetSearchFilter() {
  setSearchNote('');
  if (activeTab === 'sessions') {
    searchMatchIds = null;
    searchMatchHits = null;
    searchMatchProjectPaths = null;
    // resort: true — same reason as clearSearch: sortedOrder may be stale if a
    // prior 3+ char search ran (and overwrote it with the filtered subset).
    refreshSidebar({ resort: true });
  } else if (activeTab === 'plans') {
    renderPlans(cachedPlans);
  }
}

searchClear.addEventListener('click', () => {
  clearSearch();
  searchInput.focus();
});

// Extracted so the rebuild-cache button and Enter handler can call it too.
async function runSearchQuery() {
  const query = searchInput.value.trim();
  if (!query) {
    clearSearch();
    return;
  }
  // 1-2 char queries are the most expensive for the trigram tokenizer (they
  // match enormous row sets). Treat them as "no filter" and show the full
  // unfiltered list — but do NOT call clearSearch(), which would wipe the
  // partially-typed text; instead use resetSearchFilter() to reset only the
  // filter state.
  if (query.length < MIN_SEARCH_CHARS) {
    resetSearchFilter();
    return;
  }
  try {
    if (activeTab === 'sessions') {
      const results = await searchHits('session', query);
      if (!results) return;
      searchMatchIds = new Set(results.map(r => r.id));
      searchMatchHits = { query, hits: new Map(results.map(r => [r.id, r])) };
      searchMatchProjectPaths = null;
      // Also match projects by name — the custom display name or the path
      // short-name (case-insensitive) — so typing a project name surfaces it,
      // not just sessions with matching content. Runs in every search mode (#96).
      const lowerQ = query.toLowerCase();
      for (const p of cachedAllProjects) {
        const shortName = p.projectPath.split('/').filter(Boolean).slice(-2).join('/');
        const displayName = p.displayName || '';
        if (shortName.toLowerCase().includes(lowerQ) || displayName.toLowerCase().includes(lowerQ)) {
          if (!searchMatchProjectPaths) searchMatchProjectPaths = new Set();
          searchMatchProjectPaths.add(p.projectPath);
        }
      }
      refreshSidebar({ resort: true });
    } else if (activeTab === 'plans') {
      const results = await searchHits('plan', query);
      if (!results) return;
      const matchIds = new Set(results.map(r => r.id));
      // FTS ids for plans are the full filePath now (#227 — plans span every backend's plans dir, so a
      // bare filename is no longer unique), the same key the list is filtered by.
      renderPlans(cachedPlans.filter(p => matchIds.has(p.filePath)));
    }
  } catch {
    resetSearchFilter();
    setSearchNote('The search failed. The list is not filtered.');
  }
}

/**
 * Open the transcript of a found session at the turn of its hit (#960). The place is asked now and not with the search, so it is as
 * fresh as the index. The viewer reports a transcript it cannot show itself.
 */
async function openSearchHit(session) {
  const search = searchMatchHits;
  const hit = search && search.hits.get(session.sessionId);
  if (!hit) return;
  const [place, drawn] = await Promise.all([
    window.api.searchPlace(session.sessionId, search.query, hit.turn).catch(() => null),
    session.parentSessionId ? showSubagentTranscript(session) : showJsonlViewer(session),
  ]);
  // Panes mode moves the viewer into its pane in microtasks after it was shown; a moved element loses its scroll position.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!drawn || currentViewerSessionId !== session.sessionId) return;
  const target = place && place.ok ? pickTurnEntry(drawn, place) : null;
  // The index cuts a long query, and only what it looked for can be found again.
  const term = place && place.ok && place.passage.hit.length < search.query.length ? place.passage.hit : search.query;
  const marked = window._jsonlSearchAt(term, target ? target.index : null);
  if (!target) showControlToast({ message: 'The place was not found in this transcript.', timeoutMs: 5000 });
  else if (!marked) window.bookmarksTags.scrollToJsonlEntry(target.index);
}

/**
 * Put the live query back over a list that has just rebuilt itself from disk.
 *
 * A reload calls its renderer with no arguments, and "no arguments" means "no filter" — so a plan
 * written by an agent replaced the results someone was
 * reading with the whole list while their query still sat in the box. The list a tab shows has to be
 * the list that goes with the text in the search field.
 *
 * Called by the reload paths in views/plans-memory-view.js. A query below the floor takes the same
 * route it does while typing (`runSearchQuery` resets the filter without wiping the text), so this
 * needs no length rule of its own.
 */
function reapplyActiveSearch() {
  if (!searchInput.value.trim()) return;
  runSearchQuery();
}

// Debounced search-as-you-type. Bumped from 200ms to 350ms — gentler under
// heavy workloads (many active subagents) and gives the user time to finish
// a word before searching. Explicit triggers (Enter, refresh button) bypass
// the debounce.
searchInput.addEventListener('input', () => {
  searchBar.classList.toggle('has-query', searchInput.value.length > 0);
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    searchDebounceTimer = null;
    runSearchQuery();
  }, 350);
});

// Enter in the search field = "I want fresh results": trigger a full worker
// reindex (which rewrites search_fts with the live content of active session
// JSONLs), then re-run the query. Pending debounce gets cancelled.
searchInput.addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  await triggerRebuildAndSearch();
});

// Refresh button in the search bar — same behavior as pressing Enter.
const searchRefreshBtn = document.getElementById('search-refresh-btn');
if (searchRefreshBtn) {
  searchRefreshBtn.addEventListener('click', () => triggerRebuildAndSearch());
}

let rebuildInFlight = false;
async function triggerRebuildAndSearch() {
  if (rebuildInFlight) return;
  rebuildInFlight = true;
  if (searchRefreshBtn) searchRefreshBtn.classList.add('spinning');
  try {
    await window.api.rebuildCache();
  } catch {}
  finally {
    rebuildInFlight = false;
    if (searchRefreshBtn) searchRefreshBtn.classList.remove('spinning');
  }
  // After reindex, refire the current query so the user sees fresh hits.
  await runSearchQuery();
}

// Cancel a pending search debounce without touching the input or filter state. app.js's tab switcher
// calls this: it clears the search box itself (the box and searchMatchIds live there), but the debounce
// timer lives here, and a timer armed just before a tab switch would otherwise fire runSearchQuery on the
// new tab. Harmless today (an empty query routes to clearSearch, a redundant re-render) but latent.
window._cancelSearchDebounce = () => {
  if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  setSearchNote('');   // it is about the search the tab switch has just emptied
};
