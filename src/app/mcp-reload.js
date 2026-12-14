'use strict';
// The core of the live MCP reload (spec 50, plan 910 T3): which running sessions owe their backend a reload, when it is
// applied, and what the user is told. The core decides WHETHER, WHEN and FOR WHOM; the backend decides HOW (its `rpc`
// `mcpReloadCommand`, reached through `agentRpc.reloadMcp`).
//
// Names no backend and no format. A session arrives as the handle `src/app/agent-rpc.js` gives it (`tag`, `sessionId`,
// `projectPath`, `busy`, `settled`, `notice`, `reloadMcp`); what the backend can do is its `mcpReload()` answer, read through
// `ctx.capabilityOf`; the rows a session should hold now come from `ctx.desiredRows` (the launch's own composer, `mcp-inject.js`
// `rowsForRunningSession`). Keyed on the handle's tag, like `idle-maintenance.js`, so a re-key does not move a session.
// Electron-free and database-free; no timer, so `stop()` only has to end an answer still on its way.
//
// A server's configuration never leaves here: the rows go to the backend's builder and nowhere else; a log line carries
// counts, a notice and a debug line carry names only (spec 50, D7).

const { diffRows, rowKey } = require('./mcp-inject');
const { pathKey } = require('./path-containment');

const NAMES_SHOWN = 8;

let ctx = null;
let stopped = false;
const sessions = new Map(); // tag -> the session's record, see `recordFor`

function init(context) {
  ctx = context;
  stopped = false;
  sessions.clear();
}

const log = (level, text) => { if (ctx && ctx.log && typeof ctx.log[level] === 'function') ctx.log[level](text); };
// The warn path as a method too, so a line that logs a thrown message reads as a log line (test/no-raw-fs-errors.test.js).
log.warn = (text) => log('warn', text);

function answerOf(handle) {
  try {
    const a = ctx.capabilityOf ? ctx.capabilityOf(handle) : null;
    return a && typeof a === 'object' ? a : null;
  } catch (err) {
    log.warn(`[mcp-reload] the backend's answer was not read: ${err.message}`);
    return null;
  }
}

function rowsOf(handle) {
  try {
    const rows = ctx.desiredRows ? ctx.desiredRows(handle) : null;
    return Array.isArray(rows) ? rows : null;
  } catch (err) {
    log.warn(`[mcp-reload] the project's server list was not read: ${err.message}`);
    return null;
  }
}

function recordFor(handle) {
  let rec = sessions.get(handle.tag);
  if (!rec) {
    // `have`: the rows the session holds now (what the diff is against). `launch`: the names it was given at launch, which
    // a backend that "removes dynamic-only" cannot take away. `told`: name -> fingerprint of what a "restart to apply" notice
    // already said, so the same difference is not announced at every reload.
    rec = { handle, have: null, launch: new Set(), told: new Map(), pending: false, heldBy: false, running: false, rerun: false };
    sessions.set(handle.tag, rec);
  }
  rec.handle = handle;
  return rec;
}

// What the session was given. The rows the launch handed its backend, where the handle carries them (the launch's own
// composition, so a list edited between the launch and the first edge is still a change); otherwise a read of the
// list, which is the residual window of a backend whose launch composed none.
function baseline(rec) {
  if (rec.have) return true;
  if (!answerOf(rec.handle)) return false;
  let rows = null;
  try { rows = typeof rec.handle.launchRows === 'function' ? rec.handle.launchRows() : null; } catch { rows = null; }
  if (!Array.isArray(rows)) rows = rowsOf(rec.handle);
  if (!rows) return false;
  rec.have = rows;
  rec.launch = new Set(rows.map((r) => r.name));
  return true;
}

function listNames(names) {
  const shown = names.slice(0, NAMES_SHOWN).join(', ');
  return names.length > NAMES_SHOWN ? `${shown} and ${names.length - NAMES_SHOWN} more` : shown;
}

function wording({ added, dropped, changed = [], failed = [], declined = [], restart, reloaded, afterTurn }) {
  const parts = [];
  if (reloaded) {
    const done = [];
    if (added.length) done.push(`added ${listNames(added)}`);
    if (changed.length) done.push(`changed ${listNames(changed)}`);
    if (dropped.length) done.push(`dropped ${listNames(dropped)}`);
    if (failed.length) done.push(`${failed.length === 1 ? 'one' : failed.length} failed: ${failed.slice(0, NAMES_SHOWN).map((f) => `${f.name}: ${f.error}`).join('; ')}`);
    parts.push(`MCP servers reloaded${afterTurn ? ' after the turn' : ''}${done.length ? `: ${done.join('; ')}` : ''}.`);
  } else if (restart.length || failed.length || declined.length) {
    parts.push('The MCP server list changed.');
    if (failed.length) parts.push(`${failed.length === 1 ? 'One' : failed.length} failed: ${failed.slice(0, NAMES_SHOWN).map((f) => `${f.name}: ${f.error}`).join('; ')}.`);
  }
  if (declined.length) parts.push(`Not applied: ${declined.slice(0, NAMES_SHOWN).map((f) => `${f.name} (${f.error})`).join('; ')}.`);
  if (restart.length) parts.push(`Restart the session to apply: ${listNames(restart)}.`);
  return parts.join(' ');
}

function tell(rec, level, text) {
  if (stopped || !text) return;
  try { rec.handle.notice(level, text); } catch (err) { log.warn(`[mcp-reload] a notice was not shown: ${err.message}`); }
}

// What can be done about the difference between the rows the session has and the rows it should have.
function plan(rec, answer, desired, { force }) {
  const diff = diffRows(rec.have, desired);
  const auto = answer.auto;
  const removes = answer.removes;
  const removable = (name) => (removes === 'all' ? true : removes === 'dynamic-only' ? !rec.launch.has(name) : false);
  const noticeOnly = auto === 'notice' && !force;
  // Names a running session cannot take, so the user is told to restart.
  const stuck = [];
  if (auto === 'notice') stuck.push(...diff.added);
  for (const name of [...diff.dropped, ...diff.changed]) if (auto === 'notice' || !removable(name)) stuck.push(name);
  const pinned = new Set(auto === 'notice' ? rec.have.map((r) => r.name) : rec.have.map((r) => r.name).filter((n) => !removable(n)));
  const applyAdded = auto === 'notice' ? [] : diff.added;
  const applyDropped = diff.dropped.filter((n) => auto !== 'notice' && removable(n));
  const applyChanged = diff.changed.filter((n) => auto !== 'notice' && removable(n));
  return { diff, stuck, pinned, applyAdded, applyDropped, applyChanged, noticeOnly };
}

// Which of the stuck names has not been announced in this state yet. Forgets what is no longer different: a name the diff still
// holds keeps its mark, because a backend may name it for a restart only after the reload (`res.restart`).
function newlyStuck(rec, stuck, desired, diff) {
  const byName = new Map(desired.map((r) => [r.name, r]));
  const marks = new Map(stuck.map((n) => [n, byName.has(n) ? rowKey(byName.get(n)) : 'gone']));
  const different = new Set([...diff.added, ...diff.dropped, ...diff.changed]);
  for (const name of [...rec.told.keys()]) if (!marks.has(name) && !different.has(name)) rec.told.delete(name);
  const fresh = stuck.filter((n) => rec.told.get(n) !== marks.get(n));
  return { fresh, marks };
}

async function applyNow(rec, { force = false, afterTurn = false } = {}) {
  const handle = rec.handle;
  const answer = answerOf(handle);
  if (!answer || !baseline(rec)) return { ok: false, reason: 'declined', error: 'This session cannot reload its servers.' };
  const desired = rowsOf(handle);
  if (!desired) {
    // Not "the project has no servers": no change, no reload, no notice (the asker of a manual reload hears why).
    log('debug', `[mcp-reload] session=${handle.sessionId()} the project's server list was not readable; nothing changed`);
    return { ok: false, reason: 'unreadable', error: 'The project\'s server list could not be read.' };
  }
  const p = plan(rec, answer, desired, { force });
  const { fresh, marks } = newlyStuck(rec, p.stuck, desired, p.diff);
  const changes = p.applyAdded.length + p.applyDropped.length + p.applyChanged.length;
  const id = handle.sessionId();
  log('debug', `[mcp-reload] session=${id} added=[${p.diff.added}] dropped=[${p.diff.dropped}] changed=[${p.diff.changed}] restart=[${fresh}]`);
  // Nothing the backend can apply, and a manual reload was not asked: only the notice.
  if (!changes && !force) {
    if (fresh.length) {
      for (const n of fresh) rec.told.set(n, marks.get(n));
      log('info', `[mcp-reload] session=${id} notice only: ${fresh.length} to restart`);
      tell(rec, 'info', wording({ added: [], dropped: [], restart: fresh, reloaded: false }));
    }
    return { ok: true, reloaded: false, restart: fresh };
  }
  const rows = p.noticeOnly || answer.auto === 'notice' ? null : desired.filter((r) => !p.pinned.has(r.name));
  const previous = rows ? rec.have.filter((r) => !p.pinned.has(r.name)) : null;
  log('info', `[mcp-reload] session=${id} reload requested: added=${p.applyAdded.length} dropped=${p.applyDropped.length} changed=${p.applyChanged.length}${afterTurn ? ' (held to the idle edge)' : ''}`);
  let res;
  // `manual`: the user asked for this reload, so a backend that could skip one with nothing to apply reloads anyway.
  try { res = await handle.reloadMcp({ rows, previous, manual: force === true }); } catch (err) {
    log.warn(`[mcp-reload] session=${id} the reload threw: ${err.message}`);
    res = { ok: false, error: 'The session did not answer.' };
  }
  if (stopped) return { ok: false, reason: 'stopped' };
  if (!res || res.ok === false) {
    const why = res && typeof res.error === 'string' ? res.error.slice(0, 200) : 'The session did not answer.';
    log('warn', `[mcp-reload] session=${id} the reload was not applied`);
    tell(rec, 'warning', `The MCP servers were not reloaded: ${why}`);
    return { ok: false, reason: 'failed', error: why };
  }
  // A server the backend could not start is not held: it stays out of `have`, so the next reload tries it again.
  const failed = Array.isArray(res.failed)
    ? res.failed.filter((f) => f && typeof f.name === 'string').map((f) => ({ name: f.name, error: typeof f.error === 'string' ? f.error.slice(0, 200) : 'could not be started' }))
    : [];
  const failedNames = new Set(failed.map((f) => f.name));
  // Rows the backend left as the session runs them, to take effect on a restart: the session still holds the version it had, so that
  // one stays in `have` (a later drop of it is still a drop), and the user is told once per state, like a stuck name.
  const restartNames = new Set((Array.isArray(res.restart) ? res.restart : []).filter((n) => typeof n === 'string' && n));
  const byName = new Map(desired.map((r) => [r.name, r]));
  const later = [...restartNames].filter((n) => !fresh.includes(n) && rec.told.get(n) !== (byName.has(n) ? rowKey(byName.get(n)) : 'gone'));
  for (const n of later) rec.told.set(n, byName.has(n) ? rowKey(byName.get(n)) : 'gone');
  const restart = [...fresh, ...later];
  // Rows the backend will not apply in this session at all (#917: the name belongs to a server the session took from another
  // CLI). The session does not run them, so they are not held; a restart would not help, so they are said once per state as such.
  const declinedAll = Array.isArray(res.declined)
    ? res.declined.filter((f) => f && typeof f.name === 'string' && f.name).map((f) => ({ name: f.name, error: typeof f.error === 'string' ? f.error.slice(0, 200) : 'not applied' }))
    : [];
  const declinedNames = new Set(declinedAll.map((f) => f.name));
  // Dropped from the list, but the server of that name the session runs is not the list's and stays: not a drop to announce.
  const keptNames = new Set((Array.isArray(res.kept) ? res.kept : []).filter((n) => typeof n === 'string' && n));
  const dropped = p.applyDropped.filter((n) => !keptNames.has(n));
  const markOf = (n) => (byName.has(n) ? rowKey(byName.get(n)) : 'gone');
  const declined = declinedAll.filter((f) => rec.told.get(f.name) !== markOf(f.name));
  for (const f of declined) rec.told.set(f.name, markOf(f.name));
  // The session holds the pinned rows it had, plus what was sent and taken.
  if (rows) {
    rec.have = [...rec.have.filter((r) => p.pinned.has(r.name)),
      ...rows.filter((r) => !failedNames.has(r.name) && !restartNames.has(r.name) && !declinedNames.has(r.name)),
      ...previous.filter((r) => restartNames.has(r.name))];
  }
  for (const n of fresh) rec.told.set(n, marks.get(n));
  const added = p.applyAdded.filter((n) => !failedNames.has(n) && !restartNames.has(n) && !declinedNames.has(n));
  const changed = p.applyChanged.filter((n) => !failedNames.has(n) && !restartNames.has(n) && !declinedNames.has(n));
  log('info', `[mcp-reload] session=${id} reload applied${failed.length ? `, ${failed.length} server(s) failed` : ''}`);
  // `reloaded: false`: the backend had nothing it could apply and did not reload; only the restart notice is left to say.
  const reloaded = res.reloaded !== false;
  tell(rec, failed.length ? 'warning' : 'info', wording({ added, changed, dropped, failed, declined, restart, reloaded, afterTurn }));
  return { ok: true, reloaded, added, changed, dropped, failed: failed.map((f) => f.name), declined: declinedAll.map((f) => f.name), restart };
}

// One apply at a time per session; a change that comes in meanwhile runs once more after it.
async function run(rec, opts) {
  if (rec.running) {
    rec.rerun = true;
    if (opts && opts.force) rec.forcePending = true; // a manual reload queued behind one in flight stays a manual reload
    return { ok: true, queued: true };
  }
  rec.running = true;
  try { return await applyNow(rec, opts); } finally {
    rec.running = false;
    // A change that came in while this ran left `pending` set (settle refuses while running); the reload's own end is the
    // edge it waits for, since no idle edge follows a reload.
    if ((rec.rerun || rec.pending) && !stopped) { rec.rerun = false; rec.pending = true; settle(rec); }
  }
}

// At an idle edge, or when a change arrives: apply a pending change when the session is quiet (not busy, no open ask,
// nothing held; spec 50, O4). The flag stays where the session is not.
function settle(rec) {
  if (stopped || !rec.pending || rec.running) return;
  if (!rec.handle.settled()) { rec.heldBy = true; return; }
  const afterTurn = rec.heldBy;
  const force = rec.forcePending === true;
  rec.pending = false;
  rec.heldBy = false;
  rec.forcePending = false;
  run(rec, { afterTurn, force }).catch((err) => log.warn(`[mcp-reload] an automatic reload failed: ${err.message}`));
}

/** What `src/app/agent-rpc.js` reports about a session it drives (the same report the idle schedule hears). */
function track({ edge, handle }) {
  if (!ctx || stopped) return;
  if (edge === 'exit') { sessions.delete(handle.tag); return; }
  const rec = recordFor(handle);
  if (edge === 'start') { baseline(rec); return; }
  if (edge === 'rekey') return; // the record is keyed on the tag, which a re-key keeps
  // A warm or compact turn ends on a QUIET idle edge with no `maintenance-ended` (`endsBy: 'idle'`); `settled()` already
  // refuses while a maintenance action is open, so a quiet edge that ends one is one a held change may go on.
  if (edge === 'idle' || edge === 'maintenance-ended') settle(rec);
}

function find(sessionId) {
  for (const rec of sessions.values()) if (rec.handle.sessionId() === sessionId) return rec;
  return null;
}

/** Does this session's backend declare a manual reload (the dialog's action is offered only then)? */
function canReload(sessionId) {
  if (!ctx || stopped) return false;
  const rec = find(sessionId);
  const answer = rec ? answerOf(rec.handle) : null;
  return !!answer && answer.manual === true;
}

/**
 * A reload asked for: `reason: 'manual'` is the dialog's action (a backend whose `when` is `idle` holds it to the idle edge,
 * the others run it at once, and it reloads even with no difference), anything else is a trigger. Answers
 * `{ ok, reloaded, held?, error? }`; never a row.
 */
async function requestReload(sessionId, { reason = 'manual' } = {}) {
  if (!ctx || stopped) return { ok: false, error: 'This session is not running.' };
  const rec = find(sessionId);
  if (!rec) return { ok: false, error: 'This session is not running.' };
  const answer = answerOf(rec.handle);
  if (!answer) return { ok: false, error: 'This session cannot reload its servers.' };
  if (reason === 'manual') {
    if (answer.manual !== true) return { ok: false, error: 'This session cannot reload its servers.' };
    if (answer.when === 'idle' && !rec.handle.settled()) {
      rec.pending = true;
      rec.heldBy = true;
      rec.forcePending = true; // the idle edge reloads even when the lists do not differ
      return { ok: true, held: true };
    }
    return run(rec, { force: true });
  }
  if (answer.auto === 'none') return { ok: true, reloaded: false };
  // O4: one rule for every backend: an automatic change waits for the idle edge; `when` only gates a manual reload.
  rec.pending = true;
  settle(rec);
  return { ok: true, held: rec.pending };
}

/**
 * The project's external server list or prune flag changed (plan T4 calls this). Every running session of that settings
 * owner whose backend answers `auto` other than `none` takes a pending flag; the apply is the idle edge's.
 */
function noteSettingsChanged(ownerPath) {
  if (!ctx || stopped) return 0;
  let n = 0;
  for (const rec of ownedBy(ownerPath)) {
    if (!baseline(rec)) continue;
    rec.pending = true;
    n += 1;
    settle(rec);
  }
  return n;
}

// The running sessions of one settings owner whose backend answers an `auto` other than `none`. The owner is compared as
// a path key, so a case or slash difference on Windows is the same project.
function ownedBy(ownerPath) {
  const out = [];
  const want = ownerKey(ownerPath);
  for (const rec of sessions.values()) {
    const answer = answerOf(rec.handle);
    if (!answer || answer.auto === 'none' || !answer.auto) continue;
    const owner = ctx.settingsOwnerOf ? ctx.settingsOwnerOf(rec.handle.projectPath) : rec.handle.projectPath;
    if (ownerKey(owner) === want) out.push(rec);
  }
  return out;
}

function ownerKey(p) {
  if (typeof p !== 'string' || !p) return '';
  try { return pathKey(p); } catch { return p; }
}

/**
 * The project's `externalMcpPrune` flag changed. Prune is fixed at launch, so a running session only hears of it: one
 * `info` notice per session of that owner whose backend prunes (plan T4, O5; `ctx.prunes`). Answers how many sessions were told.
 */
function notePruneChanged(ownerPath) {
  if (!ctx || stopped) return 0;
  // Only a backend that prunes at launch has anything to restart for (ctx.prunes, from the descriptor's `providesMcpPrune`).
  const recs = ownedBy(ownerPath).filter((rec) => { try { return !ctx.prunes || ctx.prunes(rec.handle) === true; } catch { return false; } });
  for (const rec of recs) tell(rec, 'info', 'The MCP prune setting changed. Restart the session to apply.');
  return recs.length;
}

/** Before the database closes (main-process.md, #76): an answer still on its way finds the flag and shows nothing. */
function stop() {
  stopped = true;
  sessions.clear();
}

module.exports = { init, track, requestReload, canReload, noteSettingsChanged, notePruneChanged, stop };
