// --- Project check, the judging half: start the session, pick from its findings, have them applied (#964, spec 57) ---
//
// The upper part of the project check's page (views/project-check-view.js, which hosts the element `openCheckRun` answers).
// Main keeps the run (`src/app/check-run.js`); this shows it and starts the session through the same `launchNewSession` every new
// session goes through. What was ticked and typed is kept here until the run changes, so a redraw loses nothing.
//
// Everything a session reported goes in with textContent. No CLI is named: the target, its options and the fields the user may set
// come from main.
//
// Reaches at call time: launchNewSession, openSession, sessionMap (app.js), getBackend (backends/backend-registry.js),
// storedDefaultsFor, textControlHtml (dialogs/dialogs.js), modelChoices (lib/model-choices.js), showControlToast
// (dialogs/control-dialogs.js), findProjectGroup (lib/project-name.js), openProjectCheck, measureProjectCheck (views/project-check-view.js), window.api.

(function () {
  'use strict';

  const CHECKS = {
    size: 'Size', repetition: 'Repetition', 'skills-agents': 'Skills and agents', instructions: 'Instructions', fit: 'Fit', docs: 'Documents', process: 'Way of working',
  };
  const WAYS = [
    ['clarify-first', 'Answer the questions here, then work through'],
    ['recommended', 'Work through by the recommendations, no questions'],
    ['ask-each', 'Ask me before each point'],
  ];

  const DEFECTS = [
    ['ask', 'Ask me at the end'],
    ['off', 'Do not report'],
    ['each', 'File an issue for each, without asking'],
    ['collect', 'Put all into one issue, without asking'],
  ];

  let host = null;       // the element on the page
  let project = null;    // { path, label }
  let shown = null;      // the last answer of `projectCheck.state`
  let draft = null;      // what the user picked for the run `draft.of` names
  let busy = false;      // a start or a send is on its way
  let error = '';
  let asked = 0;

  function make(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const say = (message) => showControlToast({ message, timeoutMs: 5000 });

  function button(text, onClick, { main = false, disabled = false } = {}) {
    const btn = make('button', main ? 'new-session-start-btn' : 'new-session-secondary-btn', text);
    btn.type = 'button';
    btn.disabled = disabled || busy;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function addChoices(select, choices, chosen) {
    for (const [value, label] of choices) {
      const option = make('option', null, label);
      option.value = value;
      option.selected = String(value) === String(chosen);
      select.appendChild(option);
    }
  }

  /** One call to main with the buttons off; what it refuses is said on the page. */
  async function during(work) {
    busy = true;
    error = '';
    render();
    const at = project;
    let res = null;
    try { res = await work(); } catch { /* said below */ }
    busy = false;
    if (project !== at) { render(); return; }
    if (!res || !res.ok) error = (res && res.reason) || 'That did not work.';
    await refresh();
  }

  function draftFor(run) {
    // A run is drawn before it has findings; the pick starts with them.
    const of = `${project.path}|${run.at}|${run.findings.length}`;
    if (!draft || draft.of !== of) {
      draft = { of, way: WAYS[0][0], answers: {},
        picked: new Set(run.findings.filter((f) => !f.outside && f.effort !== 'large').map((f) => f.id)), other: null };
    }
    // A defect that came with the result is offered like the first ones: the severe ones are ticked.
    draft.other = draft.other || new Map();
    for (const o of run.other) if (!draft.other.has(o.id)) draft.other.set(o.id, o.severe);
    return draft;
  }

  // --- starting ---

  async function start(form) {
    const { target } = shown;
    const options = {};
    for (const el of form.querySelectorAll('[data-field]')) options[el.dataset.field] = el.value.trim();
    const choice = {
      areas: [...form.querySelectorAll('[data-area]')].filter((el) => el.checked).map((el) => el.dataset.area),
      defects: form.querySelector('[data-action="defects"]').value,
    };
    if (!choice.areas.length) { error = 'Tick at least one thing to look at.'; render(); return; }
    await during(async () => {
      const at = project;
      const ready = await window.api.projectCheck.prepare(at.path, choice);
      if (!ready.ok) return ready;
      const opened = await launchNewSession({ projectPath: at.path }, { ...options, ...ready.options, backendId: target.id }, ready.prompt);
      if (opened === null) return { ok: false, reason: 'The session could not be started. Its tab says why.' };
      // The new session took the screen; the check is what the user is looking at.
      if (project === at) window.openProjectCheck(at.path, at.label);
      return { ok: true };
    });
  }

  async function startForm({ again = false } = {}) {
    const box = make('div', 'pc-start');
    const { target } = shown;
    box.appendChild(make('p', 'pc-hint', 'One session reads the project and reports what to improve. It changes nothing until you apply a finding.'));
    if (!target) {
      box.appendChild(make('p', 'pc-hint', 'No backend that can run a check is ready.'));
      return box;
    }
    const backend = getBackend(target.id) || { id: target.id };
    let stored = {};
    try { stored = storedDefaultsFor(await window.api.getEffectiveSettings(project.path), backend); } catch { /* the backend's own defaults */ }
    const row = make('div', 'pc-start-row');
    for (const id of target.fields) {
      const field = (backend.configFields || []).find((f) => f.id === id);
      if (!field) continue;
      const label = make('label', 'pc-start-field');
      label.appendChild(make('span', 'pc-text', field.label || id));
      let control;
      const value = stored[id] !== undefined ? stored[id] : field.default;
      if (field.type === 'select') {
        const attrs = document.createElement('template');
        attrs.innerHTML = `<select class="settings-select"${window.modelChoices.selectAttrs(field, target.id)}></select>`;
        control = attrs.content.firstElementChild;
        addChoices(control, (field.choices || []).map((c) => [c, (field.choiceLabels || {})[c] || c]), value);
      } else {
        const attrs = document.createElement('template');
        attrs.innerHTML = textControlHtml(`pc-run-${id}`, field, value, target.id, false);
        control = attrs.content.querySelector('input');
        control.placeholder = 'Default';
        label.append(...attrs.content.querySelectorAll('datalist'));
      }
      control.dataset.field = id;
      label.appendChild(control);
      row.appendChild(label);
    }
    const last = (shown.run && shown.run.choice) || { areas: Object.keys(CHECKS), defects: 'ask' };
    const areas = make('div', 'pc-start-row');
    areas.setAttribute('role', 'group');
    areas.setAttribute('aria-label', 'What to look at');
    areas.appendChild(make('span', 'pc-text', 'Look at'));
    for (const [id, text] of Object.entries(CHECKS)) {
      const label = make('label', 'pc-start-field');
      const tick = make('input');
      tick.type = 'checkbox';
      tick.checked = last.areas.includes(id);
      tick.dataset.area = id;
      label.append(tick, make('span', null, text));
      areas.appendChild(label);
    }
    const defects = make('label', 'pc-start-field');
    const way = make('select', 'settings-select');
    way.dataset.action = 'defects';
    addChoices(way, DEFECTS, last.defects);
    defects.append(make('span', 'pc-text', 'Possible defects found on the way'), way);
    row.appendChild(button(again ? 'Check again' : 'Start check', () => start(box), { main: !again }));
    box.append(areas, defects, row, make('p', 'pc-hint', `Runs on ${target.label}.`));
    window.modelChoices.bind(box);
    return box;
  }

  // --- a run ---

  async function showSessionOf(run) {
    const session = sessionMap.get(run.sessionId);
    if (!session) { say('The session of this check is no longer in the list.'); return; }
    await openSession(session);
    refresh(); // it may have been started again
  }

  function place(f) {
    const file = make('span', 'pc-target', f.line ? `${f.file}:${f.line}` : f.file);
    return file;
  }

  function findingCard(f, run, pick) {
    const deciding = canApply(run);
    const card = make('div', 'pc-finding');
    const head = make('label', 'pc-finding-head');
    if (deciding && !f.outside) {
      const box = make('input');
      box.type = 'checkbox';
      box.checked = pick.picked.has(f.id);
      box.addEventListener('change', () => { if (box.checked) pick.picked.add(f.id); else pick.picked.delete(f.id); render(); });
      box.dataset.id = f.id;
      head.appendChild(box);
    }
    head.append(make('span', 'pc-tag', CHECKS[f.check] || f.check), place(f));
    if (f.effort === 'large') head.appendChild(make('span', 'pc-level pc-level-depends', 'Larger rework'));
    if (f.tokens) head.appendChild(make('span', 'pc-cost', `≈ ${f.tokens.toLocaleString('en-US')} tokens less per session`));
    card.append(head, make('p', 'pc-finding-problem', f.problem), make('p', 'pc-text', f.proposal));
    if (f.files && f.files.length) card.appendChild(make('p', 'pc-hint', `Also changes: ${f.files.join(', ')}`));
    if (f.byHand) card.appendChild(make('p', 'pc-hint', `By hand, outside the project: ${f.byHand}`));
    if (f.outside) card.appendChild(make('p', 'pc-hint', 'This file lies outside the project and affects others too. It is only shown here.'));
    if (f.question) {
      card.appendChild(make('p', 'pc-question', f.question));
      if (deciding && !f.outside && pick.way === 'clarify-first' && pick.picked.has(f.id)) {
        const row = make('div', 'pc-start-row');
        const input = make('input', 'settings-input');
        input.type = 'text';
        input.value = pick.answers[f.id] || '';
        input.placeholder = 'Your answer';
        input.setAttribute('aria-label', `Answer: ${f.question}`);
        input.addEventListener('input', () => { pick.answers[f.id] = input.value; tellOpen(run, pick); });
        row.append(input, button('Use the recommendation', () => { pick.answers[f.id] = f.recommendation; render(); }));
        card.appendChild(row);
      }
      card.appendChild(make('p', 'pc-hint', `Recommended: ${f.recommendation}`));
    }
    const result = (run.results || []).find((r) => r.id === f.id);
    if (result) {
      const line = make('p', 'pc-text');
      line.append(make('span', `pc-level ${result.done ? 'pc-level-done' : 'pc-level-depends'}`, result.done ? 'Done' : 'Skipped'), ` ${result.note}`);
      card.appendChild(line);
    }
    return card;
  }

  const underWay = (run) => ['running', 'applying', 'waiting'].includes(run.state);
  const canApply = (run) => run.findings.length > 0 && (run.state === 'reported' || (run.state === 'stopped' && !run.results.length));
  const openQuestions = (run, pick) => (pick.way === 'clarify-first'
    ? run.findings.filter((f) => f.question && pick.picked.has(f.id) && !(pick.answers[f.id] || '').trim()).length : 0);

  /** The button follows the typing without a redraw, which would take the focus from the field. */
  function tellOpen(run, pick) {
    const btn = host.querySelector('[data-action="apply"]');
    const open = openQuestions(run, pick);
    if (!btn) return;
    btn.disabled = busy || !run.up || !pick.picked.size || open > 0;
    btn.textContent = `Apply ${count(pick.picked.size, 'finding', 'findings')}`;
    host.querySelector('.pc-open').textContent = open ? `${count(open, 'question is', 'questions are')} still open.` : '';
  }

  function applyRow(run, pick) {
    const row = make('div', 'pc-start-row');
    const way = make('select', 'settings-select');
    way.setAttribute('aria-label', 'How to work through the findings');
    way.dataset.action = 'way';
    addChoices(way, WAYS, pick.way);
    way.addEventListener('change', () => { pick.way = way.value; render(); });
    const apply = button('', () => during(() => window.api.projectCheck.apply(project.path, { ids: [...pick.picked], answers: { ...pick.answers }, mode: pick.way })), { main: true });
    apply.dataset.action = 'apply';
    const open = make('span', 'pc-text pc-open');
    open.setAttribute('role', 'status');
    row.append(way, apply, open);
    return row;
  }

  const OTHER_HINTS = {
    ask: 'Nothing was repaired. Tick the ones to record: a severe one becomes an issue of its own, the others go together into one. The session checks each once more before it files it.',
    each: 'Nothing was repaired. Each one is filed as an issue at the end, as chosen before the start.',
    collect: 'Nothing was repaired. All go into one issue at the end, as chosen before the start.',
  };

  function otherPart(run, pick) {
    const box = make('div', 'pc-other');
    box.append(make('h3', 'pc-load', 'Possible defects found on the way'), make('p', 'pc-hint', OTHER_HINTS[run.choice.defects] || OTHER_HINTS.ask));
    for (const o of run.other) {
      const row = make('label', 'pc-row');
      const tick = make('input');
      tick.type = 'checkbox';
      tick.checked = !o.recorded && pick.other.get(o.id);
      tick.disabled = !!o.recorded;
      tick.addEventListener('change', () => { pick.other.set(o.id, tick.checked); render(); });
      tick.dataset.id = o.id;
      row.appendChild(tick);
      if (o.severe) row.appendChild(make('span', 'pc-level pc-level-limit', 'Severe'));
      if (o.recorded) row.appendChild(make('span', 'pc-tag', 'handed over'));
      if (o.file) row.appendChild(place(o));
      row.appendChild(make('span', 'pc-text', o.problem));
      box.appendChild(row);
    }
    const ids = run.other.filter((o) => !o.recorded && pick.other.get(o.id)).map((o) => o.id);
    if (run.other.some((o) => !o.recorded)) {
      const row = make('div', 'pc-start-row');
      row.appendChild(button(`Record ${count(ids.length, 'defect', 'defects')}`, () => during(() => window.api.projectCheck.record(project.path, ids)), { disabled: !ids.length || !run.up }));
      box.appendChild(row);
    }
    return box;
  }

  function sayState(run) {
    const { findings, state } = run;
    if (state === 'running') return 'The session is reading the project. You can leave this page; you are told when it is done.';
    if (state === 'applying') return `The session is working on ${count(run.accepted.length, 'finding', 'findings')}. It asks there before it deletes a file or runs a command.`;
    if (state === 'waiting') return 'The session waits for your answer. Give it there.';
    if (state === 'done') return `${count(run.results.filter((r) => r.done).length, 'finding', 'findings')} applied, ${run.results.filter((r) => !r.done).length} skipped. Nothing was committed.`;
    if (state === 'reported') return findings.length ? `${count(findings.length, 'finding', 'findings')}, the largest effect first.` : 'Nothing to do. The setup fits.';
    if (findings.length) return run.accepted ? 'The session ended before it said what became of the findings. Look at the changes in the project.' : 'These are the findings of the last check.';
    return 'The session ended without a report.';
  }

  function sizeChange(run) {
    return run.after.map((a) => {
      const was = run.before.find((b) => b.key === a.key);
      return was && was.always !== a.always ? `${a.label}: ≈ ${was.always.toLocaleString('en-US')} → ${a.always.toLocaleString('en-US')} tokens in every session` : null;
    }).filter(Boolean);
  }

  function render() {
    if (!host || !shown) return;
    // The control in use is found again by what it is, so that a tick does not lose the keyboard.
    const at = document.activeElement;
    const back = host.contains(at) && (at.dataset.id ? `[data-id="${at.dataset.id}"]` : at.dataset.action ? `[data-action="${at.dataset.action}"]` : '');
    const { run } = shown;
    const body = [];
    if (run) {
      const pick = draftFor(run);
      const head = make('div', 'pc-start-row');
      const state = make('span', 'pc-run-state', sayState(run));
      state.setAttribute('role', 'status');
      head.append(state, button('Show the session', () => showSessionOf(run)));
      body.push(head, ...sizeChange(run).map((t) => make('p', 'pc-hint', t)));
      body.push(...run.findings.map((f) => findingCard(f, run, pick)));
      if (canApply(run)) {
        if (run.findings.some((f) => !f.outside)) body.push(applyRow(run, pick));
        if (!run.up) body.push(make('p', 'pc-hint', 'The session is not running. Show it to start it again, then apply.'));
      }
      if (run.other.length && !underWay(run) && (!canApply(run) || !pick.picked.size)) body.push(otherPart(run, pick));
    }
    if (error) { const said = make('p', 'pc-error', error); said.setAttribute('role', 'alert'); body.push(said); }
    const keep = host.querySelector('.pc-start');
    host.replaceChildren(make('h2', 'pc-section-title pc-run-title', 'Check by a session'), ...body);
    if (!run || run.state === 'waiting' || !underWay(run)) {
      if (keep) { keep.querySelectorAll('button').forEach((b) => { b.disabled = busy; }); host.appendChild(keep); }
    }
    if (run && host.querySelector('[data-action="apply"]')) tellOpen(run, draftFor(run));
    if (back) host.querySelector(back)?.focus();
  }

  /** Read the run again and draw it. The start form is built anew only when the run is another one, so typed values stay. */
  async function refresh() {
    const ticket = ++asked;
    let res = null;
    try { res = await window.api.projectCheck.state(project.path); } catch { /* said below */ }
    if (ticket !== asked) return;
    const before = shown;
    shown = res && res.ok ? res : { target: null, run: null };
    if (!res || !res.ok) error = (res && res.reason) || 'The last check could not be read.';
    if (!before || !host.querySelector('.pc-start')) {
      const form = await startForm({ again: !!shown.run });
      if (ticket !== asked) return;
      host.replaceChildren(form);
    }
    render();
  }

  /** The element for the page, filled as soon as main has answered. */
  function openCheckRun(next) {
    host = make('section', 'pc-section pc-run');
    host.setAttribute('aria-label', 'Check by a session');
    project = next;
    shown = null;
    error = '';
    refresh();
    return host;
  }

  window.api.projectCheck?.onChanged(async (projectPath) => {
    const here = project && project.path === projectPath && host && host.isConnected && host.offsetParent !== null;
    if (project && project.path === projectPath && host) await refresh();
    if (here) {
      if (shown && shown.run && shown.run.after.length) window.measureProjectCheck(); // the figures below are from before
      return;
    }
    let run = null;
    try { ({ run } = await window.api.projectCheck.state(projectPath)); } catch { return; }
    if (!run || !['reported', 'done'].includes(run.state) || run.after.length) return;
    const group = findProjectGroup(window.sidebarProjects || [], projectPath);
    const label = group ? (group.displayName || window.sidebarShortName(projectPath)) : window.sidebarShortName(projectPath);
    showControlToast({
      message: run.state === 'done' ? `Project check · ${label}: applied.` : `Project check · ${label}: ${count(run.findings.length, 'finding', 'findings')}.`,
      actionLabel: 'Show', onAction: () => window.openProjectCheck(projectPath, label),
    });
  });

  window.openCheckRun = openCheckRun;
})();
