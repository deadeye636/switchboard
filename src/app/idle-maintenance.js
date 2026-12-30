'use strict';
// Idle maintenance (spec 45, #827): the schedule that keeps a pipe-driven session's prompt cache warm, or compacts it, while
// it sits idle. Each action is a real model turn, so the default is off and every idle period is bounded.
//
// It names no backend and no format. A session arrives as the handle `src/app/agent-rpc.js` gives it (`maintain`, `open`,
// `usage`, `busy`), what the backend can do is its `idleMaintenance()` answer, and the settings come through `ctx`. Keyed on
// the handle's tag; the session's override is also stored by its id (`ctx.loadOverride` / `ctx.saveOverride`). Electron-free
// and database-free, like everything `ctx` hands in.
//
// The plan is read again before every action, so a setting changed meanwhile applies before anything is spent.

const REFRESH_LIMIT_CEILING = 10;      // whatever a settings file says, no idle period sends more refreshes than this
const CEILING_MINUTES_CEILING = 1440;  // ...and none runs later than this after the last turn
const BLOCKED_RETRY_MS = 15000;        // a tick the gate refused looks again this soon, within its bound
const BOUND_SLACK_MS = 20000;          // a timer may run this late; later than that (a machine asleep) the cache is presumed cold
const RETURN_SLACK_MS = 30000;         // see `userReturned`: below the shortest absence, above how late a window reports input
const WARM_RATIO = 0.9;                // Pi's measured hits read at least 0.998 of the previous prompt, and its misses 0

let ctx = null;
let stopped = false;
let pausedAt = null;         // the switch in the status bar (#989): when it went Off, or null. In memory, so an app start is Auto.
let lastPauseState = null;   // what the windows were last told, as text
const sessions = new Map();  // tag -> the session's schedule, see `sessionFor`

function init(context) {
  ctx = context;
  stopped = false;
  pausedAt = null;
  lastPauseState = null;
}

const now = () => (ctx.now ? ctx.now() : Date.now());
const cancel = (timer) => { if (timer) (ctx.clearTimer || clearTimeout)(timer); };
function later(fn, ms) {
  if (ctx.setTimer) return ctx.setTimer(fn, ms);
  const timer = setTimeout(fn, ms);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

const promptOf = (u) => (u ? (u.input || 0) + (u.read || 0) + (u.write || 0) : 0);

/**
 * What a refresh found (spec 45, "Hit check"): `warm`, `cold` or `unknown`. A backend whose miss was never measured says so
 * through `callsCold: false`, and its low reads stay `unknown` rather than stopping the maintenance.
 */
function hitVerdict(before, after, callsCold) {
  // The same figures as before: the turn ended with no new model call, so it found nothing out.
  if (!after || after === before) return 'unknown';
  if (callsCold && !after.read) return 'cold';
  const prompt = promptOf(before);
  if (!prompt) return 'unknown';
  return (after.read || 0) / prompt >= WARM_RATIO ? 'warm' : 'unknown';
}

function bounded(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// The schedule as of now: the effective settings, each field overridden by the session's own value (`overrides`, which
// writes nothing back to the settings and is stored with the session's id), against what the backend answers.
// What a backend says about a warm it leaves to its runtime (the descriptor's `warmBy` / `warmNote`), else null.
const runtimeWarmNote = (answer) => (answer && answer.warmBy && answer.warmNote ? String(answer.warmNote) : null);

function planFor(session) {
  const answer = ctx.capabilityOf ? ctx.capabilityOf(session.handle) : null;
  const eff = { ...(ctx.effectiveSettings ? ctx.effectiveSettings(session.handle.projectPath) : {}), ...session.overrides };
  const mode = eff.idleMaintenanceMode || 'off';
  if (!answer) return { mode: 'off', declined: true, warm: false, compact: false };
  const wantsWarm = mode === 'warm' || mode === 'warm-compact';
  const wantsCompact = mode === 'compact' || mode === 'warm-compact';
  const minutes = bounded(eff.idleMaintenanceRefreshMinutes, 0, 0, CEILING_MINUTES_CEILING);
  // A runtime that keeps its own cache warm (`warmBy`, #861) is not refreshed from here, so its interval is nobody's to refuse.
  const refused = wantsWarm && answer.warm && minutes * 60000 > answer.maxRefreshMs
    ? `A refresh every ${minutes} minutes would arrive after the cache has gone cold.`
    : null;
  return {
    mode,
    warm: wantsWarm && answer.warm && !refused,
    compact: wantsCompact && answer.compact && !refused,
    refused,
    warmNote: runtimeWarmNote(answer),
    callsCold: answer.callsCold === true,
    maxRefreshMs: answer.maxRefreshMs,
    intervalMs: minutes ? minutes * 60000 : answer.maxRefreshMs,
    limit: bounded(eff.idleMaintenanceRefreshLimit, 3, 1, REFRESH_LIMIT_CEILING),
    idleMs: bounded(eff.idleMaintenanceIdleMinutes, 10, 1, CEILING_MINUTES_CEILING) * 60000,
    ceilingMs: bounded(eff.idleMaintenanceCeilingMinutes, 180, 1, CEILING_MINUTES_CEILING) * 60000,
    bestEffortCompact: eff.idleMaintenanceBestEffortCompact === true,
  };
}

function say(session) {
  if (ctx.onStateChanged) ctx.onStateChanged(stateOf(session));
  tellPauseState();
}

function record(session, label, detail) {
  const id = session.handle.sessionId();
  if (id && ctx.recordLifecycle) ctx.recordLifecycle(id, 'maintenance', label, detail);
}

function clear(session) {
  cancel(session.timer);
  session.timer = null;
  session.nextAction = null;
  session.nextAt = null;
}

function arm(session, action, at) {
  clear(session);
  session.nextAction = action;
  session.nextAt = at;
  session.timer = later(() => {
    tick(session, action).catch((err) => { if (ctx.log) ctx.log.warn(`[idle-maintenance] an action failed: ${err.message}`); });
  }, Math.max(0, at - now()));
  say(session);
}

function endPeriod(session, why) {
  clear(session);
  session.running = null;
  session.ended = why;
  if (ctx.log) ctx.log.info(`[idle-maintenance] session=${session.handle.sessionId()} period ended: ${why}`);
  say(session);
}

// What comes next in a period, from where it stands. Nothing is sent from here: `tick` decides again when the time comes.
function armNext(session) {
  const { plan } = session;
  // Off (#989): the period ends here rather than waiting, so nothing is overdue when the switch is Auto again.
  if (pausedAt !== null && (plan.warm || plan.compact)) { endPeriod(session, 'paused'); return; }
  // A cold cache is never kept warm, and compacting it takes the user's say-so.
  if (session.verdict === 'cold') {
    if (plan.compact && plan.bestEffortCompact) arm(session, 'compact', now());
    else endPeriod(session, 'cold');
    return;
  }
  if (plan.warm && session.refreshes < plan.limit) arm(session, 'warm', Math.max(now(), session.lastTurnAt + plan.intervalMs));
  else if (plan.compact) arm(session, 'compact', plan.warm ? now() : Math.max(now(), session.clockAt + plan.idleMs));
  else if (plan.warm) endPeriod(session, 'limit');
  else { clear(session); say(session); }
}

// A real turn of the user's ended: a new idle period, with its own count and its own clock.
function startPeriod(session) {
  session.clockAt = now();
  session.lastTurnAt = session.clockAt;
  session.refreshes = 0;
  session.verdict = null;
  session.ended = null;
  session.running = null;
  session.gaveUpAtLine = null;
  session.pausedInAction = false;
  session.plan = planFor(session);
  armNext(session);
}

// Has a kept-warm cache gone cold by now? Only a period that sent a refresh has a warm cache to lose.
const pastBoundAt = (session, at) => at - session.lastTurnAt > session.plan.maxRefreshMs + BOUND_SLACK_MS;

function retryOrEnd(session, action) {
  const { plan } = session;
  const retryAt = now() + BLOCKED_RETRY_MS;
  // A refresh that cannot go out before the cache expires would only rebuild it, which this feature must not do. A compaction
  // after refreshes is the same unless the user allowed a best-effort one.
  const pastBound = (action === 'warm' && retryAt - session.lastTurnAt > plan.maxRefreshMs)
    || (action === 'compact' && session.refreshes > 0 && !plan.bestEffortCompact && pastBoundAt(session, retryAt));
  if (pastBound || retryAt - session.clockAt > plan.ceilingMs) { endPeriod(session, 'blocked'); return; }
  arm(session, action, retryAt);
}

async function tick(session, action) {
  session.timer = null;
  if (stopped || session.gone) return;
  session.plan = planFor(session);
  const { plan } = session;
  session.nextAction = null;
  session.nextAt = null;
  if (pausedAt !== null) { endPeriod(session, 'paused'); return; }
  if (session.verdict === 'cold' || !plan[action]) {
    if (session.verdict !== 'cold' || !(action === 'compact' && plan.compact && plan.bestEffortCompact)) { armNext(session); return; }
  }
  if (now() - session.clockAt > plan.ceilingMs) { endPeriod(session, 'ceiling'); return; }
  // The machine slept, or the override came long after the last turn: the cache has gone, and a refresh would rebuild it.
  if (action === 'warm' && pastBoundAt(session, now())) { endPeriod(session, 'late'); return; }
  const lateCompact = action === 'compact' && session.refreshes > 0 && pastBoundAt(session, now());
  if (lateCompact && !plan.bestEffortCompact) { endPeriod(session, 'late'); return; }
  if (lateCompact) session.verdict = 'unknown';
  if (!session.handle.open()) { retryOrEnd(session, action); return; }
  if (action === 'warm') session.usageBefore = session.handle.usage();
  session.running = action;
  const period = session.clockAt;
  // While the answer is out, the outcome is this function's to record; `maintenance-ended` leaves it alone then.
  session.awaitingAnswer = true;
  let res;
  try { res = await session.handle.maintain({ action }); } finally { session.awaitingAnswer = false; }
  if (stopped || session.gone) return;
  if (res && res.ok && ctx.recordMaintenance) {
    // A record that cannot be written must not take the outcome with it.
    try {
      ctx.recordMaintenance({ sessionId: session.handle.sessionId(), kind: action, key: res.key || null, text: res.text || null, at: now() });
    } catch (err) {
      if (ctx.log) ctx.log.warn(`[idle-maintenance] a turn was not recorded: ${err.message}`);
    }
  }
  if (session.clockAt !== period || session.running !== action) return; // something has moved the period on meanwhile
  // A line still in the pipe, or an action its idle edge ends, goes on at that edge or at `maintenance-ended`.
  if (res && res.inPipe && res.endsBy !== 'answer') return;
  // ...unless that end came while the answer was out: a runtime that said at once no turn would start.
  if (res && res.ok && action === 'compact' && res.endsBy !== 'answer' && typeof session.handle.maintaining === 'function' && !session.handle.maintaining()) {
    record(session, 'Compaction skipped', 'no turn began');
    endPeriod(session, 'refused');
    return;
  }
  if (!res || !res.ok) {
    if (action === 'compact') record(session, 'Compaction skipped', String((res && res.reason) || ''));
    endPeriod(session, 'refused');
    return;
  }
  if (action === 'compact' && res.endsBy === 'answer') afterCompact(session);
}

function afterCompact(session) {
  // Best effort unless a hit was observed, which a compaction with no refresh before it never has.
  const bestEffort = session.verdict !== 'warm';
  record(session, bestEffort ? 'Compacted while idle (best effort)' : 'Compacted while idle', '');
  endPeriod(session, 'compacted');
}

// A warm turn ended: judge it, and decide what comes next from the plan as it now stands.
function afterWarm(session) {
  session.running = null;
  session.plan = planFor(session);
  const { plan } = session;
  session.refreshes += 1;
  session.lastTurnAt = now();
  session.verdict = hitVerdict(session.usageBefore, session.handle.usage(), plan.callsCold);
  record(session, 'Refresh', session.verdict);
  // Off at any time during the refresh ends the period, even where the user is back before it ended.
  if (pausedAt !== null || session.pausedInAction) { endPeriod(session, 'paused'); return; }
  if (session.verdict === 'cold') {
    // Keeping a cold cache warm would be rebuilding it. Compacting would read the whole context at full price, so it
    // takes the user's say-so.
    if (plan.compact && plan.bestEffortCompact) arm(session, 'compact', now());
    else endPeriod(session, 'cold');
    return;
  }
  if (!plan.warm && !plan.compact) { endPeriod(session, 'off'); return; }
  armNext(session);
}

function sessionFor(handle) {
  let session = sessions.get(handle.tag);
  if (!session) {
    session = { handle, overrides: {}, boundId: null, timer: null, nextAction: null, nextAt: null, refreshes: 0, plan: null, verdict: null, ended: null, running: null, clockAt: 0, lastTurnAt: 0, usageBefore: null, atBusy: null, pausedInAction: false, gone: false };
    sessions.set(handle.tag, session);
  }
  return session;
}

const hasOverrides = (session) => Object.keys(session.overrides).length > 0;

// The stored override, kept by session id through `ctx` (spec 45, O2). A store that fails costs the memory, never the edge.
function loadOverride(id) {
  if (!ctx.loadOverride) return null;
  try { return ctx.loadOverride(id) || null; } catch (err) {
    if (ctx.log) ctx.log.warn(`[idle-maintenance] a stored override was not read: ${err.message}`);
    return null;
  }
}
function saveOverride(session) {
  if (!session.boundId || !ctx.saveOverride) return;
  try { ctx.saveOverride(session.boundId, hasOverrides(session) ? { ...session.overrides } : null); } catch (err) {
    if (ctx.log) ctx.log.warn(`[idle-maintenance] an override was not stored: ${err.message}`);
  }
}

/**
 * Bind the schedule to the id its handle answers now. The first id a process gets takes back what was stored for it, so a
 * resumed session runs on the mode last picked for it. A later id (a re-key) takes its own stored override where it has
 * one, and otherwise keeps the running one, which is then stored under the new id as well: the override already outlived a
 * re-key in memory, and a restart must not undo that.
 */
function bindStored(session) {
  const id = session.handle.sessionId();
  if (!id || id === session.boundId) return;
  session.boundId = id;
  const stored = loadOverride(id);
  if (stored) {
    session.overrides = { ...stored };
    if (session.plan) session.plan = planFor(session);
  } else if (hasOverrides(session)) {
    saveOverride(session);
  }
}

// What `src/app/agent-rpc.js` reports about a session it drives. A quiet edge is a maintenance turn's own. `confirmed` on
// the idle edge that ends an action is whether the op the backend named as its proof came (`false`), or `null` where it
// named none.
function track({ edge, handle, quiet, confirmed = null, cause = null }) {
  if (!ctx || stopped) return;
  const session = sessionFor(handle);
  if (edge !== 'exit') bindStored(session);
  switch (edge) {
    case 'start':
      tellPauseState();
      return;
    case 'exit':
      clear(session);
      session.gone = true;
      sessions.delete(handle.tag);
      tellPauseState();
      return;
    case 'rekey':
      // Another conversation now: nothing planned for the last one applies to it.
      clear(session);
      session.running = null;
      session.clockAt = 0;
      session.ended = null;
      session.verdict = null;
      session.refreshes = 0;
      session.pausedInAction = false;
      // A `/clear` moves in the middle of its own turn, whose end must not count as a turn of the new conversation.
      session.atBusy = handle.busy() ? { usage: handle.usage(), ended: null, refreshes: 0, clockAt: 0, lastTurnAt: 0 } : null;
      say(session);
      return;
    case 'maintenance-ended':
      // It ended with no turn to report it: refused, or a turn that was promised and never began.
      // A compaction's outcome comes with `maintain`'s answer while `tick` still waits for it; one whose answer is already
      // in, and which was to end at its idle edge, has nobody else left to end it.
      if (session.running === 'warm') {
        // A warm turn that was only slow can still begin. Its edges are then no longer quiet, and no line of anyone's explains
        // them: remember where the count stood.
        session.gaveUpAtLine = handle.linesSent();
        endPeriod(session, 'refused');
      } else if (session.running === 'compact' && !session.awaitingAnswer && cause !== 'rekey') {
        // (A re-key is followed by its own edge, which clears the period without a record.)
        // A compaction its idle edge was to end, and no turn came for it: nothing confirms it ran.
        record(session, 'Compaction skipped', 'no turn began');
        endPeriod(session, 'refused');
      }
      return;
    case 'busy':
      if (quiet) return;
      if (session.gaveUpAtLine !== null && session.gaveUpAtLine !== undefined && session.gaveUpAtLine === handle.linesSent()) {
        session.lateTurn = true;
        return;
      }
      clear(session);
      session.running = null;
      session.atBusy = { usage: handle.usage(), ended: session.pausedInAction ? 'paused' : session.ended, refreshes: session.refreshes, clockAt: session.clockAt, lastTurnAt: session.lastTurnAt };
      session.clockAt = -1;
      say(session);
      return;
    case 'idle':
      break;
    default:
      return;
  }
  if (quiet) {
    if (session.running === 'warm') afterWarm(session);
    else if (session.running === 'compact' && confirmed === false) {
      // The runtime declined the compaction and still ended the turn as usual (measured with nothing to compact).
      record(session, 'Compaction skipped', 'no compaction took place');
      endPeriod(session, 'refused');
    } else if (session.running === 'compact') afterCompact(session);
    return;
  }
  if (session.lateTurn) { session.lateTurn = false; return; } // a warm turn given up on, which began after all: it starts nothing
  if (handle.busy()) return; // a held prompt has already gone out; its turn's end is the one that counts
  // A line that reached no model (a local command such as a cost report) is not a turn: the clock stays where it was.
  const before = session.atBusy;
  session.atBusy = null;
  if (before && before.usage === handle.usage()) {
    session.ended = before.ended;
    session.refreshes = before.refreshes;
    session.clockAt = before.clockAt;
    session.lastTurnAt = before.lastTurnAt;
    if (session.clockAt > 0 && !session.ended) { session.plan = planFor(session); armNext(session); } else say(session);
    return;
  }
  startPeriod(session);
}

function stateOf(session) {
  const plan = session.plan || planFor(session);
  return {
    sessionId: session.handle.sessionId(),
    mode: plan.mode,
    declined: Boolean(plan.declined),
    refused: plan.refused || null,
    warmNote: plan.warmNote || null,
    nextAction: session.nextAction,
    nextAt: session.nextAt,
    running: session.running,
    refreshes: session.refreshes,
    limit: plan.limit || 0,
    verdict: session.verdict,
    ended: session.ended,
    paused: pausedAt !== null,
    overrides: { ...session.overrides },
  };
}

// --- The switch in the status bar (#989, spec 45 "The switch in the status bar") ---

// Is there anything to pause: the global mode, or the mode of a session that runs now? A session whose backend declines
// has none, whatever its settings say.
function inUse() {
  const active = (mode) => Boolean(mode) && mode !== 'off';
  if (ctx.globalMode && active(ctx.globalMode())) return true;
  for (const session of sessions.values()) if (active(planFor(session).mode)) return true;
  return false;
}

/** What the switch shows: `{ paused, inUse }`. */
function pauseState() {
  if (!ctx || stopped) return { paused: false, inUse: false };
  return { paused: pausedAt !== null, inUse: inUse() };
}

/** Tell the windows, but only what they were not told yet: `say` reaches here on every edge of every session. */
function tellPauseState() {
  if (!ctx || stopped || !ctx.onPauseChanged) return;
  const state = pauseState();
  const text = JSON.stringify(state);
  if (text === lastPauseState) return;
  lastPauseState = text;
  ctx.onPauseChanged(state);
}

/**
 * Off (`true`) or Auto. Off ends every period that waits; an action already out ends normally and nothing follows it. No
 * setting and no override is written. Auto starts nothing: a session's next turn does, or an overdue compaction would run
 * the moment the user is back.
 */
function setPaused(paused, why = 'user') {
  if (!ctx || stopped || paused === (pausedAt !== null)) return pauseState();
  pausedAt = paused ? now() : null;
  if (ctx.log) ctx.log.info(`[idle-maintenance] ${paused ? 'off' : 'auto'} (${why})`);
  if (paused) {
    for (const session of sessions.values()) {
      if (session.timer) endPeriod(session, 'paused');
      else if (session.running) session.pausedInAction = true;
      // A period interrupted by a busy edge comes back if that turns out to be no turn (a local command): it ends too.
      else if (session.atBusy && session.atBusy.clockAt > 0 && !session.atBusy.ended) session.atBusy.ended = 'paused';
    }
  }
  tellPauseState();
  return pauseState();
}

/**
 * The user is back (`src/app/presence.js`, `{ awaySince, awayMs }`): Off ends. Only for an absence that began while it was
 * Off. One that ended before the click can be reported after it, because the machine's idle time is polled. `awaySince` is
 * the last input main heard of, which may lie a little before the click itself, hence the slack.
 */
function userReturned(absence) {
  if (pausedAt === null || !absence || !(absence.awaySince >= pausedAt - RETURN_SLACK_MS)) return;
  setPaused(false, 'the user is back');
}

function find(sessionId) {
  for (const s of sessions.values()) {
    if (s.handle.sessionId() === sessionId) { bindStored(s); return s; }
  }
  return null;
}

/**
 * The running session's own values; a null removes one. Nothing here is written to the settings; the values are stored with
 * the session's id, so a restart or a resume of it takes them back (spec 45, O2). It re-plans only a period still waiting:
 * one that has ended stays ended until the user's next turn, so a change here can neither compact a second time nor rebuild
 * a cold cache.
 */
function setOverride(sessionId, patch) {
  const session = find(sessionId);
  if (!session) return null;
  let changed = false;
  for (const [key, value] of Object.entries(patch || {})) {
    if (!key.startsWith('idleMaintenance')) continue;
    if (value === null || value === undefined) { if (key in session.overrides) { delete session.overrides[key]; changed = true; } }
    else if (session.overrides[key] !== value) { session.overrides[key] = value; changed = true; }
  }
  if (changed) saveOverride(session);
  session.plan = planFor(session);
  if (session.clockAt > 0 && !session.running && !session.ended) armNext(session);
  tellPauseState(); // a mode picked in a session with no period yet brings the switch up as well
  return stateOf(session);
}

function getState(sessionId) {
  const session = find(sessionId);
  return session ? stateOf(session) : null;
}

/** Before the database closes (main-process.md, #76): set synchronously, so a tick already on its way does nothing. */
function stop() {
  stopped = true;
  for (const session of sessions.values()) clear(session);
  sessions.clear();
}

// For the settings screen, which has no session: what each backend leaves to its runtime, `[{ backendId, label, note }]`.
function runtimeWarmNotes() {
  const rows = ctx && ctx.runtimeWarmNotes ? ctx.runtimeWarmNotes() : [];
  return Array.isArray(rows) ? rows : [];
}

function registerIpc(ipc) {
  ipc.handle('idle-maintenance-state', (_event, sessionId) => getState(sessionId));
  ipc.handle('idle-maintenance-runtime-warm', () => runtimeWarmNotes());
  ipc.handle('idle-maintenance-set', (_event, sessionId, patch) => setOverride(sessionId, patch));
  // Told first: a window that asks (a changed setting) must not leave the others, or the next push, behind.
  ipc.handle('idle-maintenance-pause-state', () => { tellPauseState(); return pauseState(); });
  ipc.handle('idle-maintenance-pause', (_event, paused) => setPaused(paused === true));
}

module.exports = { init, registerIpc, track, stop, getState, setOverride, setPaused, pauseState, tellPauseState, userReturned, hitVerdict, runtimeWarmNotes, REFRESH_LIMIT_CEILING };
