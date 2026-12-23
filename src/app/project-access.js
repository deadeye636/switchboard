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

/**
 * The compare key of a stored grant entry, or null when the network guard refuses it. A stored entry is data from a
 * blob (a hand edit, an old grant), so it may name a share, and `pathKey` stats: a refused entry is never handed to it.
 * It has no key, so it never matches a live source as a grant (the check, the listing); the writers compare it by
 * exact string only, which keeps it removable. A missing or throwing guard counts as refusing.
 */
function entryKey(entry, isForeign) {
  let foreign = true;
  try { foreign = typeof isForeign !== 'function' || !!isForeign(entry); } catch { foreign = true; }
  return foreign ? null : pathKey(entry);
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
//   windowUsable(window)   boolean  false for none, a destroyed window or a renderer that cannot take the ask;
//                          minimised or hidden is usable (the ask waits there, the taskbar entry flashes, O16)
//   askUser(opts)          Promise<{ response }>  the in-app box in the asked window (T7b): { window, message, detail,
//                          buttons, defaultId, cancelId, signal }; the answer is the index of the pressed button;
//                          a rejection means "not answered, not remembered" 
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

  const isForeign = (p) => (typeof ctx.isForeignNetworkFile === 'function' ? ctx.isForeignNetworkFile(p) : true);
  const listHas = (list, sourceKey) => sourceKey !== null && list.some(e => entryKey(e, isForeign) === sourceKey);
  const granted = (blob, kind, sourceKey) => listHas(readGrants(blob)[kind], sourceKey);

  function forCaller({ sourceProjectPath, callerTag, getWindow } = {}) {
    const tag = `[project-access] ${callerTag || 'caller'}`;
    const registration = nextRegistration++;
    const sourceOwner = settingsOwnerPath(sourceProjectPath);
    // Null for a source the network guard refuses: nothing is ever granted to it, and nothing stats it.
    const sourceKey = entryKey(sourceOwner, isForeign);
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
      if (secret && sourceKey !== null) own.handle = handleOf(sourceOwner, secret); // a refused source is never hashed (that stats it)
      rows.push(own);
      if (!secret) return rows;
      for (const row of projectList(ctx)) {
        const owner = settingsOwnerPath(row.path);
        if (pathKey(owner) === sourceKey) continue;
        const grants = readGrants(await readBlob(owner));
        const read = listHas(grants.read, sourceKey);
        const start = listHas(grants.start, sourceKey);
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

// ---------------------------------------------------------------------------------------------------------------
// The grant store, its write door and the IPC door (T4, spec 51 P3, P8, O3, O13). What `ctx` adds for `init`:
//   getProjectBlob(owner)             the stored settings blob of a project owner path (`settings.js` builds the key)
//   persistProjectBlob(owner, value)  settings.js's one door to disk (scrub, `projects-changed` push). It has no await,
//                                     so a grant write and a Save on the main process cannot interleave (P8).
//   getGlobalSettings()               the stored `global` blob (for `mcpAccessAsk`)
//   notifyAccessChanged()             optional: called after every stored grant change (`writeGrant`, `mcp-access-set`); main
//                                     sends `mcp-access-changed` to every window, because the settings window gets no `projects-changed`
//   projectStates / exists / isForeignNetworkFile / displayNames   the four members `projectList` takes
//   log
// Revocation doors (by design, not changed here): `delete-setting` on a `project:` key and a `set-setting` with a value that is no
// object replace the whole blob, so they revoke every grant of that project. They can only take access away, never give it.
// The grant has exactly ONE writer: this store. A project Save never carries it (`settings.js` re-attaches the stored
// one on every `project:` write), so the settings screen reads and writes it only through the doors below.
// ---------------------------------------------------------------------------------------------------------------

const MAX_GRANTS = 200; // sources per kind in one target's blob

const ASK_MODES = ['ask', 'refuse'];

/** The global `mcpAccessAsk` as a value: only 'ask' and 'refuse' exist; anything else (absent, wrong type) is 'ask'. */
function askModeOf(value) {
  return ASK_MODES.includes(value) ? value : 'ask';
}

function createAccessStore(ctx) {
  const log = (ctx && ctx.log) || { info() {}, warn() {}, debug() {} };

  const isForeign = (p) => {
    try { return typeof ctx.isForeignNetworkFile !== 'function' || !!ctx.isForeignNetworkFile(p); } catch { return true; }
  };
  const keyOf = (p) => pathKey(settingsOwnerPath(p));
  const ek = (e) => entryKey(e, isForeign);
  // Two entries are one when the strings are equal or both are allowed and share a key; a refused one is never stat-ed.
  const sameEntry = (a, b) => {
    if (a === b) return true;
    const ka = ek(a);
    return ka !== null && ka === ek(b);
  };
  const plainObject = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const blobOf = (owner) => plainObject(ctx.getProjectBlob(owner));

  /** The register row of a path as the owner key sees it, or null. The network guard comes before pathKey touches the disk. */
  function registeredOwner(p) {
    if (typeof p !== 'string' || !p || !path.isAbsolute(p) || isForeign(p)) return null;
    const want = keyOf(p);
    for (const [candidate, state] of entriesOf(ctx.projectStates())) {
      if (!candidate || !state || !state.registered || isForeign(candidate)) continue;
      if (keyOf(candidate) === want) return settingsOwnerPath(candidate);
    }
    return null;
  }

  function nameFor(p, names) {
    const shown = names.get(p);
    return typeof shown === 'string' && shown.trim() ? shown.trim() : folderNameOf(p);
  }

  /** Read-merge-write of the one key. `change(grants)` edits `{ read, start }` and returns false to refuse. */
  function updateGrants(owner, change) {
    const blob = blobOf(owner);
    const grants = readGrants(blob);
    const verdict = change(grants);
    if (verdict === false) return false;
    if (verdict === NO_CHANGE) return true; // nothing to store, so nothing is written or pushed
    const next = { ...blob };
    if (grants.read.length || grants.start.length) next.mcpAccess = { read: grants.read, start: grants.start };
    else delete next.mcpAccess;
    ctx.persistProjectBlob(owner, next);
    // The settings window gets no `projects-changed`, so a grant written while its page is open (Allow always, or the
    // page's own write from another window) is told on a channel of its own. Never worth failing a write for.
    try { if (typeof ctx.notifyAccessChanged === 'function') ctx.notifyAccessChanged(); } catch { /* a push is a courtesy */ }
    return true;
  }

  const NO_CHANGE = 'no-change';
  const setFlag = (list, sourceOwner, on) => {
    const at = list.findIndex(e => sameEntry(e, sourceOwner));
    if (on && at < 0) { if (list.length >= MAX_GRANTS) return false; list.push(sourceOwner); }
    if (!on && at >= 0) list.splice(at, 1);
    return true;
  };

  /**
   * The grant writer T3's "Allow always" calls: sets the flags named in `flags` (`{ read: true }` adds, `false` removes)
   * for `source` in the blob of `target`'s owner and touches nothing else. -> `{ ok: true }` | `{ ok: false }`.
   */
  function writeGrant(target, source, flags) {
    try {
      if (typeof target !== 'string' || typeof source !== 'string' || !path.isAbsolute(target) || !path.isAbsolute(source)) return { ok: false };
      const owner = settingsOwnerPath(target);
      const sourceOwner = settingsOwnerPath(source);
      if (isForeign(target) || isForeign(source)) return { ok: false };
      if (keyOf(owner) === keyOf(sourceOwner)) return { ok: false };
      const ok = updateGrants(owner, (grants) => {
        for (const kind of KINDS) {
          if (flags && typeof flags[kind] === 'boolean' && !setFlag(grants[kind], sourceOwner, flags[kind])) return false;
        }
        return true;
      });
      return { ok };
    } catch (err) {
      log.warn(`[project-access] a grant could not be written: ${err && err.code ? err.code : 'error'}`);
      return { ok: false };
    }
  }

  /**
   * The picker's rows: what ONE `projectList` call answers (O13), and with a `projectPath` also without that project
   * itself and without the sources already in its grants. Same spelling of one folder = same key (`pathKey`); a
   * network path is never touched (the guard runs first, `entryKey` answers null for it). An unlisted granted source
   * is not in `projectList`, so it is not offered either.
   */
  function projects(arg) {
    const rows = projectList(ctx);
    const own = arg && typeof arg.projectPath === 'string' && arg.projectPath ? arg.projectPath : null;
    const skip = new Set();
    if (own && path.isAbsolute(own) && !isForeign(own)) {
      skip.add(keyOf(own));
      const owner = registeredOwner(own);
      if (owner) {
        const grants = readGrants(blobOf(owner));
        for (const kind of KINDS) for (const e of grants[kind]) { const k = ek(e); if (k !== null) skip.add(k); }
      }
    }
    return rows
      .filter(row => !skip.size || !skip.has(keyOf(row.path)))
      .map(row => ({ path: row.path, label: row.name }));
  }

  /** The sources a target's blob names, with whether each is still in the project list. */
  function getAccess(projectPath) {
    const owner = registeredOwner(projectPath);
    if (!owner) return { ok: false, error: 'That project is not in the list.' };
    const grants = readGrants(blobOf(owner));
    const names = new Map(entriesOf(ctx.displayNames && ctx.displayNames()));
    const listed = new Set(projectList(ctx).map(row => keyOf(row.path)));
    const byKey = new Map();
    for (const kind of KINDS) {
      for (const e of grants[kind]) {
        const ke = ek(e);
        const k = ke === null ? '\0raw:' + e : ke;
        if (!byKey.has(k)) byKey.set(k, { path: e, label: nameFor(e, names), read: false, start: false, listed: ke !== null && listed.has(ke) });
        byKey.get(k)[kind] = true;
      }
    }
    return { ok: true, sources: [...byKey.values()] };
  }

  /**
   * Set both flags of one source on one target (a flag false is a removal; both false removes the entry). A source
   * outside the project list may be removed, never added; the target is never its own source.
   */
  function setAccess({ projectPath, sourcePath, read, start } = {}) {
    try {
      const owner = registeredOwner(projectPath);
      if (!owner) return { ok: false, error: 'That project is not in the list.' };
      if (typeof sourcePath !== 'string' || !sourcePath || !path.isAbsolute(sourcePath)) return { ok: false, error: 'That source is not a project.' };
      const wantRead = read === true;
      const wantStart = start === true;
      if (!wantRead && !wantStart) {
        // A removal matches the stored spelling too, so an entry the register no longer resolves can still go.
        const sk = isForeign(sourcePath) ? null : keyOf(sourcePath);
        const done = updateGrants(owner, (grants) => {
          let removed = 0;
          for (const kind of KINDS) {
            const kept = grants[kind].filter(e => e !== sourcePath && !(sk && ek(e) === sk));
            removed += grants[kind].length - kept.length;
            grants[kind] = kept;
          }
          return removed ? true : NO_CHANGE;
        });
        return { ok: done };
      }
      const sourceOwner = registeredOwner(sourcePath);
      const row = sourceOwner && projectList(ctx).find(r => keyOf(r.path) === keyOf(sourceOwner));
      if (!row) return { ok: false, error: 'That source is not a project in the list.' };
      if (keyOf(row.path) === keyOf(owner)) return { ok: false, error: 'A project cannot be its own source.' };
      const stored = settingsOwnerPath(row.path);
      const done = updateGrants(owner, (grants) => {
        // Both lists are rebuilt without the source and given it back where it is wanted: no duplicates by pathKey.
        for (const kind of KINDS) grants[kind] = grants[kind].filter(e => !sameEntry(e, stored));
        if (wantRead && !setFlag(grants.read, stored, true)) return false;
        if (wantStart && !setFlag(grants.start, stored, true)) return false;
        return true;
      });
      return done ? { ok: true } : { ok: false, error: 'Too many projects have access to this one.' };
    } catch (err) {
      log.warn(`[project-access] the access list could not be changed: ${err && err.code ? err.code : 'error'}`);
      return { ok: false, error: 'The access list could not be saved.' };
    }
  }

  /** The global `mcpAccessAsk` (O3), validated. */
  function mcpAccessAsk() {
    try {
      const blob = ctx.getGlobalSettings();
      return askModeOf(blob && typeof blob === 'object' ? blob.mcpAccessAsk : undefined);
    } catch { return 'ask'; }
  }

  return { writeGrant, projects, getAccess, setAccess, mcpAccessAsk };
}

let store = null;
let asks = null; // the ask's door to the window (`electronParts`), set by `wire`

function init(context) {
  store = createAccessStore(context);
}

/** What T3's ctx takes as `writeGrant`; valid after `init`. */
function writeGrant(target, source, flags) {
  return store ? store.writeGrant(target, source, flags) : { ok: false };
}

/** What T3's ctx takes as `mcpAccessAsk`; valid after `init`. */
function mcpAccessAsk() {
  return store ? store.mcpAccessAsk() : 'ask';
}

function registerIpc(ipc) {
  const unready = { ok: false, error: 'Project access is not available yet.' };
  // The answer to an ask the app drew in a window (T7b, O4). An unknown or settled id, or a window other than the one asked, is ignored.
  ipc.handle('project-access-answer', (event, id, response) => (asks ? asks.answer(event, id, response) : { ok: false }));
  ipc.handle('mcp-access-get', (_event, arg) => (store ? store.getAccess(arg && arg.projectPath) : unready));
  ipc.handle('mcp-access-set', (_event, arg) => (store ? store.setAccess(arg || {}) : unready));
  ipc.handle('mcp-access-projects', (_event, arg) => (store ? store.projects(arg) : []));
}

/**
 * The ask's door to the window (T7b, spec 51 O4, O14, O16). The question is drawn by the renderer of the window that
 * shows the caller's session (`dialogs/project-access-ask.js`), in the app's own dialog style:
 *   main -> renderer  `project-access-ask`         { id, title, message, detail, buttons }
 *   main -> renderer  `project-access-ask-cancel`  id            (closes the open box without answering)
 *   renderer -> main  `project-access-answer`      (id, index)   an `ipc.handle` in `registerIpc`
 * `askUser` flashes the taskbar entry when the window is not focused (no focus steal; the full attention path is
 * #807) and stops flashing when the ask settles. A minimised or hidden window is asked like any other: the box waits
 * in it and the caller's 45 s deadline keeps running. It REJECTS (not answered, so not remembered) when the window
 * or its renderer is gone, cannot be sent to, reloads or crashes while the ask is open. `signal` (deadline, release,
 * quit) sends the cancel push and settles with the cancel response. An answer counts only from the web contents the
 * ask was sent to, once, with an index that names a button.
 * `windowUsable` is false only for none, a destroyed window and a renderer that is gone, has crashed or is still loading
 * (its listener may not be bound yet; refusing at once beats a push that is lost).
 */
function electronParts({ log, newId } = {}) {
  const lg = log || { info() {}, warn() {}, debug() {} };
  const makeId = typeof newId === 'function' ? newId : () => crypto.randomUUID();
  const pending = new Map(); // id -> { contents, buttons, settle }

  const contentsOf = (window) => {
    try { return window && window.webContents ? window.webContents : null; } catch { return null; }
  };
  function windowUsable(window) {
    try {
      if (!window || window.isDestroyed()) return false;
      const wc = contentsOf(window);
      if (wc && ((typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || (typeof wc.isCrashed === 'function' && wc.isCrashed()))) return false;
      // A page still loading may not have bound its listener yet, so the push would be lost and the ask would wait for the deadline.
      if (wc && typeof wc.isLoading === 'function' && wc.isLoading()) return false;
      return true;
    } catch { return false; }
  }

  function askUser({ window, title, message, detail, buttons, cancelId, signal } = {}) {
    if (!windowUsable(window)) return Promise.reject(new Error('no window'));
    const wc = contentsOf(window);
    if (!wc || typeof wc.send !== 'function') return Promise.reject(new Error('no renderer'));
    const list = Array.isArray(buttons) ? buttons.map(String) : [];
    const cancel = Number.isInteger(cancelId) && cancelId >= 0 && cancelId < list.length ? cancelId : list.length - 1;
    const id = String(makeId());
    return new Promise((resolve, reject) => {
      let done = false;
      let flashed = false;
      const listeners = [];
      const on = (event, fn) => {
        try { if (typeof wc.on === 'function') { wc.on(event, fn); listeners.push([event, fn]); } } catch { /* a closing window */ }
      };
      const settle = (how) => {
        if (done) return;
        done = true;
        pending.delete(id);
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        for (const [event, fn] of listeners) { try { wc.removeListener(event, fn); } catch { /* gone */ } }
        if (flashed) { try { window.flashFrame(false); } catch { /* best effort */ } }
        how();
      };
      const refuse = (why) => settle(() => reject(new Error(why)));
      function onAbort() {
        settle(() => {
          try { if (!wc.isDestroyed()) wc.send('project-access-ask-cancel', id); } catch { /* the box dies with its window */ }
          resolve({ response: cancel });
        });
      }
      pending.set(id, {
        contents: wc,
        count: list.length,
        answer: (response) => settle(() => resolve({ response })),
      });
      // The page leaving (a reload, a navigation, a crash, the window closing) takes the box with it.
      on('did-start-navigation', (e) => { if (e && (e.isSameDocument || e.isMainFrame === false)) return; refuse('navigated'); });
      on('render-process-gone', () => refuse('renderer gone'));
      on('destroyed', () => refuse('window closed'));
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try { if (!window.isFocused()) { window.flashFrame(true); flashed = true; } } catch { /* a flash is a courtesy */ }
      try {
        wc.send('project-access-ask', { id, ...(title ? { title: String(title) } : {}), message: String(message || ''), detail: String(detail || ''), buttons: list });
      } catch (err) {
        lg.warn(`[project-access] the ask could not be sent: ${err && err.name}`);
        refuse('send failed');
      }
    });
  }

  /** The renderer's answer. `event.sender` must be the web contents the ask went to. */
  function answer(event, id, response) {
    const entry = typeof id === 'string' ? pending.get(id) : null;
    if (!entry || !event || event.sender !== entry.contents) return { ok: false };
    if (!Number.isInteger(response) || response < 0 || response >= entry.count) return { ok: false };
    entry.answer(response);
    return { ok: true };
  }
  return { askUser, windowUsable, answer };
}

/**
 * The one wiring point `main.js` calls (spec 51, T7): hands the store its inputs (`init`), makes the per-install
 * secret once (O15) and builds the access module and the ask's door to the window (`electronParts`). A secret that cannot be made disables cross-project access (`forCaller`
 * answers null, so no registration gets a check and a `project` argument is refused) with one warning that carries the
 * error code and no path; the grant doors and the own project keep working. Answers `{ forCaller, shutdown }`.
 * ctx: dataDir, db accessors (getProjectBlob, persistProjectBlob, getGlobalSettings, projectStates, displayNames),
 * exists, isForeignNetworkFile, isQuitting, log, and optionally setTimer/clearTimer/handleSecret.
 */
function wire(ctx) {
  const log = ctx.log || { info() {}, warn() {}, debug() {} };
  const shared = {
    projectStates: ctx.projectStates,
    displayNames: ctx.displayNames,
    exists: ctx.exists || ((p) => fs.existsSync(p)),
    isForeignNetworkFile: ctx.isForeignNetworkFile,
  };
  init({
    getProjectBlob: ctx.getProjectBlob,
    persistProjectBlob: ctx.persistProjectBlob,
    getGlobalSettings: ctx.getGlobalSettings,
    notifyAccessChanged: ctx.notifyAccessChanged,
    ...shared,
    log,
  });
  // The door to the window is lent to the other questions an agent can raise (`consent.js`, #952), secret or not.
  const parts = electronParts({ log });
  asks = parts;
  let secret;
  try {
    secret = (ctx.handleSecret || handleSecret)(ctx.dataDir);
  } catch (err) {
    log.warn(`[project-access] cross-project access is off: no handle secret (${(err && err.code) || (err && err.name) || 'error'})`);
    return { forCaller: () => null, shutdown() {}, door: parts };
  }
  const access = createProjectAccess({
    secret,
    getProjectBlob: ctx.getProjectBlob,
    mcpAccessAsk,
    writeGrant,
    askUser: parts.askUser,
    windowUsable: parts.windowUsable,
    isQuitting: ctx.isQuitting,
    setTimer: ctx.setTimer,
    clearTimer: ctx.clearTimer,
    ...shared,
    log,
  });
  return { forCaller: (opts) => access.forCaller(opts), shutdown: () => access.shutdown(), door: parts };
}

module.exports = {
  projectList, readGrants, handleSecret, handleOf, resolve, folderNameOf, SECRET_FILE,
  createProjectAccess, REFUSAL, ASK_TIMEOUT_MS, MAX_PENDING, BUTTONS,
  createAccessStore, entryKey, askModeOf, MAX_GRANTS, init, registerIpc, writeGrant, mcpAccessAsk, electronParts, wire,
};
