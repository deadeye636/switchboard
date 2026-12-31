// The neutral index write sink + the shared scan-state, split out of session-cache.js (#199 step 4).
//
// This is the LEAF everything else in the scan/index layer depends on. It holds:
//   - the ONE backend-neutral write sink (`applyIndexResults`) every scan path funnels its writes
//     through, so the worker (#199 step 5) can post raw parsed rows and main does the common DB writes,
//   - `buildSearchEntry` (what the search index is told about a session, identical for any backend's row),
//   - `claudeStoreScope` (the Claude/Axis-A store scope, shared with main.js's folder deletes),
//   - the cross-sweep scan-state (`storeProjectPaths` + `isRemovedProject`), and
//   - the two renderer-push helpers (`notifyRendererProjectsChanged`, `sendStatus`).
//
// It requires only `backends` (registry, for the scope), `sessionBackends` (for markPersisted) and pure
// leaves — `app/path-containment`, `projects/register-lookup`, which requires only the first, `steps`, `db/session-name` and
// `backends/turn-text`; it requires NONE of the other split modules, so nothing cycles back into it.

const fs = require('fs');
const backends = require('../backends');
const sessionBackends = require('../session/session-backends');
// WHICH ROW of the register a path is about (#579). A pure leaf — it requires `app/path-containment` and
// nothing else — so this file stays the leaf its header describes.
const { pathKey, samePath } = require('../app/path-containment');
const { resolveRegisterRow } = require('../projects/register-lookup');
const { splitReport } = require('../backends/turn-text');
const { nameAfterRead } = require('../db/session-name');
const { runNow, createBudget, SESSION_CHARS } = require('./steps');

// A session_cache row with no explicit backendId predates the multi-LLM era and is Claude by definition —
// the same named default the renderer uses (backend-registry.js). Only used to route a row to its
// descriptor here; NOT a `|| 'claude'` rescue of a live value (see CLAUDE.md).
const LEGACY_SESSION_BACKEND = 'claude';

let getMainWindow, log, notifyViewWindows, onSessionChangesWritten, onTurnsMissed, onTurnsUnread;
let upsertCachedSessions, deleteCachedSession, replaceSessionMetrics, replaceSessionChanges;
let deleteSearchSession, applyTurnReports, markTurnsStale, getCachedSession, getTurnSession;
let getMeta, setName, getProjectMeta, getProjectStates, getProjectTombstones;

function init(ctx) {
  getMainWindow = ctx.getMainWindow;
  log = ctx.log;
  // #382 — optional: absent in every test that wires this module, and in any build with no detached
  // windows the answer is the empty list either way.
  notifyViewWindows = ctx.notifyViewWindows;
  // #870 — optional too: who follows a session's changes (the session sidebar's Changes group).
  onSessionChangesWritten = ctx.onSessionChangesWritten;
  // #951 — optional: who has a session read again when its report did not fit, or could not be made.
  onTurnsMissed = ctx.onTurnsMissed;
  onTurnsUnread = ctx.onTurnsUnread;
  upsertCachedSessions = ctx.db.upsertCachedSessions;
  deleteCachedSession = ctx.db.deleteCachedSession;
  replaceSessionMetrics = ctx.db.replaceSessionMetrics;
  replaceSessionChanges = ctx.db.replaceSessionChanges;
  deleteSearchSession = ctx.db.deleteSearchSession;
  applyTurnReports = ctx.db.applyTurnReports;
  markTurnsStale = ctx.db.markTurnsStale;
  getCachedSession = ctx.db.getCachedSession;
  getTurnSession = ctx.db.getTurnSession;
  missed.clear();
  copies.clear();
  takenOverAt.clear();
  getMeta = ctx.db.getMeta;
  setName = ctx.db.setName;
  getProjectMeta = ctx.db.getProjectMeta;
  // The register, for the removed-check's spelling-proof half (#579) — see isRemovedProject.
  getProjectStates = ctx.db.getProjectStates;
  getProjectTombstones = ctx.db.getProjectTombstones;
}

// --- backend provenance + scoping (multi-LLM T-4.2) ---
//
// The cache is no longer Claude-only, but the FOLDER key is still shared: a session groups into a
// project by its cwd (§5.9), and the folder key is encodeProjectPath(cwd) whatever produced it. So a
// Codex rollout in a folder lands in the SAME folder bucket as the Claude session there.
//
// Consequence: every folder-wide read/delete must be scoped to the store being refreshed, or the
// Claude sweep would delete the Codex rows in "its" folder (they have no file under ~/.claude/projects,
// so the vanished-file reconcile would sweep them away) — and the Codex sweep would do the same in
// reverse. Two disjoint scopes:
//   CLAUDE store  = claude + every Axis-A profile (a profile shares Claude's binary AND its store)
//   Axis-B stores = codex (later gemini/hermes/pi) — each has its own root
// Expressed as { except: [axis-B ids] } so a newly-created Axis-A profile is automatically inside
// Claude's scope without the scanner needing the profile list.

let _foreignIds = null;
function foreignBackendIds() {
  if (_foreignIds) return _foreignIds;
  try {
    // Axis-B backends own their session store. `planned` ones never have rows, but listing them is
    // harmless and keeps the scope stable when a phase flips one to `ready`.
    _foreignIds = backends.list().filter(b => b.axis === 'B').map(b => b.id);
  } catch {
    _foreignIds = ['codex'];
  }
  return _foreignIds;
}

/** The scope of the Claude/Axis-A store: everything that is NOT an Axis-B backend's own row. */
function claudeStoreScope() {
  return { except: foreignBackendIds() };
}

/** After the row is written the overlay entry may finally be FIFO-evicted (§5.7). */
function markPersisted(sessionId) {
  try { sessionBackends.markPersisted(sessionId); } catch {}
}

// Title precedence: the name given in the app or the CLI's own title (Claude `/rename`, a session name in Pi), whichever came last
// (`db/session-name.js`, #961) > the ai-title. AI titles must NEVER promote to session_meta.name or they'd overwrite the user's rename.
function sessionName(s) {
  const meta = getMeta(s.sessionId);
  return (nameAfterRead(meta, s.customTitle) || meta || {}).name || s.aiTitle || '';
}

/** The transcript a row was read from, as the search index knows it (#951). Claude's rows name it apart, their cache row has no path. */
const sourceOf = (s) => s.source || s.filePath || undefined;

/** What the search index is told about a session: its title and what its transcript reports. */
function buildSearchEntry(s) {
  const name = sessionName(s);
  return {
    sessionId: s.sessionId, folder: s.folder, source: sourceOf(s),
    title: (name ? name + ' ' : '') + (s.summary || ''), report: s.searchTurns,
  };
}

/**
 * What the STORES hold, for projects the cache cannot speak for:
 * projectPath -> { newestAt, startedAt } — the newest session seen, and the newest session START seen.
 *
 * A REMOVED project is deliberately not indexed, so its rows are gone while its transcripts are not. Two
 * things then depend on this map, and both would be wrong without it (#167):
 *
 *   - The tombstone sweep may only forget a removal once no session for that path is left ANYWHERE. Ask
 *     the cache and it says "none" by construction — the sweep would drop the tombstone, and the next
 *     scan would resurrect the project off the very transcripts the removal was meant to forget. This is
 *     about the KEY: a path in this map is a path the stores still hold something for.
 *   - A session that STARTED after the removal has to bring the project back. That is the entire
 *     difference between "removed" and "banned". Ask the cache and it never even hears about it.
 *
 * The two times are kept apart on purpose (#575). `startedAt` is what the tombstone is judged on; a
 * session that was already running when the project was removed writes again within seconds, so its
 * recency is past the tombstone while its start is not. `newestAt` stays the sighting's recency — it is
 * what the bring-back is REPORTED with, not what decides it. Each takes its own maximum: the newest start
 * and the newest write need not come from the same session.
 */
const storeProjectPaths = new Map();
const laterOf = (a, b) => (a && (!b || a > b) ? a : (b || null));
function noteStoreProject(projectPath, at, startedAt) {
  if (!projectPath) return;
  const prev = storeProjectPaths.get(projectPath) || null;
  storeProjectPaths.set(projectPath, {
    newestAt: laterOf(at, prev && prev.newestAt),
    startedAt: laterOf(startedAt, prev && prev.startedAt),
  });
}
function getStoreProjectPaths() {
  return storeProjectPaths;
}

/** The newest `modified` in a batch of parsed sessions — the recency a store sighting is reported with. */
function newestSessionAt(sessions) {
  let newest = null;
  for (const s of sessions || []) {
    const at = s.lastEntryAt || s.modified || null;
    if (at && (!newest || at > newest)) newest = at;
  }
  return newest;
}

/**
 * The newest session START in a batch of parsed sessions — what a removed project is judged by (#575).
 * Null when not one of them can say, which the register reads as "no evidence a session began after the
 * removal", never as "now".
 */
function newestStartedAt(sessions) {
  let newest = null;
  for (const s of sessions || []) {
    const at = s.startedAt || null;
    if (at && (!newest || at > newest)) newest = at;
  }
  return newest;
}

/**
 * Don't index this project back in — it was REMOVED (#167).
 *
 * A hidden project is still ON the list and only unseen, so its sessions go on being indexed; a REMOVED
 * project is off the list and its rows were purged — re-indexing them would put it back into search and
 * undo half the removal.
 *
 * It was a single-row lookup BY PRIMARY KEY, and `project_meta` is keyed on the path string (#579). The
 * session row carries the cwd its CLI wrote and the register carries the spelling the user's act carried;
 * miss the row and a removed project's sessions go straight back into the cache and the search index
 * while the register still says removed. So it resolves the row the way a WRITE to the register does.
 *
 * **The cost is the point of the three tiers**, because this runs per session in the scan loop while
 * `registeredPathFor` runs once per click:
 *
 *   1. the primary-key lookup it always was. A row for this very spelling that is REGISTERED settles it —
 *      nothing can outrank a registered row for the caller's own path, so there is nothing to resolve.
 *      That is the overwhelming majority of session rows, at exactly the old cost.
 *   2. the tombstones — a short list, two columns, and usually empty. No tombstone anywhere for this
 *      DIRECTORY and no row that could resolve can carry a `removedAt`, whatever it is spelled like.
 *      Keyed through the memoised `pathKey`, never through a fresh `samePath` per row.
 *   3. only then the whole register, keyed — for the handful of directories that really are tombstoned.
 *
 * Nothing here is remembered between calls: the reconcile re-asks this on main precisely because the
 * worker's snapshot may be stale (see index-worker-client.js), and a memo would hand it back that snapshot.
 */
function isRemovedProject(projectPath) {
  try {
    if (!projectPath) return false;

    const exact = getProjectMeta(projectPath);
    if (exact && exact.registered) return false;                    // tier 1

    const key = pathKey(projectPath);
    if (!key) return false;
    const tombstones = typeof getProjectTombstones === 'function' ? getProjectTombstones() : null;
    if (!tombstones || !tombstones.size) return !!(exact && exact.removedAt);
    let tombstoned = false;
    for (const p of tombstones.keys()) {
      if (pathKey(p) === key) { tombstoned = true; break; }         // tier 2
    }
    if (!tombstoned) return false;

    const states = typeof getProjectStates === 'function' ? getProjectStates() : null;
    if (!states) return !!(exact && exact.removedAt);
    const hit = resolveRegisterRow(states, projectPath);            // tier 3
    const m = hit && hit.state;
    return !!(m && m.removedAt && !m.registered);
  } catch {
    return false;
  }
}

// --- whose turns, and what is missing (#951) ---

// TWO TRANSCRIPTS CAN ANSWER TO ONE SESSION ID (a copied one). THE ONE THAT GREW LAST OWNS IT: its text is searched and its row is
// listed, the other's row is dropped. So two files that rest never change places, whatever order they are read in. Two that grow in
// turn would, and each change costs a full read, so an owner stays for a while: until then the other one is `later`, and whoever
// scans it looks at it again.
const TAKE_OVER_MS = 5 * 60000;
const takenOverAt = new Map();   // sessionId -> when

/** May this row's transcript take the session from `owner`? 'yes' | 'later' | 'no'. */
function takesOver(s, owner) {
  let ownerMs;
  try { ownerMs = fs.statSync(owner).mtimeMs; } catch (err) {
    // Gone is evidence. A file that cannot be asked keeps what it has.
    return err && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? 'yes' : 'no';
  }
  if (samePath(sourceOf(s), owner)) return 'yes';   // one file, spelled in two ways
  if (!(Date.parse(s.modified) > ownerMs)) return 'no';
  const last = takenOverAt.get(s.sessionId);
  return last !== undefined && Date.now() - last < TAKE_OVER_MS ? 'later' : 'yes';
}

// The folders where a copy lost against the owner. Nothing but this knows of it: it has no row. When the session is deleted, the copy is
// the session, so its folder has to be looked at again. (After a restart the first sweep reads it and it is known again.)
const copies = new Map();   // sessionId -> Map(folder -> projectPath)
let lookAgain = () => {};
/** Who has a folder looked at again. Claude's store alone has folders; the other stores are looked through by every sweep. */
function setFolderRechecker(fn) { lookAgain = fn; }
function noteCopy(id, { folder, projectPath }) {
  if (!copies.has(id)) copies.set(id, new Map());
  copies.get(id).set(folder, projectPath);
}
function releaseCopies(id) {
  const folders = copies.get(id);
  copies.delete(id);
  for (const [folder, projectPath] of folders || []) lookAgain(folder, projectPath);
}

/**
 * Was this row read before the one that is stored? A scan and the watcher lane read in two workers, and the older of two full reports would
 * put the text of a while ago over the new one. The file's own time tells them apart; a file that really went back in time (a backup
 * was restored) still has the time the row carries.
 */
function isOlder(s, stored) {
  if (!s.source || !stored || s.modified > stored.modified) return false;
  try {
    if (s.modified < stored.modified) return fs.statSync(s.source).mtime.toISOString() !== s.modified;
    // A file system with coarse times (exFAT, a network share): then the one that read less is the older, unless the file is that short now.
    const { from, base, through } = s.searchTurns || {};
    if (from !== 0 || base !== 0 || typeof through !== 'number') return false;
    const known = getTurnSession(s.sessionId);
    return !!known && known.source === s.source && through < known.through && fs.statSync(s.source).size >= known.through;
  } catch { return false; }
}
const storedRow = (s) => (s.source && typeof getCachedSession === 'function' ? getCachedSession(s.sessionId) : null);

// A REPORT THAT DOES NOT FIT what is stored means one was lost: the session is read again in full, and a full report always fits. Asked
// for a few times, so that a reader that never gives one cannot keep the scan busy; then its text waits for the next launch.
const FULL_READS = 3;
const missed = new Map();   // sessionId -> { times, source }: how often in a row, and of which transcript
const isDue = ({ times }) => times <= FULL_READS;

/** The user deleted this session. It is owed nothing any more, and a copy of its transcript may take its place. */
function forgetSession(sessionId) { missed.delete(sessionId); releaseCopies(sessionId); }

/** How many sessions still wait for the full read they are owed. While there are any the index is not called filled. */
const turnsMissing = () => [...missed.values()].filter(isDue).length;

/** What is owed now, for `settleMissing` once a sweep that is posted now has looked at every store. */
const missingSnapshot = () => [...missed].filter(([, m]) => isDue(m)).map(([id, m]) => [id, m, m.times]);

/**
 * The sweep is through and nothing came for these: the file holds no session any more, or cannot be read. Their rows carry no parser
 * version, so any scan asks again; they only hold nothing up any more.
 */
function settleMissing(snapshot) {
  for (const [id, m, times] of snapshot || []) if (missed.get(id) === m && m.times === times) missed.delete(id);
}

/**
 * Tell the search index about these rows, one transaction. Answers one word per row:
 *   'write'   its cache row may be written
 *   'missed'  the same, but it has to be read again in full
 *   'unread'  its cache row may be written; the reader could not read its text
 *   'left'    the same; its text did not fit too often, and the next launch has it read again
 *   'later'   another transcript owns the session for now, look again
 *   'drop'    another transcript owns the session
 */
function reportTurns(rows, reports) {
  if (typeof applyTurnReports !== 'function') return rows.map(() => 'write');
  const entries = rows.map((s, i) => ({ ...buildSearchEntry(s), report: reports[i] }));
  const { results } = applyTurnReports(entries);
  return rows.map((s, i) => {
    const id = s.sessionId;
    const settled = () => { if ((missed.get(id) || {}).source === sourceOf(s)) missed.delete(id); };
    let { result } = results[i];
    if (result === 'foreign') {
      const answer = takesOver(s, results[i].source);
      if (answer !== 'yes') {
        settled();
        if (s.source) noteCopy(id, s);
        return answer === 'later' ? 'later' : 'drop';
      }
      const stored = storedRow(s);
      if (stored && stored.folder !== s.folder) noteCopy(id, stored);
      ({ result } = applyTurnReports([{ ...entries[i], takeOver: true }]).results[0]);
      if (result === 'applied') takenOverAt.set(id, Date.now());
    }
    if (result !== 'gap') { missed.delete(id); return 'write'; }
    if (reports[i].through === 'unread') { settled(); return 'unread'; }   // counted by who hears of it
    const m = missed.get(id) || { times: 0 };
    m.times += 1;
    m.source = sourceOf(s);
    missed.set(id, m);
    if (isDue(m)) return 'missed';
    if (m.times === FULL_READS + 1) log.info(`[index] session ${id} was read ${FULL_READS} times and its text still does not fit; left until the next launch`);
    if (typeof markTurnsStale === 'function') markTurnsStale(id);
    return 'left';
  });
}

// Taking a session out of the search does its index work itself up to a limit of the store's, whatever its length.
const DELETE_CHARS = 50000;
const charsOf = (report) => (report ? report.turns.reduce((n, t) => n + t.user.length + t.assistant.length, 0) : 0);

/**
 * The ONE backend-neutral write sink (#199 step 4). Every scan path — Claude store-indexer, the generic
 * backend-scan, the cold-scan worker handler, and (step 5) the worker message handler — runs its
 * per-backend `prepare()` (the only place a backend id is branched on) and then calls THIS. It knows no
 * backend id: the rows arrive already stamped with their own `backendId`.
 *
 * IN STEPS (#951, `steps.js`): a generator that yields whenever `budget` is spent. `applyIndexResults` runs it to its end at once.
 *
 * Inputs:
 *   sessions      — already-prepared rows (backendId set on each). Reported to the search index, upserted, marked-persisted,
 *                   named and metric'd.
 *   deleteIds     — per-session-id deletes (cache + search), for a reconcile that keys on id/file.
 *   metricsMode   — 'always'      (Claude): replaceSessionMetrics unconditionally, clearing on empty too;
 *                   'if-nonempty' (Axis-B, #154): only when the parser actually emitted per-day metrics.
 *   skip          — asked per row right before it is written: is this one unwanted by now (deleted, its project removed)?
 *   budget        — shared with the caller's other work in the same step.
 *
 * THE SEARCH INDEX IS WRITTEN BEFORE THE CACHE ROW (#951). The cache row is what makes the next scan skip a file, so a write that is cut
 * short in between costs a second read and never a session nobody can find. For the same reason a session whose report did not
 * fit is written WITHOUT a parser version: no scan skips it.
 *
 * A row is updated in place, so a scan of a whole folder keeps what the row alone knows: the lineage of a `/clear` (#272),
 * which has no parent on disk, and the backend it was launched with.
 *
 * Answers `{ written, unsettled }`: the ids that were written, and whether a folder that holds these rows has to be looked at again.
 */
function* indexResultSteps({ sessions = [], deleteIds = [], metricsMode = 'always', skip = () => false, budget = createBudget() } = {}) {
  const outcome = { written: [], unsettled: false };

  // The rows whose text the index has just been told about. In the same step: nothing else runs in between.
  function commit(rows, answers) {
    const kept = rows.filter((_, i) => answers[i] !== 'drop' && answers[i] !== 'later');
    const again = rows.filter((_, i) => answers[i] === 'missed');
    for (const s of again) s.parserVersion = null;
    if (again.length || answers.includes('later')) outcome.unsettled = true;
    writeRows(kept, metricsMode);
    for (const s of kept) outcome.written.push(s.sessionId);
    // After the rows, or they would overwrite the marks these set.
    if (typeof onTurnsUnread === 'function') rows.forEach((s, i) => { if (answers[i] === 'unread') onTurnsUnread(s.sessionId); });
    if (again.length && typeof onTurnsMissed === 'function') onTurnsMissed(again);
  }

  const unwanted = (s) => skip(s) || isOlder(s, storedRow(s));
  let batch = [];
  function flush() {
    const rows = batch.filter((s) => !unwanted(s));
    batch = [];
    if (rows.length) commit(rows, reportTurns(rows, rows.map((s) => s.searchTurns)));
  }
  for (const s of sessions) {
    const chars = charsOf(s.searchTurns) + SESSION_CHARS;
    if (budget.full(chars)) { flush(); yield; budget.renew(); }
    if (chars <= budget.limit) { batch.push(s); budget.spend(chars); continue; }
    // A long session: its report in pieces, the row with the last one.
    flush();
    let answer = null;
    for (const piece of splitReport(s.searchTurns, budget.limit)) {
      if (answer) { yield; budget.renew(); }
      if (unwanted(s)) { answer = null; break; }
      [answer] = reportTurns([s], [piece]);
      budget.spend(charsOf(piece) + SESSION_CHARS);
      if (answer !== 'write') break;
    }
    if (answer) commit([s], [answer]);
  }
  flush();

  // Per-id reconcile deletes: a cached row whose source is gone. Its search entry and its own row, in this order: a sweep finds what to
  // delete by the row, so a failure in between is repeated.
  for (const id of deleteIds) {
    if (budget.full(DELETE_CHARS)) { yield; budget.renew(); }
    if (typeof deleteSearchSession === 'function') deleteSearchSession(id);
    deleteCachedSession(id);
    forgetSession(id);
    budget.spend(DELETE_CHARS);
  }
  return outcome;
}

const applyIndexResults = (args) => runNow(indexResultSteps(args));

/**
 * The rows themselves. Per session: upsert, markPersisted (#155 — every write path marked after upsert; do NOT drop it), setName when the
 * CLI gave a new title (COMMON: Axis-B promotes it too — §5.7 / :862), replaceSessionMetrics per metricsMode. The search title was
 * BUILT before setName runs; both ask `nameAfterRead`, so they agree.
 */
function writeRows(sessions, metricsMode) {
  if (!sessions.length) return;
  // Session lineage (#193): the ONE neutral seam. Each backend DECLARES its own parent link via its
  // descriptor's resolveLineage(row) — the core never branches on backendId and never reaches into a
  // backend's format here. A backend that records no lineage (or a signal we cannot verify against its
  // real format) returns null, and that is an honest gap, not a hard-wired special case. The upsert keeps a
  // link that was recorded live and that no scan can rebuild (#272).
  for (const s of sessions) {
    // A scanned Claude-root row carries no explicit backendId — db.js COALESCEs its NULL to Claude at
    // read time, so here it is the pre-multi-LLM default (LEGACY_SESSION_BACKEND, the same named default
    // the renderer uses). Axis-B rows always set backendId, so this fallback only ever names Claude.
    const b = backends.get(s.backendId || LEGACY_SESSION_BACKEND);
    const lin = b && typeof b.resolveLineage === 'function' ? b.resolveLineage(s) : null;
    if (lin && lin.lineageParentId) {
      s.lineageParentId = lin.lineageParentId;
      s.lineageKind = lin.lineageKind || null;
    }
  }

  upsertCachedSessions(sessions);
  for (const s of sessions) {
    // The row now carries the authoritative backendId, so the overlay entry may be evicted (§5.7).
    markPersisted(s.sessionId);
    if (metricsMode === 'always') {
      // Claude: the sole write point for an incremental refresh — clears the table on empty too.
      replaceSessionMetrics(s.sessionId, s.dailyMetrics);
    } else if (Array.isArray(s.dailyMetrics) && s.dailyMetrics.length) {
      // Axis-B (#154): a parser that emits per-day metrics gets them stored; one that emits none
      // must not clobber a backend whose metrics live elsewhere.
      replaceSessionMetrics(s.sessionId, s.dailyMetrics);
    }
  }
  // What the session changed (#870): only a row that CARRIES `changes` replaces the stored rows. An absent key means the
  // parser did not report this time, and the stored rows stay.
  const changesWritten = [];
  for (const s of sessions) {
    if (s.changes && typeof replaceSessionChanges === 'function') { replaceSessionChanges(s.sessionId, s.changes); changesWritten.push(s.sessionId); }
  }
  // An open Changes group asks again: the follow module sends `session-changes-updated` to the windows that follow. That
  // is the one channel the Changes follow adds; `projects-changed` does not fit (global, and sent only when the index moved).
  if (changesWritten.length && typeof onSessionChangesWritten === 'function') {
    try { onSessionChangesWritten(changesWritten); } catch { /* a notice is never worth a scan */ }
  }
  // Only a title the user gave in the CLI promotes to the DB name column, and only when it is a new one (#961). AI titles must
  // not — see sessionName() for the precedence rationale.
  for (const s of sessions) {
    const named = nameAfterRead(getMeta(s.sessionId), s.customTitle);
    if (named) setName(s.sessionId, named.name, named.cliTitle);
  }
}

// A window showing the Projects view has to hear this too (#382). It used to go to the main window
// alone, which was right while that was the only place a project list could be — a detached Projects
// window then kept the list it loaded when it opened, for as long as it stayed open. Optional in the
// ctx on purpose: every test that wires this module predates it, and a build without detached windows
// is simply the empty list.
// When this app last told a renderer the projects moved (#590).
//
// Every one of those pushes comes back as a `get-projects` a fraction of a second later — the renderer
// debounces `projects-changed` and calls `loadProjects()` — and that refetch used to queue a full index
// sweep. The sweep buys nothing there: whatever wrote the rows this push announces has already written
// them, and on the transcript-append path the folder was stamped right after the row (`stampReadFolder`), so the
// sweep finds zero tripped folders and clones every row for nothing. `app/index-sweep.js` reads this to
// tell an echo from a request that came from somewhere else.
//
// A timestamp and not a counter, because the reader's question is "how long ago", and because a push
// with no window on screen still counts: the view windows and a reopened main window refetch too.
let _lastProjectsPushAt = 0;

function notifyRendererProjectsChanged() {
  _lastProjectsPushAt = Date.now();
  const mainWindow = getMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('projects-changed');
  }
  if (typeof notifyViewWindows !== 'function') return;
  try { notifyViewWindows('projects', 'projects-changed'); } catch { /* never worth a scan */ }
}

function sendStatus(text, type) {
  if (text) log.info(`[status] (${type || 'info'}) ${text}`);
  const mw = getMainWindow();
  if (mw && !mw.isDestroyed()) {
    mw.webContents.send('status-update', text, type || 'info');
  }
}

module.exports = {
  init,
  applyIndexResults,
  indexResultSteps,
  turnsMissing,
  missingSnapshot,
  settleMissing,
  forgetSession,
  setFolderRechecker,
  buildSearchEntry,
  claudeStoreScope,
  markPersisted,
  noteStoreProject,
  getStoreProjectPaths,
  newestSessionAt,
  newestStartedAt,
  isRemovedProject,
  notifyRendererProjectsChanged,
  // #590: when the last push went out, so a `get-projects` that this app's own push provoked can be told
  // from one somebody asked for. `app/index-sweep.js` is the reader.
  lastProjectsPushAt: () => _lastProjectsPushAt,
  sendStatus,
};
