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
const { checkPrompt, applyPrompt, recordPrompt, MODES, AREAS, ISSUES, LEVELS, FORMS } = require('./check-prompts');

let ctx = null;
const prepared = new Map(); // owner -> { before, choice, loaders } of the run that is about to start
const noting = new Map();   // owner -> the work of noting what applying changed
const live = new Map();     // terminal tag -> { owner, projectPath, busy, skip, observer, applying, sessionId, own, copying, copied, named }

/**
 * @param {object} context `{ measure(projectPath), targets(), targetsOff(), getSetting, setSetting, agentRpc: { setMode, sendTurn }, isRunning(sessionId),
 *   notifyChanged(owner), log }`; `agentRpc` also carries `observe(sessionId, observer)`
 */
function init(context) {
  ctx = context;
  prepared.clear();
  noting.clear();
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
  return { ...run, up, state: !up && UNDER_WAY.includes(run.state) ? 'stopped' : run.state };
}

/** What the page shows: the last run, and what a new one would run on. */
function stateOf(projectPath) {
  const [target] = ctx.targets();
  const { plainEdit, ...shown } = target || {}; // a function does not cross to the page
  return { ok: true, target: target ? shown : null, off: target ? [] : ctx.targetsOff(), run: lastRun(ownerOf(projectPath)) };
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
  const rec = { owner, projectPath, busy: false, skip: false, observer: null, applying: false, sessionId, was: sessionId(), copied: null, named: [] };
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
  const gone = { ok: false, text: 'A newer check of this project has replaced this one. Stop here.' };
  const numbered = (list, from, prefix) => list.map((x, i) => ({ ...x, id: `${prefix}${from + i + 1}` }));
  // One the session names again is the same defect, not a second one.
  const defects = (run, list) => {
    if (run.choice.issues === 'off') return [];
    const known = new Set(run.other.map(sameDefect));
    return numbered(list.filter((o) => !known.has(sameDefect(o)) && known.add(sameDefect(o))), run.other.length, 'D');
  };

  return {
    async report({ findings, other }) {
      const placed = [];
      for (const f of numbered(sorted(findings), 0, 'F')) {
        placed.push({ ...f, outside: await isOutside(projectPath, f.file) });
        for (const name of f.files) if (await isOutside(projectPath, name)) return { ok: false, text: `"${f.title}": ${name} lies outside the project. Take it out of files and say in byHand what has to change there.` };
      }
      const run = own();
      if (!run) return gone;
      if (run.accepted) return { ok: false, text: 'The findings were handed over already. Use reportResult for what became of them.' };
      // A second list would replace the one the user is picking from, and forget which defects were recorded.
      if (!['running', 'stopped'].includes(run.state)) return { ok: false, text: 'The findings were handed over already. The user decides now.' };
      const loadedBy = (f) => (run.loaders || []).filter((c) => [f.file, ...f.files].some((name) => c.files.some((p) => sameSpelling(path.resolve(projectPath, name), path.resolve(projectPath, p))))).map((c) => c.key);
      save(owner, {
        ...run, state: 'reported', loaders: undefined, findings: placed.map((f) => (run.loaders ? { ...f, loadedBy: loadedBy(f) } : f)),
        other: defects({ ...run, other: [] }, other),
      });
      return { ok: true, text: `Taken: ${findings.length} finding(s). The user decides now. End your turn with one sentence.` };
    },
    async result({ results, files, other }) {
      const inside = [];
      for (const name of files) if (!await isOutside(projectPath, name)) inside.push(name);
      const run = own();
      if (!run) return gone;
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
    },
    release() { live.delete(tag); },
  };
}

/** The turn edges of every driven session (agent-rpc). A check that ends its turn without its report has stopped. */
function track({ edge, handle }) {
  const rec = live.get(handle.tag);
  if (!rec) return;
  const run = rec.own();
  // A session opened again: the page may offer Apply now. Later, when it counts as running.
  if (edge === 'start') { if (run) setImmediate(() => ctx.notifyChanged(rec.owner)); return; }
  if (edge === 'busy') {
    rec.busy = true;
    // The user answered, and the session goes on with the accepted points.
    if (run && run.state === 'waiting') { ctx.agentRpc.observe(run.sessionId, rec.observer); save(rec.owner, { ...run, state: 'applying' }); }
    return;
  }
  if (edge !== 'exit' && !(edge === 'idle' && rec.busy)) return;
  rec.busy = false;
  if (edge === 'exit') wrapUp(rec);
  // The end of the turn that was still going on when the accepted findings were sent; theirs comes next.
  if (edge === 'idle' && rec.skip) { rec.skip = false; return; }
  const waits = !!run && edge === 'idle' && run.state === 'applying' && run.mode === 'ask-each';
  if (!waits) wrapUp(rec);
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
  return sent.ok ? { ok: true } : { ok: false, reason: sent.error || 'The session did not take the prompt.' };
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
  if (rec.copying) return { ok: false, reason: 'The findings are being applied already.' };
  // Without the copies nothing could be taken back, so nothing is applied either.
  const copies = { owner, at: run.at };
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
  rec.named = [];
  rec.skip = rec.busy;
  save(owner, {
    ...before, state: 'applying', mode, accepted: accepted.map((f) => f.id), results: [],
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
  mark(true);
  let res = null;
  try { res = await hand(run, 'recordMode', recordPrompt(picked, run.choice.form)); } finally { if (!res || !res.ok) mark(false); }
  return res;
}

/** The run whose changes may be looked at and taken back, or why not. */
function settled(projectPath) {
  const owner = ownerOf(projectPath);
  const run = lastRun(owner);
  if (!run) return { reason: 'There is no check to take back.' };
  const busy = UNDER_WAY.includes(run.state) || noting.has(owner) || [...live.values()].some((rec) => rec.owner === owner && (rec.copying || (rec.copied && rec.copied.at === run.at)));
  return busy ? { reason: 'Wait until the session has finished, or end it.' } : { run, of: { owner, at: run.at } };
}

/** What applying changed: `{ ok, changes }`, null while it is not known or when nothing changed. */
async function changesOf(projectPath) {
  const { of } = settled(projectPath);
  if (!of) return { ok: true, changes: null };
  let found = await changes.list(of);
  if (found && !found.finished) {
    // The app was closed while the findings were being applied. Asked again: an applying may have begun meanwhile.
    if (!settled(projectPath).of) return { ok: true, changes: null };
    await changes.finish(of, { late: found.mark });
    found = await changes.list(of);
  }
  return { ok: true, changes: found };
}

const changeDiff = async (projectPath, id) => {
  const { of, reason } = settled(projectPath);
  return of ? changes.diff(of, id) : { ok: false, reason };
};

/** Put files back to before the check, or forward again (`check-changes.js` `take`), and measure what every session loads now. */
async function takeBack(projectPath, choice) {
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
}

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
  on('project-check-record', record, 'The defects could not be recorded.');
}

module.exports = { init, registerIpc, stateOf, prepare, isCheck, forSession, track, apply, record, changesOf, changeDiff, takeBack };
