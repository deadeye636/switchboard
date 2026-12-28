// app/check-run.js — one run of the project check: the session that judges, what it reported and what became of it (#964, spec 57).
//
// A run is one session. It starts in its backend's read-only mode and hands its findings over with a tool (servers/check-tools.js).
// The user picks on the page; the same session then applies them, in the mode the backend names for it. Only the last run of a project is
// kept, as one settings row (`projectCheck:<owner>`): there is no history to look after.
//
// This module names no backend: which one can run a check, in which modes, is its `checkProfile` (src/backends/review-targets.js).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isAtOrInside } = require('./path-containment');
const { settingsOwnerPath } = require('../shared/worktree-path');
const { readableError } = require('./readable-error');
const { CHECK_TOOL_NAMES, GAINS, HELPS } = require('../servers/check-tools');
const changes = require('./check-changes');
const { throughLink } = changes;
const { createReader } = require('../backends/context-files');
const { APPROVAL_ASK_KEYS } = require('../backends/rpc-shared');
const { checkPrompt, applyPrompt, recordPrompt, MODES, AREAS, ISSUES, LEVELS, FORMS } = require('./check-prompts');

let ctx = null;
const prepared = new Map(); // owner -> { before, choice, loaders } of the run that is about to start
const noting = new Map();   // owner -> the work of noting what applying changed
const acting = new Set();   // owners whose files or result a click is working on right now (`alone`)
const live = new Map();     // terminal tag -> { owner, projectPath, busy, skip, observer, applying, sessionId, own, copying, copied, named, busyAt, filing, filed, held, stopping }

/**
 * @param {object} context `{ measure(projectPath), targets(), targetsOff(), getSetting, setSetting, agentRpc: { setMode, sendTurn }, isRunning(sessionId),
 *   notifyChanged(owner), log }`; `agentRpc` also carries `observe(sessionId, observer)`,
 *   `activityOf(sessionId)`, `abortTurn(sessionId)` , `answerAsk(sessionId, id, answer)` and `dropHeld(sessionId, heldId)`
 */
function init(context) {
  ctx = context;
  prepared.clear();
  noting.clear();
  acting.clear();
  live.clear();
}

const keyOf = (owner) => `projectCheck:${owner}`;
const ownerOf = (projectPath) => settingsOwnerPath(projectPath);
const stored = (owner) => {
  const run = ctx.getSetting(keyOf(owner));
  if (!run || typeof run !== 'object' || typeof run.sessionId !== 'string') return null;
  const choice = choiceOf(run.choice);
  return { ...run, choice, other: (run.other || []).map((o) => defectOf(o, choice)) };
};
function save(owner, run) {
  ctx.setSetting(keyOf(owner), run);
  ctx.notifyChanged(owner);
}
const totalsOf = (measured) => (measured && measured.ok ? measured.clis.map((c) => ({ key: c.cli.key, label: c.cli.label, always: c.totals.always })) : []);

// A turn is going on, or the session waits for an answer it asked for (`waiting`: asked before each point, its turn ends with a question).
const UNDER_WAY = ['running', 'applying', 'waiting'];
const MAX_JUDGED_BYTES = 1024 * 1024; // a larger file is put to the user

// A run from before there were levels and forms has one word for it.
const OLD_DEFECTS = { off: { issues: 'off' }, ask: { issues: 'ask' }, each: { issues: 'on', from: 'all', form: 'each' }, collect: { issues: 'on', from: 'all', form: 'collect' } };

/**
 * What the user chose before the start: the areas to look at, and what becomes of defects (check-prompts.js). Anything unknown falls back
 * to all areas and to issues from medium on. Level and form belong to filing; without it the picked ones go the usual way.
 */
function choiceOf(given) {
  const chosen = given && typeof given === 'object' ? given : {};
  const some = Array.isArray(chosen.areas) ? AREAS.filter((id) => chosen.areas.includes(id)) : [];
  const { issues, from, form } = chosen.issues === undefined && OLD_DEFECTS[chosen.defects] ? OLD_DEFECTS[chosen.defects] : chosen;
  const files = !ISSUES.includes(issues) || issues === 'on';
  return {
    areas: some.length ? some : [...AREAS], issues: files ? 'on' : issues,
    from: files && LEVELS.includes(from) ? from : 'medium', form: files && FORMS.includes(form) ? form : 'split',
  };
}

/** A defect as the page and the recording read it: its level, and whether the user's choice has it filed without a question (`due`). */
function defectOf({ severe, ...o }, { issues, from }) {
  const severity = o.severity || (severe ? 'severe' : 'medium');
  return { ...o, severity, due: issues === 'on' && !o.left && (from === 'all' || severity === 'severe' || (from === 'medium' && severity === 'medium')) };
}

// Where a finding stands on the page: quick and worth it, worth it but larger, or something that can wait.
const GROUPS = ['now', 'larger', 'later'];
const groupOf = (f) => (f.gain === 'low' ? 'later' : f.effort === 'large' ? 'larger' : 'now');

/** The findings by what they bring: the group, then the gain, then by what. Equal ones stay in the session's order. */
function sorted(findings) {
  const rank = (f) => GROUPS.indexOf(f.group) * 100 + GAINS.indexOf(f.gain) * 10 + HELPS.indexOf(f.helps);
  return findings.map((f) => ({ ...f, group: groupOf(f) })).sort((a, b) => rank(a) - rank(b));
}

/**
 * Is this file outside the project? `~` is the home folder; what only a shell could resolve is not taken for the project's. The path is
 * the model's, led by text the user may not have written, so one that ends on a foreign network share, itself or through a link, is
 * outside without being touched (network-path.js).
 */
async function isOutside(projectPath, file) {
  if (/^[$%]/.test(file)) return true;
  const full = /^~(?=[\\/]|$)/.test(file) ? path.join(os.homedir(), file.slice(1)) : path.resolve(projectPath, file);
  // Where it leads, also when nothing is there yet: a link to a missing file would otherwise pass for a file of the project.
  const at = await createReader([projectPath, os.homedir()]).settle(full);
  return at == null || !isAtOrInside(at, projectPath);
}

/** The last run as it stands: one whose session went away in the middle (the app was closed) is not going on. */
function lastRun(owner) {
  const run = stored(owner);
  if (!run) return null;
  const up = ctx.isRunning(run.sessionId);
  const rec = recOf(run);
  const state = !up && UNDER_WAY.includes(run.state) ? 'stopped' : run.state;
  // Applying ended without the session's word: nobody knows which of the accepted ones are done.
  const open = state === 'stopped' && run.accepted ? run.accepted : [];
  const findings = run.findings.map((f) => (open.includes(f.id) ? { ...f, tried: { how: 'unsure' } } : f));
  return { ...run, findings, up, filing: !!(up && rec && rec.filing), state };
}

/** What the user chose last, also when that run was discarded; null before the first one. */
function lastChoice(owner) {
  const row = ctx.getSetting(keyOf(owner));
  return row && typeof row === 'object' && row.choice ? choiceOf(row.choice) : null;
}

/** What the page shows: the last run, and what a new one would run on. */
function stateOf(projectPath) {
  const [target] = ctx.targets();
  const { plainEdit, doing, ...shown } = target || {}; // a function does not cross to the page
  return { ok: true, target: target ? shown : null, off: target ? [] : ctx.targetsOff(), run: lastRun(ownerOf(projectPath)), choice: lastChoice(ownerOf(projectPath)) };
}

const projectFilesOf = (clis) => clis.flatMap((c) => c.files.filter((f) => f.scope === 'project').map((f) => f.path));
/** The project's files its agents load now, for the copies; none when that cannot be told. */
async function loadedFiles(projectPath) {
  try {
    const measured = await ctx.measure(projectPath);
    return measured.ok ? projectFilesOf(measured.clis) : [];
  } catch (err) { ctx.log.warn(`[check-run] not measured for the copies: ${err && err.name}`); return []; }
}

/** Measure, and answer what the renderer launches. The run itself begins when its session does (`forSession`). */
async function prepare(projectPath, given) {
  const [target] = ctx.targets();
  if (!target) return { ok: false, reason: 'No backend that can run a check is ready.' };
  const measured = await ctx.measure(projectPath);
  if (!measured.ok) return measured;
  const choice = choiceOf(given);
  // Which CLI loads which of the project's files, for `loadedBy` of a finding; dropped from the row once the findings are there.
  const loaders = measured.clis.map((c) => ({ key: c.cli.key, files: projectFilesOf([c]) }));
  prepared.set(ownerOf(projectPath), { before: totalsOf(measured), choice, loaders });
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
  const rec = { owner, projectPath, busy: false, skip: false, observer: null, applying: false, sessionId, was: sessionId(), copied: null, named: [], busyAt: 0, filing: 0, filed: [], held: null, stopping: false };
  if (isNew) {
    // The older check loses its row below, and with it everything that would end its applying.
    for (const old of live.values()) if (old.owner === owner) leave(old);
    save(owner, { at: Date.now(), sessionId: sessionId(), state: 'running', before: [], choice: choiceOf(null), ...prepared.get(owner), after: [], findings: [], other: [], results: [] });
    prepared.delete(owner);
  } else {
    // Resumed: whatever turn was going on ended with the old process.
    const run = stored(owner);
    if (run && UNDER_WAY.includes(run.state)) save(owner, { ...run, state: 'stopped' });
  }
  live.set(tag, rec);
  // A newer check of the project took the row: this session's report has no place any more.
  const own = () => {
    const run = stored(owner);
    return run && live.has(tag) && (run.sessionId === sessionId() || run.sessionId === rec.was) ? { ...run, sessionId: sessionId() } : null;
  };
  rec.own = own;
  const gone = { ok: false, text: 'This check was discarded, or a newer check of this project has replaced it. Stop here.' };
  const closedRound = { ok: false, text: 'The user has closed this round and decides what comes next. Stop here and end your turn with one sentence.' };
  const numbered = (list, from, prefix) => list.map((x, i) => ({ ...x, id: `${prefix}${from + i + 1}` }));
  // One the session names again is the same defect, not a second one.
  const defects = (run, list) => {
    if (run.choice.issues === 'off') return [];
    const known = new Set(run.other.map(sameDefect));
    return numbered(list.filter((o) => !known.has(sameDefect(o)) && known.add(sameDefect(o))), run.other.length, 'D');
  };

  // One call after the other, in the order they came: a session can send two at once, and an empty list must not overtake the full one.
  let last = Promise.resolve();
  const inOrder = (work) => (list) => {
    const next = last.then(() => work(list));
    last = next.catch(() => {});
    return next;
  };

  return {
    report: inOrder(async ({ findings, other }) => {
      const placed = [];
      for (const f of numbered(sorted(findings), 0, 'F')) {
        placed.push({ ...f, outside: await isOutside(projectPath, f.file) });
        for (const name of f.files) if (await isOutside(projectPath, name)) return { ok: false, text: `"${f.title}": ${name} lies outside the project. Take it out of files and say in byHand what has to change there.` };
      }
      const run = own();
      if (!run) return gone;
      if (run.closed && !run.accepted) return closedRound;
      if (run.accepted) return { ok: false, text: 'The findings were handed over already. Use reportResult for what became of them.' };
      // A second list would replace the one the user is picking from, and forget which defects were recorded.
      // An empty one takes nothing away: the user sees "nothing to do" until the real list comes.
      const empty = run.state === 'reported' && !run.findings.length && !run.other.length && findings.length + other.length > 0;
      if (!empty && !['running', 'stopped'].includes(run.state)) return { ok: false, text: 'The findings were handed over already. The user decides now.' };
      const loadedBy = (f) => (run.loaders || []).filter((c) => [f.file, ...f.files].some((name) => c.files.some((p) => sameSpelling(path.resolve(projectPath, name), path.resolve(projectPath, p))))).map((c) => c.key);
      save(owner, {
        ...run, state: 'reported', loaders: findings.length + other.length ? undefined : run.loaders, findings: placed.map((f) => (run.loaders ? { ...f, loadedBy: loadedBy(f) } : f)),
        other: defects({ ...run, other: [] }, other),
      });
      return { ok: true, text: `Taken: ${findings.length} finding(s). The user decides now. End your turn with one sentence.` };
    }),
    result: inOrder(async ({ results, files, other }) => {
      const inside = [];
      for (const name of files) if (!await isOutside(projectPath, name)) inside.push(name);
      const run = own();
      if (!run) return gone;
      if (run.closed && !run.accepted) return closedRound;
      if (!run.accepted || run.state === 'done') return { ok: false, text: 'Nothing is being applied. Hand findings over with reportFindings.' };
      const known = new Set(run.accepted);
      const rows = results.filter((r) => known.has(r.id));
      const missing = run.accepted.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length) return { ok: false, text: `Say for every accepted finding what became of it. Missing: ${missing.join(', ')}.` };
      rec.named = inside;
      const done = { ...run, state: 'done', results: rows, other: [...run.other, ...defects(run, other)] };
      save(owner, done);
      follow(rec, null); // the mode goes back when the turn ends (`track`)
      let after = [];
      try { after = totalsOf(await ctx.measure(projectPath)); } catch (err) { ctx.log.warn(`[check-run] not measured again: ${err && err.name}`); }
      // Read again: the user may have acted on the list while this measured.
      const now = own();
      if (now && now.state === 'done') save(owner, { ...now, after });
      const grown = after.filter((a) => run.before.some((b) => b.key === a.key && a.always > b.always));
      return { ok: true, text: grown.length ? 'Taken. The text that loads in every session is larger than before; say so to the user.' : 'Taken. End your turn with one sentence.' };
    }),
    release() { live.delete(tag); },
  };
}

/** The turn edges of every driven session (agent-rpc). A check that ends its turn without its report has stopped. */
function track({ edge, handle, quiet }) {
  const rec = live.get(handle.tag);
  if (!rec) return;
  const run = rec.own();
  // A session opened again: the page may offer Apply now. Later, when it counts as running.
  if (edge === 'start') { if (run) setImmediate(() => ctx.notifyChanged(rec.owner)); return; }
  if (edge === 'busy') {
    rec.busy = true;
    if (!quiet) rec.busyAt = Date.now(); // it marks the question a reply belongs to, and a maintenance turn asks none
    rec.held = null;
    // The user answered, and the session goes on with the accepted points.
    if (run && run.state === 'waiting') { ctx.agentRpc.observe(run.sessionId, rec.observer); save(rec.owner, { ...run, state: 'applying' }); }
    return;
  }
  if (edge !== 'exit' && !(edge === 'idle' && rec.busy)) return;
  rec.busy = false;
  if (edge === 'exit') wrapUp(rec);
  if (rec.filing) { rec.filing = edge === 'exit' ? 0 : rec.filing - 1; if (!rec.filing) ctx.notifyChanged(rec.owner); }
  // The end of the turn that was still going on when the accepted findings were sent; theirs comes next.
  if (edge === 'idle' && rec.skip) { rec.skip = false; return; }
  const waits = !!run && edge === 'idle' && run.state === 'applying' && run.mode === 'ask-each' && !rec.stopping;
  if (!waits) wrapUp(rec);
  rec.stopping = false;
  if (!run) { leave(rec, edge === 'exit'); return; }
  if (UNDER_WAY.includes(run.state)) {
    if (waits) ctx.agentRpc.observe(run.sessionId, null);
    else leave(rec, edge === 'exit');
    save(rec.owner, { ...run, state: waits ? 'waiting' : 'stopped' });
    return;
  }
  leave(rec, edge === 'exit');
  if (edge === 'exit') {
    ctx.notifyChanged(rec.owner);
  } else if (isOver(run) && run.other.some((o) => o.due && !o.recorded)) {
    // Chosen before the start: recorded without a question. Not from inside the edge (agent-rpc's `observe`).
    setImmediate(() => record(rec.projectPath, run.other.filter((o) => o.due).map((o) => o.id))
      .then((res) => { if (!res.ok) ctx.log.warn(`[check-run] defects not recorded: ${res.reason}`); })
      .catch((err) => ctx.log.warn(`[check-run] defects not recorded: ${err && err.name}`)));
  }
}

/** The session's turn is over: note what it changed. Once per applying, and the page hears of it. */
function wrapUp(rec, how) {
  const run = rec.copied;
  if (!run) return;
  rec.copied = null;
  const work = loadedFiles(rec.projectPath).then((loaded) => changes.finish(run, { loaded, named: rec.named, ...how }))
    .catch((err) => ctx.log.warn(`[check-run] the changes were not noted: ${err && (err.code || err.name)}`))
    .then(() => { noting.delete(run.owner); ctx.notifyChanged(run.owner); });
  noting.set(run.owner, work);
}

/** Nothing of this run is left to apply. */
const isOver = (run) => run.state === 'done' || (run.state === 'reported' && !run.findings.some((f) => !f.outside));

const sameDefect = (o) => `${o.file}\n${o.problem}`;

/** Answer for the user while accepted findings are applied, and only then. */
function follow(rec, observer) {
  rec.observer = observer;
  ctx.agentRpc.observe(rec.sessionId(), observer);
}

/** Applying is over, however it ended: nothing is answered for the user, and the session asks again before it edits. Once per applying. */
function leave(rec, gone = false) {
  if (rec.observer) follow(rec, null);
  if (!rec.applying) return;
  rec.applying = false;
  const [target] = ctx.targets();
  if (gone || !target || !target.recordMode) return;
  // Not from inside an edge (agent-rpc's `observe`). An applying that began meanwhile keeps its mode.
  setImmediate(async () => {
    if (rec.applying) return;
    try {
      const res = await ctx.agentRpc.setMode(rec.sessionId(), target.recordMode);
      if (!res.ok) ctx.log.warn(`[check-run] the session stays in its applying mode: ${res.error}`);
    } catch (err) { ctx.log.warn(`[check-run] the session stays in its applying mode: ${err && err.name}`); }
  });
}
const recOf = (run) => [...live.values()].find((rec) => { const own = rec.own(); return !!own && own.sessionId === run.sessionId; }) || null;

/**
 * May this question be answered for the user, because accepting the finding answered it? Only an edit of a Markdown file inside the
 * project that an accepted finding changes: its `file` or one of its `files`, both shown on the page. A file the proposal only mentions
 * is not one, and a link is not either, because what it leads to is another file. Asked before each point, no edit is answered. A CLI
 * asks for its own instruction files even in the mode that takes edits, and one more click per file is what the owner does not want
 * (spec 57). Everything else is put to the user: a command, a settings file, a hook, also one in the header of a skill (`plainEdit`).
 */
function answered(request, accepted, projectPath) {
  if (!request || request.kind !== 'approval' || !request.answers || !request.answers.once) return null;
  if (CHECK_TOOL_NAMES.includes(request.appTool)) return { value: request.answers.once }; // the report itself, to the app
  if (typeof request.edits !== 'string') return null;
  const file = path.resolve(projectPath, request.edits);
  // By its spelling first: a path nobody accepted is not looked at on the disk.
  const named = accepted.some((f) => [f.file, ...(f.files || [])].some((name) => sameSpelling(path.resolve(projectPath, name), file)));
  if (!named || !/\.md$/i.test(file) || throughLink(file, projectPath) || !isAtOrInside(file, projectPath)) return null;
  const [target] = ctx.targets();
  const text = textOf(file);
  return text != null && target && target.plainEdit && target.plainEdit(request.input, text) ? { value: request.answers.once } : null;
}

/** The file's text, '' when it is still to be written, null when it cannot be judged. */
function textOf(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && st.nlink === 1 && st.size <= MAX_JUDGED_BYTES ? fs.readFileSync(file, 'utf8') : null;
  } catch (err) { return err && err.code === 'ENOENT' ? '' : null; }
}
const sameSpelling = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Send the run's own session a prompt, in the mode `kind` of the target (`applyMode`, `recordMode`). `rec` when it is to apply. */
async function hand(run, kind, text, rec = null) {
  if (!ctx.isRunning(run.sessionId)) return { ok: false, reason: 'The session of this check is not running. Open it first.' };
  const [target] = ctx.targets();
  const mode = target && target[kind] ? await ctx.agentRpc.setMode(run.sessionId, target[kind]) : { ok: false };
  if (!mode.ok) return { ok: false, reason: mode.error || 'The session could not be switched out of its read-only mode.' };
  if (rec) rec.applying = true; // from here on there is a mode to go back from (`leave`)
  const sent = await ctx.agentRpc.sendTurn(run.sessionId, { text });
  if (!sent.ok) return { ok: false, reason: sent.error || 'The session did not take the prompt.' };
  const to = recOf(run);
  if (to) to.held = sent.held || null; // it waits behind a turn that is still going on
  return { ok: true };
}

/** Apply what the user accepted: `{ ids, answers: { id: text }, mode }`. */
async function apply(projectPath, choice) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  if (!run || !(run.state === 'reported' || (run.state === 'stopped' && run.findings.length))) return { ok: false, reason: 'There are no findings to apply.' };
  const { ids, answers, mode, leave: left } = choice && typeof choice === 'object' ? choice : {};
  if (!MODES.includes(mode)) return { ok: false, reason: 'Choose how to work through the findings.' };
  // A file outside the project belongs to every project of the user: shown, never handed over.
  const accepted = run.findings.filter((f) => Array.isArray(ids) && ids.includes(f.id) && !f.outside)
    .map((f) => ({ ...f, answer: mode === 'clarify-first' && answers && typeof answers[f.id] === 'string' ? answers[f.id].trim().slice(0, 2000) : '' }));
  if (!accepted.length) return { ok: false, reason: 'No finding is selected.' };
  if (mode === 'clarify-first' && accepted.some((f) => f.question && !f.answer)) return { ok: false, reason: 'A selected finding still has an open question.' };
  const rec = recOf(run);
  if (!rec) return { ok: false, reason: 'The session of this check is not running. Open it first.' };
  if (rec.copying || acting.has(owner)) return { ok: false, reason: 'The findings are being applied already.' };
  // Without the copies nothing could be taken back, so nothing is applied either.
  const copies = copiesOf(owner, run);
  rec.copying = true;
  try {
    await noting.get(owner);
    await changes.begin(copies, projectPath, { named: accepted.flatMap((f) => [f.file, ...(f.files || [])]), loaded: await loadedFiles(projectPath) });
  } catch (err) {
    ctx.log.warn(`[check-run] no copies: ${err && (err.code || err.name)}`);
    return { ok: false, reason: 'The files could not be copied, so they could not be put back later. Nothing was applied.' };
  } finally { rec.copying = false; }
  // Copying took a moment. Written first: the session may report before the send has answered.
  const before = stored(owner);
  if (!before || before.at !== run.at || lastRun(owner).state !== run.state) return { ok: false, reason: 'There are no findings to apply.' };
  rec.copied = copies;
  rec.before = before;
  rec.named = [];
  rec.skip = rec.busy;
  save(owner, {
    ...before, findings: run.findings, round: (before.round || 0) + 1, state: 'applying', mode, accepted: accepted.map((f) => f.id), results: [],
    other: before.other.map((o) => ({ ...o, left: Array.isArray(left) && left.includes(o.id) })), // unticked, so not to be filed by itself
  });
  const may = mode === 'ask-each' ? [] : accepted;
  // The row is asked each time, so a run that is over or replaced answers nothing, whoever forgot to take the observer away.
  follow(rec, { onAsk: (request) => { const now = rec.own(); return now && now.state === 'applying' ? answered(request, may, projectPath) : null; } });
  let res = null;
  try {
    // Asked before each point, it stays in the mode that asks: the one that takes edits would change ordinary files before any answer.
    res = await (mode === 'ask-each' ? hand(run, 'recordMode', applyPrompt(accepted, mode, run.choice))
      : hand(run, 'applyMode', applyPrompt(accepted, mode, run.choice), rec));
  } finally {
    if (!res || !res.ok) {
      rec.skip = false;
      leave(rec);
      wrapUp(rec, { unsent: true }); // nothing changed, so the copies go again
      const now = stored(owner);
      if (now && now.at === run.at) save(owner, before); // a newer check may have taken the row meanwhile
    }
  }
  return res;
}

/** Have the session record defects: the ones the user picked, or the due ones where filing was chosen before the start. */
async function record(projectPath, ids) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  if (!run || UNDER_WAY.includes(run.state)) return { ok: false, reason: 'The check is not finished yet.' };
  const picked = run.other.filter((o) => Array.isArray(ids) && ids.includes(o.id) && !o.recorded);
  if (!picked.length) return { ok: false, reason: 'Nothing is selected.' };
  const mark = (recorded) => {
    const now = stored(owner);
    if (now && now.at === run.at) save(owner, { ...now, other: now.other.map((o) => (picked.some((p) => p.id === o.id) ? { ...o, recorded } : o)) });
  };
  // Marked first: a second click, or the recording chosen before the start, must not send them again meanwhile.
  const rec = recOf(run);
  if (rec) { rec.filing = rec.busy ? 2 : 1; rec.filed = picked.map((o) => o.id); } // turns until it is over: one may still be ending
  mark(true);
  let res = null;
  try { res = await hand(run, 'recordMode', recordPrompt(picked, run.choice.form)); } finally {
    if (!res || !res.ok) { if (rec) rec.filing = 0; mark(false); }
  }
  return res;
}

// The copies of this round. Each keeping begins a new one, so that what was kept can never be taken back by a later one.
const copiesOf = (owner, run) => ({ owner, at: run.at + (run.kept || 0) });

/** One click at a time on the files and the result of a check, whichever window it comes from. */
const alone = (work) => async (projectPath, choice) => {
  const owner = ownerOf(projectPath);
  if (acting.has(owner)) return { ok: false, reason: 'Another click is still being carried out. Try again in a moment.' };
  acting.add(owner);
  try { return await work(projectPath, choice); } finally { acting.delete(owner); }
};

/** Is any check of this app not through yet: judging, applying, waiting between two points, filing, or noting what changed? */
const isUnderWay = () => noting.size > 0 || acting.size > 0 || [...live.values()].some((rec) => {
  const run = rec.own();
  return !!run && (UNDER_WAY.includes(run.state) || rec.filing > 0 || rec.copying || !!rec.copied);
});

/** The run whose changes may be looked at and taken back, or why not. */
function settled(projectPath) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  if (!run) return { reason: 'There is no result any more.' };
  const busy = UNDER_WAY.includes(run.state) || noting.has(owner) || [...live.values()].some((rec) => rec.owner === owner && (rec.copying || (rec.copied && rec.copied.at === copiesOf(owner, run).at)));
  return busy ? { reason: 'Wait until the session has finished, or end it.' } : { run, of: copiesOf(owner, run) };
}

/** Which of the changed files belong to this finding, by its `file` and its `files`: changed, put back since, or changed without a copy. */
function touchedBy(f, { files, lost }, projectPath) {
  const own = [f.file, ...(f.files || [])].map((name) => path.resolve(projectPath, name));
  const among = (names) => names.filter((name) => own.some((file) => sameSpelling(file, path.resolve(projectPath, name))));
  return { id: f.id, changed: among(files.filter((c) => c.state !== 'back').map((c) => c.name)), back: among(files.filter((c) => c.state === 'back').map((c) => c.name)), lost: among(lost) };
}

/** What applying changed: `{ ok, changes }`, null when nothing did, and with `pending` while that is not known yet. */
async function changesOf(projectPath) {
  const { run, of } = settled(projectPath);
  if (!of) return { ok: true, changes: null, pending: true };
  let found = await changes.list(of);
  if (found && !found.finished) {
    // The app was closed while the findings were being applied. Asked again: an applying may have begun meanwhile.
    if (!settled(projectPath).of) return { ok: true, changes: null, pending: true };
    await changes.finish(of, { late: found.mark });
    found = await changes.list(of);
  }
  return { ok: true, changes: found && { ...found, touched: run.findings.map((f) => touchedBy(f, found, projectPath)) } };
}

const changeDiff = async (projectPath, id) => {
  const { of, reason } = settled(projectPath);
  return of ? changes.diff(of, id) : { ok: false, reason };
};

/** Put files back to before the check, or forward again (`check-changes.js` `take`), and measure what every session loads now. */
const takeBack = alone(async (projectPath, choice) => {
  const { run, of, reason } = settled(projectPath);
  if (!of) return { ok: false, reason };
  const { ids, back, token } = choice && typeof choice === 'object' ? choice : {};
  const res = await changes.take(of, { ids: Array.isArray(ids) ? ids : null, back: back !== false, token: typeof token === 'string' ? token : null });
  if (res.conflicts) return res;
  // Also after a failure: some of the files may be back.
  let after = null;
  try { after = totalsOf(await ctx.measure(projectPath)); } catch (err) { ctx.log.warn(`[check-run] not measured again: ${err && err.name}`); }
  const now = stored(of.owner);
  if (after && now && now.at === run.at) save(of.owner, { ...now, after });
  return res;
});

/** The run the session works on right now and what the runtime says about it, or null. */
function atWork(projectPath) {
  const run = lastRun(ownerOf(projectPath));
  const rec = run && (UNDER_WAY.includes(run.state) || run.filing) ? recOf(run) : null;
  const now = rec && ctx.agentRpc.activityOf(run.sessionId);
  return now ? { run, rec, now } : null;
}

// What the approval card on the page draws: what every approval carries, what some do, and the call's input, which the session's own view has from its log.
const ASK_FIELDS = [...APPROVAL_ASK_KEYS, 'reason', 'sessionLabel', 'projectLabel', 'projectNote', 'input'];

/**
 * What the session does right now, for the page: `{ waits, ask, question, said, since, text }`, null when it does nothing for this check.
 * `ask` is a permission the page can answer itself, by its id alone when it is `known` there already; `question` names any other one.
 * `said` is the session's own text where its turn ended with a question to the user, `turn` which turn that was.
 */
function activity(projectPath, known) {
  const at = atWork(projectPath);
  if (!at) return { ok: true, activity: null };
  const { run, rec, now } = at;
  const [open] = now.asks;
  const ask = !open || open.kind !== 'approval' ? null : open.id === known ? { id: open.id } : Object.fromEntries(ASK_FIELDS.map((key) => [key, open[key]]));
  const [target] = ctx.targets();
  let last = null;
  for (let i = now.entries.length - 1; i >= 0 && !last && target; i--) last = target.doing(now.entries[i]);
  const file = last && last.file ? shownFile(last.file, projectPath) : '';
  return { ok: true, activity: { waits: !!open, ask, question: open && !ask ? 'It has a question for you.' : '', said: run.state === 'waiting' ? cut(String(now.said || '')) : '', turn: rec.busyAt, since: rec.busy ? rec.busyAt : 0, text: last ? [last.text, file].filter(Boolean).join(' ') : '' } };
}

const MAX_SAID = 8000;
const cut = (text) => (text.length > MAX_SAID ? `${text.slice(0, MAX_SAID)}…\n\nThe rest stands in the session.` : text);

/** A file as the page names it: from the project on, and one elsewhere by its name only. */
function shownFile(file, projectPath) {
  const rel = path.relative(projectPath, path.resolve(projectPath, file));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : path.basename(file);
}

/**
 * The user's answer from the page: `{ id, value }` to a permission the session asks for, one of those it offers, or `{ text, to }` where its turn `to`
 * ended with a question.
 */
async function answer(projectPath, given) {
  const at = atWork(projectPath);
  const { id, value, text, to } = given && typeof given === 'object' ? given : {};
  const gone = { ok: false, reason: 'The session does not wait for this any more.' };
  if (!at) return gone;
  if (typeof text === 'string') {
    if (at.run.state !== 'waiting' || to !== at.rec.busyAt) return gone;
    if (!text.trim()) return { ok: false, reason: 'Write an answer first.' };
    // The session would take these for a command of the user's, not for an answer.
    if (/^\s*[!/]/.test(text)) return { ok: false, reason: 'An answer cannot start with ! or /. Give a command in the session.' };
    const sent = await ctx.agentRpc.sendTurn(at.run.sessionId, { text });
    return sent.ok ? { ok: true } : { ok: false, reason: sent.error || 'The session did not take the answer.' };
  }
  const ask = at.now.asks.find((a) => a.id === id && a.kind === 'approval');
  if (!ask || !Object.values(ask.answers || {}).includes(value)) return gone;
  const res = await ctx.agentRpc.answerAsk(at.run.sessionId, id, { value });
  return res.ok ? { ok: true } : { ok: false, reason: res.error || 'The answer did not reach the session.' };
}

/** End what the session does for this check. What it changed so far is noted like after any other end (`track`). */
async function stop(projectPath) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  const rec = run && (UNDER_WAY.includes(run.state) || run.filing) ? recOf(run) : null;
  if (!rec) return { ok: false, reason: 'The session is not working on this check.' };
  if (run.state === 'waiting') {
    // Its turn is over already: only the run waits.
    wrapUp(rec);
    leave(rec);
    save(owner, { ...stored(owner), state: 'stopped' });
    return { ok: true };
  }
  const filed = rec.filing ? rec.filed : [];
  if (!rec.busy || rec.skip || rec.filing > 1) {
    // The check's own turn has not begun. A prompt that still waits is taken back; the turn before it is not the check's to end.
    const taken = rec.held ? ctx.agentRpc.dropHeld(run.sessionId, rec.held) : { ok: false };
    if (!taken.ok) return { ok: false, reason: 'The session is between two turns. Try again in a moment.' };
    Object.assign(rec, { held: null, skip: false, filing: 0 });
    if (run.state === 'applying') {
      wrapUp(rec, { unsent: true });
      leave(rec);
      save(owner, rec.before); // the session never got them, so nothing is in doubt
    }
  } else {
    rec.stopping = true; // the end of this turn is the end, not a pause between two points
    let res = null;
    try { res = await ctx.agentRpc.abortTurn(run.sessionId); } finally { if (!res || !res.ok || !rec.busy) rec.stopping = false; }
    if (!res.ok) return { ok: false, reason: res.error || 'The session did not stop.' };
  }
  const now = stored(owner);
  // Whether an issue was filed before the stop is not known: offered again, not filed again by itself. The prompt has it look for one first.
  if (filed.length && now && now.at === run.at) save(owner, { ...now, other: now.other.map((o) => (filed.includes(o.id) ? { ...o, recorded: false, left: true } : o)) });
  return { ok: true };
}

/** Forget the last run: its findings, its defects and the way to take its changes back. The files stay as they are, and so does the choice. */
const discard = alone(async (projectPath) => {
  const { run, of, reason } = settled(projectPath);
  if (!of) return { ok: false, reason };
  if (run.filing) return { ok: false, reason: 'Wait until the session has filed the defects, or stop it.' };
  save(of.owner, { choice: run.choice });
  await changes.drop(of);
  return { ok: true };
});

/**
 * The user keeps what applying changed. What was done is closed, the copies go, and everything else can be picked again: what was skipped,
 * what was never accepted, and what was done to a file the user took back. `done` are the ids the user says are done among those the
 * session left without a word (`tried.how` is `unsure`); any other one of these stays open and marked.
 */
const keep = alone(async (projectPath, choice) => {
  const { run, of, reason } = settled(projectPath);
  if (!of) return { ok: false, reason };
  if (run.filing) return { ok: false, reason: 'Wait until the session has filed the defects, or stop it.' };
  if (!run.accepted) return { ok: false, reason: 'Nothing was applied yet.' };
  const said = choice && typeof choice === 'object' && Array.isArray(choice.done) ? choice.done : [];
  const found = (await changesOf(projectPath)).changes || { files: [], lost: [] };
  const moved = (f) => { const t = touchedBy(f, found, projectPath); return t.changed.length + t.back.length + t.lost.length > 0; };
  const closed = [...(run.closed || [])];
  const findings = [];
  for (const { tried, ...f } of run.findings) {
    const result = run.results.find((r) => r.id === f.id);
    const done = result ? result.done : !!tried && tried.how === 'unsure' && said.includes(f.id);
    if (done && !touchedBy(f, found, projectPath).back.length) { closed.push({ id: f.id, title: f.title || f.problem }); continue; }
    const now = done ? { how: 'back' } : result ? { how: 'skipped', note: result.note } : tried;
    // Its line was counted before the file changed.
    findings.push({ ...f, ...(now ? { tried: now } : {}), line: moved({ file: f.file }) ? null : f.line });
  }
  let before = run.after.length ? run.after : run.before;
  try { before = totalsOf(await ctx.measure(projectPath)); } catch (err) { ctx.log.warn(`[check-run] not measured again: ${err && err.name}`); }
  // Measuring took a moment: a click elsewhere may have begun something, or discarded the run.
  const now = settled(projectPath);
  if (!now.of || now.run.at !== run.at || now.run.state !== run.state || now.run.filing) return { ok: false, reason: 'The result has changed meanwhile. Look at it again.' };
  const { accepted, mode, ...rest } = stored(of.owner);
  save(of.owner, { ...rest, state: 'reported', kept: (rest.kept || 0) + 1, findings, closed, results: [], before, after: [] });
  await changes.drop(of);
  return { ok: true };
});

function registerIpc(ipcMain) {
  const on = (channel, fn, failure) => ipcMain.handle(channel, async (_e, projectPath, arg) => {
    try { return await fn(projectPath, arg); } catch (err) { return { ok: false, reason: readableError(err, failure, ctx && ctx.log) }; }
  });
  on('project-check-state', stateOf, 'The last check could not be read.');
  on('project-check-prepare', prepare, 'The check could not be prepared.');
  on('project-check-apply', apply, 'The findings could not be applied.');
  on('project-check-changes', changesOf, 'The changes could not be read.');
  on('project-check-diff', changeDiff, 'The change could not be shown.');
  on('project-check-take', takeBack, 'The files could not be put back.');
  on('project-check-activity', activity, 'What the session does could not be read.');
  on('project-check-answer', answer, 'The answer did not reach the session.');
  on('project-check-stop', stop, 'The session could not be stopped.');
  on('project-check-keep', keep, 'The changes could not be kept.');
  on('project-check-discard', discard, 'The result could not be discarded.');
  on('project-check-record', record, 'The defects could not be recorded.');
}

module.exports = { init, registerIpc, stateOf, prepare, isCheck, forSession, track, apply, record, changesOf, changeDiff, takeBack, keep, discard, activity, answer, stop, isUnderWay, ASK_FIELDS };
