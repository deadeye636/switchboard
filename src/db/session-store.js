// The session cache — the indexed copy of every session, and the folder bookkeeping behind it
// (#217 step 10).
//
// This is the DERIVED half of the database: what the scanner read out of the transcripts, as opposed to
// what the user decided (meta-store.js). session_cache is one row per session, session_metrics is the
// per-(session,date,model) breakdown the Stats screen sums, and cache_meta records what each folder
// looked like the last time it was indexed.
//
// SINGLE WRITER (#199): one parser (the worker), one writer (main). The worker parses off-thread and
// posts rows back; every write below runs on the main thread. That is why there is no SQLITE_BUSY to
// handle here, and why nothing in this module may be called from a worker.
//
// BACKEND SCOPING IS NOT COSMETIC. A project bucket is keyed on cwd, so it is SHARED between backends:
// an unscoped folder delete takes another backend's rows with it. backendScopeClause builds the filter and
// prepScoped memoizes the resulting statement — the shape depends on the scope, so it cannot be a single
// prepared statement. test/scoped-folder-deletes.test.js guards the callers.
'use strict';

const { db } = require('./connection');
const { runWithBusyRetry } = require('./sqlite-busy-retry');
const changesStore = require('./changes-store');
// The one canonical form for a project path (#245). Pure string work — no fs, no db.
const { normPath } = require('../session/derive-project-path');

const stmts = {
  // Session cache statements
  cacheCount: db.prepare('SELECT COUNT(*) as cnt FROM session_cache'),
  cacheGetAll: db.prepare('SELECT * FROM session_cache'),
  // The four columns spec 47 E8 needs to file other sessions by checkout root (#870): read per Changes refresh, so it
  // leaves the summary, prompt and metric columns of `SELECT *` behind.
  cacheGetScope: db.prepare('SELECT sessionId, projectPath, modified, lastEntryAt FROM session_cache WHERE projectPath IS NOT NULL'),
  // backendId / filePath (multi-LLM, v10 + v11) are COALESCEd on update, never overwritten with NULL:
  // the scanner passes NULL when it cannot tell (no launch overlay, Claude root), and a NULL must not
  // downgrade a row that already carries an Axis-A profile id — the row is the authoritative
  // provenance (§5.7) and the overlay is only the bridge until it is written. A NULL on INSERT means
  // "plain Claude"; the row getters below normalise it to 'claude'.
  cacheUpsert: db.prepare(`
    INSERT INTO session_cache (
      sessionId, folder, projectPath, summary, firstPrompt, created, modified,
      messageCount, userMessageCount, inputTokens, outputTokens, cacheCreationTokens,
      cacheReadTokens, largestUserPromptWords, startedAt, lastEntryAt, activeMinutes,
      slug, aiTitle,
      parentSessionId, agentId, subagentType, description,
      backendId, filePath,
      changeMarker, estimatedCostUsd, actualCostUsd, costStatus, lineageParentId, lineageKind,
      importedFrom,
      lastInputTokens, lastModel, lastModelSpec, lastProvider, contextWindowReported,
      transport,
      compactedSinceLastTurn, lastInputAt,
      fileSize,
      parserVersion
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sessionId) DO UPDATE SET
      folder = excluded.folder, projectPath = excluded.projectPath,
      summary = excluded.summary, firstPrompt = excluded.firstPrompt,
      created = excluded.created, modified = excluded.modified,
      messageCount = excluded.messageCount,
      userMessageCount = excluded.userMessageCount,
      inputTokens = excluded.inputTokens,
      outputTokens = excluded.outputTokens,
      cacheCreationTokens = excluded.cacheCreationTokens,
      cacheReadTokens = excluded.cacheReadTokens,
      largestUserPromptWords = excluded.largestUserPromptWords,
      startedAt = excluded.startedAt,
      lastEntryAt = excluded.lastEntryAt,
      activeMinutes = excluded.activeMinutes,
      slug = excluded.slug,
      aiTitle = excluded.aiTitle,
      parentSessionId = excluded.parentSessionId,
      agentId = excluded.agentId,
      subagentType = excluded.subagentType,
      description = excluded.description,
      backendId = COALESCE(excluded.backendId, session_cache.backendId),
      filePath = COALESCE(excluded.filePath, session_cache.filePath),
      changeMarker = excluded.changeMarker,
      estimatedCostUsd = COALESCE(excluded.estimatedCostUsd, session_cache.estimatedCostUsd),
      actualCostUsd = COALESCE(excluded.actualCostUsd, session_cache.actualCostUsd),
      costStatus = COALESCE(excluded.costStatus, session_cache.costStatus),
      lineageParentId = COALESCE(excluded.lineageParentId, session_cache.lineageParentId),
      lineageKind = COALESCE(excluded.lineageKind, session_cache.lineageKind),
      -- NOT coalesced, unlike the columns above it: a NULL here is a FACT ("this session was not
      -- imported"), not the "the scanner could not tell" that makes a NULL backendId or costStatus
      -- dangerous. Coalescing would make the mark unremovable if a store were ever re-read (#552).
      importedFrom = excluded.importedFrom,
      -- NOT coalesced either (#620): these describe the transcript as it reads NOW. A picker '/model', or a
      -- later turn that expires the spec (#622), legitimately takes a value back to NULL, and a coalesce
      -- would keep the stale one.
      lastInputTokens = excluded.lastInputTokens,
      lastModel = excluded.lastModel,
      lastModelSpec = excluded.lastModelSpec,
      lastProvider = excluded.lastProvider,
      contextWindowReported = excluded.contextWindowReported,
      -- NOT coalesced (#568): the column mirrors the transcript. The marker is never removed, so this only
      -- goes back to NULL if the transcript itself was rewritten without it — and then that is the truth.
      transport = excluded.transport,
      -- NOT coalesced (#698): the next turn clears it, and a coalesce would keep the stale mark.
      compactedSinceLastTurn = excluded.compactedSinceLastTurn,
      -- NOT coalesced (#963): it is the time of the figure above and goes with it.
      lastInputAt = excluded.lastInputAt,
      -- NOT coalesced (#969): it belongs to 'modified' and is only true together with it.
      fileSize = excluded.fileSize,
      parserVersion = excluded.parserVersion
  `),
  // Record a /clear child's lineage the moment the live re-key resolves it (#193). Inserts a sparse row if
  // the child has not been scanned yet, else fills the lineage on the existing row. COALESCE keeps an
  // already-recorded link, so a hard fork link is never overwritten by a soft clear guess, and the later
  // full scan (which passes lineage=null for a /clear) does not wipe what was recorded here.
  cacheSetLineage: db.prepare(`
    INSERT INTO session_cache (sessionId, folder, lineageParentId, lineageKind)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(sessionId) DO UPDATE SET
      lineageParentId = COALESCE(session_cache.lineageParentId, excluded.lineageParentId),
      lineageKind = COALESCE(session_cache.lineageKind, excluded.lineageKind)
  `),
  cacheGetByParent: db.prepare('SELECT * FROM session_cache WHERE parentSessionId = ? ORDER BY created ASC'),
  cacheGetByFolder: db.prepare('SELECT sessionId, modified, parentSessionId, agentId, backendId, filePath, changeMarker, parserVersion, fileSize FROM session_cache WHERE folder = ?'),
  // parentSessionId + agentId ride along because Claude's rows carry no `filePath`: their transcript is
  // reconstructed from folder + session id, and a SUBAGENT's file sits under the parent's directory.
  // Without these two columns every subagent transcript resolved to a path that does not exist, so the
  // remap skipped them and the delete missed them.
  cacheGetByProjectPath: db.prepare(
    "SELECT sessionId, folder, projectPath, filePath, parentSessionId, agentId, modified,"
    + " COALESCE(backendId, 'claude') AS backendId"
    + ' FROM session_cache WHERE projectPath = ?'
  ),
  // Every distinct project path in the cache — one row per project, served by
  // idx_session_cache_projectPath, so finding a directory's other spellings costs no scan (#245).
  cacheDistinctProjectPaths: db.prepare(
    'SELECT DISTINCT projectPath FROM session_cache WHERE projectPath IS NOT NULL'
  ),
  cacheBackendsByProjectPath: db.prepare(
    "SELECT projectPath, COALESCE(backendId, 'claude') AS backendId, COUNT(*) AS n"
    + ' FROM session_cache WHERE projectPath IS NOT NULL'
    + ' GROUP BY projectPath, COALESCE(backendId, \'claude\') ORDER BY n DESC'
  ),
  // Which project a session's plan belongs to (#449). A CLI that writes a plan document records its
  // reference on the session, and the session knows its project — so the attribution the plan file itself
  // carries nowhere is already in this table, served by idx_session_cache_slug.
  //
  // Newest first, because a reference is not unique: resuming or forking a session copies the plan, and a
  // fork into a worktree can put the same reference under a second project. First row wins, and that is
  // the most recent session that used it.
  cachePlanRefs: db.prepare(
    "SELECT slug, projectPath, sessionId, COALESCE(backendId, 'claude') AS backendId, modified"
    + ' FROM session_cache WHERE slug IS NOT NULL AND projectPath IS NOT NULL ORDER BY modified DESC'
  ),
  cacheGetFolder: db.prepare('SELECT folder FROM session_cache WHERE sessionId = ?'),
  cacheGetSession: db.prepare('SELECT * FROM session_cache WHERE sessionId = ?'),
  cacheForgetParser: db.prepare('UPDATE session_cache SET parserVersion = NULL WHERE sessionId = ?'),
  cacheDeleteSession: db.prepare('DELETE FROM session_cache WHERE sessionId = ?'),
  cacheDeleteFolder: db.prepare('DELETE FROM session_cache WHERE folder = ?'),
  // Session metrics statements (per-(session,date,model) token/tool/message counts)
  metricsDeleteBySession: db.prepare('DELETE FROM session_metrics WHERE sessionId = ?'),
  metricsDeleteByFolder: db.prepare('DELETE FROM session_metrics WHERE sessionId IN (SELECT sessionId FROM session_cache WHERE folder = ?)'),
  // One row per (date, hour, model) bucket. A parser emits each bucket ONCE (they all aggregate into a
  // Map first), so a plain INSERT is the contract — `INSERT OR REPLACE` would quietly paper over a
  // parser that double-counts, and an upsert that SUMS would have to COALESCE the two cost columns,
  // turning "reported no cost" (NULL) into "cost nothing" (0). Both are lies we would never see.
  metricsInsert: db.prepare(`
    INSERT INTO session_metrics
      (sessionId, date, hour, model, messageCount, toolCallCount, inputTokens, outputTokens,
       cacheReadTokens, cacheCreationTokens, estimatedCostUsd, actualCostUsd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  // Cache meta statements
  metaGet: db.prepare('SELECT * FROM cache_meta WHERE folder = ?'),
  metaGetAll: db.prepare('SELECT * FROM cache_meta'),
  metaUpsert: db.prepare(`
    INSERT INTO cache_meta (folder, projectPath, indexMtimeMs, indexSize)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(folder) DO UPDATE SET
      projectPath = excluded.projectPath, indexMtimeMs = excluded.indexMtimeMs, indexSize = excluded.indexSize
  `),
  metaDelete: db.prepare('DELETE FROM cache_meta WHERE folder = ?'),
};

// --- Session cache functions ---

// --- backend scoping (multi-LLM T-4.2) ---
//
// A folder key no longer belongs to ONE backend. A Codex session's folder is the SAME
// encodeProjectPath(cwd) key as the Claude session in that cwd (project grouping is central and
// cwd-keyed, §5.9) — so `~/.claude/projects/<folder>` and a Codex rollout can share a row bucket.
// Every folder-wide read/delete on the scan path must therefore be scoped to the backend being
// refreshed, or a Claude sweep would delete the Codex rows sitting in "its" folder (and vice versa).
//
// scope:
//   null / undefined  -> all rows (unchanged legacy behaviour: project removal wipes everything)
//   { except: [ids] } -> everything NOT owned by those backends (the Claude-store sweep: Claude plus
//                        every Axis-A profile, which shares Claude's store, minus the Axis-B stores)
//   { only:   [ids] } -> only those backends (a single backend's own sweep)
//
// A NULL backendId counts as 'claude' (the v10 DEFAULT, and what the scanner writes when it cannot
// tell — see cacheUpsert).
function backendScopeClause(scope, col = 'backendId') {
  if (!scope) return { sql: '', params: [] };
  const isOnly = Array.isArray(scope.only);
  const ids = isOnly ? scope.only : (Array.isArray(scope.except) ? scope.except : null);
  if (!ids) return { sql: '', params: [] };
  if (ids.length === 0) return isOnly ? { sql: ' AND 0', params: [] } : { sql: '', params: [] };

  const q = ids.map(() => '?').join(', ');
  // A NULL backendId IS 'claude' (the v10 DEFAULT, and what the scanner writes when it has nothing
  // to say). Handled as an explicit OR rather than COALESCE(backendId,'claude') so the comparison
  // stays on the bare column and idx_session_cache_backend remains usable.
  const inSide = isOnly ? `${col} IN (${q})` : `${col} NOT IN (${q})`;
  const claudeListed = ids.includes('claude');
  const nullSide = isOnly
    ? (claudeListed ? `${col} IS NULL` : null)   // only:[claude,…] must also match the NULL rows
    : (claudeListed ? null : `${col} IS NULL`);  // except:[axis-B…] must keep them
  return {
    sql: nullSide ? ` AND (${nullSide} OR ${inSide})` : ` AND ${inSide}`,
    params: ids.slice(),
  };
}

// The scope list is dynamic (built-in Axis-B backends + user profiles), so these statements cannot be
// prepared up front. Memoize by SQL text — the set of distinct shapes is tiny (one per scope size).
const _scopedStmts = new Map();
function prepScoped(sql) {
  let s = _scopedStmts.get(sql);
  if (!s) { s = db.prepare(sql); _scopedStmts.set(sql, s); }
  return s;
}

// A NULL backendId (legacy row, or a row the scanner could not attribute) reads as 'claude'.
function normalizeCacheRow(row) {
  if (row && row.backendId == null) row.backendId = 'claude';
  return row;
}
function normalizeCacheRows(rows) {
  for (const r of rows) if (r.backendId == null) r.backendId = 'claude';
  return rows;
}

function isCachePopulated() {
  return stmts.cacheCount.get().cnt > 0;
}

function getAllCached() {
  return normalizeCacheRows(stmts.cacheGetAll.all());
}

/** Every session with a project path, as `{ sessionId, projectPath, modified, lastEntryAt }` only (spec 47 E8). */
function getSessionScopeRows() {
  return stmts.cacheGetScope.all();
}

const upsertCachedSessionsBatch = db.transaction((sessions) => {
  for (const s of sessions) {
    stmts.cacheUpsert.run(
      s.sessionId, s.folder, s.projectPath, s.summary,
      s.firstPrompt, s.created, s.modified, s.messageCount || 0,
      s.userMessageCount || 0, s.inputTokens || 0, s.outputTokens || 0,
      s.cacheCreationTokens || 0, s.cacheReadTokens || 0,
      s.largestUserPromptWords || 0, s.startedAt || null, s.lastEntryAt || null,
      s.activeMinutes || 0,
      s.slug || null, s.aiTitle || null,
      s.parentSessionId || null, s.agentId || null,
      s.subagentType || null, s.description || null,
      // NULL = "unknown" (see cacheUpsert): keeps an already-recorded backendId instead of
      // downgrading it to 'claude' when the launch overlay has since been evicted.
      s.backendId || null, s.filePath || null,
      // v12 — db-store change marker + Hermes cost/lineage. All NULL for a file backend.
      s.changeMarker || null,
      s.estimatedCostUsd == null ? null : Number(s.estimatedCostUsd),
      s.actualCostUsd == null ? null : Number(s.actualCostUsd),
      s.costStatus || null,
      s.lineageParentId || null,
      s.lineageKind || null,
      // #552 — the tool a session was imported from, as a label. Null for every session nobody imported.
      s.importedFrom || null,
      // #620 — the last turn's context. `lastContextWindow` is the window a CLI reported WITH that turn
      // (Codex does); the column says "reported" because the other backends' windows are resolved later
      // and never stored.
      Number(s.lastInputTokens) || 0,
      s.lastModel || null,
      s.lastModelSpec || null,
      s.lastProvider || null,
      Number(s.lastContextWindow) > 0 ? Number(s.lastContextWindow) : null,
      // #568 — how the session was last driven, from the backend's own transcript. Null for nearly all.
      s.transport || null,
      // #698 — a compaction came after the last turn's usage record. 0 from a reader that cannot tell.
      s.compactedSinceLastTurn ? 1 : 0,
      // #963 — when that usage record was written.
      s.lastInputAt || null,
      // #969 — the file's size at that read; null for a store without files.
      Number.isFinite(s.fileSize) ? s.fileSize : null,
      // v14 (#152) — which parser wrote this row. The scan compares it to the parser that would read
      // it now, so a bumped parser re-reads its own sessions instead of leaving stale metrics behind.
      s.parserVersion == null ? null : Number(s.parserVersion)
    );
  }
});

// Replace all metric rows for a session in one transaction: delete-by-session
// then insert the fresh per-(date,model) rows. Called whenever a session is read
// in full (cold-start rebuild + NEW-file branch of the incremental refresh).
const replaceSessionMetricsBatch = db.transaction((sessionId, rows) => {
  stmts.metricsDeleteBySession.run(sessionId);
  for (const r of rows || []) {
    stmts.metricsInsert.run(
      sessionId, r.date,
      // -1 = "this backend cannot say when within the day". Kept out of the hour grid rather than
      // guessed at; it still counts in every per-day chart.
      Number.isInteger(r.hour) && r.hour >= 0 && r.hour <= 23 ? r.hour : -1,
      r.model || '',
      r.messageCount | 0, r.toolCallCount | 0,
      r.inputTokens | 0, r.outputTokens | 0,
      r.cacheReadTokens | 0, r.cacheCreationTokens | 0,
      // NULL, not 0: only Hermes reports money, and "no figure" must never render as "free".
      r.estimatedCostUsd == null ? null : Number(r.estimatedCostUsd),
      r.actualCostUsd == null ? null : Number(r.actualCostUsd)
    );
  }
});

function replaceSessionMetrics(sessionId, rows) {
  replaceSessionMetricsBatch(sessionId, rows);
}

function getCachedByParent(parentSessionId) {
  return normalizeCacheRows(stmts.cacheGetByParent.all(parentSessionId));
}

function upsertCachedSessions(sessions) {
  runWithBusyRetry(() => upsertCachedSessionsBatch(sessions));
}

// These sessions are read again by the next scan (#951): a row without a parser version matches no parser.
const forgetParserVersionBatch = db.transaction((ids) => { for (const id of ids) stmts.cacheForgetParser.run(id); });
function forgetParserVersion(sessionIds) {
  runWithBusyRetry(() => forgetParserVersionBatch(sessionIds));
}

// Record a Claude /clear child's soft lineage link at re-key time (#193). See cacheSetLineage.
function setSessionLineage(sessionId, folder, parentId, kind = 'clear') {
  if (!sessionId || !folder || !parentId) return;
  runWithBusyRetry(() => stmts.cacheSetLineage.run(sessionId, folder, parentId, kind));
}

// `scope` (optional, see backendScopeClause): restricts the rows to one backend's store. Omitted =
// every row in the folder, whatever produced it.
function getCachedByFolder(folder, scope) {
  if (!scope) return normalizeCacheRows(stmts.cacheGetByFolder.all(folder));
  const c = backendScopeClause(scope);
  const sql = 'SELECT sessionId, modified, parentSessionId, agentId, backendId, filePath, changeMarker, parserVersion, fileSize'
    + ' FROM session_cache WHERE folder = ?' + c.sql;
  return normalizeCacheRows(prepScoped(sql).all(folder, ...c.params));
}

// The lineage links a folder's rows carry (#272). The Changes group asks for them
// (`src/app/session-changes.js`). No scan does: since #951 none wipes a folder's rows, and cacheUpsert's COALESCE keeps the links.
// Scoped like deleteCachedFolder so a Claude sweep never reads a Codex row's lineage.
function getFolderLineage(folder, scope) {
  const c = backendScopeClause(scope);
  const sql = 'SELECT sessionId, lineageParentId, lineageKind FROM session_cache'
    + ' WHERE folder = ? AND lineageParentId IS NOT NULL' + c.sql;
  return prepScoped(sql).all(folder, ...c.params);
}

/**
 * Every plan reference the session cache knows, as `ref -> { projectPath, sessionId, backendId }` (#449).
 *
 * A plan document names no project and its filename carries nothing, but the session that produced it
 * recorded a reference to it, and that session knows its project. This is the whole of the attribution.
 *
 * A Map rather than a query per plan: the list resolves every row it is about to draw, so one pass over
 * an indexed column beats one statement per plan. The first row for a reference wins and the statement
 * orders newest first — a reference belongs to several sessions once a plan has been carried into a
 * resumed or forked one, and a fork into a worktree can even put it under a second project.
 *
 * It is DERIVED, not stored: a session whose transcript has been cleaned up takes its answer with it.
 * That is deliberate for now — how large that residue turns out to be is what decides whether the
 * mapping has to be kept in a table of its own.
 */
function getPlanRefAttributions() {
  const out = new Map();
  for (const row of stmts.cachePlanRefs.all()) {
    if (!row || !row.slug || out.has(row.slug)) continue;
    out.set(row.slug, { projectPath: row.projectPath, sessionId: row.sessionId, backendId: row.backendId || null });
  }
  return out;
}

/**
 * Every cached session of a project, whatever backend wrote it — with the path to its transcript (#171).
 *
 * A remap has to move a project's sessions, and they do not all live in Claude's store: a project's
 * Codex rollouts sit in a date-bucketed tree, Pi's under a cwd-encoded folder. `filePath` is on the row
 * (v11) precisely because there is nothing to reconstruct it from.
 */
function getCachedByProjectPath(projectPath) {
  if (!projectPath) return [];
  const rows = stmts.cacheGetByProjectPath.all(projectPath);

  // ...and every OTHER spelling of the same directory (#245). A row records the cwd its CLI wrote —
  // `C:\\x\\y` from one, `C:/x/y` from another, a different drive-letter case from a third — so an exact
  // match is only ever part of a project. Every caller here is asking "this project's sessions" for
  // something destructive or structural (remove, delete, remap, does-it-still-exist), and each of those
  // silently did half the job: sessions survived a Remove, a remap left a phantom behind, and a project
  // whose only sessions were spelled the other way looked empty and was pruned.
  //
  // The sidebar merges the spellings now, which is exactly why this had to follow: a half-done delete
  // that LOOKS complete is worse than one that visibly is not.
  const key = normPath(projectPath);
  for (const row of stmts.cacheDistinctProjectPaths.all()) {
    if (row.projectPath === projectPath) continue;          // already have it, exactly
    if (normPath(row.projectPath) !== key) continue;         // a different directory
    rows.push(...stmts.cacheGetByProjectPath.all(row.projectPath));
  }
  return rows;
}

/**
 * projectPath -> the backends that actually have sessions in it (#171). `backendId` is the authoritative
 * provenance, and NULL means Claude (rows written before the column existed).
 */
function getBackendsByProjectPath() {
  const map = new Map();
  const rows = stmts.cacheBackendsByProjectPath.all();
  for (const r of rows) {
    if (!map.has(r.projectPath)) map.set(r.projectPath, []);
    map.get(r.projectPath).push(r.backendId);
  }
  return map;
}

function getCachedFolder(sessionId) {
  const row = stmts.cacheGetFolder.get(sessionId);
  return row ? row.folder : null;
}

function getCachedSession(sessionId) {
  return normalizeCacheRow(stmts.cacheGetSession.get(sessionId) || null);
}

// THE SESSION TIMELINE IS NOT DELETED HERE, and that is the whole lesson of #396's first attempt.
//
// This looks like "the session is gone", and it is not: this pair is the INDEX's, called from
// `src/index/index-writes.js` and `backends/claude/store-indexer.js` whenever a transcript is re-read or
// a folder rebuilt. Deleting the history alongside the cache row therefore threw it away on an ordinary
// scan — measured in a running instance, a turn's busy/idle/response-ready vanished within a minute of
// being written, leaving only the events that happened to land after the last scan.
//
// A history outlives its cache row on purpose. What may drop it is a user deleting the thing it belongs
// to, and that path is `project-refs.js` — not this one.
function deleteCachedSession(sessionId) {
  runWithBusyRetry(() => {
    stmts.metricsDeleteBySession.run(sessionId);
    // What the scan derived about the session's edits goes with it (#870). The user's own rows for it (timeline
    // entries, picked view) do NOT: this is also the source-gone delete, and only a deliberate one drops those.
    changesStore.deleteDerivedForSession(sessionId);
    stmts.cacheDeleteSession.run(sessionId);
  });
}

// `scope` (optional): only delete the rows of that backend store. Without it this stays the old
// wipe-the-whole-folder call (project removal / cold-start rebuild of a single-backend folder).
function deleteCachedFolder(folder, scope) {
  const c = backendScopeClause(scope);
  const metricsSql = 'DELETE FROM session_metrics WHERE sessionId IN'
    + ' (SELECT sessionId FROM session_cache WHERE folder = ?' + c.sql + ')';
  const cacheSql = 'DELETE FROM session_cache WHERE folder = ?' + c.sql;
  // The derived change rows (#870), by the same backend-scoped sub-select as the metrics: a wiped session whose
  // reparse reports nothing would otherwise keep stale rows. User state (entries, view) is deliberately not here.
  const changeSqls = ['session_change_file', 'session_change_event', 'session_change_meta'].map((t) =>
    `DELETE FROM ${t} WHERE sessionId IN (SELECT sessionId FROM session_cache WHERE folder = ?${c.sql})`);
  runWithBusyRetry(() => {
    // Delete metrics first — the metrics statement sub-selects on session_cache, so it must run
    // before the session_cache rows for this folder are gone. The session TIMELINE is deliberately not
    // here — see the note above deleteCachedSession: this runs on a rebuild, not on a deletion.
    for (const sql of changeSqls) prepScoped(sql).run(folder, ...c.params);
    if (!scope) {
      stmts.metricsDeleteByFolder.run(folder);
      stmts.cacheDeleteFolder.run(folder);
    } else {
      prepScoped(metricsSql).run(folder, ...c.params);
      prepScoped(cacheSql).run(folder, ...c.params);
    }
    // cache_meta is Claude's per-folder index state (only the Claude scan writes it), so it is
    // dropped with the folder in both modes.
    stmts.metaDelete.run(folder);
  });
}

function getFolderMeta(folder) {
  // A late cache refresh can fire during shutdown after the DB is closed —
  // return null instead of throwing "connection is not open" (#90).
  if (!db.open) return null;
  return stmts.metaGet.get(folder) || null;
}

function getAllFolderMeta() {
  const rows = stmts.metaGetAll.all();
  const map = new Map();
  for (const row of rows) map.set(row.folder, row);
  return map;
}

// The size belongs to the time and is written with it: a caller that has none leaves null, never the size of an older stamp.
function setFolderMeta(folder, projectPath, indexMtimeMs, indexSize = null) {
  runWithBusyRetry(() => stmts.metaUpsert.run(folder, projectPath, indexMtimeMs, indexSize));
}

module.exports = {
  isCachePopulated, forgetParserVersion, getAllCached, getSessionScopeRows, getCachedByFolder, getFolderLineage, getCachedByParent,
  getCachedByProjectPath, getPlanRefAttributions,
  getBackendsByProjectPath, getCachedFolder, getCachedSession, upsertCachedSessions,
  deleteCachedSession, deleteCachedFolder, setSessionLineage,
  replaceSessionMetrics,
  getFolderMeta, getAllFolderMeta, setFolderMeta,
  // --- for other src/db modules, not for callers outside it ---
  // search-store's scoped folder delete needs the same scoping as the cache's, and it must share
  // `_scopedStmts` with the code above rather than build its own: in old db.js both sat in one scope and
  // used ONE memo map. Exporting the function keeps that; copying it would quietly double the prepares.
  backendScopeClause, prepScoped,
};
