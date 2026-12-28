'use strict';
// Per-spawn MCP injection (spec 34, "The injection capability"). Turns "sources" into neutral server rows,
// drops the rows a backend cannot take, asks the descriptor's `buildMcpInjection` hook, and hands back
// `{ args, env, names, externalNames, release }`. Electron-free and db-free: everything it needs arrives as arguments, so
// `node --test` loads it. It names no backend; what a CLI accepts is a descriptor declaration.
//
// A source is a function `(ctx) => row[] | Promise<row[]>`, or an array of rows. Plan A has one source,
// "own server"; it is supplied by the caller. A source that throws costs only its own rows.
//
// Row: { name, transport: 'http' | 'stdio', url, headers, command, args, env, cwd? } (`cwd` optional, stdio only).
//
// The answer is `null` whenever this launch gets nothing: no capability, no row left, a hook that
// declines, or a hook that throws. Never an error.

const { readExternalMcpServers } = require('./external-mcp');
const { expand } = require('../shared/env-expand');

const noop = () => {};

function isRow(row) {
  return !!row && typeof row === 'object' && typeof row.name === 'string' && row.name !== ''
    && (row.transport === 'http' || row.transport === 'stdio');
}

// `externalRows` collects the rows of a source marked `external` (the project's own list), so the answer can say
// which names came from there without comparing names: the prune's D-P6 guard counts only those (spec 37, O5).
async function collectRows(sources, ctx, log, externalRows) {
  const rows = [];
  for (const source of Array.isArray(sources) ? sources : []) {
    try {
      const got = typeof source === 'function' ? await source(ctx) : source;
      for (const row of Array.isArray(got) ? got : []) {
        if (isRow(row)) {
          rows.push(row);
          if (source && source.external === true) externalRows.add(row);
        }
        else log.debug('[mcp-inject] ignored a malformed server row');
      }
    } catch (err) {
      log.warn(`[mcp-inject] a source could not be read: ${err && err.message}`);
    }
  }
  return rows;
}

// The "own server" source (spec 34, D4/D9): Switchboard's own HTTP endpoint as one neutral row, for a
// launch that asked for it. `registerSession` arrives as an argument (the caller owns the server module),
// which keeps this file free of electron and db. The returned function carries a `release` that the
// composer runs together with the backend's cleanup, so the registration (token, open diffs) goes away
// with the launch — also when the composer ends up building nothing.
// `groups` is the list of tool groups the caller computed from the launch's toggles (spec 35, D7); an empty
// list registers nothing. `discovery` is the project-scoped reader the caller built for the `discovery`
// group, `review` the review runner for the `review` group (spec 39); each is handed to the registration only when its
// group is on. `tasks` is the task runner for the `tasks` group (spec 41), handed over and released the same way; `access` is the registration's
// cross-project check (#918, spec 51, `project-access.js` `forCaller`), released with it. `browser` is the session's browser for the
// `browser` group (#952, spec 52); releasing it ends the page. `ssh` is the same for the `ssh` group (#954, spec 53); releasing it ends what still runs. `context` is the
// session's own context for the `context` group (#963, spec 56); releasing it closes an open question. `check` is the project check this session runs (#964, spec 57).
// `docs` is the project's documentation reader for the `docs` group (#973, spec 59); releasing it may end the index worker.
function ownServerSource({ backend, groups, discovery, review, tasks, browser, ssh, context, check, docs, access, notifySession, registerSession, sessionId, projectPath, getWindow, log } = {}) {
  const groupList = Array.isArray(groups) ? groups.filter((g) => typeof g === 'string' && g) : [];
  const lg = { debug: noop, info: noop, warn: noop, ...(log || {}) };
  let registration = null;
  const source = async () => {
    const accepts = backend && Array.isArray(backend.acceptsMcpTransports) ? backend.acceptsMcpTransports : [];
    if (!accepts.includes('http') || !groupList.length || typeof registerSession !== 'function') return [];
    const reg = { sessionId, projectPath, getWindow, groups: groupList, log };
    // The way to tell the session of a decision that came late (#912); only the diff group has one.
    if (groupList.includes('diff') && notifySession) reg.notifySession = notifySession;
    if (groupList.includes('discovery')) reg.discovery = discovery;
    if (groupList.includes('review')) reg.review = review;
    if (groupList.includes('tasks')) reg.tasks = tasks;
    if (groupList.includes('browser')) reg.browser = browser;
    if (groupList.includes('ssh')) reg.ssh = ssh;
    if (groupList.includes('context')) reg.context = context;
    if (groupList.includes('check')) reg.check = check;
    if (groupList.includes('docs')) reg.docs = docs;
    const got = await registerSession(reg);
    if (!got || got.unavailable || !got.url || !got.token) {
      lg.info(`[mcp-inject] own server unavailable: ${(got && got.reason) || 'no answer'}`);
      return [];
    }
    registration = got;
    return [{ name: 'switchboard', transport: 'http', url: got.url, headers: { Authorization: `Bearer ${got.token}` } }];
  };
  source.release = () => {
    const reg = registration;
    registration = null;
    if (reg && typeof reg.release === 'function') reg.release();
    // The caller's launch is over: its running review is stopped and its results dropped (spec 39, O7). Also when the
    // registration never came about, so a runner is never left behind; once.
    const runner = review;
    review = null;
    if (runner && typeof runner.release === 'function') {
      try { runner.release(); } catch (err) { lg.warn(`[mcp-inject] the review runner could not be released: ${err && err.name}`); }
    }
    // The caller's running task is stopped too (spec 41 E8: its row and its worktree stay); once.
    const taskRunner = tasks;
    tasks = null;
    if (taskRunner && typeof taskRunner.release === 'function') {
      try { taskRunner.release(); } catch (err) { lg.warn(`[mcp-inject] the task runner could not be released: ${err && err.name}`); }
    }
    // The session's browser ends with it (#952); once.
    const page = browser;
    browser = null;
    if (page && typeof page.release === 'function') {
      try { page.release(); } catch (err) { lg.warn(`[mcp-inject] the browser could not be released: ${err && err.name}`); }
    }
    // And its SSH calls (#954); once.
    const remote = ssh;
    ssh = null;
    if (remote && typeof remote.release === 'function') {
      try { remote.release(); } catch (err) { lg.warn(`[mcp-inject] the SSH calls could not be released: ${err && err.name}`); }
    }
    // And what it asked about its context (#963): an open question is closed.
    const own = context;
    context = null;
    if (own && typeof own.release === 'function') {
      try { own.release(); } catch (err) { lg.warn(`[mcp-inject] the context tools could not be released: ${err && err.name}`); }
    }
    const run = check;
    check = null;
    if (run && typeof run.release === 'function') {
      try { run.release(); } catch (err) { lg.warn(`[mcp-inject] the check tools could not be released: ${err && err.name}`); }
    }
    // And its documentation reader (#973): the last one of a project ends that project's worker.
    const reader = docs;
    docs = null;
    if (reader && typeof reader.release === 'function') {
      try { reader.release(); } catch (err) { lg.warn(`[mcp-inject] the documentation tools could not be released: ${err && err.name}`); }
    }
    // The registration's cross-project answers (#918, spec 51) go with it; once, on every path like the runners.
    const projectAccess = access;
    access = null;
    if (projectAccess && typeof projectAccess.release === 'function') {
      try { projectAccess.release(); } catch (err) { lg.warn(`[mcp-inject] the project access could not be released: ${err && err.name}`); }
    }
  };
  return source;
}

// The "external servers" source (spec 36, #789): the project's own `externalMcpServers` list as neutral rows.
// Independent of the own-server group toggles. `getSetting` and `getEnv` arrive as arguments (no db, no fs, no
// spawn here); `getEnv()` is the session's resolved environment, which `${VAR}` expands against. An entry that
// the validator drops, that is disabled, that names other backends, or that references a variable the session
// does not have is left out — a half-resolved command is never injected. The log names the variable, never a value.
// On win32 a name is looked up case-insensitively (`${PATH}` finds `Path`, #794), the exact spelling first.
function externalServersSource({ backend, getSetting, projectPath, getEnv, log, platform = process.platform } = {}) {
  const lg = { debug: noop, info: noop, warn: noop, ...(log || {}) };
  const source = () => {
    const servers = externalServersFor({ backend, getSetting, projectPath });
    if (!servers.length) return [];
    const env = (typeof getEnv === 'function' ? getEnv() : null) || {};
    const rows = [];
    for (const s of servers) {
      const missing = new Set();
      const ex = (v) => expand(v, env, missing, { foldCase: platform === 'win32' });
      const exMap = (m) => Object.fromEntries(Object.entries(m || {}).map(([k, v]) => [k, ex(v)]));
      let row;
      if (s.transport === 'stdio') {
        row = { name: s.name, transport: 'stdio', command: ex(s.command), args: (s.args || []).map(ex), env: exMap(s.env) };
        // A `cwd` that expands to nothing is no `cwd`: every emitter then reads the row the same way.
        if (s.cwd !== undefined) {
          const cwd = ex(s.cwd);
          if (cwd !== '') row.cwd = cwd;
        }
      } else {
        row = { name: s.name, transport: 'http', url: ex(s.url), headers: exMap(s.headers) };
      }
      if (missing.size) {
        lg.info(`[mcp-inject] skipped external server "${s.name}": unset variable ${[...missing].join(', ')}`);
        continue;
      }
      rows.push(row);
    }
    return rows;
  };
  source.external = true;
  return source;
}

// The project's enabled entries meant for this backend, before any `${VAR}` is expanded. The source above injects
// from it; the prune counts it to tell "the project has no servers" from "its servers did not reach the launch".
function externalServersFor({ backend, getSetting, projectPath } = {}) {
  if (typeof getSetting !== 'function') return [];
  const { servers } = readExternalMcpServers(getSetting, projectPath);
  return servers.filter((s) => entryAppliesTo(s, backend).applies);
}

// Whether one entry is meant for this backend, and if not, why. The one rule the injection, the prune count and
// the settings check share.
function entryAppliesTo(entry, backend) {
  if (entry.enabled === false) return { applies: false, reason: 'disabled' };
  if (!Array.isArray(entry.backends) || !backend) return { applies: true, reason: null };
  const hit = entry.backends.includes(backend.id) || !!(backend.baseId && entry.backends.includes(backend.baseId));
  return hit ? { applies: true, reason: null } : { applies: false, reason: 'backend-filter' };
}

// The rows a backend takes of the collected ones: the one rule the launch and a reload share. What the backend
// declares it takes of a project's entries (`externalMcpTakes`, spec 36 slice D) is applied before the emitter: a row
// it would decline must not count in `externalNames` (spec 37, O8). `externalRows` is the set of rows that came from
// a source marked `external`.
function acceptedRows({ backend, rows, externalRows, log } = {}) {
  const lg = { debug: noop, info: noop, warn: noop, ...(log || {}) };
  const accepts = backend && Array.isArray(backend.acceptsMcpTransports) ? backend.acceptsMcpTransports : [];
  const takes = backend && backend.externalMcpTakes;
  const who = (backend && backend.id) || 'this backend';
  const ext = externalRows instanceof Set ? externalRows : new Set();
  const servers = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!accepts.includes(row.transport)) {
      // A project row the backend takes through another channel of its own (Pi's stdio rows, its resources
      // extension, #808) is not lost here, so it is not reported as dropped.
      if (ext.has(row) && takes && Array.isArray(takes.transports) && takes.transports.includes(row.transport)) {
        lg.debug(`[mcp-inject] server "${row.name}": transport ${row.transport} goes through another channel of ${who}`);
      } else lg.info(`[mcp-inject] dropped server "${row.name}": transport ${row.transport} is not accepted by ${who}`);
    } else if (ext.has(row) && row.transport === 'stdio' && row.cwd && !(takes && takes.cwd === true)) {
      lg.warn(`[mcp-inject] declined "${row.name}": ${who} takes no per-server cwd`);
    } else if (!(row.transport === 'http' ? row.url : row.command)) {
      lg.warn(`[mcp-inject] dropped server "${row.name}": its ${row.transport === 'http' ? 'url' : 'command'} is empty`);
    } else servers.push(row);
  }
  return servers;
}

// The project's external rows a backend takes through ANOTHER channel than the injection (`externalMcpTakes`, spec 36 slice D): Pi's
// stdio rows, which its resources extension carries (#633). They never reach the emitter, so `acceptedRows` leaves them out, and a live
// reload still has to see them: they are part of what the session holds and of what a change can add or drop (#910, plan T10). The same
// per-row rules as `acceptedRows` (a `cwd` the backend does not take, an empty command or url).
function otherChannelRows({ backend, rows, externalRows } = {}) {
  const accepts = backend && Array.isArray(backend.acceptsMcpTransports) ? backend.acceptsMcpTransports : [];
  const takes = backend && backend.externalMcpTakes;
  const ext = externalRows instanceof Set ? externalRows : new Set();
  if (!takes || !Array.isArray(takes.transports)) return [];
  return (Array.isArray(rows) ? rows : []).filter((row) => ext.has(row)
    && !accepts.includes(row.transport) && takes.transports.includes(row.transport)
    && !(row.transport === 'stdio' && row.cwd && takes.cwd !== true)
    && (row.transport === 'http' ? row.url : row.command));
}

// The project's external rows a RUNNING session should hold now: the same source and the same filter the launch
// uses, without the app's own server (its registration is launch-fixed, never redone by a reload, plan 910 O5).
// Sync, like the source. Answers `{ rows, externalNames }`; a list that could not be read answers
// `{ rows: null, externalNames: [], unreadable: true }`, which is not "the project has no servers".
function rowsForRunningSession({ backend, getSetting, projectPath, getEnv, log } = {}) {
  const lg = { debug: noop, info: noop, warn: noop, ...(log || {}) };
  const externalRows = new Set();
  const collected = [];
  // A source that throws is a warning and no rows, as the launch's `collectRows` treats it; the message is not
  // passed on, it can name a settings path.
  let read = [];
  try {
    read = externalServersSource({ backend, getSetting, projectPath, getEnv, log })() || [];
  } catch (err) {
    lg.warn(`[mcp-inject] the project's servers could not be read for a reload (${(err && err.code) || 'error'})`);
    return { rows: null, externalNames: [], unreadable: true };
  }
  for (const row of read) {
    if (!isRow(row)) continue;
    collected.push(row);
    externalRows.add(row);
  }
  const rows = acceptedRows({ backend, rows: collected, externalRows, log });
  return { rows: [...rows, ...otherChannelRows({ backend, rows: collected, externalRows })], externalNames: rows.map((r) => r.name) };
}

// Order-independent, key-sorted serialisation of one row: equal content gives an equal string. Never logged.
function rowKey(row) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(row));
}

// What differs between two row lists, by name: `added` (only in `next`), `dropped` (only in `previous`), `changed`
// (in both, content differs). Names only; a value never leaves here. Null or a non-array counts as empty.
function diffRows(previous, next) {
  const index = (list) => new Map((Array.isArray(list) ? list : []).filter(isRow).map((r) => [r.name, r]));
  const before = index(previous);
  const after = index(next);
  const added = [];
  const dropped = [];
  const changed = [];
  for (const [name, row] of after) {
    if (!before.has(name)) added.push(name);
    else if (rowKey(before.get(name)) !== rowKey(row)) changed.push(name);
  }
  for (const name of before.keys()) if (!after.has(name)) dropped.push(name);
  return { added, dropped, changed };
}

// `backend` is the descriptor. `ctx` is the app context (only `ctx.log` is read here).
async function composeMcpInjection({ backend, ctx, sources, dir, tag, cwd, options } = {}) {
  const log = { debug: noop, info: noop, warn: noop, ...((ctx && ctx.log) || {}) };
  if (!backend || backend.providesMcpInjection !== true || typeof backend.buildMcpInjection !== 'function') return null;
  // A source may hand back a `release` (a registration it made while being read). It runs once, with the
  // backend's cleanup, and on every path that ends without an injection.
  const sourceReleases = (Array.isArray(sources) ? sources : []).filter((s) => s && typeof s.release === 'function');
  let sourcesReleased = false;
  const releaseSources = () => {
    if (sourcesReleased) return;
    sourcesReleased = true;
    for (const s of sourceReleases) {
      try { s.release(); } catch (err) { log.warn(`[mcp-inject] source release failed: ${err && err.message}`); }
    }
  };
  try {
    const externalRows = new Set();
    const collected = await collectRows(sources, ctx, log, externalRows);
    const servers = acceptedRows({ backend, rows: collected, externalRows, log });
    // What the backend takes through another channel is no part of the injection; a reload's baseline holds it all the same (#910).
    const otherRows = otherChannelRows({ backend, rows: collected, externalRows });
    if (!servers.length) {
      releaseSources();
      return otherRows.length ? { args: [], env: null, names: [], externalNames: [], externalRows: otherRows, release() {} } : null;
    }

    const built = await backend.buildMcpInjection({ dir, tag, cwd, servers, options, log });
    if (!built || typeof built !== 'object') { releaseSources(); return null; }

    let released = false;
    const cleanup = built.cleanup;
    const release = () => {
      if (released) return;
      released = true;
      releaseSources();
      if (cleanup == null) return;
      try {
        if (typeof backend.releaseMcpInjection === 'function') backend.releaseMcpInjection(cleanup, log);
        else if (typeof cleanup === 'function') cleanup();
      } catch (err) {
        log.warn(`[mcp-inject] release failed: ${err && err.message}`);
      }
    };
    return {
      args: Array.isArray(built.args) ? built.args : [],
      env: built.env && typeof built.env === 'object' ? built.env : null,
      names: servers.map((s) => s.name),
      // The subset that came from the project's own list, for the prune's D-P6 guard (spec 37, O5).
      externalNames: servers.filter((s) => externalRows.has(s)).map((s) => s.name),
      // The same rows, for a live reload's baseline (#910): what the session was actually given. Never logged.
      externalRows: [...servers.filter((s) => externalRows.has(s)), ...otherRows],
      release,
    };
  } catch (err) {
    log.warn(`[mcp-inject] could not set up: ${err && err.message}`);
    releaseSources();
    return null;
  }
}

module.exports = { composeMcpInjection, ownServerSource, externalServersSource, externalServersFor, entryAppliesTo, acceptedRows, otherChannelRows, rowsForRunningSession, diffRows, rowKey };
