// app/check-run.js — one run of the project check: the session that judges, what it reported and what became of it (#964, spec 57).
//
// A run is one session. It starts in its backend's read-only mode and hands its findings over with a tool (servers/check-tools.js).
// The user picks on the page; the same session then applies them, in the mode the backend names for it. Only the last run of a project is
// kept, as one settings row (`projectCheck:<owner>`): there is no history to look after.
//
// This module names no backend: which one can run a check, in which modes, is its `checkProfile` (src/backends/review-targets.js).
'use strict';

const os = require('os');
const path = require('path');
const { isAtOrInside } = require('./path-containment');
const { settingsOwnerPath } = require('../shared/worktree-path');
const { readableError } = require('./readable-error');
const { CHECK_TOOL_NAMES } = require('../servers/check-tools');
const { checkPrompt, applyPrompt, recordPrompt, MODES, AREAS, DEFECTS } = require('./check-prompts');

let ctx = null;
const prepared = new Map(); // owner -> { before, choice } of the run that is about to start
const live = new Map();     // terminal tag -> { owner, projectPath, busy, skip, observer, own }

/**
 * @param {object} context `{ measure(projectPath), targets(), getSetting, setSetting, agentRpc: { setMode, sendTurn }, isRunning(sessionId),
 *   notifyChanged(owner), log }`; `agentRpc` also carries `observe(sessionId, observer)`
 */
function init(context) {
  ctx = context;
  prepared.clear();
  live.clear();
}

const keyOf = (owner) => `projectCheck:${owner}`;
const ownerOf = (projectPath) => settingsOwnerPath(projectPath);
const stored = (owner) => {
  const run = ctx.getSetting(keyOf(owner));
  return run && typeof run === 'object' && typeof run.sessionId === 'string' ? { ...run, choice: choiceOf(run.choice) } : null;
};
function save(owner, run) {
  ctx.setSetting(keyOf(owner), run);
  ctx.notifyChanged(owner);
}
const totalsOf = (measured) => (measured && measured.ok ? measured.clis.map((c) => ({ key: c.cli.key, label: c.cli.label, always: c.totals.always })) : []);

// A turn is going on, or the session waits for an answer it asked for (`waiting`: asked before each point, its turn ends with a question).
const UNDER_WAY = ['running', 'applying', 'waiting'];

/** What the user chose before the start: the areas to look at, and what becomes of defects. Anything unknown falls back to all and `ask`. */
function choiceOf(given) {
  const { areas, defects } = given && typeof given === 'object' ? given : {};
  const some = Array.isArray(areas) ? AREAS.filter((id) => areas.includes(id)) : [];
  return { areas: some.length ? some : [...AREAS], defects: DEFECTS.includes(defects) ? defects : 'ask' };
}

/** Is this file outside the project? `~` is the home folder; what only a shell could resolve is not taken for the project's. */
function isOutside(projectPath, file) {
  if (/^[$%]/.test(file)) return true;
  const full = /^~(?=[\\/]|$)/.test(file) ? path.join(os.homedir(), file.slice(1)) : path.resolve(projectPath, file);
  return !isAtOrInside(full, projectPath);
}

/** The last run as it stands: one whose session went away in the middle (the app was closed) is not going on. */
function lastRun(owner) {
  const run = stored(owner);
  if (!run) return null;
  const up = ctx.isRunning(run.sessionId);
  return { ...run, up, state: !up && UNDER_WAY.includes(run.state) ? 'stopped' : run.state };
}

/** What the page shows: the last run, and what a new one would run on. */
function stateOf(projectPath) {
  const [target] = ctx.targets();
  return { ok: true, target: target || null, run: lastRun(ownerOf(projectPath)) };
}

/** Measure, and answer what the renderer launches. The run itself begins when its session does (`forSession`). */
async function prepare(projectPath, given) {
  const [target] = ctx.targets();
  if (!target) return { ok: false, reason: 'No backend that can run a check is ready.' };
  const measured = await ctx.measure(projectPath);
  if (!measured.ok) return measured;
  const choice = choiceOf(given);
  prepared.set(ownerOf(projectPath), { before: totalsOf(measured), choice });
  return { ok: true, backendId: target.id, options: { ...target.options, projectCheck: true }, prompt: checkPrompt(measured, choice) };
}

/** Does this session get the check tools: a new one the page started, or the project's last check resumed. */
function isCheck({ projectPath, sessionId, isNew, options }) {
  if (isNew) return !!options && options.projectCheck === true;
  const run = stored(ownerOf(projectPath));
  return !!run && run.sessionId === sessionId;
}

/** The object behind the check tools of one registration. `sessionId` is a getter, because a session can change its id. */
function forSession({ tag, projectPath, sessionId, isNew }) {
  const owner = ownerOf(projectPath);
  const rec = { owner, projectPath, busy: false, skip: false, observer: null, was: sessionId() };
  live.set(tag, rec);
  if (isNew) {
    save(owner, { at: Date.now(), sessionId: sessionId(), state: 'running', before: [], choice: choiceOf(null), ...prepared.get(owner), after: [], findings: [], other: [], results: [] });
    prepared.delete(owner);
  } else {
    // Resumed: whatever turn was going on ended with the old process.
    const run = stored(owner);
    if (run && UNDER_WAY.includes(run.state)) save(owner, { ...run, state: 'stopped' });
  }
  // A newer check of the project took the row: this session's report has no place any more.
  const own = () => {
    const run = stored(owner);
    return run && live.has(tag) && (run.sessionId === sessionId() || run.sessionId === rec.was) ? { ...run, sessionId: sessionId() } : null;
  };
  rec.own = own;
  const gone = { ok: false, text: 'A newer check of this project has replaced this one. Stop here.' };
  const numbered = (list, from, prefix) => list.map((x, i) => ({ ...x, id: `${prefix}${from + i + 1}` }));
  const defects = (run, list) => (run.choice.defects === 'off' ? [] : numbered(list, run.other.length, 'D'));

  return {
    report({ findings, other }) {
      const run = own();
      if (!run) return gone;
      if (run.accepted) return { ok: false, text: 'The findings were handed over already. Use reportResult for what became of them.' };
      save(owner, {
        ...run, state: 'reported',
        findings: numbered(findings, 0, 'F').map((f) => ({ ...f, outside: isOutside(projectPath, f.file) })),
        other: defects({ ...run, other: [] }, other),
      });
      return { ok: true, text: `Taken: ${findings.length} finding(s). The user decides now. End your turn with one sentence.` };
    },
    async result({ results, other }) {
      const run = own();
      if (!run) return gone;
      if (!run.accepted || run.state === 'done') return { ok: false, text: 'Nothing is being applied. Hand findings over with reportFindings.' };
      const known = new Set(run.accepted);
      const rows = results.filter((r) => known.has(r.id));
      const missing = run.accepted.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length) return { ok: false, text: `Say for every accepted finding what became of it. Missing: ${missing.join(', ')}.` };
      const done = { ...run, state: 'done', results: rows, other: [...run.other, ...defects(run, other)] };
      save(owner, done);
      follow(rec, run, null);
      let after = [];
      try { after = totalsOf(await ctx.measure(projectPath)); } catch (err) { ctx.log.warn(`[check-run] not measured again: ${err && err.name}`); }
      // Read again: the user may have acted on the list while this measured.
      const now = own();
      if (now && now.state === 'done') save(owner, { ...now, after });
      const grown = after.filter((a) => run.before.some((b) => b.key === a.key && a.always > b.always));
      return { ok: true, text: grown.length ? 'Taken. The text that loads in every session is larger than before; say so to the user.' : 'Taken. End your turn with one sentence.' };
    },
    release() { live.delete(tag); },
  };
}

/** The turn edges of every driven session (agent-rpc). A check that ends its turn without its report has stopped. */
function track({ edge, handle }) {
  const rec = live.get(handle.tag);
  if (!rec) return;
  const run = rec.own();
  if (edge === 'busy') {
    rec.busy = true;
    // The user answered, and the session goes on with the accepted points.
    if (run && run.state === 'waiting') { follow(rec, run, rec.observer); save(rec.owner, { ...run, state: 'applying' }); }
    return;
  }
  if (edge !== 'exit' && !(edge === 'idle' && rec.busy)) return;
  rec.busy = false;
  // The end of the turn that was still going on when the accepted findings were sent; theirs comes next.
  if (edge === 'idle' && rec.skip) { rec.skip = false; return; }
  if (!run) return;
  if (UNDER_WAY.includes(run.state)) {
    const waits = edge === 'idle' && run.state === 'applying' && run.mode === 'ask-each';
    if (run.state === 'applying') follow(rec, run, null, waits);
    save(rec.owner, { ...run, state: waits ? 'waiting' : 'stopped' });
  } else if (edge === 'exit') {
    ctx.notifyChanged(rec.owner);
  } else if (['each', 'collect'].includes(run.choice.defects) && isOver(run) && run.other.some((o) => !o.recorded)) {
    // Chosen before the start: recorded without a question. Not from inside the edge (agent-rpc's `observe`).
    setImmediate(() => record(rec.projectPath, run.other.map((o) => o.id))
      .then((res) => { if (!res.ok) ctx.log.warn(`[check-run] defects not recorded: ${res.reason}`); })
      .catch((err) => ctx.log.warn(`[check-run] defects not recorded: ${err && err.name}`)));
  }
}

/** Nothing of this run is left to apply. */
const isOver = (run) => run.state === 'done' || (run.state === 'reported' && !run.findings.some((f) => !f.outside));

/** Answer for the user while accepted findings are applied, and only then. `keep`: it goes on after the user's answer. */
function follow(rec, run, observer, keep = false) {
  if (rec && !keep) rec.observer = observer;
  ctx.agentRpc.observe(run.sessionId, observer);
}
const recOf = (run) => [...live.values()].find((rec) => { const own = rec.own(); return !!own && own.sessionId === run.sessionId; }) || null;

/**
 * May this question be answered for the user, because accepting the finding answered it? Only an edit of a Markdown file inside the
 * project that an accepted finding names. A CLI asks for its own instruction files even in the mode that takes edits, and one more
 * click per file is what the owner does not want (spec 57). Everything else is put to the user: a command, a settings file, a hook.
 */
function answered(request, accepted, projectPath) {
  if (!request || request.kind !== 'approval' || !request.answers || !request.answers.once) return null;
  if (CHECK_TOOL_NAMES.includes(request.appTool)) return { value: request.answers.once }; // the report itself, to the app
  if (typeof request.edits !== 'string') return null;
  const file = path.resolve(projectPath, request.edits);
  if (!/\.md$/i.test(file) || !isAtOrInside(file, projectPath)) return null;
  const name = path.relative(projectPath, file).split(path.sep).join('/').toLowerCase();
  const said = (f) => [f.file, f.proposal].some((text) => pathsIn(text).includes(name));
  return accepted.some(said) ? { value: request.answers.once } : null;
}

/** The paths a text names, as they are compared: forward slashes, no `./`, no line number. */
const pathsIn = (text) => String(text).toLowerCase().replaceAll('\\', '/').split(/[^\p{L}\p{N}_./@+-]+/u).map((w) => w.replace(/^\.\//, '').replace(/\.+$/, ''));

/** Send the run's own session a prompt, in the mode `kind` of the target (`applyMode`, `recordMode`). */
async function hand(run, kind, text) {
  if (!ctx.isRunning(run.sessionId)) return { ok: false, reason: 'The session of this check is not running. Open it first.' };
  const [target] = ctx.targets();
  const mode = target && target[kind] ? await ctx.agentRpc.setMode(run.sessionId, target[kind]) : { ok: false };
  if (!mode.ok) return { ok: false, reason: mode.error || 'The session could not be switched out of its read-only mode.' };
  const sent = await ctx.agentRpc.sendTurn(run.sessionId, { text });
  return sent.ok ? { ok: true } : { ok: false, reason: sent.error || 'The session did not take the prompt.' };
}

/** Apply what the user accepted: `{ ids, answers: { id: text }, mode }`. */
async function apply(projectPath, choice) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  if (!run || !(run.state === 'reported' || (run.state === 'stopped' && run.findings.length))) return { ok: false, reason: 'There are no findings to apply.' };
  const { ids, answers, mode } = choice && typeof choice === 'object' ? choice : {};
  if (!MODES.includes(mode)) return { ok: false, reason: 'Choose how to work through the findings.' };
  // A file outside the project belongs to every project of the user: shown, never handed over.
  const accepted = run.findings.filter((f) => Array.isArray(ids) && ids.includes(f.id) && !f.outside)
    .map((f) => ({ ...f, answer: mode === 'clarify-first' && answers && typeof answers[f.id] === 'string' ? answers[f.id].trim().slice(0, 2000) : '' }));
  if (!accepted.length) return { ok: false, reason: 'No finding is selected.' };
  if (mode === 'clarify-first' && accepted.some((f) => f.question && !f.answer)) return { ok: false, reason: 'A selected finding still has an open question.' };
  // Written first: the session may report before the send has answered.
  const before = stored(owner);
  const rec = recOf(run);
  if (rec) rec.skip = rec.busy;
  save(owner, { ...before, state: 'applying', mode, accepted: accepted.map((f) => f.id), results: [] });
  follow(rec, run, { onAsk: (request) => answered(request, accepted, projectPath) });
  const res = await hand(run, 'applyMode', applyPrompt(accepted, mode, run.choice.defects));
  if (!res.ok) {
    if (rec) rec.skip = false;
    follow(rec, run, null);
    save(owner, before);
  }
  return res;
}

/** Have the session record defects: the ones the user picked, or all of them where that was chosen before the start. */
async function record(projectPath, ids) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  if (!run || UNDER_WAY.includes(run.state)) return { ok: false, reason: 'The check is not finished yet.' };
  const picked = run.other.filter((o) => Array.isArray(ids) && ids.includes(o.id) && !o.recorded);
  if (!picked.length) return { ok: false, reason: 'Nothing is selected.' };
  const res = await hand(run, 'recordMode', recordPrompt(picked, run.choice.defects));
  if (!res.ok) return res;
  const now = stored(owner);
  save(owner, { ...now, other: now.other.map((o) => (picked.some((p) => p.id === o.id) ? { ...o, recorded: true } : o)) });
  return res;
}

function registerIpc(ipcMain) {
  const on = (channel, fn, failure) => ipcMain.handle(channel, async (_e, projectPath, arg) => {
    try { return await fn(projectPath, arg); } catch (err) { return { ok: false, reason: readableError(err, failure, ctx && ctx.log) }; }
  });
  on('project-check-state', stateOf, 'The last check could not be read.');
  on('project-check-prepare', prepare, 'The check could not be prepared.');
  on('project-check-apply', apply, 'The findings could not be applied.');
  on('project-check-record', record, 'The defects could not be recorded.');
}

module.exports = { init, registerIpc, stateOf, prepare, isCheck, forSession, track, apply, record };
