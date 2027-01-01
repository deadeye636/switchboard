'use strict';
// docs-reader.js — the reader behind the `docs` MCP tools (#973, spec 59): one per registration, project-scoped, read-only.
// Free of Electron and of the app database. The tools (`src/servers/docs-tools.js`) get `search`, `section`,
// `outline` and `release`. The project's settings page asks `status` over one IPC channel (`get-docs-status`), the session line
// of a running session over another (`get-session-docs-status`, #996): the readers of the launches that were given the tools.
//
// The work happens in `src/workers/docs-worker.js`, one worker per project root, shared by every reader of that root. It
// starts with the first call, ends when idle for IDLE_MS or when its last reader is released, and `stop()` ends all of them
// in the teardown before the database closes. A worker that crashes or does not answer in time is dropped: that call gets a
// plain sentence, the next one a new worker.
//
// REFUSALS are decided here before the worker sees anything: a project on a network share nobody added, and a file name that
// is absolute, leaves the project or is not a documentation file. The project's own links are resolved here, one `lstat`/`readlink` at a
// time and asynchronously, so a link that leads to a share is refused before anything follows it. Nothing on this thread reads
// the disk synchronously. Which files exist, the links below the root and the real-path containment are the worker's (its
// header has the rule). No answer holds an absolute path or an error message.

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { isForeignNetworkPath, networkShareOf } = require('./network-path');
const docsFolders = require('./docs-folders');
const { DOCS_LIMITS } = require('../shared/docs-limits');

const WORKER_FILE = path.join(__dirname, '..', 'workers', 'docs-worker.js');
const RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 });
const TIMEOUT_MS = 15000;   // without a sign of life from the worker; it gives one every second while it reads files
const MAX_WAIT_FACTOR = 3;   // times the time limit: the longest a call waits, whatever signs of life come; the worker goes on
const IDLE_MS = 5 * 60 * 1000;
const MAX_FILE_NAME_CHARS = 1024;
const MAX_LINK_HOPS = 40;
const END_GRACE_MS = 500;   // for a worker to end by itself, and with it the program it waits for

const MSG = Object.freeze({
  noProject: 'This session has no project, so there is no documentation to read.',
  network: 'The documentation of a project on this network share is not read.',
  badFile: 'Name a documentation file of this project (.md, .markdown, .rst) by its relative path, as searchDocs gives it.',
  'not-found': 'No such documentation file in this project.',
  'left-out-tooLarge': 'This file is left out: it is over the size limit for one file. Read it as a file.',
  'left-out-overTotal': 'This file is left out: the documentation is over the total size limit. Read it as a file.',
  'left-out-overFiles': 'This file is left out: the project has more documentation files than the limit. Read it as a file.',
  'left-out-excluded': 'This file is left out: the settings exclude its folder from the documentation tools. Read it as a file.',
  'left-out-unreadable': 'This file could not be read.',
  'no-section': 'No section at this line.',
  failed: 'The documentation could not be read. Try again.',
  timeout: 'Reading the documentation took too long and was stopped. Try again.',
  closed: 'The documentation tools are closed.',
  unknownProject: 'That project is not on the list.',
});

let ctx = {};
let stopped = false;
let nextId = 1;
const pool = new Map();   // root key -> { root, users: Set, worker, pending: Map<id, { finish, arm }>, idle }
const offered = new Set();   // the readers of running sessions that were given the tools, oldest first

function init(context) {
  stop();
  ctx = context || {};
  stopped = false;
}

function debug(msg) { if (ctx.log && typeof ctx.log.debug === 'function') ctx.log.debug(`[docs-reader] ${msg}`); }

const refused = (code) => ({ ok: false, text: MSG[code] || MSG.failed });

function foreign(p) {
  return typeof ctx.isForeignNetworkPath === 'function' ? ctx.isForeignNetworkPath(p) : isForeignNetworkPath(p, []);
}

/** The project-relative '/' path a caller named, or null when it is not one. Lexical only. */
function relativeMarkdown(file) {
  if (typeof file !== 'string' || !file || file.length > MAX_FILE_NAME_CHARS || file.includes('\0')) return null;
  if (networkShareOf(file)) return null;
  const rel = file.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null;
  if (rel.split('/').some((p) => !p || p === '.' || p === '..')) return null;
  return /\.(md|markdown|rst)$/i.test(rel) ? rel : null;
}

// --- the workers --------------------------------------------------------------------------------------

function defaultCreateWorker(workerData, resourceLimits) {
  return new Worker(WORKER_FILE, { workerData, resourceLimits });
}

/** Ends an entry's worker and answers every open call with `code`. The entry stays: the next call starts a new worker. */
function endWorker(entry, code) {
  clearTimeout(entry.idle);
  const worker = entry.worker;
  entry.worker = null;
  const open = [...entry.pending.values()];
  entry.pending.clear();
  for (const { finish } of open) finish({ code });
  if (!worker) return Promise.resolve();
  // Asked to end first, so it kills the program it waits for; ended from here when it does not answer.
  return new Promise((resolve) => {
    let grace = null;
    const done = () => { clearTimeout(grace); resolve(); };
    const terminate = () => { try { Promise.resolve(worker.terminate()).then(done, done); } catch { done(); } };
    worker.once('exit', done);
    grace = setTimeout(terminate, END_GRACE_MS);
    if (grace.unref) grace.unref();
    try { worker.postMessage({ end: true }); } catch { terminate(); }
  });
}

function workerOf(entry) {
  if (entry.worker) return entry.worker;
  const create = ctx.createWorker || defaultCreateWorker;
  const worker = create({ docsRoot: entry.root }, RESOURCE_LIMITS);
  entry.worker = worker;
  // Late events of a worker already dropped belong to nobody.
  const gone = () => { if (entry.worker === worker) { debug('the worker ended on its own'); endWorker(entry, 'failed'); } };
  worker.on('message', (m) => {
    if (m && m.alive && entry.worker === worker) { for (const waiting of entry.pending.values()) waiting.arm(); return; }
    const call = m && entry.worker === worker && entry.pending.get(m.id);
    if (!call) return;
    entry.pending.delete(m.id);
    // An answer is a sign of life: the calls still waiting get their whole time from here.
    for (const waiting of entry.pending.values()) waiting.arm();
    call.finish(m.failed || !m.result ? { code: 'failed' } : { result: m.result });
  });
  worker.on('error', gone);
  worker.on('exit', gone);
  return worker;
}

/** One request to the entry's worker: `{ result }` or `{ code }`. Never rejects. */
function ask(entry, op, args, settings) {
  return new Promise((resolve) => {
    clearTimeout(entry.idle);
    const id = nextId++;
    let timer = null;
    let last = null;
    const limit = ctx.timeoutMs || TIMEOUT_MS;
    const finish = (outcome) => {
      clearTimeout(timer);
      clearTimeout(last);
      resolve(outcome);
      if (!entry.pending.size && entry.worker) {
        clearTimeout(entry.idle);
        entry.idle = setTimeout(() => endWorker(entry, 'failed'), ctx.idleMs || IDLE_MS);
        if (entry.idle.unref) entry.idle.unref();
      }
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        entry.pending.delete(id);
        debug('a request timed out');
        endWorker(entry, 'failed');
        finish({ code: 'timeout' });
      }, limit);
      if (timer.unref) timer.unref();
    };
    try {
      const worker = workerOf(entry);
      entry.pending.set(id, { finish, arm });
      arm();
      // The worker answers others, so it stays: only this call is given up.
      last = setTimeout(() => {
        entry.pending.delete(id);
        debug('a request waited too long');
        finish({ code: 'timeout' });
      }, limit * MAX_WAIT_FACTOR);
      if (last.unref) last.unref();
      worker.postMessage({ id, op, args, ...settings });
    } catch {
      entry.pending.delete(id);
      endWorker(entry, 'failed');
      finish({ code: 'failed' });
    }
  });
}

// --- the project's folder -----------------------------------------------------------------------------

/**
 * The project folder with every link in it resolved: `{ path }`, or `{ code }`. A link's target is asked the network question
 * before anything goes there.
 */
async function resolveLinks(folder) {
  let current = path.resolve(folder);
  try {
    for (let hops = 0; hops <= MAX_LINK_HOPS;) {
      const { root } = path.parse(current);
      const parts = current.slice(root.length).split(path.sep).filter(Boolean);
      let at = root;
      let followed = false;
      for (let i = 0; i < parts.length && !followed; i++) {
        at = path.join(at, parts[i]);
        if (!(await fs.promises.lstat(at)).isSymbolicLink()) continue;
        const target = path.resolve(path.dirname(at), await fs.promises.readlink(at));
        if (foreign(target)) return { code: 'network' };
        current = path.join(target, ...parts.slice(i + 1));
        followed = true;
        hops++;
      }
      if (!followed) return { path: current };
    }
  } catch { /* gone, or not to be looked at */ }
  return { code: 'failed' };
}

/**
 * What the settings say for this project now (`ctx.docsSettings`), as stored: the folders it names, the folders it excludes and
 * the limits. The worker decides what of it holds.
 */
function requestSettings(projectPath) {
  let stored = null;
  try { stored = typeof ctx.docsSettings === 'function' ? ctx.docsSettings(projectPath) : null; } catch { stored = null; }
  const list = (key) => (Array.isArray(stored?.[key]) ? stored[key].slice(0, docsFolders.MAX_FOLDERS * 2) : []);
  return {
    folders: list(docsFolders.SETTING_KEY),
    exclude: list(docsFolders.EXCLUDE_KEY),
    limits: stored ? Object.fromEntries(DOCS_LIMITS.map(({ key }) => [key, stored[key]])) : null,
  };
}

/**
 * The folders a settings page wants to save: `{ ok, folders }` normalized, or `{ ok: false, text }`. A folder that is not
 * there yet is accepted, the status line says it is missing. One reached through a link is not.
 */
async function checkFolders(projectPath, list) {
  if (typeof projectPath !== 'string' || !projectPath || !path.isAbsolute(projectPath)) return refused('unknownProject');
  if (foreign(projectPath)) return refused('network');
  const found = await resolveLinks(projectPath);
  if (found.code === 'network') return refused('network');
  let listed = false;
  try { listed = typeof ctx.projectAllowed === 'function' && ctx.projectAllowed(path.resolve(projectPath)) === true; } catch { listed = false; }
  if (!listed) return refused('unknownProject');
  if (!Array.isArray(list)) return { ok: false, text: 'The documentation folders were not understood.' };
  if (list.length > docsFolders.MAX_FOLDERS) return { ok: false, text: `At most ${docsFolders.MAX_FOLDERS} documentation folders.` };
  for (const entry of list) {
    const { folder, problem } = docsFolders.normalizeFolder(entry);
    // A project folder that is gone has nothing to look at: the names count, and every read checks the disk again.
    const wrong = problem || (found.path ? await folderProblem(found.path, folder) : '');
    if (wrong) return { ok: false, text: wrong };
  }
  return { ok: true, folders: docsFolders.normalizeFolders(list).folders };
}

/** The folders a settings page wants to exclude, in either scope: the same answer. Names only, the disk is not asked. */
function checkExclude(list) {
  if (!Array.isArray(list)) return { ok: false, text: 'The excluded folders were not understood.' };
  if (list.length > docsFolders.MAX_FOLDERS) return { ok: false, text: `At most ${docsFolders.MAX_FOLDERS} excluded folders.` };
  for (const entry of list) {
    const { problem } = docsFolders.normalizeFolder(entry, { excluded: true });
    if (problem) return { ok: false, text: problem };
  }
  return { ok: true, folders: docsFolders.normalizeFolders(list).folders };
}

/** What the disk says against a named folder, or ''. One step at a time, so no link is followed. */
async function folderProblem(root, folder) {
  const say = (why) => `Documentation folder "${folder}": ${why}`;
  let at = root;
  try {
    for (const part of folder.split('/')) {
      at = path.join(at, part);
      const st = await fs.promises.lstat(at);
      if (st.isSymbolicLink()) return say('it is reached through a link, which is not followed.');
      if (!st.isDirectory()) return say('this is a file, not a folder.');
    }
    const real = await fs.promises.realpath(at);
    return docsFolders.inGitFolder(await fs.promises.realpath(root), real) ? say('the .git folder is never read.') : '';
  } catch (err) {
    return err.code === 'ENOENT' ? '' : say('it could not be looked at.');
  }
}

// --- the readers --------------------------------------------------------------------------------------

/**
 * One registration's reader: `search`, `section`, `outline`, `status`, each `{ ok, … }` or `{ ok: false, text }`, and `release`.
 * The launch calls `offered` once its CLI was really given the tools; `sessionId` answers the id the session has now.
 */
function createDocsReader({ projectPath, sessionId } = {}) {
  const user = {};
  let entry = null;
  let released = false;

  /** Leaves the pool entry; its worker ends with its last reader, open calls answered with `code`. */
  function leave(code) {
    const mine = entry;
    entry = null;
    if (!mine) return;
    mine.users.delete(user);
    if (mine.users.size) return;
    if (pool.get(mine.key) === mine) pool.delete(mine.key);
    endWorker(mine, code);
  }

  async function call(op, args) {
    if (released || stopped) return refused('closed');
    if (typeof projectPath !== 'string' || !projectPath || !path.isAbsolute(projectPath)) return refused('noProject');
    if (foreign(projectPath)) return refused('network');
    // Every time: a link in the folder's path may lead somewhere else by now.
    const found = await resolveLinks(projectPath);
    if (released || stopped) return refused('closed');
    if (!found.path) return refused(found.code);
    const key = process.platform === 'win32' ? found.path.toLowerCase() : found.path;
    if (entry && entry.key !== key) leave('failed');
    if (!entry) {
      entry = pool.get(key);
      if (!entry) {
        entry = { key, root: found.path, users: new Set(), worker: null, pending: new Map(), idle: null };
        pool.set(key, entry);
      }
      entry.users.add(user);
    }
    const { result, code } = await ask(entry, op, args, requestSettings(projectPath));
    if (released || stopped) return refused('closed');
    if (!result) return refused(code);
    return result.ok ? result : refused(result.code);
  }

  const onFile = (op, file, more) => {
    const rel = relativeMarkdown(file);
    return rel ? call(op, { file: rel, ...more }) : Promise.resolve(refused('badFile'));
  };

  const self = {
    sessionId,
    offered() { if (!released && typeof sessionId === 'function') offered.add(self); },
    search: ({ query } = {}) => call('search', { query: String(query || '') }),
    section: ({ file, line } = {}) => onFile('section', file, { line: Number(line) }),
    outline: ({ file } = {}) => onFile('outline', file),
    status: () => call('status', {}),
    release() {
      if (released) return;
      released = true;
      offered.delete(self);
      leave('closed');
    },
  };
  return self;
}

// --- the settings page --------------------------------------------------------------------------------

/**
 * How much of a project the tools would search: `{ ok, files, notes }` (numbers and flags only) or `{ ok: false, text }`.
 * The path comes from a window, so it must be a listed project (`ctx.projectAllowed`), and the network question comes
 * first: asking about the list already touches the path. The reader is released at once, so a worker stays only while a
 * session holds one.
 */
async function projectStatus(projectPath) {
  if (typeof projectPath !== 'string' || !projectPath || !path.isAbsolute(projectPath)) return refused('unknownProject');
  if (foreign(projectPath)) return refused('network');
  // Before the list is asked: that question resolves the path, so a link to a share has to be refused first. A folder that
  // is gone goes on to the list, which decides on the path as named.
  const found = await resolveLinks(projectPath);
  if (found.code === 'network') return refused('network');
  const folder = path.resolve(projectPath);
  if (foreign(folder)) return refused('network');
  let listed = false;
  try { listed = typeof ctx.projectAllowed === 'function' && ctx.projectAllowed(folder) === true; } catch { listed = false; }
  if (!listed) return refused('unknownProject');
  const reader = createDocsReader({ projectPath: folder });
  try {
    const res = await reader.status();
    return res.ok ? { ok: true, files: res.files, notes: res.notes } : res;
  } finally {
    reader.release();
  }
}

// --- the session line ---------------------------------------------------------------------------------

/**
 * The same numbers for a running session, through its own reader: `null` when it was not given the tools (or is gone).
 * The id comes from a window and is only compared.
 */
async function sessionStatus(sessionId) {
  const reader = [...offered].reverse().find((r) => r.sessionId() === sessionId);
  if (!reader) return null;
  const res = await reader.status();
  if (!offered.has(reader)) return null;
  return res.ok ? { ok: true, files: res.files, notes: res.notes } : res;
}

/** @param {Electron.IpcMain} ipc */
function registerIpc(ipc) {
  ipc.handle('get-docs-status', (_e, projectPath) => projectStatus(projectPath));
  ipc.handle('get-session-docs-status', (_e, sessionId) => sessionStatus(sessionId));
  ipc.handle('check-docs-folders', (_e, projectPath, list) => checkFolders(projectPath, list));
  ipc.handle('check-docs-exclude', (_e, list) => checkExclude(list));
}

/** Ends every worker. Called in the teardown, before the database closes; answers once they are gone. */
function stop() {
  stopped = true;
  const ending = [...pool.values()].map((entry) => endWorker(entry, 'closed'));
  pool.clear();
  offered.clear();
  return Promise.all(ending);
}

module.exports = { init, registerIpc, projectStatus, checkFolders, checkExclude, createDocsReader, stop, relativeMarkdown, MSG, RESOURCE_LIMITS, TIMEOUT_MS, IDLE_MS };
