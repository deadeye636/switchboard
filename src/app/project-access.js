'use strict';
// Cross-project MCP access: the pure core (#918, spec 51).
//
// What a session may reach in ANOTHER project is decided here and nowhere else: the one project-list rule
// (`projectList`, spec 51 O13), the grant a target keeps for a source (`readGrants`), the opaque handle a
// model names a target by (`handleOf`) and the lookup from what the model sent to one project (`resolve`).
//
// Electron-free, db-free, names no backend. The world arrives through `ctx`, so a test needs no fs and no
// database:
//   projectStates()        => Map | object  path -> { registered, hidden, autoHidden }
//   exists(path)           => boolean       the folder is there
//   isForeignNetworkFile(path) => boolean   a network path is refused before any stat (#780)
//   displayNames()         => Map | object  path -> display name
//
// A target is never a path the model composes (P2): `resolve` looks only at the rows `projectList` answers.
// Every path compare goes through `pathKey` (reflex 13); the target's owner is `settingsOwnerPath` (reflex 17),
// and nothing here assembles `project:<path>` by hand.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathKey } = require('./path-containment');
const { worktreeRootOf, settingsOwnerPath } = require('../shared/worktree-path');

const HANDLE_RE = /^p-[0-9a-f]{12}$/;

function entriesOf(source) {
  if (!source) return [];
  if (source instanceof Map) return [...source.entries()];
  if (typeof source === 'object') return Object.entries(source);
  return [];
}

function folderNameOf(p) {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || String(p || '');
}

/**
 * The one project-list rule (O13): registered, not hidden by the user, folder present, not a worktree.
 * Auto-hidden projects are INCLUDED. A path the network guard refuses counts as missing and is never stat-ed.
 * Any failure reading the register answers an empty list.
 *
 * @returns {Array<{path: string, name: string}>} sorted by name
 */
function projectList(ctx) {
  try {
    // Without the network guard nothing is listed: a missing guard must not let a share be touched.
    if (typeof ctx.isForeignNetworkFile !== 'function') return [];
    const names = new Map(entriesOf(ctx.displayNames && ctx.displayNames()));
    const rows = [];
    for (const [p, state] of entriesOf(ctx.projectStates())) {
      if (!p || !state || !state.registered || state.hidden) continue;
      // The guard comes before anything that may touch the disk, `pathKey` included.
      if (ctx.isForeignNetworkFile(p)) continue;
      // Lexical: a worktree path names a root other than itself; the main checkout names none.
      if (worktreeRootOf(p)) continue;
      if (!ctx.exists(p)) continue;
      const shown = names.get(p);
      rows.push({ path: p, name: typeof shown === 'string' && shown.trim() ? shown.trim() : folderNameOf(p) });
    }
    rows.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
    return rows;
  } catch {
    return [];
  }
}

/**
 * The grants a project's blob holds: `{ read: [paths], start: [paths] }`. A malformed value grants nothing.
 *
 * @param {object|null|undefined} blob  the target's own settings blob
 */
function readGrants(blob) {
  const none = { read: [], start: [] };
  const raw = blob && typeof blob === 'object' ? blob.mcpAccess : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return none;
  // Per entry: a malformed entry is dropped, the rest of the list still grants. A relative entry is malformed,
  // because resolving it would depend on the main process's working directory.
  const list = (v) => (Array.isArray(v) ? v.filter(e => typeof e === 'string' && e.trim() && path.isAbsolute(e)) : []);
  return { read: list(raw.read), start: list(raw.start) };
}

const SECRET_FILE = 'project-handle.key';
const SECRET_BYTES = 32;

/**
 * The per-install secret the handles are keyed with (spec 51 O15). Read from `<dataDir>/project-handle.key`, created
 * once when it is missing or unusable. A secret nobody else reads, so it is not a file a CLI reads (reflex 11 does
 * not apply). Throws when it can be neither read nor made: no secret, no handles. The caller logs the throw and never
 * passes its text on (it names the data folder).
 *
 * The key is written complete into a fresh temp file (exclusive create, mode 0600 — on Windows the data folder's ACL
 * is what protects it) and then LINKED to its name, which fails if the name exists. So the name never shows a
 * half-written key, and of two processes racing on an empty folder the second takes the first one's key. An unusable
 * file is unlinked first, so the new key never inherits its permissions. Where hard links are not supported the
 * temp file is renamed instead (a race there can still leave two keys; it fails closed: old handles stop resolving).
 */
function handleSecret(dataDir, fsImpl = fs) {
  const file = path.join(dataDir, SECRET_FILE);
  const read = () => {
    try {
      const hex = String(fsImpl.readFileSync(file, 'utf8')).trim();
      return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
    } catch { return null; }
  };
  const have = read();
  if (have) return have;
  const fresh = crypto.randomBytes(SECRET_BYTES);
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fsImpl.writeFileSync(temp, fresh.toString('hex'), { flag: 'wx', mode: 0o600 });
  const place = () => {
    try {
      fsImpl.linkSync(temp, file);
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') return false;
      if (err && (err.code === 'EPERM' || err.code === 'ENOTSUP' || err.code === 'ENOSYS')) {
        fsImpl.renameSync(temp, file);
        return true;
      }
      throw err;
    }
  };
  try {
    if (place()) return fresh;
    const raced = read();
    if (raced) return raced;
    try { fsImpl.unlinkSync(file); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
    if (place()) return fresh;
    const again = read();
    if (again) return again;
    throw new Error('project handle key could not be placed');
  } finally {
    try { fsImpl.unlinkSync(temp); } catch { /* renamed away, or already gone */ }
  }
}

/**
 * The opaque id a model names a project by: `p-` and 12 hex digits of an HMAC-SHA-256 over the owner's `pathKey`,
 * keyed with the per-install secret (O15), so a model cannot confirm a guessed path by hashing it itself.
 * Stable on this machine while the project stays where it is, and says nothing about the path.
 */
function handleOf(ownerPath, secret) {
  if (!secret || !secret.length) throw new Error('project handle needs the per-install secret');
  const key = pathKey(ownerPath);
  return 'p-' + crypto.createHmac('sha256', secret).update(key).digest('hex').slice(0, 12);
}

/**
 * Find the one project a `ref` (a handle or an exact name) names, among the rows `projectList` answered.
 * A name matches the display name or the folder name, case-insensitively; none or two projects is a failure.
 * A path is never a ref: nothing here compares one.
 *
 * @param {Buffer} secret  the per-install secret (`handleSecret`)
 * @returns {{ok: true, path: string, name: string, owner: string, handle: string}|{ok: false}}
 */
function resolve(ref, rows, secret) {
  const fail = { ok: false };
  const text = typeof ref === 'string' ? ref.trim() : '';
  if (!text || !Array.isArray(rows) || !secret || !secret.length) return fail;
  const found = new Map();
  const add = (row) => { found.set(pathKey(settingsOwnerPath(row.path)), row); };
  if (HANDLE_RE.test(text.toLowerCase())) {
    const want = text.toLowerCase();
    for (const row of rows) if (handleOf(settingsOwnerPath(row.path), secret) === want) add(row);
  }
  if (found.size === 0) {
    const want = text.toLowerCase();
    for (const row of rows) {
      if (String(row.name || '').toLowerCase() === want || folderNameOf(row.path).toLowerCase() === want) add(row);
    }
  }
  if (found.size !== 1) return fail;
  const row = [...found.values()][0];
  const owner = settingsOwnerPath(row.path);
  return { ok: true, path: row.path, name: row.name, owner, handle: handleOf(owner, secret) };
}

// ---------------------------------------------------------------------------------------------------------------
// The check and the ask (T3). What `ctx` adds to the four members above:
//   secret                 Buffer   the per-install secret; missing = every cross-project call refuses (O15)
//   getProjectBlob(owner)  object   the target's settings blob, read NOW on every check
//   mcpAccessAsk()         string   the global 'ask' (default) | 'refuse' (O3)
//   windowUsable(window)   boolean  false for none, destroyed, minimised or not visible
//   askUser(opts)          Promise<{ response }>  main's native box (T7): { window, message, detail, buttons,
//                          defaultId, cancelId, signal }; the answer is the index of the pressed button
//   writeGrant(target, source, { read?, start? }) => true | { ok } | Promise of either (T4)
//   isQuitting()           boolean
//   setTimer(fn, ms) / clearTimer(t)   the clock, as `child-runner.js` takes it; no clock of its own is read
//   log                    { info, warn, debug }
// ---------------------------------------------------------------------------------------------------------------

const REFUSAL = 'No access to that project.';
const KINDS = ['read', 'start'];
const ASK_TIMEOUT_MS = 45000;
const MAX_PENDING = 5;
// Button order is the contract with `askUser`: the answer is an index into this list. Deny is the default and Escape.
const BUTTONS = ['Allow for this session', 'Allow always', 'Deny'];
const DENY_INDEX = 2;

function createProjectAccess(ctx) {
  const log = (ctx && ctx.log) || { info() {}, warn() {}, debug() {} };
  const secret = ctx && ctx.secret && ctx.secret.length ? ctx.secret : null;
  const setTimer = (fn, ms) => {
    if (typeof ctx.setTimer === 'function') return ctx.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const clearTimer = (t) => { if (t) (typeof ctx.clearTimer === 'function' ? ctx.clearTimer(t) : clearTimeout(t)); };
  const quitting = () => typeof ctx.isQuitting === 'function' && !!ctx.isQuitting();

  // One box at a time in the app, at most MAX_PENDING asks outstanding (the one showing included).
  const queue = [];
  let active = null;
  let down = false;
  let nextRegistration = 1;
  // `${registration}|${target key}|${kind}` -> the one ask calls on that triple share.
  const inflight = new Map();

  async function pump() {
    if (active) return;
    const job = queue.shift();
    if (!job) return;
    active = job;
    let out;
    try { out = await job.run(job); } catch (err) { log.warn(`[project-access] the question failed: ${err && err.name}`); out = 'fail'; }
    active = null;
    job.done(out);
    pump();
  }

  function enqueue(job) {
    if (down) return Promise.resolve('quitting');
    if (queue.length + (active ? 1 : 0) >= MAX_PENDING) return Promise.resolve('queue-full');
    return new Promise((done) => { job.done = done; queue.push(job); pump(); });
  }

  /** End one job from outside the pump: a queued one leaves the queue, the one showing has its box aborted. */
  function endJob(job, outcome) {
    const i = queue.indexOf(job);
    if (i >= 0) { queue.splice(i, 1); job.done(outcome); return; }
    if (job.abort) job.abort();
  }

  /** Refuse what is waiting and close the box that shows. After this nothing is asked. */
  function shutdown() {
    down = true;
    if (active && active.abort) active.abort();
    for (const job of queue.splice(0)) job.done('quitting');
  }

  const nameOf = (p) => {
    try {
      const shown = new Map(entriesOf(ctx.displayNames && ctx.displayNames())).get(p);
      if (typeof shown === 'string' && shown.trim()) return shown.trim();
    } catch { /* the folder name is enough */ }
    return folderNameOf(p);
  };

  function wording(kind, callerName, target) {
    const who = `${callerName}`;
    const what = `${target.name} (folder ${folderNameOf(target.path)})`;
    if (kind === 'read') {
      return {
        message: `Let sessions of ${who} read the sessions and handoffs of ${what}?`,
        detail: 'Their text goes to the vendor of the calling agent.',
      };
    }
    return {
      message: `Let sessions of ${who} start a review or a task in ${what}?`,
      detail: 'It reads the project and, for a task, changes a worktree of it. The prompt and the files it reads go to the target backend\'s vendor.',
    };
  }

  const granted = (blob, kind, sourceKey) => readGrants(blob)[kind].some(e => pathKey(e) === sourceKey);

  function forCaller({ sourceProjectPath, callerTag, getWindow } = {}) {
    const tag = `[project-access] ${callerTag || 'caller'}`;
    const registration = nextRegistration++;
    const sourceOwner = settingsOwnerPath(sourceProjectPath);
    const sourceKey = pathKey(sourceOwner);
    const answers = new Map(); // `${target key}|${kind}` -> 'session' | 'deny'
    let released = false;
    const jobs = new Set(); // this registration's asks in flight

    const refuse = (cause, kind, name) => {
      log.info(`${tag} refused (${cause}): kind=${kind}${name ? ` target=${name}` : ''}`);
      return { ok: false, isError: true, text: REFUSAL };
    };

    async function readBlob(owner) {
      try { return await ctx.getProjectBlob(owner); } catch { return null; }
    }

    function askOnce(target, kind) {
      const targetKey = pathKey(target.owner);
      const memo = `${targetKey}|${kind}`;
      const key = `${registration}|${memo}`;
      if (inflight.has(key)) return inflight.get(key);
      // The bound is per CALL, from the moment it is queued (Pi's tool call times out at 60 s, spec 51): it covers
      // the wait in the queue, the box and the grant write. Calls sharing this ask share its deadline.
      const job = { timedOut: false, abort: null, done: null, finished: false, expire: null };
      const deadline = new Promise((res) => { job.expire = res; });
      job.run = async () => {
        if (quitting()) return 'quitting';
        if (released) return 'released';
        if (job.timedOut) return 'timeout';
        const window = typeof getWindow === 'function' ? getWindow() : null;
        if (!window || !ctx.windowUsable(window)) return 'no-window';
        // The world may have moved while this waited its turn: re-read the grant and the switch.
        if (granted(await readBlob(target.owner), kind, sourceKey)) return 'granted';
        if (typeof ctx.mcpAccessAsk === 'function' && ctx.mcpAccessAsk() === 'refuse') return 'asking is off';
        if (down || quitting()) return 'quitting';
        if (released) return 'released';
        if (job.timedOut) return 'timeout';
        const ac = new AbortController();
        // The box is raced against its own end as well as the signal: an `askUser` that ignored the abort would
        // otherwise hold the one queue slot for the life of the app.
        let stop;
        const stopped = new Promise((res) => { stop = () => res(null); });
        job.abort = () => { ac.abort(); stop(); };
        let answer = null;
        try {
          answer = await Promise.race([
            Promise.resolve(ctx.askUser({
              window,
              ...wording(kind, nameOf(sourceOwner), target),
              buttons: BUTTONS.slice(),
              defaultId: DENY_INDEX,
              cancelId: DENY_INDEX,
              signal: ac.signal,
            })),
            stopped,
            deadline.then(() => null),
          ]);
        } catch {
          return 'fail';
        }
        if (down || quitting()) return 'quitting';
        if (released) return 'released';
        // An abort and Escape both come back as the cancel response, so only the flag tells a timeout.
        if (job.timedOut) return 'timeout';
        const idx = answer && answer.response;
        if (idx === 0) return 'session';
        if (idx === 1) {
          let wrote;
          try { wrote = await Promise.race([Promise.resolve(ctx.writeGrant(target.owner, sourceOwner, { [kind]: true })), deadline]); } catch { wrote = false; }
          if (job.timedOut) return 'timeout';
          // A released registration's call does not pass, even when the grant the user chose was written.
          if (released) return 'released';
          if (wrote === true || (wrote && wrote.ok === true)) return 'always';
          log.warn(`${tag} the grant could not be written: kind=${kind} target=${target.name}`);
          return 'write-failed';
        }
        return 'deny';
      };
      const promise = enqueue(job).then((out) => {
        job.finished = true;
        clearTimer(timer);
        jobs.delete(job);
        inflight.delete(key);
        if (!released) {
          if (out === 'session') answers.set(memo, 'session');
          else if (out === 'deny') answers.set(memo, 'deny');
        }
        return out;
      });
      const timer = setTimer(() => {
        if (job.finished) return;
        job.timedOut = true;
        job.expire('timeout');
        endJob(job, 'timeout');
      }, ASK_TIMEOUT_MS);
      jobs.add(job);
      inflight.set(key, promise);
      return promise;
    }

    /**
     * May this caller `kind` ('read' | 'start') the project `ref` names? An omitted `ref` is the caller's own
     * project. Answers `{ ok: true, path, name, owner }` or `{ ok: false, isError: true, text: REFUSAL }`.
     */
    async function check(kind, ref) {
      if (!KINDS.includes(kind)) return refuse('bad kind', String(kind).slice(0, 20));
      // O11: the same owner needs no grant, and needs no secret either.
      if (ref === undefined || ref === null || ref === '') {
        return { ok: true, path: sourceProjectPath, name: nameOf(sourceOwner), owner: sourceOwner };
      }
      if (!secret) return refuse('no secret', kind);
      const hit = resolve(ref, projectList(ctx), secret);
      if (!hit.ok) return refuse('no such project, or ambiguous', kind);
      if (pathKey(hit.owner) === sourceKey) return { ok: true, path: hit.path, name: hit.name, owner: hit.owner };
      const target = { path: hit.path, name: hit.name, owner: hit.owner };
      const pass = { ok: true, ...target };
      const blob = await readBlob(hit.owner);
      if (granted(blob, kind, sourceKey)) return pass;
      const remembered = answers.get(`${pathKey(hit.owner)}|${kind}`);
      if (remembered === 'session') return pass;
      if (remembered === 'deny') return refuse('denied earlier', kind, hit.name);
      if (typeof ctx.mcpAccessAsk === 'function' && ctx.mcpAccessAsk() === 'refuse') return refuse('asking is off', kind, hit.name);
      if (released) return refuse('registration ended', kind, hit.name);
      const out = await askOnce(target, kind);
      if (out === 'session' || out === 'always' || out === 'granted') return pass;
      return refuse(out, kind, hit.name);
    }

    /** The caller's own project, then every project whose grants name the caller (read or start). O7. */
    async function listProjects() {
      const rows = [];
      const own = { name: nameOf(sourceOwner), own: true, read: true, start: true };
      if (secret) own.handle = handleOf(sourceOwner, secret);
      rows.push(own);
      if (!secret) return rows;
      for (const row of projectList(ctx)) {
        const owner = settingsOwnerPath(row.path);
        if (pathKey(owner) === sourceKey) continue;
        const grants = readGrants(await readBlob(owner));
        const read = grants.read.some(e => pathKey(e) === sourceKey);
        const start = grants.start.some(e => pathKey(e) === sourceKey);
        if (!read && !start) continue;
        rows.push({ handle: handleOf(owner, secret), name: row.name, own: false, read, start });
      }
      return rows;
    }

    /** The registration ended: its in-memory answers go. */
    function release() {
      released = true;
      answers.clear();
      // Its asks end with it: queued ones refuse without a box, the box on screen is closed, nothing is written.
      for (const job of [...jobs]) endJob(job, 'released');
    }

    return { listProjects, check, release };
  }

  return { forCaller, shutdown };
}

module.exports = {
  projectList, readGrants, handleSecret, handleOf, resolve, folderNameOf, SECRET_FILE,
  createProjectAccess, REFUSAL, ASK_TIMEOUT_MS, MAX_PENDING, BUTTONS,
};
