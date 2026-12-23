// WHEN the search index is checked and repaired (#959). The SQL is `src/db/search-index-repair.js`.
//
//   - Once per launch, from the upkeep timer (`db-upkeep.js`), well after boot and before the merge: the check costs a few
//     milliseconds and a healthy index is left alone.
//   - Early, when the last launch was quit during a rebuild: `resume()` looks once at start and goes on with the filling.
//   - When a query failed because the index is corrupt: rebuilt at once, at most once per launch, so a fault that survives
//     a rebuild cannot loop.
//
// A rebuild runs on the main process in slices with a pause between them, because only main writes the database: a worker
// holding the write lock for the ten seconds it takes would block main's own writes instead. Every write to the search
// tables stays correct while it runs (`search-store.js` asks whether a row is indexed before it takes it out), and a quit in
// the middle leaves rows without an index entry, which the next launch picks up. As long as rows are missing, whether a pass
// is running or gave up, a search can miss them, and `isIndexing()` is how its answer says so.
//
// Electron-free, db-free, no IPC.
'use strict';

const SLICE_CHARS = 60000;   // about 30 ms of index work, measured
const PAUSE_MS = 15;
const BUSY_PAUSE_MS = 500;    // another connection is writing: wait longer, and not for ever
const BUSY_TRIES = 20;
const RESUME_DELAY_MS = 10000;   // after the first render

const CLEAN_TRIES = 3;        // each of these waits out the database's own busy timeout on this thread first

const isBusy = (err) => /^SQLITE_(BUSY|LOCKED)/.test((err && err.code) || '');   // SQLITE_BUSY_SNAPSHOT too

/**
 * @param {object} ctx
 * @param {{ inspect, clean, indexNext }} ctx.repair
 * @param {() => boolean} [ctx.getAppQuitting]  asked before every slice: the database closes at `will-quit` (#76)
 * @param {object} ctx.log
 * @param {(ms: number) => Promise<void>} [ctx.pause]
 */
function createSearchRepair(ctx) {
  const pause = ctx.pause || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const quitting = () => !!(ctx.getAppQuitting && ctx.getAppQuitting());
  let missing = false;   // rows with text are not in the index
  let rebuiltAfterFailure = false;
  let tail = Promise.resolve();

  async function pass(rebuild) {
    if (quitting()) return;
    const started = Date.now();
    try {
      const found = ctx.repair.inspect();
      const total = Object.values(found).reduce((a, b) => a + b, 0);
      if (!total && !rebuild) return;
      const whole = rebuild || found.indexWithoutText > 0;
      missing = whole || found.notIndexed > 0;
      await whenFree(() => ctx.repair.clean(whole), CLEAN_TRIES);
      let rows = 0;
      for (;;) {
        await pause(PAUSE_MS);
        if (quitting()) { ctx.log.info(`[search-repair] stopped by the quit after ${rows} rows; the next launch goes on`); return; }
        const done = await whenFree(() => ctx.repair.indexNext(SLICE_CHARS));
        if (done === null) continue;   // the quit came while waiting: said above
        if (!done) break;
        rows += done;
      }
      ctx.log.info(`[search-repair] ${whole ? 'rebuilt' : 'repaired'} in ${Date.now() - started} ms: ${rows} rows indexed, `
        + `found ${Object.entries(found).map(([k, n]) => `${k}=${n}`).join(' ')}`);
    } catch (err) {
      ctx.log.warn(`[search-repair] failed: ${(err && (err.code || err.message)) || err}`);
    } finally { lookAgain(); }
  }

  // One write, tried again while another connection holds the database. Null when the app quits meanwhile.
  async function whenFree(write, tries = BUSY_TRIES) {
    for (let attempt = 1; ; attempt += 1) {
      if (quitting()) return null;
      try { return write(); } catch (err) {
        if (!isBusy(err) || attempt >= tries) throw err;
        await pause(BUSY_PAUSE_MS);
      }
    }
  }

  // Whether rows are still missing. An index that cannot be asked keeps the last answer.
  function lookAgain() {
    if (quitting()) return;
    try { missing = ctx.repair.inspect().notIndexed > 0; } catch { /* as it was */ }
  }

  /** At start: a rebuild the last quit cut short goes on soon, and until then the search says it is partial. */
  function resume() {
    lookAgain();
    if (missing) pause(RESUME_DELAY_MS).then(() => run());
  }

  // One pass at a time: a failed query can ask for one while the launch's own is running.
  function run({ rebuild = false } = {}) {
    tail = tail.then(() => pass(rebuild));
    return tail;
  }

  /** A query failed with this SQLite code. Only a corrupt virtual table is the index's; a corrupt file is not repaired here. */
  function noteFailure(code) {
    if (code !== 'SQLITE_CORRUPT_VTAB' || rebuiltAfterFailure || quitting()) return;
    rebuiltAfterFailure = true;
    ctx.log.warn('[search-repair] a search failed on a corrupt index; rebuilding it');
    run({ rebuild: true });
  }

  return { run, resume, noteFailure, isIndexing: () => missing };
}

module.exports = { createSearchRepair };
