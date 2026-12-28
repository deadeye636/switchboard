'use strict';
// The context window of a stored session, asked the way the launch would (#620, #826).
//
// The health badge (`contextFillFor` in `projects-view.js`) and the Flow tab (`app/session-flow.js`, the reader's
// window hint) both need "which window did this session's last turn run against". The descriptor answers it
// (`contextWindow`), but only when it is asked with what the launch applies: the user's per-backend variables
// (an `ANTHROPIC_MODEL=...[1m]` set in Switchboard is what made a session 1M) and the launch options stored for
// the backend in the project. That layering lives here ONCE, so the two cannot disagree.
//
// A leaf: no database and no Electron (settings arrive as `getSetting`), so `src/app/` and a test can require it.
// One instance serves one pass (one sidebar build, one Flow request): the variables are resolved once per
// backend and the launch options memoised per project owner, because the badge asks once per ROW
// (`.claude/rules/db.md`, "projects-view.js asks descriptor hooks once per ROW").

const { resolveEnv } = require('../backends/env-refs');
const { settingsOwnerPath } = require('../shared/worktree-path');
const { launchLayer, appToolLayer } = require('../shared/backend-modes');

// A row with no explicit backendId predates the multi-LLM era and is Claude by definition.
const LEGACY_SESSION_BACKEND = 'claude';

/**
 * @param {(key: string) => any} getSetting   `getSetting('global')` and `getSetting('project:<owner>')`, or undefined.
 * @param {{ liveWindowOf?: Function, reportedWindowOf?: Function, launchedOptionsOf?: Function, listBackends?: () => object[] }} [opts] `launchedOptionsOf(sessionId)` answers
 *   the options a RUNNING session was started with, or null.
 *   `listBackends` answers the FULL registry list (#761),
 *   asked once and only when a launch layer is first read; without it a driver sees its own entry alone.
 * @returns {{ envFor, launchOptionsFor, windowOf, windowOfAsync }}
 */
function createContextWindowResolver(getSetting, { liveWindowOf, reportedWindowOf, launchedOptionsOf, listBackends } = {}) {
  // The user's per-backend variables, resolved like the spawn resolves them: a `$VAR` that names a set variable
  // becomes its value, one that does not is DROPPED, so the process's own variable shows through. Resolved against
  // this process's environment only; a reference to one of Switchboard's saved variables is not followed here.
  const globalSettings = typeof getSetting === 'function' ? getSetting('global') : null;
  const backendEnvs = (globalSettings && typeof globalSettings === 'object' && globalSettings.backendEnv) || {};
  const resolvedEnvs = new Map();
  const envFor = (key) => {
    if (!resolvedEnvs.has(key)) resolvedEnvs.set(key, resolveEnv(backendEnvs[key] || {}));
    return resolvedEnvs.get(key);
  };
  // The launch options a session of this backend in this project starts with, as stored (#620, O5) - the cascade
  // the launch dialog resolves (`storedDefaultsFor` in the renderer): the app's tool switches, the base backend's global default, the
  // project's own override, the legacy template entry, then the template record itself. Only what is stored: a
  // one-off Configure override is not kept anywhere, and that limit is decided (O2).
  const globalDefaults = (globalSettings && typeof globalSettings === 'object' && globalSettings.backendDefaults) || {};
  const appToolDefaults = globalSettings && typeof globalSettings === 'object' ? globalSettings.appToolDefaults : null;
  const projectDefaultsByOwner = new Map();
  const launchOptionsMemo = new Map();
  // Every descriptor by id, FULL list: `launchLayer` builds the CLI group from it, and a driver loses the values
  // stored under its owner when a switched-off owner is left out (#761). Asked once per pass, on first use.
  let byIdMemo = null;
  const byId = (backend) => {
    if (!byIdMemo) {
      byIdMemo = new Map();
      try { for (const b of (typeof listBackends === 'function' ? listBackends() : []) || []) if (b && b.id) byIdMemo.set(b.id, b); } catch { /* the row's own descriptor alone */ }
    }
    if (backend && !byIdMemo.has(backend.id)) byIdMemo.set(backend.id, backend);
    return byIdMemo;
  };
  const launchOptionsFor = (row, backend, baseKey) => {
    const owner = row.projectPath ? settingsOwnerPath(row.projectPath) : '';
    const memoKey = owner + '|' + backend.id;
    if (launchOptionsMemo.has(memoKey)) return launchOptionsMemo.get(memoKey);
    if (!projectDefaultsByOwner.has(owner)) {
      const blob = owner && typeof getSetting === 'function' ? getSetting('project:' + owner) : null;
      projectDefaultsByOwner.set(owner, (blob && typeof blob === 'object' && blob.backendDefaults) || {});
    }
    const projectDefaults = projectDefaultsByOwner.get(owner);
    const layer = (defaults, id) => {
      const opts = defaults && defaults[id];
      if (!opts || typeof opts !== 'object') return {};
      const out = {};
      for (const [k, v] of Object.entries(opts)) if (v !== undefined && v !== null) out[k] = v;
      return out;
    };
    // A profile launches as its base backend, which `baseKey` names; a driver's shared fields come from its owner.
    const map = byId(backend);
    const layerOf = backend.isProfile ? (map.get(baseKey) || { id: baseKey }) : backend;
    const options = {
      ...appToolLayer(appToolDefaults, layerOf, map),
      ...launchLayer(globalDefaults, layerOf, map),
      ...launchLayer(projectDefaults, layerOf, map),
      ...(backend.isProfile ? { ...layer(globalDefaults, backend.id), ...layer(projectDefaults, backend.id) } : {}),
      ...(backend.isProfile && backend.templateOptions && typeof backend.templateOptions === 'object' ? backend.templateOptions : {}),
    };
    launchOptionsMemo.set(memoKey, options);
    return options;
  };
  // The descriptor's answer for a row, `{ windowTokens, ... }` or null. A throw is a null: a window that cannot be
  // read is "unknown", never an error on the sidebar or in the Flow tab.
  // A session that is RUNNING over a pipe has a live answer: the window its runtime itself reported for the model it is on
  // now (the fill the status line draws, #865). It outranks the stored row and the launch options, which describe how the
  // session started and know nothing of a model switched since. A session that is not running has none.
  const live = (row) => {
    if (typeof liveWindowOf !== 'function' || !row || !row.sessionId) return null;
    try { return liveWindowOf(row.sessionId) || null; } catch { return null; }
  };
  // What the CLI reported about this session at the end of a turn (#931) rides on the row: whether it still holds for the row's
  // model is the descriptor's decision.
  const withReport = (row) => {
    if (typeof reportedWindowOf !== 'function' || !row.sessionId) return row;
    let reportedWindow = null;
    try { reportedWindow = reportedWindowOf(row.sessionId) || null; } catch { /* unknown */ }
    return reportedWindow ? { ...row, reportedWindow } : row;
  };
  // Where the CLI will compact (#957), beside the window: `compactAtTokens`, absent when the backend cannot say. A running
  // session is asked with the options it was started with, any other with the stored ones, which its next start will use.
  const withCompaction = (answer, row, backend, envKey) => {
    if (!answer || typeof backend.compactionPoint !== 'function') return answer;
    let at = null;
    try {
      const launched = typeof launchedOptionsOf === 'function' && row.sessionId ? launchedOptionsOf(row.sessionId) : null;
      at = Number(backend.compactionPoint({ launchOptions: launched || launchOptionsFor(row, backend, envKey), windowTokens: answer.windowTokens }));
    } catch { return answer; }
    return at > 0 && at < answer.windowTokens ? { ...answer, compactAtTokens: at } : answer;
  };
  const windowOf = (row, backend) => {
    const running = live(row);
    if (running) return running;
    if (!row || !backend || typeof backend.contextWindow !== 'function') return null;
    const envKey = backend.isProfile ? (backend.baseId || LEGACY_SESSION_BACKEND) : backend.id;
    try {
      return withCompaction(backend.contextWindow(withReport(row), { env: envFor(envKey), launchOptions: launchOptionsFor(row, backend, envKey) }) || null, row, backend, envKey);
    } catch { return null; }
  };
  // The same answer for a caller on the main thread's request path (the Flow tab): a descriptor that declares
  // `contextWindowAsync` is asked that way, so its settings read never blocks. Any other backend answers `null`
  // here: its plain hook may read files synchronously (Pi's model catalog does), which this path must not do.
  const windowOfAsync = async (row, backend) => {
    const running = live(row);
    if (running) return running;
    if (!row || !backend) return null;
    if (typeof backend.contextWindowAsync !== 'function') return null;
    const envKey = backend.isProfile ? (backend.baseId || LEGACY_SESSION_BACKEND) : backend.id;
    try {
      return withCompaction((await backend.contextWindowAsync(withReport(row), { env: envFor(envKey), launchOptions: launchOptionsFor(row, backend, envKey) })) || null, row, backend, envKey);
    } catch { return null; }
  };
  return { envFor, launchOptionsFor, windowOf, windowOfAsync };
}

module.exports = { createContextWindowResolver };
