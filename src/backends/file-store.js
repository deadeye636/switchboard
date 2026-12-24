// backends/file-store.js — the FILE half of the discovery seam, written once (#156).
//
// A file-mode backend (Codex, Pi, and whatever comes next) keeps its history as one transcript per
// session under a store root. Discovering them, watching the root, and the two identity hooks that
// pair a live session with its record are then the SAME code every time — only the root, the filename
// shape and the parser differ. Codex and Pi carried that code verbatim, twice.
//
// That is not a tidiness complaint. It is the failure pattern behind #148-#155: a defect gets found in
// one backend, fixed there, and its twin keeps it. A file backend now composes this instead, and
// declares the three things that are genuinely its own:
//
//   createFileStore({
//     root:        () => '<store root>',              // LAZY — setHome()/setRoot() and tests move it
//     matches:     (filename) => boolean,             // which files are transcripts
//     parseSession: (handle) => row | null,           // the backend's own parser (correlation needs cwd+id)
//     refSuffix:   (sessionId) => '<suffix>',         // how a filename ends when it belongs to that id
//     birthHint?:  (filename) => ms | null,           // OPTIONAL coarse start time read from the NAME (#209)
//   })  ->  { discoverSessions, watchTargets, matchLiveSession, liveRefFor }
//
// A db-mode backend (Hermes) shares none of this and composes nothing — its store has no files.
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * What counts as executable when Windows does not say (#240).
 *
 * There were two of these — `.EXE;.CMD;.BAT` here and `.COM;.EXE;.BAT;.CMD` in main.js — one question with
 * two answers, on the path that decides whether a backend's CLI is found at all. This is the union, in
 * Windows' own order. `.CMD` is the one that must never be dropped: the npm-installed CLIs are `.cmd`
 * shims, so a probe without it reports an installed backend as missing.
 */
function pathExtensions() {
  if (process.platform !== 'win32') return [''];
  return (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.trim()).filter(Boolean);
}

// What each PATH directory holds, read once and shared by every lookup for a few seconds (#750).
//
// Asking the disk name by name costs one stat per directory per extension: 92 PATH entries times 14 PATHEXT
// extensions is ~1,300 stats, measured at 45-100 ms for ONE name on the main thread — and that once for
// every backend in the roster. Listing the same directories measured ~27 ms for all of them, after which a
// lookup is a set probe and a single stat of the hit. Keyed on PATH, PATHEXT and the working directory (a relative PATH entry
// is listed against it), so a changed environment — a test, a settings override — is read afresh.
//
// The lifetime is how long a CLI installed into a directory already listed stays unseen. For the availability
// cache that is noise beside its own 15 s. For a LAUNCH it is not: a user who has just installed a CLI and
// clicks would be refused for up to five seconds. So the spawn path drops the listing first
// (`forgetPathIndex`, through the registry's `forgetPathListing`) and pays the ~27 ms once per launch.
const PATH_INDEX_TTL_MS = 5000;
let _pathIndex = null;   // { key, at, exts, fold, dirs: [{ dir, names: Set | null }] }

function pathIndex() {
  const raw = process.env.PATH || '';
  const exts = pathExtensions();
  const key = `${raw}\0${exts.join(';')}\0${process.cwd()}`;
  const now = Date.now();
  // A clock set back makes the age negative; that is a stale listing too, not an eternal one.
  const age = _pathIndex ? now - _pathIndex.at : -1;
  if (_pathIndex && _pathIndex.key === key && age >= 0 && age < PATH_INDEX_TTL_MS) return _pathIndex;
  // NTFS names are case-insensitive, so `.CMD` finds `codex.cmd`. Off Windows the listing compares exactly,
  // which is stricter than a stat on a case-insensitive volume (macOS by default); every caller asks for a
  // lowercase CLI name that its installer writes in lowercase, and `main.js` never asks off Windows.
  const fold = process.platform === 'win32';
  const dirs = raw.split(path.delimiter).filter(Boolean).map((dir) => {
    try {
      const names = new Set();
      for (const n of fs.readdirSync(dir)) names.add(fold ? n.toLowerCase() : n);
      return { dir, names };
    } catch (err) {
      // A directory that is not there holds nothing. One we may not LIST may still hold a file we may stat,
      // so it keeps the name-by-name lookup (`names: null`) rather than being read as empty.
      const absent = err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
      return { dir, names: absent ? new Set() : null };
    }
  });
  _pathIndex = { key, at: now, exts, fold, dirs };
  return _pathIndex;
}

/** Drop the PATH listing, so the next lookup reads the directories again (a launch is about to act on it). */
function forgetPathIndex() {
  _pathIndex = null;
}

/**
 * Resolve an executable NAME on PATH. On Windows the extension matters: npm ships these CLIs as `.cmd`
 * shims, so a bare `codex` never stats — hence PATHEXT. First directory wins, then first extension, and the
 * answer is spelled `<dir>/<name><ext>` as PATHEXT spells the extension.
 */
function findOnPath(name) {
  const { exts, fold, dirs } = pathIndex();
  // A listing names a directory's own entries; `tools/x` lives a level below, so it is asked of the disk.
  const nested = /[\\/]/.test(name);
  for (const { dir, names } of dirs) {
    for (const ext of exts) {
      const file = name + ext;
      if (names && !nested && !names.has(fold ? file.toLowerCase() : file)) continue;
      const p = path.join(dir, file);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* keep looking */ }
    }
  }
  return null;
}

/**
 * Every file under `dir` (recursively) whose name `matches`. A store root that is not there yields none.
 *
 * `stats.errors` (when a stats object is passed) counts directories that could not be read — a permission
 * error or a lock on a SUBTREE. The caller needs that: a swallowed read error makes a subtree's sessions
 * simply absent from the result, indistinguishable from "the user deleted them" — and the reconcile would
 * then purge real history for a store we only failed to read (#197).
 */
function walkStore(dir, matches, out = [], stats = null) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { if (stats) stats.errors++; return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkStore(p, matches, out, stats);
    else if (e.isFile() && matches(e.name)) out.push(p);
  }
  return out;
}

/**
 * The last `bytes` of a file as text, with the (probably truncated) first line dropped.
 *
 * Two backends read a fact out of the END of a transcript that grows to tens of megabytes — Codex' rate
 * limits (#494) and Claude's prompt queue (#495) — and both are asked on a timer, in the main process.
 * Reading the whole file for either was the expensive way to answer a question about its last few
 * kilobytes. One implementation, because this is exactly the shape that got fixed twice in two backends
 * and kept in a third.
 *
 * `partial` says whether anything was left out: the caller needs it to tell "this file holds none of
 * what I am looking for" from "none near its end", and only the first justifies reading it all.
 */
function readFileTail(file, size, bytes) {
  if (!Number.isFinite(size) || size <= bytes) {
    return { text: fs.readFileSync(file, 'utf8'), partial: false };
  }
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(bytes);
    const read = fs.readSync(fd, buf, 0, bytes, size - bytes);
    const text = buf.toString('utf8', 0, read);
    const nl = text.indexOf('\n');
    // A cut lands mid-line and possibly mid-codepoint, which is why the first line is always discarded.
    return { text: nl === -1 ? '' : text.slice(nl + 1), partial: true };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The asynchronous, bounded sibling of `readFileTail`, for a descriptor hook that runs on a click (#754): one
 * open and one read of at most `bytes` from the END, through `fs.promises`, never the whole file and never a
 * synchronous call. Same answer shape — the (probably cut) first line is dropped only when the file was
 * longer than the window. A file that cannot be opened or read rejects; the caller decides what that means.
 * The window is capped at MAX_TAIL_BYTES whatever a caller asks, so no caller can turn it into a whole-file read.
 * A partial answer also says at which byte of the file its text begins (`start`, #951).
 */
const MAX_TAIL_BYTES = 256 * 1024;
async function readFileTailAsync(file, bytes) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const want = Math.max(0, Math.min(Math.floor(bytes) || 0, MAX_TAIL_BYTES, size));
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = want ? await fh.read(buf, 0, want, size - want) : { bytesRead: 0 };
    const text = buf.toString('utf8', 0, bytesRead);
    if (want >= size) return { text, partial: false };
    const nl = text.indexOf('\n');
    // Counted on the bytes: the line that is dropped may begin in the middle of a character.
    return { text: nl === -1 ? '' : text.slice(nl + 1), partial: true, start: size - want + (nl === -1 ? bytesRead : buf.indexOf(0x0A) + 1) };
  } finally {
    await fh.close();
  }
}

/**
 * How far a filename-derived birth may be WRONG before we stop trusting it to mean "old" (#209).
 *
 * Deliberately huge. A transcript filename carries no timezone in the formats we read (Codex writes
 * `rollout-2026-07-01T10-00-00-<id>.jsonl`), so any reading of it can be off by a whole UTC offset — and a
 * hint that wrongly says "older than the spawn" would make a live session never pair with its record at
 * all, which is far worse than the stat it saves. 24 h swallows every offset plus clock skew, and still
 * drops everything but the last day of a store that spans months.
 */
const BIRTH_HINT_SKEW_MS = 24 * 60 * 60 * 1000;

function createFileStore({ root, matches, parseSession, refSuffix, birthHint, subagentOf, startedHere } = {}) {
  if (typeof root !== 'function') throw new Error('file-store: root must be a function (the root moves)');
  if (typeof matches !== 'function') throw new Error('file-store: matches must be a function');
  if (typeof parseSession !== 'function') throw new Error('file-store: parseSession must be a function');
  if (typeof refSuffix !== 'function') throw new Error('file-store: refSuffix must be a function');
  if (birthHint != null && typeof birthHint !== 'function') throw new Error('file-store: birthHint must be a function');
  // Optional (#235): (filePath, storeRoot) -> the parent session id when this transcript is a subagent's,
  // else null. Only a backend that declares supportsSubagents has any reason to pass it.
  if (subagentOf != null && typeof subagentOf !== 'function') throw new Error('file-store: subagentOf must be a function');

  /** One {kind:'file'} handle for one transcript path. Shared by discovery and by the candidate path
   *  below, so a candidate is parsed against exactly the handle discovery would have produced. */
  function handleFor(filePath, storeRoot) {
    return {
      kind: 'file',
      path: filePath,
      // The filename usually carries the id too, but the header is authoritative — the parser reads it there.
      sessionId: null,
      // Whether this transcript belongs to a subagent is the BACKEND's to say (#235): the shared walk
      // cannot know, and hardcoding `null` here meant a composing backend structurally could not have
      // subagents — it would have had to abandon the shared discovery to declare one. `subagentOf` is
      // optional: a backend without subagents does not pass it and gets exactly today's `null`.
      parentSessionId: typeof subagentOf === 'function' ? (subagentOf(filePath, storeRoot) || null) : null,
      root: storeRoot,
    };
  }

  /** FILE-mode discovery: one {kind:'file'} handle per transcript. */
  function discoverSessions() {
    const storeRoot = root();
    const stats = { errors: 0 };
    const handles = walkStore(storeRoot, matches, [], stats).map(p => handleFor(p, storeRoot));
    // A subtree that could not be read makes this result PARTIAL: its sessions are missing, not gone. Flag
    // it so the reconcile keeps unseen rows instead of deleting real history for a store it only half-read
    // (#197). A wholly-absent root also trips this, harmlessly: the whole-store guard already keeps
    // everything there. NON-enumerable so the handle list still deep-equals a plain array (the discovery
    // contract is "an array of handles"); the reconcile reads the flag off it directly.
    if (stats.errors > 0) Object.defineProperty(handles, 'incomplete', { value: true, enumerable: false });
    return handles;
  }

  /** STORE-level watch target: the root, recursively (new subdirectories appear on their own — a date
   *  bucket at midnight, a cwd folder with its first session).
   *
   *  `match` tells the dir watcher which filenames are this backend's transcripts, so it does not have to
   *  hardcode an extension. The hardcode was `.jsonl`, which fit Codex/Pi but made agy's `.db` store
   *  invisible to the watcher — its live busy edge then only surfaced on the slow fallback tick, never
   *  during the turn. A store whose commits are WAL-buffered (agy) lands the live signal in a `<name>-wal`
   *  sibling WITHOUT touching the main file's mtime, so accept that too — the same reason the db-kind poll
   *  watches `-wal`.
   *
   *  NOT `-shm`, and that is the whole of #521. A `-shm` is the shared-memory index of a WAL database and
   *  its mtime moves when the database is merely OPENED — including by the reconcile that this watcher's
   *  own flush just posted. agy keeps one database per conversation, so the app drove itself in a circle:
   *  reconcile opens them, the open touches every `-shm`, the watcher calls that a change, and 612 ms
   *  later it reconciles again. Measured at 5-8 % of a core, forever, with no agy process running at all.
   *  A commit lands in `-wal`; `-shm` says "somebody looked", which is not a signal this watcher wants. */
  function watchTargets() {
    const isTranscript = (filename) => {
      // A recursive fs.watch reports a path RELATIVE to the root (`2026/07/21/rollout-<id>.jsonl`), not a
      // basename — but `matches` is a basename predicate (it is fed `e.name` in walkStore). A prefix-
      // anchored matcher (Codex: `startsWith('rollout-')`) would reject every date-bucketed event without
      // this basename step; `endsWith` matchers (agy, Pi) would survive it, so the bug would hide on them.
      const f = path.basename(String(filename));
      return matches(f) || matches(f.replace(/-wal$/, ''));
    };
    return [{ kind: 'dir', path: root(), recursive: true, match: isTranscript }];
  }

  /**
   * Is this transcript unambiguously OLDER than the spawn, judged by its NAME alone (#209)?
   *
   * Reading a start time out of the filename costs no syscall; `statSync` costs one PER FILE, and this
   * loop runs on the main thread on every watcher flush while a session is still unpaired — measured at
   * ~163 ms of pure stat for a 5000-transcript store. So drop what the name already proves is too old
   * before touching the disk. Only ever a REJECT: a survivor is still stat'd, so the precise birth (and
   * the oldest-wins tiebreak below) is exactly what it was. Anything the hint cannot answer — no hook, an
   * unparseable name, a throw — falls through to the stat, which is the safe direction.
   */
  function tooOldByName(filePath, sinceMs) {
    if (sinceMs == null || !birthHint) return false;
    let hint;
    try { hint = birthHint(path.basename(filePath)); } catch { return false; }
    if (typeof hint !== 'number' || !Number.isFinite(hint)) return false;
    return hint < sinceMs - BIRTH_HINT_SKEW_MS;
  }

  /**
   * The paths this match may consider, when the CALLER already knows which files moved (#210).
   *
   * The store watcher is handed the filename in its `fs.watch` callback and used to throw it away, so
   * the walk below existed to find that same file again — measured at ~110 ms for a 5000-transcript
   * store, on the main thread, on every 600 ms flush for as long as a session stayed unpaired. A caller
   * that names the changed files pays neither the readdir nor the stat of anything else.
   *
   * Two things the raw watch event is not: it may be a `-wal` sibling (watchTargets accepts those, so a
   * WAL-buffered store signals its commits), and it may name the same transcript twice. Strip and
   * de-duplicate here rather than in the watcher — `matches` is the store's own answer to what a
   * transcript is called, and the watcher has no business knowing it.
   */
  function candidateHandles(candidates, storeRoot) {
    const seen = new Set();
    const handles = [];
    for (const raw of candidates) {
      if (!raw) continue;
      const filePath = String(raw).replace(/-wal$/, '');
      if (!matches(path.basename(filePath))) continue;
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      handles.push(handleFor(filePath, storeRoot));
    }
    return handles;
  }

  /**
   * The NEW-session half of the identity seam. These CLIs name their own sessions, so the id we spawned
   * under is not the id the store records; until the two are paired the app shows two rows for one
   * session and resume targets an id the CLI never had.
   *
   * Correlate by CREATION time, not "most recently touched": the transcript header is written at startup,
   * so birth time is what lines up with the spawn. Newest-mtime would let an already-working session's
   * file be stolen by an older session whose own file is still just a header.
   */
  function matchLiveSession({ cwd, sinceMs, claimed, candidates } = {}) {
    const claimedSet = claimed instanceof Set ? claimed : new Set(claimed || []);
    let best = null;
    let bestBirth = Infinity;
    // No `candidates` at all means "look at the whole store" — the 30 s fallback ticker, and every
    // caller that predates #210. An EMPTY list is not that: it means the caller looked and nothing this
    // store owns has changed, so there is nothing to pair with and no reason to walk.
    const handles = candidates == null ? discoverSessions() : candidateHandles(candidates, root());
    for (const handle of handles) {
      if (claimedSet.has(handle.path)) continue;
      if (tooOldByName(handle.path, sinceMs)) continue;   // #209: no stat for what the name already rules out
      let st;
      try { st = fs.statSync(handle.path); } catch { continue; }
      const birth = st.birthtimeMs || st.mtimeMs;
      if (sinceMs != null && birth < sinceMs) continue;
      const row = parseSession(handle);
      if (!row || !row.sessionId || !row.cwd) continue;
      // A subagent's record is never the record of a launch (#739): it is born inside a parent's turn, in
      // the parent's cwd, and would otherwise be paired with a session started there a moment earlier.
      if (row.parentSessionId) continue;
      // Nor is one the store says a driver of this CLI started (`startedHere`, #734): that session named itself on its own pipe.
      if (startedHere && !startedHere(row)) continue;
      if (cwd && path.resolve(row.cwd) !== path.resolve(cwd)) continue;
      // `bornMs` is what lets the core ask whether the ASKING session could have written this record
      // (#527) — the correlation itself only knows a directory and a window.
      if (birth < bestBirth) { best = { sessionId: row.sessionId, ref: handle.path, bornMs: birth }; bestBirth = birth; }
    }
    return best;
  }

  /**
   * The RESUME half. `matchLiveSession` only accepts records BORN after the spawn, which a resumed
   * session's transcript never is — it already existed. Without this a resumed session would never claim
   * its own record (no busy/idle, and a re-scan of the whole store on every watcher flush), and the stale
   * claim could later adopt the id of the next NEW session in the same cwd.
   *
   * On resume we already hold the CLI's own id, so the filename settles it: matching the suffix costs a
   * readdir, where parsing every transcript to compare header ids would read the whole store.
   */
  function liveRefFor(sessionId) {
    if (!sessionId) return null;
    const suffix = String(refSuffix(String(sessionId))).toLowerCase();
    for (const handle of discoverSessions()) {
      if (handle.path && handle.path.toLowerCase().endsWith(suffix)) return handle.path;
    }
    return null;
  }

  return { discoverSessions, watchTargets, matchLiveSession, liveRefFor };
}

module.exports = { createFileStore, findOnPath, forgetPathIndex, pathExtensions, walkStore, readFileTail, readFileTailAsync, MAX_TAIL_BYTES, BIRTH_HINT_SKEW_MS };
