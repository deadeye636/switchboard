'use strict';
// child-runner.js — the machinery a running agent session uses to start ANOTHER session and follow it (spec 39, spec 41).
//
// Shared by the review runner (`review-runner.js`: a read-only second opinion) and the task runner (`task-runner.js`: a
// writing task in a worktree of its own). One runner per own-server registration (the caller's session). `start` opens a
// session on a target through the ordinary spawn path, follows it with `agentRpc.observe` (no view, no tab), sends one
// turn, takes the last assistant text when that turn ends, and stops the session; `result` answers what became of it.
// The caller polls (spec 37 O2: one blocking call is not safe on every CLI).
//
// What differs between the kinds is a POLICY: the sentences, the caps, the preamble, the launch options, what happens to
// an ask, what has to be prepared before the spawn (a worktree) and what a result carries. Everything else — the id
// table, the per-caller and app-wide caps, the timers, the end of a turn, the stop path, the caller ending — is here once.
//
// Electron-free and db-free, and it names no backend: the targets, their options and every effect arrive through `ctx`
// (`listTargets`, `openTerminal`, `agentRpc`, `activeSessions`, `stopSession`, `timeline`, `linkSession`, `storedModel`, `storedOptions`, `listModels`,
// `notifyProjectsChanged`, `getAppQuitting`, `now`, `setTimer`, `clearTimer`, `defer`, `log`), so `node --test` drives it
// with fakes.

const crypto = require('crypto');
const { cutText } = require('../session/turn-view');
const { REFUSAL: NO_ACCESS } = require('./project-access');
const { samePath } = require('./path-containment');

const MAX_PROMPT = 16000;
const MAX_TEXT = 32768;           // code points (spec 39 O21)
const POLL_AFTER_SECONDS = 30;
const KEEP_RESULTS = 8;
const KEEP_MS = 60 * 60 * 1000;
// The longest a result call may wait for its run (#941). Below the shortest tool-call timeout measured on a caller (Pi's
// 60 s, spec 41 "Measured: MCP tool-call timeouts"), with room for the answer to travel.
const MAX_WAIT_SECONDS = 45;

const TERMINAL = new Set(['done', 'failed', 'timeout', 'stopped']);

/**
 * policy: {
 *   name         the log prefix ('review', 'task')
 *   maxMs        the time cap from the moment a start is accepted
 *   appCap       how many of this kind run over all callers
 *   running      a Set: the ids of this kind running anywhere in the app (one per kind, shared by its runners)
 *   sentences    the fixed sentences; `alreadyRunning(id)`, `timeoutAfter(seconds)` and `ended(id, state)` are functions
 *   preamble(rec)            text sent before the caller's prompt
 *   launchOptions(rec)       options merged after the target's profile and the model (the depth marker is added here)
 *   linkKind                 what the stored link calls the child ('review', 'task')
 *   prepare(rec, scope)      optional, async: work before the spawn -> { ok: true, cwd } | { ok: false, error }
 *   discard(rec)             optional, async: undo `prepare` for a start that is refused
 *   observer(rec, api)       optional: members that replace or add to the shared observer (`onAsk`, `onAskSettled`, ...)
 *   onFinish(rec)            optional: called once when a child ends, before its session is stopped
 *   project(rec, base)       optional: the result a poll answers, from the shared one
 *   keepText(state)          optional: which end states carry the text in `result` besides done and timeout
 * }
 * deps: { projectPath, callerTag, callerIsChild, maxMs, ctx, access, notifyCaller }. `maxMs` is a test seam for the cap (spec 39, M7): it only
 * shortens it, to one second at the least; anything that is not a number below the policy's cap keeps the cap.
 * `access` is optional (`project-access.js` `forCaller`, spec 51): a start naming a `project` asks `access.check('start', ref)`
 * first and then runs against the target's path (prepare, cwd, stored model); without it a named project is refused.
 * `notifyCaller` (#941, the caller's `runEndMessages`): when a child ends, the caller is sent a message from the app
 * (`agentRpc.queueAppTurn`) naming its id, kind and state, unless the caller already fetched the final result, has ended,
 * or the app is quitting. Only a caller driven over a pipe has a queue to take it; a terminal caller is not sent anything.
 * -> { targets(), start({ backend, prompt, project, model, effort }), result(id), waitResult(id, seconds), cancel(id), release() }
 */
function createChildRunner(policy, { projectPath, callerTag, callerIsChild = false, maxMs, ctx, access, notifyCaller = false } = {}) {
  const S = policy.sentences;
  const capMs = Number.isFinite(maxMs) && maxMs > 0 && maxMs < policy.maxMs ? Math.max(1000, Math.floor(maxMs)) : policy.maxMs;
  // The timeout sentence names the cap that applied, so a shortened one for a measurement does not name the full cap.
  const timeoutSentence = capMs === policy.maxMs ? S.timeout : S.timeoutAfter(Math.ceil(capMs / 1000));
  const now = () => (ctx && typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const quitting = () => !!(ctx && typeof ctx.getAppQuitting === 'function' && ctx.getAppQuitting());
  const setTimer = (fn, ms) => {
    const t = ctx && typeof ctx.setTimer === 'function' ? ctx.setTimer(fn, ms) : setTimeout(fn, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const clearTimer = (t) => { if (t) (ctx && typeof ctx.clearTimer === 'function' ? ctx.clearTimer(t) : clearTimeout(t)); };
  const defer = (fn) => (ctx && typeof ctx.defer === 'function' ? ctx.defer(fn) : setImmediate(fn));
  const log = (ctx && ctx.log) || { info() {}, warn() {}, debug() {} };
  const tag = `[${policy.name}]`;

  const records = new Map(); // child id -> record, oldest first
  let released = false;

  // The session's id NOW, found by its tag: a backend that adopts its runtime's id re-keys the session.
  function idOfTag(t) {
    if (!t || !ctx || !ctx.activeSessions) return null;
    for (const [id, s] of ctx.activeSessions) if (s && s._terminalTag === t) return id;
    return null;
  }
  const callerId = () => idOfTag(callerTag);
  // The id is kept on the record: an ended session has left the live map, and the id it was started under names no
  // transcript once the runtime gave it another.
  const sessionIdOf = (rec) => {
    const now = rec.session ? idOfTag(rec.session._terminalTag) : null;
    if (now) rec.sessionId = now;
    return rec.sessionId;
  };

  function targets() {
    let list = [];
    try { list = (ctx && typeof ctx.listTargets === 'function' ? ctx.listTargets() : []) || []; } catch (err) {
      log.warn(`${tag} the targets could not be listed: ${err.message}`);
      return [];
    }
    // What the user released per target for this project (#940), so the caller does not have to guess.
    return list.map((t) => {
      if (!t || !t.choices || typeof ctx.storedOptions !== 'function') return t;
      let stored = {};
      try { stored = ctx.storedOptions(t.id, projectPath) || {}; } catch { stored = {}; }
      const released = {
        models: t.choices.model ? lines(stored[t.choices.model.releasedBy]) : [],
        // A level a run never takes is not shown as released (#948): naming it would only be refused.
        efforts: t.choices.effort ? lines(stored[t.choices.effort.releasedBy]).filter((l) => !(t.choices.effort.notForRuns || []).includes(l)) : [],
      };
      return { ...t, released };
    });
  }

  function prune() {
    const t = now();
    const told = [...records.values()].filter((r) => r.told && !r.fetchedFinal);
    for (const [id, rec] of records) {
      if (TERMINAL.has(rec.state) && t - rec.endedAt > KEEP_MS) records.delete(id);
    }
    const ended = [...records.values()].filter((r) => TERMINAL.has(r.state));
    while (ended.length > KEEP_RESULTS) records.delete(ended.shift().id);
    // A message about a result that is gone would name an id nobody knows any more, so its hint goes too (#944).
    if (told.some((rec) => records.get(rec.id) !== rec)) recheckCaller();
  }

  // The one way a child ends. Clears its timer, leaves the app-wide count, cuts the text and stops the session once.
  function finish(rec, state, reason) {
    if (TERMINAL.has(rec.state)) return;
    clearTimer(rec.timer);
    rec.timer = null;
    policy.running.delete(rec.id);
    rec.state = state;
    rec.reason = reason || null;
    rec.endedAt = now();
    // A child cut off mid-reply keeps what was streaming: newer than the last finished entry, when there is one.
    const raw = state === 'done' ? (rec.lastText || rec.planText) : (rec.partialText || rec.lastText);
    if (raw) {
      rec.truncated = Array.from(raw).length > MAX_TEXT;
      rec.text = cutText(raw, MAX_TEXT);
    }
    if (typeof policy.onFinish === 'function') {
      try { policy.onFinish(rec); } catch (err) { log.warn(`${tag} ending ${rec.id} failed: ${err.message}`); }
    }
    log.info(`${tag} ${rec.id} ${state}${rec.refusedActions ? ` (${rec.refusedActions} action(s) refused)` : ''}`);
    wake(rec);
    // Told later, not now: a cancel answers its final state in this same call, and that answer is the result fetched.
    if (rec.accepted) defer(() => tellCaller(rec));
    // The app's own shutdown ends every session; nothing is called into a closing app.
    if (rec.session && !quitting() && !rec.session.exited) {
      try {
        ctx.stopSession(rec.session, sessionIdOf(rec), { timeline: ctx.timeline, reason: S.stopReason, byApp: true });
      } catch (err) { log.warn(`${tag} the ${policy.name} session could not be stopped: ${err.message}`); }
    }
    prune();
  }

  // A result call waiting for its run (#941) answers when the run ends or, for a task, needs the user.
  function wake(rec) {
    if (!rec.waiters) return;
    const waiting = [...rec.waiters];
    rec.waiters.clear();
    for (const done of waiting) done();
  }

  // The caller is told a child ended (#941), once, and only while it can still use it.
  function tellCaller(rec) {
    if (!notifyCaller || rec.told || rec.fetchedFinal || released || quitting() || records.get(rec.id) !== rec) return;
    rec.told = true;
    const caller = callerId();
    if (!caller || !ctx.agentRpc || typeof ctx.agentRpc.queueAppTurn !== 'function') return;
    let queued = null;
    try {
      queued = ctx.agentRpc.queueAppTurn(caller, {
        text: S.ended(rec.id, rec.state),
        // Asked again right before it is written: a result fetched or dropped meanwhile, or a caller gone, makes it moot.
        wanted: () => !rec.fetchedFinal && records.get(rec.id) === rec && !released && !quitting(),
      });
    } catch (err) { log.warn(`${tag} the caller could not be told: ${err.message}`); }
    if (!queued || queued.ok !== true) log.info(`${tag} ${rec.id} ended; the caller takes no message (${(queued && queued.error) || 'no answer'})`);
  }

  // The agent has the final state now, so no message about it is sent (#941), and the hint about one that waits goes (#944).
  function noteFetched(rec) {
    if (rec.fetchedFinal) return;
    rec.fetchedFinal = true;
    if (rec.told) recheckCaller();
  }
  function recheckCaller() {
    const caller = callerId();
    if (!caller || !ctx.agentRpc || typeof ctx.agentRpc.recheckAppTurns !== 'function') return;
    try { ctx.agentRpc.recheckAppTurns(caller); } catch (err) { log.warn(`${tag} the caller's waiting message could not be looked at: ${err.message}`); }
  }

  // What a policy's own observer members may reach. Nothing here is a second way to end a child.
  const api = {
    finish, quitting, setTimer, clearTimer, defer, log, wake,
    sessionIdOf,
    answerAsk: (rec, requestId, answer) => {
      const id = sessionIdOf(rec);
      if (!id || !ctx.agentRpc || typeof ctx.agentRpc.answerAsk !== 'function') return { ok: false };
      try { return ctx.agentRpc.answerAsk(id, requestId, answer) || { ok: false }; } catch { return { ok: false }; }
    },
  };

  function observerFor(rec) {
    const shared = {
      onBusy(busy, outcome) {
        sessionIdOf(rec);   // the session is live here; a process that ends by itself later cannot be asked
        if (busy) { rec.sawBusy = true; return; }
        // An idle before the turn began is the start settling, not the end of the child's turn.
        if (!rec.sawBusy || rec.state !== 'running') return;
        defer(() => {
          if (rec.state !== 'running') return;
          if (quitting()) { finish(rec, 'stopped', S.appQuitting); return; }
          // A turn somebody stopped is no answer: what it said before the Stop is kept, never returned as `done`.
          if (outcome === 'stopped') { finish(rec, 'stopped', S.sessionStopped); return; }
          // A turn that ended in a failed model call is no answer, whatever it said on the way.
          if (rec.turnFailed || outcome === 'failed') finish(rec, 'failed', S.noReply);
          else if (rec.lastText || rec.planText) finish(rec, 'done');
          else finish(rec, 'failed', S.noReply);
        });
      },
      onPartial(text) {
        rec.partialText = typeof text === 'string' && text.trim() ? text : null;
      },
      onEntry(entry, text) {
        // `_failed` is the neutral mark a backend's decoder puts on a failed model call (spec 39, "Detect the end of the turn").
        if (entry && entry._failed) { rec.turnFailed = true; return; }
        if (typeof text === 'string' && text.trim()) rec.lastText = text;
      },
      onExit() {
        if (rec.state !== 'running') return;
        defer(() => finish(rec, 'stopped', quitting() ? S.appQuitting : S.sessionStopped));
      },
    };
    const own = typeof policy.observer === 'function' ? policy.observer(rec, api) : {};
    return { ...shared, ...own };
  }

  function onTimeout(rec) {
    if (rec.state !== 'running') return;
    if (quitting()) { finish(rec, 'stopped', S.appQuitting); return; }
    const id = sessionIdOf(rec);
    if (id && ctx.agentRpc && typeof ctx.agentRpc.abortTurn === 'function') {
      Promise.resolve(ctx.agentRpc.abortTurn(id)).catch(() => {});
    }
    finish(rec, 'timeout', timeoutSentence);
  }

  // A start naming a `project` (spec 51): the target's path after `access.check('start', ref)`. Without an `access` any
  // non-empty ref is refused (fail closed) with the one refusal sentence the check itself answers.
  async function checkedTarget(ref) {
    if (!access || typeof access.check !== 'function') return { ok: false, error: NO_ACCESS };
    let res;
    try { res = await access.check('start', ref); } catch (err) {
      log.warn(`${tag} the access check failed: ${err && err.name}`);
      return { ok: false, error: NO_ACCESS };
    }
    if (!res || res.ok !== true || typeof res.path !== 'string' || !res.path) {
      return { ok: false, error: res && typeof res.text === 'string' && res.text ? res.text : NO_ACCESS };
    }
    return { ok: true, path: res.path };
  }

  /** -> { ok: true, accepted } | { ok: false, error } */
  // What the caller may pick for this run (#940): a model and an effort the user released for the target in its settings
  // (`target.choices`, from the descriptor's `childChoices`), and that the target offers as far as its model list says.
  // -> { ok: true, model, options } | { ok: false, error }. What the caller does not name is the value stored for the target.
  const lines = (v) => String(v == null ? '' : v).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  function storedModelOf(target, startPath) {
    try { return typeof ctx.storedModel === 'function' ? String(ctx.storedModel(target.id, startPath) || '') : ''; } catch { return ''; }
  }
  function storedOptionsOf(target, startPath) {
    try { return (typeof ctx.storedOptions === 'function' ? ctx.storedOptions(target.id, startPath) : null) || {}; } catch { return {}; }
  }
  // The effort stored for the target (#947), where the target says which option that is and its profile does not set it.
  // A level that is for sessions only (`notForRuns`, #948) is not sent: the run gets the CLI's own setting.
  function storedEffortOf(target, stored) {
    const option = target.choices && target.choices.effort ? target.choices.effort.option : null;
    if (!option || Object.prototype.hasOwnProperty.call(target.options || {}, option)) return '';
    const level = typeof stored[option] === 'string' ? stored[option] : '';
    return (target.choices.effort.notForRuns || []).includes(level) ? '' : level;
  }
  const effortOptions = (target, effort) => (effort ? { [target.choices.effort.option]: effort } : {});
  /** What a start runs on when the caller names nothing. */
  const storedChoice = (target, startPath) => ({ ok: true, model: storedModelOf(target, startPath),
    options: effortOptions(target, storedEffortOf(target, storedOptionsOf(target, startPath))) });
  async function chosenFor(target, startPath, { model, effort, elsewhere = false }) {
    const storedModel = storedModelOf(target, startPath);
    const stored = storedOptionsOf(target, startPath);
    const choices = target.choices || {};
    const kind = policy.name;
    // tools/list shows what this caller's own project releases; a start in another project reads that project's settings.
    const ask = elsewhere ? 'The target project\'s settings decide what is released there.' : 'Ask tools/list for the ones that are.';
    if (model && !choices.model) return { ok: false, error: `${target.label} does not let a calling agent choose a model for a ${kind}.` };
    if (effort && !choices.effort) return { ok: false, error: `${target.label} does not let a calling agent choose an effort level for a ${kind}.` };
    if (model && !lines(stored[choices.model.releasedBy]).includes(model)) {
      return { ok: false, error: `The model "${model}" is not released for a ${kind} on ${target.label}. ${ask}` };
    }
    if (effort && !lines(stored[choices.effort.releasedBy]).includes(effort)) {
      return { ok: false, error: `The effort level "${effort}" is not released for a ${kind} on ${target.label}. ${ask}` };
    }
    if (effort && Array.isArray(choices.effort.levels) && !choices.effort.levels.includes(effort)) {
      return { ok: false, error: `${target.label} has no effort level "${effort}".` };
    }
    // The profile's own options are never the caller's to set (the permission mode, the approval gate).
    if (effort && target.options && Object.prototype.hasOwnProperty.call(target.options, choices.effort.option)) {
      return { ok: false, error: `${target.label} does not let a calling agent choose an effort level for a ${kind}.` };
    }
    // What the target offers, where its model list can say: a model it does not list, an effort its model does not take.
    let rows = null;
    if (typeof ctx.listModels === 'function') {
      try {
        const res = await ctx.listModels(target.id);
        // A list the backend only fell back to (its aliases, no answer from the CLI) is no list: the release decides.
        rows = res && res.ok !== false && res.fallback !== true && Array.isArray(res.models) && res.models.length ? res.models : null;
      } catch { rows = null; }
    }
    const idOf = (r) => (typeof r === 'string' ? r : String((r && (r.id || r.value)) || ''));
    if (model && rows && !rows.some((r) => idOf(r) === model)) {
      return { ok: false, error: `${target.label} does not offer the model "${model}".` };
    }
    const runModel = model || storedModel;
    // The effort this run would have: the caller's, else the stored one. A model the caller picked that does not take the
    // stored level is refused too, rather than started on a combination nobody chose.
    const runEffort = effort || storedEffortOf(target, stored);
    if (runEffort && rows && runModel) {
      const row = rows.find((r) => idOf(r) === runModel);
      const levels = row && Array.isArray(row.effortLevels) ? row.effortLevels : null;
      if (levels && !levels.includes(runEffort)) {
        return { ok: false, error: effort
          ? `The model "${runModel}" on ${target.label} does not take the effort level "${runEffort}".`
          : `The model "${runModel}" on ${target.label} does not take the effort level "${runEffort}" set in Switchboard; name a released effort level too.` };
      }
    }
    return { ok: true, model: runModel, options: effortOptions(target, runEffort) };
  }

  async function start({ backend, prompt, project, model, effort } = {}) {
    if (released) return { ok: false, error: S.callerEnded };
    if (callerIsChild) return { ok: false, error: S.callerIsChild };
    if (quitting()) return { ok: false, error: S.quitting };
    const text = typeof prompt === 'string' ? prompt : '';
    if (!text.trim()) return { ok: false, error: S.emptyPrompt };
    if (text.length > MAX_PROMPT) return { ok: false, error: S.longPrompt };
    const target = targets().find((t) => t && t.id === backend);
    if (!target) return { ok: false, error: S.noTarget };
    // The grant is checked before the caps are looked at or counted: a refused start leaves nothing behind.
    let startPath = projectPath;
    if (typeof project === 'string' && project.trim() !== '') {
      // A start the caps would refuse anyway raises no dialog; the same checks run again below, after the await (the race).
      const busy = [...records.values()].find((r) => r.state === 'running');
      if (busy) return { ok: false, error: S.alreadyRunning(busy.id) };
      if (policy.running.size >= policy.appCap) return { ok: false, error: S.appCap };
      const checked = await checkedTarget(project);
      if (!checked.ok) return { ok: false, error: checked.error };
      if (released) return { ok: false, error: S.callerEnded };
      if (quitting()) return { ok: false, error: S.quitting };
      startPath = checked.path;
    }
    // A model or an effort the caller named is checked before anything is counted (#940): a refused one starts nothing.
    const chosenModel = typeof model === 'string' ? model.trim() : '';
    const chosenEffort = typeof effort === 'string' ? effort.trim() : '';
    // Only a start that names one waits on the check: a plain start reaches its caps in the same tick, as before.
    let chosen = storedChoice(target, startPath);
    if (chosenModel || chosenEffort) {
      // A start the caps would refuse anyway does not wait for the model list first; the checks run again below.
      const busy = [...records.values()].find((r) => r.state === 'running');
      if (busy) return { ok: false, error: S.alreadyRunning(busy.id) };
      if (policy.running.size >= policy.appCap) return { ok: false, error: S.appCap };
      chosen = await chosenFor(target, startPath, { model: chosenModel, effort: chosenEffort, elsewhere: !samePath(startPath, projectPath) });
      if (!chosen.ok) return { ok: false, error: chosen.error };
      if (released) return { ok: false, error: S.callerEnded };
      if (quitting()) return { ok: false, error: S.quitting };
    }
    const mine = [...records.values()].find((r) => r.state === 'running');
    if (mine) return { ok: false, error: S.alreadyRunning(mine.id) };
    if (policy.running.size >= policy.appCap) return { ok: false, error: S.appCap };
    // The depth marker names the caller; a caller no longer running has nobody to answer to.
    const caller = callerId();
    if (!caller) return { ok: false, error: S.callerEnded };

    const rec = {
      id: crypto.randomUUID(),
      backend: target.id,
      sessionId: crypto.randomUUID(),
      session: null,
      state: 'running',
      startedAt: now(),
      endedAt: null,
      timer: null,
      sawBusy: false,
      lastText: null,
      partialText: null,
      turnFailed: false,
      planText: null,
      text: null,
      truncated: false,
      refusedActions: 0,
      reason: null,
    };
    // Counted from here, before the first await, so two starts at once cannot both pass the caps.
    records.set(rec.id, rec);
    policy.running.add(rec.id);
    rec.timer = setTimer(() => onTimeout(rec), capMs);

    let prepared = false;
    const refuse = async (error) => {
      clearTimer(rec.timer);
      policy.running.delete(rec.id);
      records.delete(rec.id);
      if (prepared && typeof policy.discard === 'function') {
        try { await policy.discard(rec); } catch (err) { log.warn(`${tag} undoing the preparation failed: ${err.message}`); }
      }
      return { ok: false, error };
    };

    let cwd = startPath;
    if (typeof policy.prepare === 'function') {
      let ready = null;
      try { ready = await policy.prepare(rec, { target, projectPath: startPath }); } catch (err) {
        log.warn(`${tag} the preparation threw: ${err.message}`);
        ready = { ok: false, error: S.notStarted };
      }
      prepared = true;
      if (rec.state !== 'running') return refuse(rec.reason || S.notStarted);
      if (quitting()) return refuse(S.quitting);
      if (!ready || ready.ok !== true) return refuse((ready && ready.error) || S.notStarted);
      cwd = ready.cwd || startPath;
    }

    // The profile wins over the stored defaults: session options are merged last (spec 39, "Design", step 1). `buildLaunch`
    // reads these options as sent, so the model is named here: the one the user set for the target in Switchboard
    // (owner, 2026-10-29), because Claude in plan mode ignores its own settings' model and falls back to Opus
    // (measured; it raises Haiku to Sonnet either way). None set sends an empty `model`, and the CLI decides (O15).
    // The stored effort goes along the same way (#947); none set sends no effort.
    // `spawnedBy` keeps the child from getting a group of the app's own server (depth 1).
    // A model or effort the caller chose (#940) replaces the stored one for this run only; the profile's options and the
    // policy's launch options are merged around it, so neither can loosen them.
    const sessionOptions = {
      backendId: target.id,
      ...(target.options || {}),
      model: chosen.model,
      ...chosen.options,
      ...policy.launchOptions(rec),
      spawnedBy: caller,
    };
    let opened = null;
    try { opened = await ctx.openTerminal(rec.sessionId, cwd, true, sessionOptions); } catch (err) {
      log.warn(`${tag} the ${policy.name} session threw on start: ${err.message}`);
      opened = { ok: false };
    }
    if ((!opened || opened.ok !== true) && quitting()) return refuse(S.quitting);
    if (!opened || opened.ok !== true) {
      if (opened && opened.error === 'no window') return refuse(S.noWindow);
      if (opened && opened.untrusted) return refuse(S.untrusted);
      log.info(`${tag} the ${policy.name} session did not start: ${(opened && opened.error) || 'no answer'}`);
      return refuse(rec.state === 'running' ? S.notStarted : (rec.reason || S.notStarted));
    }
    rec.session = ctx.activeSessions ? ctx.activeSessions.get(rec.sessionId) || null : null;
    if (rec.state !== 'running') {
      // Ended while the session was starting (the cap, the caller gone): the session that did start is stopped too.
      if (rec.session && !quitting() && !rec.session.exited) {
        try { ctx.stopSession(rec.session, rec.sessionId, { timeline: ctx.timeline, reason: S.stopReason, byApp: true }); } catch { /* gone */ }
      }
      return refuse(rec.reason || S.notStarted);
    }
    if (!rec.session) { finish(rec, 'failed', S.notStarted); return refuse(S.notStarted); }
    if (quitting()) { finish(rec, 'stopped', S.appQuitting); return refuse(S.quitting); }
    let observed = false;
    try { observed = ctx.agentRpc.observe(sessionIdOf(rec), observerFor(rec)); } catch { observed = false; }
    if (!observed) {
      finish(rec, 'failed', S.notStarted);
      return refuse(S.notStarted);
    }
    // Both ends as they are NOW: the child may have adopted its runtime's id, and the caller may have been re-keyed (a
    // fork, a /clear) while the session started, which the re-key's own follow-up could not see yet.
    const parentNow = callerId() || caller;
    if (rec.session) rec.session._spawnedBy = parentNow;
    if (typeof ctx.linkSession === 'function') {
      try { ctx.linkSession(sessionIdOf(rec), parentNow, policy.linkKind); } catch (err) {
        log.warn(`${tag} the ${policy.name} session could not be linked to its caller: ${err.message}`);
      }
    }
    // The sidebar learns of a session main started only when it reloads its projects (spec 39, O2): ask it to, so
    // the child's row appears under its caller now, from the live snapshot, not when the scan reads its transcript.
    if (typeof ctx.notifyProjectsChanged === 'function') {
      try { ctx.notifyProjectsChanged(); } catch { /* the window may be gone */ }
    }
    let sent = null;
    try { sent = await ctx.agentRpc.sendTurn(sessionIdOf(rec), { text: policy.preamble(rec) + text, mode: 'prompt' }); } catch { sent = null; }
    if (rec.state === 'running' && quitting()) { finish(rec, 'stopped', S.appQuitting); return refuse(S.quitting); }
    if (rec.state === 'running' && (!sent || sent.ok !== true)) finish(rec, 'failed', S.notSent);
    if (rec.state === 'failed') return refuse(S.notSent);
    rec.accepted = true;
    // Ended between the send and this answer: the caller is told like any other end.
    if (TERMINAL.has(rec.state)) defer(() => tellCaller(rec));
    const accepted = {
      id: rec.id,
      backend: rec.backend,
      state: 'running',
      startedAt: new Date(rec.startedAt).toISOString(),
      maxMinutes: capMs / 60000,
      pollAfterSeconds: POLL_AFTER_SECONDS,
    };
    return { ok: true, accepted: typeof policy.accepted === 'function' ? policy.accepted(rec, accepted) : accepted };
  }

  /** -> { ok: true, result } | { ok: false, error } — an unknown, expired or foreign id answers one sentence. */
  function result(id) {
    prune();
    const rec = typeof id === 'string' ? records.get(id) : null;
    if (!rec) return { ok: false, error: S.unknownId };
    if (TERMINAL.has(rec.state)) noteFetched(rec);
    const elapsedMs = (rec.endedAt || now()) - rec.startedAt;
    const sessionId = sessionIdOf(rec);
    let base;
    switch (rec.state) {
      case 'running':
        base = { id: rec.id, state: 'running', elapsedMs, pollAfterSeconds: POLL_AFTER_SECONDS, note: S.running };
        break;
      case 'done':
        base = { id: rec.id, state: 'done', text: rec.text || '', truncated: rec.truncated, refusedActions: rec.refusedActions, sessionId, elapsedMs };
        break;
      case 'timeout':
        base = { id: rec.id, state: 'timeout', reason: rec.reason, text: rec.text || '', truncated: rec.truncated, sessionId };
        break;
      default:
        base = { id: rec.id, state: rec.state, reason: rec.reason, ...(rec.session ? { sessionId } : {}) };
        if (typeof policy.keepText === 'function' && policy.keepText(rec.state)) {
          base.text = rec.text || '';
          base.truncated = rec.truncated;
        }
    }
    return { ok: true, result: typeof policy.project === 'function' ? policy.project(rec, base) : base };
  }

  /**
   * `result`, but a running child is waited for (#941): the answer comes when it ends, when it needs the user (what the
   * policy's projection calls `needs-input`) or after `seconds`, capped at MAX_WAIT_SECONDS, with the state it has then.
   * A missing, zero or unusable `seconds` answers at once, as `result` does.
   * -> Promise<{ ok: true, result } | { ok: false, error }>
   */
  function waitResult(id, seconds) {
    const now0 = result(id);
    const secs = Number(seconds);
    if (!now0.ok || now0.result.state !== 'running' || !Number.isFinite(secs) || secs <= 0) return Promise.resolve(now0);
    const rec = records.get(id);
    const ms = Math.min(MAX_WAIT_SECONDS, secs) * 1000;
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimer(timer);
        if (rec.waiters) rec.waiters.delete(done);
        resolve(result(id));
      };
      if (!rec.waiters) rec.waiters = new Set();
      rec.waiters.add(done);
      timer = setTimer(done, ms);
    });
  }

  /**
   * The caller cancels a child it started (#942). A running one is stopped like a timed-out one (its turn aborted, its
   * session stopped) and ends `stopped` with the cancel sentence, so it is told apart from a stop by the user; an ended
   * one is left as it is. Either way the answer is what `result` answers now. Only this runner's records are looked at,
   * so a foreign, unknown or expired id answers the same sentence as `result`.
   * -> { ok: true, result } | { ok: false, error }
   */
  function cancel(id) {
    prune();
    const rec = typeof id === 'string' ? records.get(id) : null;
    if (!rec) return { ok: false, error: S.unknownId };
    // The answer below is the final state, so the caller is not also sent a message about it (#941).
    noteFetched(rec);
    if (rec.state === 'running') {
      if (quitting()) {
        finish(rec, 'stopped', S.appQuitting);
      } else {
        const sid = sessionIdOf(rec);
        if (sid && ctx.agentRpc && typeof ctx.agentRpc.abortTurn === 'function') {
          Promise.resolve(ctx.agentRpc.abortTurn(sid)).catch(() => {});
        }
        finish(rec, 'stopped', S.cancelled);
      }
    }
    return result(id);
  }

  /** The caller's registration ended: a running child is stopped and every result is dropped (spec 39 O6, O7). */
  function release() {
    released = true;
    for (const rec of records.values()) {
      if (rec.state === 'running') finish(rec, 'stopped', quitting() ? S.appQuitting : S.callerEnded);
    }
    const told = [...records.values()].some((rec) => rec.told);
    records.clear();
    if (told && !quitting()) recheckCaller();
  }

  return { targets, start, result, waitResult, cancel, release };
}

module.exports = { createChildRunner, MAX_TEXT, MAX_PROMPT, POLL_AFTER_SECONDS, MAX_WAIT_SECONDS, TERMINAL };
