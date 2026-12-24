// WHEN the search index is checked and repaired (#959). The SQL is `src/db/search-index-repair.js`.
//
//   - Once per launch, from the upkeep timer (`db-upkeep.js`), well after boot and before the merge: the check costs a few
//     milliseconds and a healthy index is left alone.
//   - Early, when the last launch was quit during a rebuild: `resume()` looks once at start and goes on with the filling.
//   - When a query failed because the index is corrupt: rebuilt at once, at most once per launch, so a fault that survives
//     a rebuild cannot loop.
//   - Soon after a write that was too large to do its index work itself (`noteWaiting`, #951): that is no damage, and it does not merge.
//
// A rebuild runs on the main process in slices with a pause between them, because only main writes the database: a worker
// holding the write lock for the ten seconds it takes would block main's own writes instead. Every write to the search
// tables stays correct while it runs (`search-store.js` asks whether a row is indexed before it takes it out), and a quit in
// the middle leaves rows without an index entry, which the next launch picks up. As long as rows are missing, whether a pass
// is running or gave up, a search can miss them, and `isIndexing()` is how its answer says so, for one set when it is given one.
//
// There are two index sets, one repair each (#951): the plans' and the sessions' by turn. A pass takes them one after the other, and
// damage in one leaves the other alone. The second also has texts of deleted sessions to take out and a merge that runs in
// steps, both after the rows are in; neither makes an answer partial.
//
// Electron-free, db-free, no IPC.
'use strict';

// About 11 ms of index work, measured. FTS5 merges on its own now and then, and a smaller slice does not shorten that.
const SLICE_CHARS = 30000;
const PAUSE_MS = 15;
const MERGE_PAGES = 200;    // about 20 ms a step, measured
const BUSY_PAUSE_MS = 500;    // another connection is writing: wait longer, and not for ever
const BUSY_TRIES = 20;
const RESUME_DELAY_MS = 10000;   // after the first render
const GATHER_MS = 500;        // large writes come one after the other, and one pass takes what all of them left

const CLEAN_TRIES = 3;        // each of these waits out the database's own busy timeout on this thread first

const isBusy = (err) => /^SQLITE_(BUSY|LOCKED)/.test((err && err.code) || '');   // SQLITE_BUSY_SNAPSHOT too

/**
 * @param {object} ctx
 * @param {object | object[]} ctx.repair  one per index set: { inspect, clean, indexNext, removeNext?, mergeNext? }
 * @param {() => boolean} [ctx.getAppQuitting]  asked before every slice: the database closes at `will-quit` (#76)
 * @param {object} ctx.log
 * @param {(ms: number) => Promise<void>} [ctx.pause]
 */
function createSearchRepair(ctx) {
  const pause = ctx.pause || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const quitting = () => !!(ctx.getAppQuitting && ctx.getAppQuitting());
  const sets = [].concat(ctx.repair);
  const missing = new Set();   // the sets with rows of text that are not in the index
  let rebuiltAfterFailure = false;
  let passAsked = false;
  let tail = Promise.resolve();

  async function pass(rebuild, merging) {
    for (const set of sets) {
      if (quitting()) return;
      try {
        if (await fill(set, rebuild) && merging && set.mergeNext) await merge(set);
      } catch (err) {
        ctx.log.warn(`[search-repair] failed: ${(err && (err.code || err.message)) || err}`);
      } finally { lookAgain(); }
    }
  }

  // Slices until there is nothing left: how many rows, or -1 when the app quits first.
  async function inSlices(slice) {
    for (let rows = 0; ;) {
      await pause(PAUSE_MS);
      if (quitting()) return -1;
      const done = await whenFree(slice);
      if (done === null) return -1;   // the quit came while waiting
      if (!done) return rows;
      rows += done;
    }
  }

  // Bring one set into step. False when the app quits first.
  async function fill(set, rebuild) {
    const started = Date.now();
    const found = set.inspect();
    const total = Object.values(found).reduce((a, b) => a + b, 0);
    if (!total && !rebuild) return true;
    const whole = rebuild || found.indexWithoutText > 0;
    if (whole || found.notIndexed > 0) missing.add(set);
    await whenFree(() => set.clean(whole), CLEAN_TRIES);
    const rows = await inSlices(() => set.indexNext(SLICE_CHARS));
    if (rows >= 0) lookAgain();   // what is left to take out does not make an answer partial
    const removed = rows >= 0 && set.removeNext ? await inSlices(() => set.removeNext(SLICE_CHARS)) : 0;
    if (rows < 0 || removed < 0) { ctx.log.info('[search-repair] stopped by the quit; the next launch goes on'); return false; }
    ctx.log.info(`[search-repair] ${whole ? 'rebuilt' : 'repaired'} in ${Date.now() - started} ms: ${rows} rows indexed, `
      + (removed ? `${removed} taken out, ` : '') + `found ${Object.entries(found).map(([k, n]) => `${k}=${n}`).join(' ')}`);
    return true;
  }

  // What `optimize` does, in steps (#951). Cut short, it leaves an index that is only less merged.
  async function merge(set) {
    let first = true;
    await inSlices(() => {
      const more = set.mergeNext(first, MERGE_PAGES);
      first = false;
      return more ? 1 : 0;
    });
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
    for (const set of sets) {
      try { if (set.inspect().notIndexed > 0) missing.add(set); else missing.delete(set); } catch { /* as it was */ }
    }
  }

  /** At start: a rebuild the last quit cut short goes on soon, and until then the search says it is partial. */
  function resume() {
    lookAgain();
    if (missing.size) pause(RESUME_DELAY_MS).then(() => run({ merge: false }));   // the launch's own pass merges
  }

  // One pass at a time: a failed query can ask for one while the launch's own is running.
  // `merge: false` is for a pass that only has to index what a write left waiting: a merge rewrites most of the index.
  function run({ rebuild = false, merge: merging = true } = {}) {
    tail = tail.then(() => pass(rebuild, merging));
    return tail;
  }

  /**
   * A write left rows of the turn index to this filler: `toIndex` of text that no search finds yet, `toRemove` of leftovers. Many calls
   * make one pass.
   */
  function noteWaiting({ toIndex = 0 } = {}, set = sets.at(-1)) {
    if (toIndex) missing.add(set);
    if (passAsked) return;
    passAsked = true;
    pause(GATHER_MS).then(() => {
      passAsked = false;   // what is written from here on asks for a pass of its own
      return run({ merge: false });
    });
  }

  /** A query failed with this SQLite code. Only a corrupt virtual table is the index's; a corrupt file is not repaired here. */
  function noteFailure(code) {
    if (code !== 'SQLITE_CORRUPT_VTAB' || rebuiltAfterFailure || quitting()) return;
    rebuiltAfterFailure = true;
    ctx.log.warn('[search-repair] a search failed on a corrupt index; rebuilding it');
    run({ rebuild: true });
  }

  return { run, resume, noteWaiting, noteFailure, isIndexing: (set) => (set ? missing.has(set) : missing.size > 0) };
}

module.exports = { createSearchRepair };
