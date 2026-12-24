'use strict';

// search-worker-client.js
//
// Encapsulates the worker-client protocol for the search query worker:
// correlation-ID round-trip, pending-promise map, drain-on-exit, and the
// restart backoff / circuit-breaker.
//
// Extracted from main.js so the protocol can be unit-tested without
// requiring Electron or better-sqlite3.  main.js passes real dependencies;
// tests inject mocks.
//
// Factory: createSearchWorkerClient(deps) → { startWorker, searchViaWorker, searchSessionsIn, drainPending, shutdown }
//
// deps:
//   workerFactory(dbPath)   → Worker-like object with .on() and .postMessage()
//   searchByType(type, q, limit, titleOnly) → Array  (synchronous fallback; throws on a failure)
//   onFailure(code)         → optional; a query failed with this SQLite code (#959: a corrupt index is rebuilt)
//   searchSessionsIn(idsJson, q, limit) → Array      (synchronous fallback of the scoped search; throws on a failure)
//   log                     → { warn, error } (electron-log or console)
//   dbPath                  → string passed through to workerFactory
//   maxRestarts             → optional; default 5
//   restartWindowMs         → optional; default 10 000

// How many hits a search of one type answers. Every filter of the sidebar works on these, subagents included, so a common word
// needs room (#951); a plan is found by its first words.
const LIMITS = { session: 200 };
const DEFAULT_LIMIT = 50;

function createSearchWorkerClient(deps) {
  const {
    workerFactory,
    searchByType,
    searchSessionsIn: searchSessionsInSync,
    log,
    onFailure = () => {},
    dbPath,
    maxRestarts = 5,
    restartWindowMs = 10000,
    queryTimeoutMs = 5000,
  } = deps;

  let worker = null;
  let workerReady = false;
  const pending = new Map(); // correlationId → { resolve, timer }; a lost or failed query answers null
  let counter = 0;

  // Circuit-breaker state
  let failureCount = 0;
  let failureWindowTimer = null;
  let restartTimer = null;   // pending backoff respawn (cleared on shutdown)
  let shuttingDown = false;  // set by shutdown() to suppress restart/respawn

  /**
   * Resolve all in-flight search promises with null, the answer of a search that failed, and clear the map.
   * Called from both `error` and `exit` handlers so neither path orphans
   * a pending IPC call.  A native crash (SIGSEGV) fires only `exit`, so
   * without this the renderer's window.api.search() would hang forever.
   */
  function drainPending() {
    for (const [id, p] of pending) {
      if (p.timer) clearTimeout(p.timer);
      p.resolve(null);
      pending.delete(id);
    }
  }

  function startWorker() {
    worker = workerFactory(dbPath);

    worker.on('online', () => {
      workerReady = true;
      // A clean startup resets the failure-count window.
      clearTimeout(failureWindowTimer);
      // unref() so this housekeeping timer does not prevent process exit in
      // tests (or in a future scenario where the app quits with no open window).
      failureWindowTimer = setTimeout(() => {
        failureCount = 0;
      }, restartWindowMs);
      if (failureWindowTimer.unref) failureWindowTimer.unref();
    });

    worker.on('message', (msg) => {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        // null, never an empty list: "nothing found" would be a false answer (#959).
        log.warn(`[search-worker] query failed: ${msg.error}`);
        p.resolve(null);
        onFailure(msg.code);
      } else {
        p.resolve(msg.results);
      }
    });

    worker.on('error', (err) => {
      log.error('[search-worker] error:', err.message);
      // Drain so the renderer is never left hanging.
      drainPending();
      workerReady = false;
      // `exit` will fire next for a JS exception — restart logic lives there.
    });

    worker.on('exit', (code) => {
      workerReady = false;
      worker = null;
      // Drain in case `error` did NOT fire first (native crash / terminate()
      // path: only `exit` fires, so without this drain the renderer awaits
      // indefinitely on unresolved Promises).
      drainPending();

      // Deliberate terminate() at shutdown — do not respawn after closeDb().
      if (shuttingDown) return;

      if (code !== 0) {
        failureCount++;
        clearTimeout(failureWindowTimer);

        if (failureCount >= maxRestarts) {
          // Circuit-breaker open: stop restarting and fall back permanently
          // to synchronous searchByType on the main thread.
          log.error(
            `[search-worker] ${failureCount} consecutive failures — ` +
            'circuit-breaker open; falling back to synchronous search'
          );
          return;
        }

        // Exponential backoff: 250 ms × 2^(failureCount-1), capped at 8 s.
        const delay = Math.min(250 * Math.pow(2, failureCount - 1), 8000);
        log.warn(
          `[search-worker] exited with code ${code} ` +
          `(failure ${failureCount}/${maxRestarts}); ` +
          `restarting in ${delay} ms`
        );
        restartTimer = setTimeout(() => startWorker(), delay);
        if (restartTimer.unref) restartTimer.unref();
      }
    });
  }

  // A search on this thread, for when there is no worker to ask: the hits, or null when it failed.
  function onThisThread(search) {
    if (shuttingDown) return null;   // the database may be closed already
    try { return search(); } catch (err) {
      log.warn(`[search-worker] search on the main thread failed: ${err && err.message}`);
      onFailure(err && err.code);
      return null;
    }
  }

  /**
   * Send a search query to the worker and return a Promise<results[]>, or null when the search failed.
   * Falls back to the synchronous searchByType on the main thread if the
   * worker is not yet ready (first-launch race or circuit-breaker open).
   */
  function searchViaWorker(type, query, titleOnly) {
    const limit = LIMITS[type] || DEFAULT_LIMIT;
    if (!workerReady || !worker) {
      return Promise.resolve(onThisThread(() => searchByType(type, query, limit, !!titleOnly)));
    }
    return new Promise((resolve) => {
      const id = String(++counter);
      // Per-query timeout: if the worker hangs, fall back to synchronous search
      // on the main thread rather than leaving this promise (and every query
      // queued behind it) open forever (issue #76).
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        log.warn(`[search-worker] query timed out after ${queryTimeoutMs} ms — synchronous fallback`);
        resolve(onThisThread(() => searchByType(type, query, limit, !!titleOnly)));
      }, queryTimeoutMs);
      if (timer.unref) timer.unref();
      pending.set(id, { resolve, timer });
      worker.postMessage({ id, type, query, limit, titleOnly: !!titleOnly });
    });
  }

  /**
   * The search bounded to a set of session ids (#923). Answers the hits, or null when the search itself failed:
   * its caller tells an agent "nothing found", and a lost query must not read like that.
   */
  function searchSessionsIn(ids, query, limit) {
    if (!workerReady || !worker) return Promise.resolve(onThisThread(() => searchSessionsInSync(JSON.stringify(ids), query, limit)));
    return new Promise((resolve) => {
      const id = String(++counter);
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        log.warn(`[search-worker] scoped query timed out after ${queryTimeoutMs} ms`);
        resolve(null);   // no fallback: a query too slow for the worker would block the main process
      }, queryTimeoutMs);
      if (timer.unref) timer.unref();
      pending.set(id, { resolve, timer });
      worker.postMessage({ id, scope: JSON.stringify(ids), query, limit });
    });
  }

  /**
   * Terminate the worker cleanly (called from will-quit before closeDb()).
   * Suppresses the restart logic so the exit handler does not try to respawn
   * after the DB connection has already been closed.
   */
  function shutdown() {
    shuttingDown = true;
    clearTimeout(restartTimer);       // cancel any scheduled backoff respawn
    clearTimeout(failureWindowTimer);
    drainPending();                   // resolve in-flight so quit doesn't hang
    if (worker) {
      worker.removeAllListeners('exit'); // suppress backoff / restart from terminate()
      worker.terminate();
      worker = null;
    }
    workerReady = false;
  }

  return { startWorker, searchViaWorker, searchSessionsIn, drainPending, shutdown };
}

module.exports = { createSearchWorkerClient };
