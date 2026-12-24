// Whether the sessions' index by turn (#951) is filled, and the check of it at each launch.
//
// PENDING until everything the stores hold is in the index: the cold scan is applied, a full reconcile POSTED AFTER IT is applied,
// and no row waits for the filler. Only then `searchTurnsFilled` is written, so a quit at any point leaves the state pending and the
// next launch goes on: a session not read yet still carries its old parser version, a row not indexed yet is found by the filler.
// While pending the sidebar search says that it is partial and the tools for agents refuse; the session list does not wait.
//
// THE CHECK, once per launch, in two halves:
//   - before the cold scan: a cached session without its turns loses its parser version, so this launch's scan reads it again;
//   - after the first full reconcile: turns of a session that is not cached any more go. Not earlier, because only then the cache is
//     known to be complete. An older version may have deleted that session.
//
// A STORE THAT CANNOT BE READ DOES NOT HOLD THE STATE. One that cannot be listed counts as looked at, Claude's included: it is logged,
// its rows stay, and later scans read them. A single session whose read failed is asked `UNREAD_READS` times per launch and then
// left until it changes or the next launch.
//
// A FOLDER THE SCAN READ AND COULD NOT WRITE does hold it, until a reconcile has applied that folder. So does a session whose report did
// not fit and that is being read again in full (`index-writes.js`): its text is not complete, and that read is asked for a few times at most.
//
// THE OLD INDEX LOSES ITS SESSIONS HERE, at the start of an upgrade: only once the state is written as not filled, so that no launch can
// take the empty index for a full one. If that write fails the old rows stay, unused, and the next launch tries again.
//
// A SESSION WHOSE TRANSCRIPT IS GONE cannot be read again, so nothing asks for it. While it has no entry it gets one from what is known: the
// title and text the old index held, or the title alone. That is done before the old rows go; if it fails, they stay. The file may only be
// away for a while (a drive that is not connected). When it is back the check has it read, and the full report replaces the entry.
//
// Electron-free, db-free, no IPC.
'use strict';

const fs = require('fs');
const path = require('path');

// THE SWITCH (#951). True since the sessions are written to and searched in the turn tables. False makes the state always "filled" and
// nothing here runs.
const TURNS_IN_USE = true;

const KEY = 'searchTurnsFilled';
const UNREAD_READS = 3;
const CARRY_CHARS = 100000;   // per transaction

/**
 * "Is this file gone?", asked for many files: one listing per folder. Only a folder or a file that is said not to exist counts as gone,
 * one that cannot be asked does not.
 */
function goneFiles() {
  const listed = new Map();   // folder -> its names; false: it does not exist; null: it cannot be said
  const namesIn = (dir) => {
    if (!listed.has(dir)) {
      let names;
      try { names = new Set(fs.readdirSync(dir)); } catch (err) { names = err.code === 'ENOENT' || err.code === 'ENOTDIR' ? false : null; }
      listed.set(dir, names);
    }
    return listed.get(dir);
  };
  return (file) => {
    const names = namesIn(path.dirname(file));
    if (!names) return names === false;
    if (names.has(path.basename(file))) return false;
    try { fs.statSync(file); return false; } catch (err) { return err.code === 'ENOENT'; }   // a name in another spelling
  };
}

/**
 * @param {object} ctx
 * @param {(key: string) => any} ctx.getSetting
 * @param {(key: string, value: any) => void} ctx.setSetting
 * @param {() => boolean} ctx.hasOldSessionRows  sessions in the old index: an upgrade, or an older version ran in between
 * @param {() => void} ctx.retireOldRows  takes them out
 * @param {() => object[]} ctx.sessionsToCheck  cached sessions without usable turns, as cache rows
 * @param {() => object[]} ctx.sessionsWithoutEntry  those the index has never heard of, as cache rows
 * @param {(id: string) => { title: string, body: string } | null} ctx.oldEntry  what the old index holds of a session
 * @param {(row: object) => string} ctx.titleOf  the title a session is indexed under
 * @param {(entries: object[]) => void} ctx.carryOver  writes `{ sessionId, folder, title, body }`, all or none
 * @param {(backendId: string) => object | null} ctx.getBackend
 * @param {(projectPath: string) => boolean} ctx.isRemovedProject
 * @param {(ids: string[]) => void} ctx.markForReread
 * @param {(folder: string, projectPath: string) => void} ctx.rereadFolder
 * @param {(id: string) => void} ctx.markTurnsStale
 * @param {() => { toRemove: number }} ctx.deleteUncached
 * @param {() => Promise<void>} ctx.indexWaiting  one pass of the filler
 * @param {() => number} ctx.rowsWaiting  rows of the turn index the filler still has to index; throws when it cannot say
 * @param {() => number} ctx.sessionsMissing  sessions still to be read again because their report did not fit
 * @param {() => boolean} ctx.getAppQuitting
 * @param {object} ctx.log
 * @param {boolean} [ctx.inUse]  the switch, for the tests
 */
function createSearchFill(ctx) {
  const inUse = ctx.inUse === undefined ? TURNS_IN_USE : ctx.inUse;
  const quitting = () => !!ctx.getAppQuitting();
  const warn = (what, err) => ctx.log.warn(`[search-fill] ${what} failed: ${(err && (err.code || err.message)) || err}`);
  let pending = inUse;
  let started = false;
  let unwritten = null;   // folder -> { projectPath, marked }: what the last finished scan could not write; null before one has finished
  let uncachedGone = false;
  let settling = false;
  const failedReads = new Map();

  /** At launch, before the cold scan is started. */
  function start() {
    if (!inUse || started) return;
    started = true;
    const isGone = goneTranscripts();
    let carried = false;
    try { carryGone(isGone); carried = true; } catch (err) { warn('keeping the sessions without a transcript', err); }
    try {
      const old = ctx.hasOldSessionRows();
      const filled = ctx.getSetting(KEY) === true;
      // Written first: whoever empties the old rows after this may be cut short, and the state must not read as filled then.
      if (old && filled) ctx.setSetting(KEY, false);
      pending = old || !filled;
      // Read back, not assumed.
      if (old && carried && ctx.getSetting(KEY) !== true) retire();
    } catch (err) { warn('reading the state', err); }
    try { markMissing(isGone); } catch (err) { warn('the check', err); }
  }

  function retire() {
    const from = Date.now();
    try { ctx.retireOldRows(); } catch (err) { warn('emptying the old index', err); return; }
    ctx.log.info(`[search-fill] the sessions of the old index were taken out in ${Date.now() - from} ms; they are indexed again by turn`);
  }

  const removed = new Map();
  const isRemoved = (p) => {
    if (!removed.has(p)) removed.set(p, ctx.isRemovedProject(p));
    return removed.get(p);
  };

  /** Asks about a row's transcript. A backend that names no file for it says nothing about whether it exists. */
  function goneTranscripts() {
    const gone = goneFiles();
    return (row) => {
      const b = ctx.getBackend(row.backendId);
      const file = b && typeof b.transcriptPathFor === 'function' ? b.transcriptPathFor(row) : null;
      return !!file && gone(file);
    };
  }

  function carryGone(isGone) {
    const rows = ctx.sessionsWithoutEntry().filter((row) => isGone(row) && !isRemoved(row.projectPath));
    let batch = [];
    let chars = 0;
    const write = () => { if (batch.length) ctx.carryOver(batch); batch = []; chars = 0; };
    for (const row of rows) {
      const old = ctx.oldEntry(row.sessionId) || {};
      // Tool output is not indexed any more; what of the old text is free of it only the backend can say.
      const b = ctx.getBackend(row.backendId);
      const body = old.body && typeof b.keepOldSearchText === 'function' ? b.keepOldSearchText(old.body) : '';
      batch.push({ sessionId: row.sessionId, folder: row.folder, title: old.title || ctx.titleOf(row), body });
      chars += body.length;
      if (chars >= CARRY_CHARS) write();
    }
    write();
    if (rows.length) ctx.log.info(`[search-fill] ${rows.length} sessions have no transcript any more; they are found by their title and what the old index held`);
  }

  function markMissing(isGone) {
    const ids = ctx.sessionsToCheck().filter((row) => {
      const b = ctx.getBackend(row.backendId);
      // Unknown is a deleted template: its sessions are read with their store.
      return (!b || b.reportsTurns === true) && !isRemoved(row.projectPath) && !isGone(row);
    }).map((row) => row.sessionId);
    if (!ids.length) return;
    ctx.markForReread(ids);
    ctx.log.info(`[search-fill] ${ids.length} sessions are not in the index and will be read again`);
  }

  /** The cold scan ran to its end. `failed` are the folders whose write threw. A cancelled scan never gets here. */
  function noteScanApplied(failed) {
    if (!inUse) return;
    unwritten = new Map(failed.map(({ folder, projectPath }) => [folder, { projectPath, marked: false }]));
    markUnwritten();
  }

  // The database that refused the write can refuse this as well. Then the next full reconcile tries again, before it looks.
  function markUnwritten() {
    for (const [folder, f] of unwritten) {
      if (f.marked) continue;
      try { ctx.rereadFolder(folder, f.projectPath); f.marked = true; } catch (err) { warn('having a folder read again', err); }
    }
  }

  /** A full reconcile is being posted. What to call with the folders it wrote once it is applied, or null when it completes nothing. */
  function fullReconcilePosted() {
    if (!unwritten || !(pending || !uncachedGone)) return null;
    markUnwritten();
    const scan = unwritten;
    const marked = new Set([...scan.keys()].filter((folder) => scan.get(folder).marked));
    return async (folders) => {
      if (scan !== unwritten) return;   // another scan has finished since: this one was built before it
      for (const folder of folders) if (marked.has(folder)) unwritten.delete(folder);
      if (!unwritten.size) await settle();
    };
  }

  async function settle() {
    if (settling || quitting()) return;
    settling = true;
    try {
      let leftovers = 0;
      if (!uncachedGone) {
        uncachedGone = true;
        leftovers = ctx.deleteUncached().toRemove;
      }
      if (pending || leftovers) await ctx.indexWaiting();
      if (!pending || quitting()) return;
      const waiting = ctx.rowsWaiting();
      if (waiting) { ctx.log.info(`[search-fill] still pending: ${waiting} rows are not in the index`); return; }
      const missing = ctx.sessionsMissing();
      if (missing) { ctx.log.info(`[search-fill] still pending: ${missing} sessions have to be read again`); return; }
      ctx.setSetting(KEY, true);
      pending = false;
      ctx.log.info('[search-fill] the index is filled');
    } catch (err) { warn('completing', err); } finally { settling = false; }
  }

  /** The read of this session failed (its report is `unread`). Call it after the cache row is written. */
  function noteUnread(sessionId) {
    if (!inUse) return;
    const reads = (failedReads.get(sessionId) || 0) + 1;
    failedReads.set(sessionId, reads);
    try {
      if (reads < UNREAD_READS) ctx.markForReread([sessionId]);
      else {
        // What is indexed of it stays searchable; the mark is what the next launch's check goes by. On every failure from here on:
        // a session that was read again in between has lost its mark.
        ctx.markTurnsStale(sessionId);
        if (reads === UNREAD_READS) ctx.log.warn(`[search-fill] session ${sessionId} could not be read ${reads} times; left until it changes or the next launch`);
      }
    } catch (err) { warn('noting a failed read', err); }
  }

  /**
   * What the session list has to wait for: null, 'any' scan (an empty cache joins the one in flight), or a 'full' one (an empty
   * index: a gated scan skips stamped folders and would leave it empty). A pending index is not an empty one: this launch's scan
   * fills it, and a full cache is shown at once.
   */
  function scanToAwait({ cachePopulated, indexPopulated }) {
    if (!indexPopulated && !pending) return 'full';
    return cachePopulated ? null : 'any';
  }

  return { start, noteScanApplied, fullReconcilePosted, noteUnread, scanToAwait, isPending: () => pending };
}

module.exports = { createSearchFill, KEY, UNREAD_READS };
