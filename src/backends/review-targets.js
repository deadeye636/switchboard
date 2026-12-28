'use strict';
// Which backends a review (#507 slice 2b, spec 39) or a task (#804, spec 41) may run on, and with which options.
//
// A target is a backend that DECLARES it: a profile hook (`reviewProfile()` for a review, `taskProfile()` for a task)
// that answers `{ options }`, a pipe (`transport`) and an `rpc.assistantTextOf` the runner reads the answer through. A
// template is never a target (`isProfile`): a run starts the built-in driver with its own profile. Of those, only the
// ones the registry can launch right now are offered. No backend is named here; each answers for itself in its own
// folder. Pure: the caller hands the descriptors and the launchable ids (`backends.list()`, `backends.launchableIds()`),
// so the tests need no registry.

/** The profile a descriptor declares through `hook`, or null. A throwing or malformed answer is no profile. */
function profileOf(descriptor, hook = 'reviewProfile') {
  if (!descriptor || typeof descriptor[hook] !== 'function') return null;
  let profile = null;
  try { profile = descriptor[hook](); } catch { return null; }
  if (!profile || typeof profile !== 'object' || !profile.options || typeof profile.options !== 'object') return null;
  return profile;
}

/**
 * What a calling session may pick for a run on this backend (#940): the descriptor's `childChoices` —
 * `{ model: { option, releasedBy }, effort: { option, releasedBy } }`, each half optional — checked against its own
 * `configFields`: `option` is the launch option the value goes into, `releasedBy` the field of lines that releases
 * values. The effort half also carries the levels the option's select offers, without the ones the field declares as
 * `choicesNotForRuns` (#948): those are listed as `notForRuns`, so that a stored one is not sent along either. A half that
 * names a field the backend does not declare is left out, so nothing can be released through it.
 */
function callerChoicesOf(d) {
  const declared = d && d.childChoices;
  if (!declared || typeof declared !== 'object') return null;
  const fields = Array.isArray(d.configFields) ? d.configFields : [];
  const field = (id) => fields.find((x) => x && x.id === id) || null;
  const out = {};
  for (const kind of ['model', 'effort']) {
    const c = declared[kind];
    if (!c || typeof c.option !== 'string' || typeof c.releasedBy !== 'string') continue;
    const option = field(c.option);
    if (!option || !field(c.releasedBy)) continue;
    const half = { option: c.option, releasedBy: c.releasedBy };
    if (kind === 'effort') {
      const notForRuns = Array.isArray(option.choicesNotForRuns) ? option.choicesNotForRuns : [];
      half.levels = (Array.isArray(option.choices) ? option.choices : []).filter((v) => typeof v === 'string' && v && !notForRuns.includes(v));
      if (notForRuns.length) half.notForRuns = [...notForRuns];
    }
    out[kind] = half;
  }
  return Object.keys(out).length ? out : null;
}

function targetsBy(hook, descriptors, launchable) {
  if (!launchable || typeof launchable.has !== 'function') return [];
  const out = [];
  for (const d of Array.isArray(descriptors) ? descriptors : []) {
    if (!d || typeof d.id !== 'string' || d.isProfile) continue;
    if (!d.transport || !d.rpc || typeof d.rpc.assistantTextOf !== 'function') continue;
    if (!launchable.has(d.id)) continue;
    const profile = profileOf(d, hook);
    if (!profile) continue;
    const choices = callerChoicesOf(d);
    out.push({ id: d.id, label: String(d.label || d.id), options: { ...profile.options }, ...(choices ? { choices } : {}) });
  }
  return out;
}

/**
 * -> [{ id, label, options, choices? }] — the backends a review can start on, in the order given. `launchable` is a Set of ids;
 * without one nothing is offered.
 */
function reviewTargets(descriptors, launchable) {
  return targetsBy('reviewProfile', descriptors, launchable);
}

/** -> [{ id, label, options }] — the backends a writing task can start on, the same rule over `taskProfile`. */
function taskTargets(descriptors, launchable) {
  return targetsBy('taskProfile', descriptors, launchable);
}

/**
 * -> [{ id, label, options, applyMode, recordMode, fields, plainEdit, doing }] — the backends a project check can run on (#964, spec 57), over `checkProfile()`:
 * `options` start it read-only, `applyMode` is the permission mode it applies accepted findings in, `recordMode` the one it records defects in, `fields` the launch options the user
 * may set for the run, `plainEdit(input, text)` whether an edit of a file with this text changes nothing but text (without it none does), `doing(entry)` what an entry of the
 * stream says the session is doing, `{ text, file? }` or null.
 * A backend without the hook runs none.
 */
function checkTargets(descriptors, launchable) {
  return targetsBy('checkProfile', descriptors, launchable).map(({ id, label, options }) => {
    const { applyMode, recordMode, fields, plainEdit, doing } = descriptors.find((d) => d && d.id === id).checkProfile();
    return { id, label, options, applyMode, recordMode, fields: Array.isArray(fields) ? fields : [], plainEdit: typeof plainEdit === 'function' ? plainEdit : () => false, doing: typeof doing === 'function' ? doing : () => null };
  });
}

/**
 * -> [{ label, owner, ownerOff, mode, missing, reason }] — the backends that could run a check and cannot be launched now, for the page to say what to do.
 * `missing`: its CLI cannot be used, `reason` its own sentence about that; otherwise it is switched off. `owner` and `mode` name the switch
 * where a backend is one way of driving another's CLI (`transcriptsOf`, `modeLabel`), and are empty for one that stands alone; `ownerOff`
 * says that this CLI is off altogether, because its mode can be set only while it is on.
 */
function checkTargetsOff(descriptors, launchable) {
  const byId = new Map(descriptors.map((d) => [d.id, d]));
  return checkTargets(descriptors, new Set([...byId.keys()]
    .filter((id) => !launchable.has(id) && byId.get(id).status === 'ready'))).map(({ id, label }) => {
    const d = byId.get(id);
    const owner = byId.get(d.transcriptsOf);
    return { label, owner: owner ? String(owner.label || owner.id) : '', ownerOff: !!owner && owner.enabled === false, mode: owner && d.modeLabel ? String(d.modeLabel) : '',
      missing: d.available === false, reason: d.available === false && typeof d.unavailableReason === 'string' ? d.unavailableReason : '' };
  });
}

module.exports = { reviewTargets, taskTargets, checkTargets, checkTargetsOff, profileOf, callerChoicesOf };
