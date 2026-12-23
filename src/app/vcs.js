// VCS status poller + IPC (#277). The neutral core: it asks `src/vcs` which provider owns a working
// directory, polls it on an interval, caches per cwd, and pushes results to the renderer. It hardcodes
// no VCS — git is just the only provider registered today.
//
// Threading (O1): git runs via async `execFile` (a separate OS process, off the main loop, following
// the existing `worktree-status` precedent that used to live in main.js) with a timeout; the porcelain
// parse is capped. No worker.
//
// The scheduler (`createScheduler`) is deliberately Electron-free and injected with its deps so the
// dedupe / backoff / concurrency logic is node-testable (ctx rule, #213). `init`/`registerIpc` wire the
// real execFile + Electron surfaces on top.
'use strict';

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const vcs = require('../vcs');
const { measured } = require('../perf');
const { isAtOrInside } = require('./path-containment');
const { keepLinksOutside } = require('./external-links');

const DIFF_LINE_CAP = 4000;
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;

// Is `abs` inside the repository at `base`? The one answer both readers use (#476).
//
// Two halves, and neither replaces the other. The spelled one is free — no filesystem call — and it is
// what catches `..`, an absolute path and a drive-letter swap before anything is opened. The real one is
// `path-containment.js`, and it is asked about the DIRECTORY rather than about the file: every component
// above the leaf was already followed by the OS on the way there, so `lstat` cannot see them, and asking
// about the directory keeps the answer from depending on whether the file happens to exist. A missing
// file behind a junction is still a path out of the repository, and answering it as "deleted — empty
// side" would be this reader keeping an answer of its own.
//
// The LEAF is not decided here. A leaf that is itself a link is answered by each caller, in its own
// words, before this file reads anything.
function insideRepo(abs, base) {
  if (!(abs === base || abs.startsWith(base + path.sep))) return false;
  if (abs === base) return true;
  return isAtOrInside(path.dirname(abs), base);
}

// An untracked file has no tracked side, so its "diff" is the whole file rendered as added. Read it
// from disk — pure and node-testable. Hardened (#285 review, #476):
//   - lexical containment (blocks `..`, absolute, drive-letter paths),
//   - reject a SYMLINK leaf, with its own wording — a link is a thing the user can see and fix,
//   - REAL containment of every component above the leaf, which `lstat` never sees because the OS has
//     already followed it: a junctioned subdirectory with an ordinary file at the target passed both of
//     the checks above and was read (#476),
//   - size cap BEFORE reading (never a multi-hundred-MB synchronous read on the main loop),
//   - NUL-byte binary detection (mojibake would otherwise render).
function readUntrackedDiff(cwd, rel) {
  const base = path.resolve(cwd);
  const abs = path.resolve(cwd, rel);
  if (!insideRepo(abs, base)) return { ok: false, error: 'Path outside repository' };
  try {
    const lst = fs.lstatSync(abs);
    // The leaf's own answer, and it is a different sentence on purpose: a link is something the user can
    // see and fix, so calling it "outside" would describe the wrong problem.
    if (lst.isSymbolicLink()) return { ok: false, error: 'Symlink — not previewed.' };
    if (lst.isDirectory()) return { ok: true, text: '', note: 'Untracked directory — open it to see its files.' };
    if (lst.size > MAX_UNTRACKED_BYTES) return { ok: true, text: '', note: 'File too large to preview — use Open.' };
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return { ok: true, text: '', note: 'Binary file — use Open.' };
    const lines = buf.toString('utf8').split('\n');
    const capped = lines.slice(0, DIFF_LINE_CAP).map(l => '+' + l);
    if (lines.length > DIFF_LINE_CAP) capped.push('+… (truncated)');
    return { ok: true, text: capped.join('\n'), untracked: true };
  } catch {
    return { ok: false, error: 'Cannot read this file.' };
  }
}

// Read a working-copy file as raw text for the side-by-side diff window (#287). Same hardening as
// readUntrackedDiff (containment / symlink reject / real containment / size cap / binary detection) but
// returns the plain text CodeMirror needs, not a `+`-prefixed diff. A `note` means "cannot show this"
// (binary / too large / symlink); a missing file (a deletion) is an empty side, not an error.
function readWorkingFile(cwd, rel) {
  const base = path.resolve(cwd);
  const abs = path.resolve(cwd, rel);
  // BEFORE the stat, and that is the whole point of asking about the directory: this reader answers a
  // missing file with an empty side, so a check that ran after the stat would never see a path that
  // escaped the repository and had nothing at the end of it (#476).
  if (!insideRepo(abs, base)) return { ok: false, error: 'Path outside repository' };
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, text: '' };   // deleted in the working tree → empty side
    return { ok: false, error: 'Cannot read this file.' };
  }
  if (lst.isSymbolicLink()) return { ok: true, note: 'Symlink — not previewed.' };
  if (lst.isDirectory()) return { ok: true, note: 'Directory — open it to see its files.' };
  if (lst.size > MAX_UNTRACKED_BYTES) return { ok: true, note: 'File too large to preview — use Open.' };
  try {
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return { ok: true, note: 'Binary file — use Open.' };
    return { ok: true, text: buf.toString('utf8') };
  } catch {
    return { ok: false, error: 'Cannot read this file.' };
  }
}

// Print one committed/staged version of a file via the provider's `show` hook (#287). Resolves to
// `{ ok:true, text }`, `{ ok:true, note }` when the version cannot be shown (binary, too large, timed
// out, or the command failed), or `{ ok:false }` ONLY when that version genuinely does not exist — an
// added file has no HEAD version, and the caller renders that as an empty side.
//
// The distinction matters: collapsing every failure into "empty side" made a broken read look exactly
// like a new file. So the cap is the SAME ceiling as the working-copy side (readWorkingFile), and only
// git's own "does not exist" answer is treated as absence.
function gitShow(provider, cwd, ref, rel) {
  return new Promise((resolve) => {
    execFile(provider.bin, provider.showArgs({ ref, path: rel }), {
      cwd, timeout: STATUS_TIMEOUT_MS, windowsHide: true, maxBuffer: MAX_UNTRACKED_BYTES, encoding: 'buffer',
    }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(err.message || '')) {
          return resolve({ ok: true, note: 'File too large to preview — use Open.' });
        }
        if (err.killed || err.signal) return resolve({ ok: true, note: 'Timed out reading this version.' });
        const msg = stderr ? stderr.toString('utf8') : '';
        // git's own wording for "this path has no version under that ref" — absence, not a failure.
        if (/does not exist|exists on disk|unknown revision|no such path/i.test(msg)) return resolve({ ok: false });
        // Anything else is a real failure. Keep the message generic — it is shown in the UI, and git's
        // stderr carries absolute paths.
        return resolve({ ok: true, note: 'Could not read this version.' });
      }
      if (Buffer.isBuffer(stdout) && stdout.includes(0)) return resolve({ ok: true, note: 'Binary file — use Open.' });
      return resolve({ ok: true, text: stdout ? stdout.toString('utf8') : '' });
    });
  });
}

// The old/new text for one file's side-by-side diff window (#287). Mirrors the inline diff's semantics:
//   untracked → old empty, new = the working copy;
//   staged    → old = HEAD (committed), new = the index (`git diff --cached`);
//   otherwise → old = the index, new = the working copy (`git diff`).
//   rev       → (#870, session Details) old = `<rev.from>:<path>`, new = the working copy, or `<rev.to>:<path>` when the
//               block ended at a push. The revisions are full SHAs main resolved itself (the provider's `showArgs`
//               refuses anything that is not a SHA); the renderer never names one, `session-changes.js` does.
// A `note` on either side (binary / too large / symlink) short-circuits to that note.
async function fileVersions(cwd, rel, kind, staged, rev) {
  const provider = vcs.detect(cwd);
  if (!provider || typeof provider.showArgs !== 'function') {
    return { ok: false, error: 'No diff support for this working directory' };
  }
  let oldSide, newSide;
  if (rev && typeof rev.from === 'string') {
    try {
      oldSide = await gitShow(provider, cwd, rev.from, rel);
      newSide = typeof rev.to === 'string' && rev.to ? await gitShow(provider, cwd, rev.to, rel) : readWorkingFile(cwd, rel);
    } catch {
      // `showArgs` throws on a revision that is not a SHA: not available, in words that carry no path.
      return { ok: false, error: 'No diff is available for this item.' };
    }
  } else if (kind === 'untracked') {
    oldSide = { ok: true, text: '' };
    newSide = readWorkingFile(cwd, rel);
  } else if (staged === true) {
    oldSide = await gitShow(provider, cwd, 'HEAD', rel);
    newSide = await gitShow(provider, cwd, '', rel);
  } else {
    oldSide = await gitShow(provider, cwd, '', rel);
    newSide = readWorkingFile(cwd, rel);
  }
  // A REFUSED read is not an absent version (#476). `gitShow` answers `{ ok: false }` with no wording when
  // a path simply has no version under that ref — an added file has no HEAD side — and that is drawn as an
  // empty side on purpose. A refusal carries wording, and drawing it as an empty side would tell the user
  // the file is empty when the app in fact declined to read it.
  if (oldSide.ok === false && oldSide.error) return oldSide;
  if (newSide.ok === false && newSide.error) return newSide;
  if (oldSide.note) return { ok: true, note: oldSide.note };
  if (newSide.note) return { ok: true, note: newSide.note };
  return { ok: true, old: oldSide.text || '', new: newSide.text || '' };
}

const DEFAULT_POLL_SECONDS = 20;
const MIN_POLL_SECONDS = 5;
const STATUS_TIMEOUT_MS = 4000;
const CONCURRENCY_CAP = 3;
const PARSE_CAP = 500;
const BACKOFF_START_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60 * 1000;
const JITTER_MS = 750;

// ---------------------------------------------------------------------------
// Scheduler — pure logic, no Electron. Drives polling of a changing set of cwds.
// ---------------------------------------------------------------------------
/**
 * @param {object} deps
 * @param {(cwd:string)=>object|null} deps.detect        vcs.detect
 * @param {(provider, cwd, opts)=>Promise<object|null>} deps.runStatus  spawn+parse, resolves null on failure
 * @param {()=>number} deps.now                          clock (Date.now in prod)
 * @param {(cwd:string, summary:object|null)=>void} deps.onStatus  push to the renderer
 * @param {()=>{pollMs:number, countUntracked:boolean}} deps.getConfig
 * @param {(n:number)=>number} [deps.jitter]             injectable for tests (default random)
 */
function createScheduler(deps) {
  const { detect, runStatus, now, onStatus, getConfig } = deps;
  const jitter = deps.jitter || ((n) => Math.floor(Math.random() * n));

  // cwd -> { provider|null, summary, nextDue, backoffMs, inFlight, isRepo }
  const state = new Map();

  function ensure(cwd) {
    let s = state.get(cwd);
    if (!s) {
      const provider = detect(cwd);
      s = { provider, summary: null, nextDue: now(), backoffMs: BACKOFF_START_MS, inFlight: false, isRepo: !!provider };
      state.set(cwd, s);
    }
    return s;
  }

  // Replace the active set with `cwds`. Unknown cwds are added (polled soon); dropped cwds are removed.
  function watch(cwds) {
    const want = new Set((cwds || []).filter(c => typeof c === 'string' && c));
    for (const cwd of want) {
      const s = ensure(cwd);
      // A cwd may have BECOME a repo since we first saw it (e.g. the user ran `git init`). Re-detect
      // while it is still a non-repo, so a freshly-initialised project gets a chip on the next render
      // instead of only after an app restart. Repos skip this — detect is a cheap filesystem walk.
      if (!s.isRepo) {
        const p = detect(cwd);
        if (p) { s.provider = p; s.isRepo = true; s.nextDue = now(); }
      }
    }
    for (const cwd of [...state.keys()]) {
      if (!want.has(cwd)) state.delete(cwd);
    }
  }

  function inFlightCount() {
    let n = 0;
    for (const s of state.values()) if (s.inFlight) n++;
    return n;
  }

  function launch(cwd, s) {
    s.inFlight = true;
    const cfg = getConfig();
    const opts = { cap: PARSE_CAP, countUntracked: cfg.countUntracked };
    // Identity check (not `state.has`): if the cwd was dropped and re-added mid-flight, `ensure` made a
    // NEW state object — this stale chain must not touch it, or inFlightCount would undercount and let a
    // churn burst exceed the concurrency cap.
    const current = () => state.get(cwd) === s;
    Promise.resolve()
      .then(() => runStatus(s.provider, cwd, opts))
      .then((summary) => {
        if (!current()) return;                 // dropped/replaced while in flight
        if (summary == null) {                  // failure → back off, keep the last good summary
          s.backoffMs = Math.min(s.backoffMs * 2, BACKOFF_MAX_MS);
          s.nextDue = now() + s.backoffMs;
        } else {
          s.backoffMs = BACKOFF_START_MS;
          s.summary = summary;
          s.nextDue = now() + getConfig().pollMs + jitter(JITTER_MS);
          onStatus(cwd, summary);
        }
      })
      .catch(() => {
        if (!current()) return;
        s.backoffMs = Math.min(s.backoffMs * 2, BACKOFF_MAX_MS);
        s.nextDue = now() + s.backoffMs;
      })
      .finally(() => { if (current()) s.inFlight = false; });
  }

  // One heartbeat: launch due, non-in-flight repo polls up to the concurrency cap.
  function tick() {
    const t = now();
    let budget = CONCURRENCY_CAP - inFlightCount();
    if (budget <= 0) return;
    for (const [cwd, s] of state) {
      if (budget <= 0) break;
      if (!s.isRepo || s.inFlight || t < s.nextDue) continue;
      launch(cwd, s);
      budget--;
    }
  }

  // Force an immediate poll of one cwd (the changes window's Refresh button).
  function refresh(cwd) {
    const s = ensure(cwd);
    s.nextDue = now();
    if (s.isRepo && !s.inFlight && inFlightCount() < CONCURRENCY_CAP) launch(cwd, s);
  }

  function getCached(cwd) {
    const s = state.get(cwd);
    return s ? s.summary : null;
  }

  return { watch, tick, refresh, getCached, _state: state };
}

// ---------------------------------------------------------------------------
// Real status runner — execFile + parse + in-progress state.
// ---------------------------------------------------------------------------
function runStatusReal(provider, cwd, opts) {
  return new Promise((resolve) => {
    if (!provider) return resolve(null);
    execFile(provider.bin, provider.statusArgs(opts), {
      cwd,
      timeout: STATUS_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout) => {
      if (err) return resolve(null);            // timeout / lock / transient → scheduler backs off
      let summary;
      try {
        summary = provider.parse(stdout, { cap: opts.cap, countUntracked: opts.countUntracked });
      } catch { return resolve(null); }
      // A rebase detaches HEAD, so the parser would say 'detached'; the `.git/` markers are the truth.
      try {
        const st = provider.detectState(cwd);
        if (st) summary.state = st;
      } catch { /* best-effort */ }
      resolve(summary);
    });
  });
}

// ---------------------------------------------------------------------------
// Electron wiring.
// ---------------------------------------------------------------------------
let ctx = null;
let scheduler = null;
let heartbeat = null;
// Set by stop() at `before-quit`, synchronously (#797). A `git status` already in flight, or a late renderer message,
// can still reach readConfig after `will-quit` closed the database; from here on it answers "off" without reading.
let stopped = false;

function readConfig() {
  if (stopped) return { enabled: false, pollMs: DEFAULT_POLL_SECONDS * 1000, countUntracked: false };
  const g = (ctx && ctx.getSetting && ctx.getSetting('global')) || {};
  const enabled = g.vcsChipEnabled !== false;             // default on
  let pollSeconds = Number(g.vcsPollSeconds);
  if (!Number.isFinite(pollSeconds)) pollSeconds = DEFAULT_POLL_SECONDS;
  else if (pollSeconds < MIN_POLL_SECONDS) pollSeconds = MIN_POLL_SECONDS;   // clamp to the floor, don't reset
  return { enabled, pollMs: pollSeconds * 1000, countUntracked: g.vcsCountUntracked !== false };
}

// Where a session runs, for the session sidebar's Repository group (#821, spec 43): the repository, the branch and,
// in a linked worktree, the worktree. The place comes from the provider's `describeRepo` (filesystem only). The branch
// comes from the poller's cache when it holds this cwd, else from one status run now: the group reads only when it is
// open and in view, so that is one spawn per open or reload, and it runs whether or not the chip polls (owner
// decision, 2026-11-07). `fresh` (the group's reload button) skips the cache. A directory under no VCS answers
// `vcs: null`, and the group leaves its rows out.
async function describeCwd(cwd, { fresh = false } = {}) {
  if (typeof cwd !== 'string' || !cwd) return { ok: false };
  const provider = vcs.detect(cwd);
  if (!provider) return { ok: true, vcs: null };
  let where = null;
  try { where = typeof provider.describeRepo === 'function' ? provider.describeRepo(cwd) : null; } catch { where = null; }
  let summary = !fresh && scheduler ? scheduler.getCached(cwd) : null;
  if (!summary && !stopped) {
    summary = await runStatusReal(provider, cwd, { cap: PARSE_CAP, countUntracked: readConfig().countUntracked });
  }
  const repoRoot = where ? (where.mainRoot || where.root) : null;
  return {
    ok: true,
    vcs: provider.label,
    // A repository at a drive root has no folder name; the path stands in.
    repo: repoRoot ? { name: path.basename(repoRoot) || repoRoot, path: repoRoot } : null,
    worktree: where && where.mainRoot ? { name: path.basename(where.root) || where.root, path: where.root } : null,
    branch: summary ? summary.branch : null,
    state: summary ? summary.state : null,
    ahead: summary ? summary.ahead : null,
    behind: summary ? summary.behind : null,
  };
}

// In-process listeners of a fresh status (#870): the session Changes follow asks whether the status of its checkout moved.
// Called on every poll result, like the renderer push; the listener decides whether anything changed.
const statusListeners = new Set();
function onStatus(fn) {
  if (typeof fn !== 'function') return () => {};
  statusListeners.add(fn);
  return () => { statusListeners.delete(fn); };
}

function pushStatus(cwd, summary) {
  for (const fn of [...statusListeners]) {
    try { fn(cwd, summary); } catch (e) { ctx && ctx.log && ctx.log.debug && ctx.log.debug('[vcs] status listener error', e); }
  }
  // The main window and every detached one: a detached window's session sidebar follows the poller as well (#858).
  // `getDetachedWindows` arrives through ctx like the other modules'; without it only the main window hears.
  const main = ctx && ctx.getMainWindow && ctx.getMainWindow();
  const detached = ctx && typeof ctx.getDetachedWindows === 'function' ? ctx.getDetachedWindows() : [];
  for (const w of new Set([main, ...detached])) {
    if (w && !w.isDestroyed()) w.webContents.send('vcs-status-changed', { cwd, summary });
  }
}

// Directories the session sidebars follow (#858): window id -> subscriber -> cwds of its open groups. A window's
// Repository group reports as 'repository'; main's own subscribers (the session Changes follow, `followFolder`, #870)
// sit under the id `INTERNAL` with a key each. So two groups of one folder share one follow and ending one does not end
// the other. They are polled whether or not the version-control chip is on, the way an open changes window's directory
// is kept.
const followedByWindow = new Map();
const followWatched = new Set();   // window ids whose `destroyed` is already listened to
let rendererCwds = [];   // what the last `vcs-watch` reported (the chip's directories)
const DEFAULT_SUBSCRIBER = 'repository';
const INTERNAL = 'main-internal';   // not a webContents id: main's own subscribers never go with a window

/** Follow one folder for a main-side subscriber (`key`), or release it with `cwd` null. Polled like a window's follow. */
function followFolder(key, cwd) {
  if (typeof key !== 'string' || !key) return;
  setFollow(INTERNAL, key, typeof cwd === 'string' && cwd ? [cwd] : []);
  rewatch();
}

function followedCwds() {
  const out = new Set();
  for (const subs of followedByWindow.values()) for (const list of subs.values()) for (const c of list) out.add(c);
  return [...out];
}

// One subscriber's whole list for one window, replaced on every change; an empty list ends it, and a window with no
// subscriber left leaves the map (so the heartbeat stops with the last follower).
function setFollow(id, subscriber, list) {
  let subs = followedByWindow.get(id);
  if (list.length) {
    if (!subs) { subs = new Map(); followedByWindow.set(id, subs); }
    subs.set(subscriber, list);
  } else if (subs) {
    subs.delete(subscriber);
    if (!subs.size) followedByWindow.delete(id);
  }
}

// The poller's watch list: the chip's directories when the chip is on, plus the open changes windows' and the
// followed ones, which stay regardless.
function rewatch() {
  if (!scheduler) return;
  const keep = [...changesWindows.keys(), ...followedCwds()];
  scheduler.watch(readConfig().enabled ? [...rendererCwds, ...keep] : keep);
}

// --- The standalone changes window: one per cwd, destroy-on-close (#277 F3) ---
// Electron (BrowserWindow, shell) arrives via ctx so this module stays loadable under node --test.
const changesWindows = new Map();   // cwd -> BrowserWindow

function openChangesWindow(cwd, label) {
  const BrowserWindow = ctx && ctx.BrowserWindow;
  if (!BrowserWindow || typeof cwd !== 'string' || !cwd) return;
  const existing = changesWindows.get(cwd);
  if (existing && !existing.isDestroyed()) { existing.show(); existing.focus(); return; }

  const parent = ctx.getMainWindow && ctx.getMainWindow();
  const win = new BrowserWindow({
    width: 640, height: 660, minWidth: 420, minHeight: 320,
    title: `Changes — ${label || cwd}`,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    show: false,
    backgroundColor: '#0d1117',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), nodeIntegration: false, contextIsolation: true },
  });
  win.setMenu(null);
  keepLinksOutside(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'changed-files.html'), { query: { cwd, label: label || '' } });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
  win.on('closed', () => { changesWindows.delete(cwd); });
  changesWindows.set(cwd, win);
  // Force a fresh poll now; the vcs-watch handler unions open-window cwds so an open window's repo keeps
  // polling even if its project scrolls off the sidebar.
  if (scheduler) scheduler.refresh(cwd);
}

// --- The standalone diff window: one per file version, destroy-on-close (#287) ---
// Opened from the changes window when an inline diff is large. Keyed by cwd + path + side (staged vs
// working) so the staged and unstaged diffs of the same file are distinct windows, mirroring the two rows.
const diffWindows = new Map();

function openDiffWindow(payload) {
  const BrowserWindow = ctx && ctx.BrowserWindow;
  const cwd = payload && payload.cwd;
  const rel = payload && payload.path;
  if (!BrowserWindow || typeof cwd !== 'string' || !cwd || typeof rel !== 'string' || !rel) return;
  const kind = typeof payload.kind === 'string' ? payload.kind : '';
  const staged = payload.staged === true;
  const key = `${cwd} ${rel} ${staged ? 's' : 'w'}`;
  const existing = diffWindows.get(key);
  if (existing && !existing.isDestroyed()) { existing.show(); existing.focus(); return; }

  const parent = ctx.getMainWindow && ctx.getMainWindow();
  const win = new BrowserWindow({
    width: 1000, height: 720, minWidth: 520, minHeight: 320,
    title: `Diff — ${rel}`,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    show: false,
    backgroundColor: '#0d1117',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), nodeIntegration: false, contextIsolation: true },
  });
  win.setMenu(null);
  keepLinksOutside(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'diff-window.html'), {
    query: { cwd, path: rel, kind, staged: staged ? '1' : '', label: payload.label || '' },
  });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
  win.on('closed', () => { diffWindows.delete(key); });
  diffWindows.set(key, win);
}

// --- The session Details window (#870, spec 47 section 7): one per session, destroy-on-close, like the changes window ---
// It names a session id and nothing else: the page asks main for everything by that id, so no path travels through it.
// `at` says where it opens: `{ id }` a row, `{ pick: true }` the timeline strip in pick mode, `{}` the top.
const detailsWindows = new Map();   // sessionId -> BrowserWindow
const DETAILS_AT_CHANNEL = 'session-changes-details-at';

function cleanAt(at) {
  if (!at || typeof at !== 'object') return {};
  if (typeof at.id === 'string' && at.id && at.id.length <= 300) return { id: at.id };
  return at.pick === true ? { pick: true } : {};
}

function openDetailsWindow(sessionId, opts) {
  const BrowserWindow = ctx && ctx.BrowserWindow;
  if (!BrowserWindow || typeof sessionId !== 'string' || !sessionId) return false;
  const at = cleanAt(opts && opts.at);
  const label = opts && typeof opts.label === 'string' ? opts.label : '';
  const existing = detailsWindows.get(sessionId);
  if (existing && !existing.isDestroyed()) {
    existing.show(); existing.focus();
    // Already open: point it at the new item rather than reloading it.
    try { existing.webContents.send(DETAILS_AT_CHANNEL, at); } catch { /* the page is gone; the next open builds it again */ }
    return true;
  }
  const parent = ctx.getMainWindow && ctx.getMainWindow();
  const win = new BrowserWindow({
    width: 1020, height: 760, minWidth: 560, minHeight: 360,
    title: `Changes — ${label || 'session'}`,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    show: false,
    backgroundColor: '#0d1117',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), nodeIntegration: false, contextIsolation: true },
  });
  win.setMenu(null);
  keepLinksOutside(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'session-changes.html'), {
    query: { session: sessionId, label, at: JSON.stringify(at) },
  });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
  win.on('closed', () => { if (detailsWindows.get(sessionId) === win) detailsWindows.delete(sessionId); });
  detailsWindows.set(sessionId, win);
  return true;
}

// A large diff of a Details row, side by side (#287 for a session): keyed by session and row id, like the file windows are
// by path. The page asks `session-changes-versions` for the two sides by the same ids.
const sessionDiffWindows = new Map();

function openSessionDiffWindow(sessionId, rowId, title) {
  const BrowserWindow = ctx && ctx.BrowserWindow;
  if (!BrowserWindow || typeof sessionId !== 'string' || !sessionId || typeof rowId !== 'string' || !rowId) return false;
  const key = `${sessionId} ${rowId}`;
  const existing = sessionDiffWindows.get(key);
  if (existing && !existing.isDestroyed()) { existing.show(); existing.focus(); return true; }
  const parent = ctx.getMainWindow && ctx.getMainWindow();
  const win = new BrowserWindow({
    width: 1000, height: 720, minWidth: 520, minHeight: 320,
    title: `Diff — ${title || 'file'}`,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    show: false,
    backgroundColor: '#0d1117',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), nodeIntegration: false, contextIsolation: true },
  });
  win.setMenu(null);
  keepLinksOutside(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'diff-window.html'), { query: { session: sessionId, row: rowId, label: title || '' } });
  win.once('ready-to-show', () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
  win.on('closed', () => { if (sessionDiffWindows.get(key) === win) sessionDiffWindows.delete(key); });
  sessionDiffWindows.set(key, win);
  return true;
}

// Called from src/app/windows.js when the main window closes — a lingering child would keep
// `window-all-closed` from firing (same reason the settings window is destroyed there).
function destroyAllVcsWindows() {
  for (const win of [...changesWindows.values(), ...diffWindows.values(), ...detailsWindows.values(), ...sessionDiffWindows.values()]) {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* already gone */ }
  }
  changesWindows.clear();
  diffWindows.clear();
  detailsWindows.clear();
  sessionDiffWindows.clear();
}

// The heartbeat runs while the chip is on or any group (Repository or Changes) of any window is followed.
function pollWanted() { return readConfig().enabled || followedByWindow.size > 0; }

function init(context) {
  ctx = context;
  stopped = false;
  followedByWindow.clear();
  rendererCwds = [];
  scheduler = createScheduler({
    detect: (cwd) => vcs.detect(cwd),
    runStatus: runStatusReal,
    now: () => Date.now(),
    onStatus: pushStatus,
    getConfig: () => readConfig(),
  });
  // 1s heartbeat: cheap, and the actual poll cadence is governed by each cwd's nextDue.
  heartbeat = setInterval(measured('vcs:heartbeat', () => {
    try { if (pollWanted()) scheduler.tick(); } catch (e) { ctx.log && ctx.log.debug && ctx.log.debug('[vcs] tick error', e); }
  }), 1000);
  if (heartbeat.unref) heartbeat.unref();
}

function stop() {
  stopped = true;
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
}

// The renderer tells us which repo cwds are on screen (project + worktree headers). We poll exactly
// those; live-PTY sessions are already among them because their projects are rendered.
function registerIpc(ipc) {
  ipc.on('vcs-watch', (_event, cwds) => {
    if (!scheduler) return;
    // Keep polling any open changes-window cwd even if its project scrolled off the sidebar.
    rendererCwds = Array.isArray(cwds) ? cwds : [];
    rewatch();
  });

  // The directories one window's open Repository groups follow (#858): the whole list, replaced on every change, and
  // dropped when the window goes. No chip needed: an open group is a reader.
  ipc.on('vcs-follow', (event, cwds) => {
    const sender = event && event.sender;
    const id = sender && sender.id != null ? sender.id : 'main';
    const who = DEFAULT_SUBSCRIBER;
    const list = (Array.isArray(cwds) ? cwds : []).filter((c) => typeof c === 'string' && c);
    if (list.length) {
      if (!followWatched.has(id) && sender && typeof sender.once === 'function') {
        followWatched.add(id);
        sender.once('destroyed', () => { followWatched.delete(id); followedByWindow.delete(id); rewatch(); });
        // A reload, a crash recovery or a dev reload builds the sidebars anew, so what the old page followed is stale
        // the moment the navigation starts (as `file-watch.js` does for its subscriptions).
        if (typeof sender.on === 'function') {
          sender.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
            if (isMainFrame && !isInPlace) { followedByWindow.delete(id); rewatch(); }
          });
        }
      }
    }
    setFollow(id, who, list);
    rewatch();
  });

  ipc.on('open-changes-window', (_event, payload) => {
    const cwd = payload && payload.cwd;
    openChangesWindow(cwd, payload && payload.label);
  });

  // Expand a large inline diff into a standalone CodeMirror side-by-side window (#287).
  ipc.on('open-diff-window', (_event, payload) => openDiffWindow(payload));

  // Old/new content for that window (#287). Same VCS-neutral seam as vcs-diff: the versions come from the
  // provider's `show` hook + a hardened working-copy read, never a VCS named in the renderer.
  ipc.handle('vcs-file-versions', (_event, req) => {
    const cwd = req && req.cwd;
    const rel = req && req.path;
    if (typeof cwd !== 'string' || !cwd || typeof rel !== 'string' || !rel) {
      return { ok: false, error: 'Bad diff request' };
    }
    return fileVersions(cwd, rel, req.kind, req.staged === true);
  });

  // Reveal a file in the OS file manager (#477). It is asked about a working directory and a path within
  // it, not about a path alone: the two readers above decide whether a path is inside the repository
  // before they touch it, and this handler used to hand `showItemInFolder` whatever arrived.
  //
  // `insideRepo` asks about the DIRECTORY, which is what keeps the button doing its job: a file deleted in
  // the working tree has no leaf left, and the file manager opening its folder is the useful answer.
  ipc.handle('vcs-reveal', (_event, req) => {
    const cwd = req && req.cwd;
    const rel = req && req.path;
    if (!ctx || !ctx.shell) return;
    if (typeof cwd !== 'string' || !cwd || typeof rel !== 'string' || !rel) return;
    const base = path.resolve(cwd);
    const abs = path.resolve(cwd, rel);
    if (!insideRepo(abs, base)) return;
    try { ctx.shell.showItemInFolder(abs); } catch { /* best-effort */ }
  });

  // The changes-window diff (#285). A tracked file → the provider's diff command; an untracked file has
  // no tracked side, so its content is shown as an all-added diff read from disk.
  ipc.handle('vcs-diff', (_event, req) => {
    return new Promise((resolve) => {
      const cwd = req && req.cwd;
      const rel = req && req.path;
      if (typeof cwd !== 'string' || !cwd || typeof rel !== 'string' || !rel) {
        return resolve({ ok: false, error: 'Bad diff request' });
      }
      const provider = vcs.detect(cwd);
      if (!provider || typeof provider.diffArgs !== 'function') {
        return resolve({ ok: false, error: 'No diff support for this working directory' });
      }
      // Untracked file → read it as an all-added diff (hardened helper).
      if (req.kind === 'untracked') return resolve(readUntrackedDiff(cwd, rel));
      execFile(provider.bin, provider.diffArgs({ path: rel, staged: req.staged === true }), {
        cwd, timeout: STATUS_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      }, (err, stdout) => {
        if (err) {
          // The spawn message carries the command line, and the command line carries the file's path (#624).
          ctx.log && ctx.log.warn && ctx.log.warn('[vcs] diff failed: ' + String((err && err.message) || err).trim());
          return resolve({ ok: false, error: 'git could not produce this diff — see the log for what it said.' });
        }
        resolve({ ok: true, text: stdout });
      });
    });
  });

  ipc.handle('vcs-status', (_event, cwd) => (scheduler ? scheduler.getCached(cwd) : null));

  ipc.handle('vcs-describe', (_event, cwd, opts) => describeCwd(cwd, { fresh: !!(opts && opts.fresh === true) }));

  ipc.handle('vcs-refresh', (_event, cwd) => {
    if (scheduler && typeof cwd === 'string' && cwd) scheduler.refresh(cwd);
    return scheduler ? scheduler.getCached(cwd) : null;
  });

  // Moved out of main.js (#277 F5): the worktree-delete dialog's dirty check. Now with
  // `--no-optional-locks` (H1) so it can't fight the session's own git.
  ipc.handle('worktree-status', (_event, worktreePath) => {
    return new Promise((resolve) => {
      if (typeof worktreePath !== 'string' || !worktreePath) {
        return resolve({ ok: false, error: 'No worktree path' });
      }
      // Either separator, and the one parser (#582). This used to normalise a forward slash only and
      // match an injected forward-slash-only pattern, so on Windows the dirty check refused every path
      // it was handed — the same failure the sidebar's nesting had, one layer down.
      const normalizedPath = worktreePath.replace(/[\\/]$/, '');
      const parsed = ctx.parseWorktreePath ? ctx.parseWorktreePath(normalizedPath) : null;
      if (!parsed) return resolve({ ok: false, error: 'Path does not match a recognized worktree layout' });
      // The worktree alone (#624). The parent used to be a first `-C`, inherited from the `worktree remove`
      // call this handler was cut from — where git really does have to run in the repository, because the
      // worktree's own directory may already be gone. For `status` it is dead weight: a second absolute `-C`
      // replaces the first, so the command ends up in the worktree either way, and git finds the repository
      // from there. What it added was a second CHDIR that can fail on its own — measured, `-C <gone> -C <ok>`
      // dies with "fatal: cannot change to …". #624 suspected a nested worktree could hit that; it cannot,
      // because all three layouts put a worktree INSIDE its parent, so the parent is there whenever the
      // worktree is. The chdir goes anyway: a step that can only fail is not worth keeping for nothing.
      const provider = vcs.detect(normalizedPath);
      if (!provider || typeof provider.worktreeStatusArgs !== 'function') {
        return resolve({ ok: false, error: 'This folder is not under version control.' });
      }
      execFile(provider.bin, provider.worktreeStatusArgs(normalizedPath),
        { windowsHide: true }, (err, stdout, stderr) => {
          if (err) {
            // git names the directory it failed on, and the dialog puts this straight on screen — so the
            // path goes to the log and the user gets a sentence (`.claude/rules/main-process.md`, #444).
            ctx.log && ctx.log.warn && ctx.log.warn('[vcs] worktree status failed: ' + String(stderr || (err && err.message) || err).trim());
            return resolve({ ok: false, error: provider.label + ' could not read this worktree — see the log for what it said.' });
          }
          const dirty = stdout.split('\n').map(l => l.trimEnd()).filter(Boolean);
          resolve({ ok: true, dirty, total: dirty.length });
        });
    });
  });
}

module.exports = { init, registerIpc, stop, destroyAllVcsWindows, openDetailsWindow, openSessionDiffWindow, createScheduler, runStatusReal, readUntrackedDiff, readWorkingFile, fileVersions, _readConfig: readConfig, _scheduler: () => scheduler, _push: pushStatus, onStatus, followFolder, _followedCwds: followedCwds, _pollWanted: pollWanted };
