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
// (dialogs/control-dialogs.js), findProjectGroup (lib/project-name.js), renderDiff (diff-render.js), openProjectCheck, measureProjectCheck (views/project-check-view.js), window.api.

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

  // Possible defects found on the way: with the switch on they are filed, from a level on and in a form; with it off, listed or left out.
  const LEVELS = [['severe', 'Severe only'], ['medium', 'Severe and medium'], ['all', 'All']];
  const FORMS = [['split', 'Severe ones alone, the rest in one'], ['each', 'One issue each'], ['collect', 'All in one issue']];
  const UNFILED = [['ask', 'List them, I pick'], ['off', 'Do not report them']];
  const SEVERITIES = { severe: 'Severe', medium: 'Medium', minor: 'Minor' };

  const GAINS = { high: 'High gain', medium: 'Medium gain', low: 'Low gain' };
  const HELPS = { mistakes: 'prevents mistakes', speed: 'faster work', text: 'less text' };

  const STEPS = ['Measured', 'Checked', 'Picked', 'Applied'];

  let host = null;       // the element on the page; `host.steps` goes into the page's head
  let project = null;    // { path, label }
  let shown = null;      // the last answer of `projectCheck.state`
  let changed = null;    // what applying changed (`projectCheck.changes`), null while there is nothing to show
  const drafts = new Map(); // project path -> what the user picked for the run `draft.of` names
  let busy = false;      // a start or a send is on its way
  let error = '';
  let asked = 0;
  let held = null;       // [key, name] of the control that was in use when a call to main switched it off

  function make(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const say = (message) => showControlToast({ message, timeoutMs: 5000 });

  function button(text, onClick, { main = false, disabled = false } = {}) {
    const btn = make('button', main ? 'new-session-start-btn pc-main' : 'new-session-secondary-btn', text);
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

  const num = (n) => Number(n || 0).toLocaleString('en-US');

  /** A bar of shares: `[[amount, class], …]` of `total`, by default of their sum. The figures stand beside it as text. */
  function checkBar(parts, total = parts.reduce((sum, [n]) => sum + n, 0)) {
    const bar = make('span', 'pc-bar');
    bar.setAttribute('aria-hidden', 'true');
    for (const [n, cls] of parts) {
      if (!(n > 0)) continue;
      const part = make('span', cls);
      part.style.width = `${Math.min(100, (n / total) * 100)}%`;
      bar.appendChild(part);
    }
    return bar;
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

  // Main sorts and groups (`group`). A run from before has only the size of the change.
  const groupOf = (f) => f.group || (f.effort === 'large' ? 'larger' : 'now');

  function draftFor(run) {
    // A run is drawn before it has findings; the pick starts with them.
    const of = `${project.path}|${run.at}|${run.findings.length}`;
    let draft = drafts.get(project.path);
    if (!draft || draft.of !== of) {
      draft = { of, way: WAYS[0][0], answers: {},
        picked: new Set(run.findings.filter((f) => !f.outside && groupOf(f) === 'now').map((f) => f.id)), other: null, open: null, deciding: null, later: false, diffs: new Map(), ask: null };
      drafts.set(project.path, draft);
    }
    // While the user decides, a question must not hide: its finding starts open. Afterwards the results do, one line each.
    if (draft.deciding !== canApply(run)) {
      draft.deciding = canApply(run);
      draft.open = new Set(draft.deciding ? run.findings.filter((f) => f.question && draft.picked.has(f.id)).map((f) => f.id) : []);
    }
    // A defect that came with the result is offered like the first ones: ticked are those the choice covers, without one the severe ones.
    draft.other = draft.other || new Map();
    for (const o of run.other) if (!draft.other.has(o.id)) draft.other.set(o.id, run.choice.issues === 'on' ? o.due : o.severity === 'severe');
    return draft;
  }

  // --- starting ---

  async function start(form) {
    const { target } = shown;
    const options = {};
    for (const el of form.querySelectorAll('[data-field]')) options[el.dataset.field] = el.value.trim();
    const choice = {
      areas: [...form.querySelectorAll('[data-area]')].filter((el) => el.checked).map((el) => el.dataset.area),
      issues: form.querySelector('[data-action="issues"]').checked ? 'on' : form.querySelector('[data-action="unfiled"]').value,
      from: form.querySelector('[data-action="from"]').value,
      form: form.querySelector('[data-action="form"]').value,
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

  /** Why no check can start here, and the way to change that. */
  function offPart(off) {
    const [first] = off;
    if (!first) return [make('p', 'pc-hint', 'No backend that can run a check is ready.')];
    const how = !first.mode ? 'Switch it on, then save.'
      : `${first.ownerOff ? `Switch on ${first.owner} and set its mode` : `Set the mode of ${first.owner}`} so that it includes ${first.mode}, then save.`;
    const why = !first.missing ? `The check runs on ${first.label}, and that is switched off. ${how}`
      : `The check runs on ${first.label}, and that cannot be started here. ${first.reason || 'Its command line tool was not found on this computer.'}`;
    const row = make('div', 'pc-start-row');
    const open = button('Open the backend settings', () => window.api.openSettingsWindow('global', null, { cat: 'backends' }), { main: true });
    open.dataset.action = 'backends';
    row.appendChild(open);
    return [make('p', 'pc-part-text', why), row];
  }

  /** What becomes of possible defects of the project: a switch, and beside it only what belongs to its position. */
  function issuesPart(last) {
    const row = make('div', 'pc-start-row pc-issues');
    const label = make('label', 'pc-switch');
    const slider = make('span', 'settings-toggle');
    const input = make('input');
    input.type = 'checkbox';
    input.checked = last.issues === 'on';
    input.dataset.action = 'issues';
    slider.append(input, make('span', 'settings-toggle-slider'));
    label.append(slider, make('span', null, 'File issues for defects found on the way'));
    const pick = (action, text, choices, chosen) => {
      const select = make('select', 'settings-select');
      select.dataset.action = action;
      select.setAttribute('aria-label', text);
      addChoices(select, choices, chosen);
      return select;
    };
    const on = [pick('from', 'Which ones become an issue', LEVELS, last.from), pick('form', 'How they are filed', FORMS, last.form)];
    const off = pick('unfiled', 'What happens to them instead', UNFILED, last.issues === 'off' ? 'off' : 'ask');
    const follow = () => { for (const el of on) el.hidden = !input.checked; off.hidden = input.checked; };
    input.addEventListener('change', follow);
    follow();
    row.append(label, ...on, off);
    return row;
  }

  async function startForm({ again = false } = {}) {
    // After a run it is folded: what is on the page then is the findings.
    const box = make(again ? 'details' : 'div', 'pc-start pc-card');
    const { target } = shown;
    box.appendChild(again ? make('summary', 'pc-card-title', 'Run the check once more') : make('h2', 'pc-card-title', 'Have a session look at it'));
    box.appendChild(make('p', 'pc-hint', 'It reads the project and reports what to improve. It changes nothing until you apply a finding.'));
    if (!target) {
      box.append(...offPart(shown.off || []));
      return box;
    }
    const backend = getBackend(target.id) || { id: target.id };
    let stored = {};
    try { stored = storedDefaultsFor(await window.api.getEffectiveSettings(project.path), backend); } catch { /* the backend's own defaults */ }
    const row = make('div', 'pc-start-row pc-start-fields');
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
    const last = (shown.run && shown.run.choice) || { areas: Object.keys(CHECKS), issues: 'on', from: 'medium', form: 'split' };
    const areas = make('div', 'pc-start-row pc-chips');
    areas.setAttribute('role', 'group');
    areas.setAttribute('aria-label', 'What to look at');
    for (const [id, text] of Object.entries(CHECKS)) {
      const label = make('label', 'pc-chip');
      const tick = make('input');
      tick.type = 'checkbox';
      tick.checked = last.areas.includes(id);
      tick.dataset.area = id;
      label.append(tick, make('span', null, text));
      areas.appendChild(label);
    }
    row.append(make('span', 'pc-spacer'), button(again ? 'Check again' : 'Start check', () => start(box), { main: !again }));
    box.append(areas, issuesPart(last), row, make('p', 'pc-hint', `Runs on ${target.label}.${again ? ' A new check replaces this result, and with it the way to take its changes back.' : ''}`));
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

  const place = (f) => make('span', 'pc-target', f.line ? `${f.file}:${f.line}` : f.file);

  /** A run from before there were titles has only its problem: the first sentence stands for it. */
  function titleOf(f) {
    if (f.title) return f.title;
    const first = (/^.*?[.!?](?=\s+\p{Lu}|\s*$)/su.exec(f.problem) || [f.problem])[0];
    return first.length > 140 ? `${first.slice(0, 139)}…` : first;
  }

  function part(title, text) {
    const box = make('div', 'pc-part');
    box.append(make('span', 'pc-part-title', title), make('p', 'pc-part-text', text));
    return box;
  }

  function questionPart(f, run, pick) {
    const box = make('div', 'pc-ask');
    box.appendChild(make('p', 'pc-question', f.question));
    if (canApply(run) && !f.outside && pick.way === 'clarify-first' && pick.picked.has(f.id)) {
      const row = make('div', 'pc-start-row');
      const input = make('input', 'settings-input');
      input.type = 'text';
      input.value = pick.answers[f.id] || '';
      input.placeholder = 'Your answer';
      input.setAttribute('aria-label', `Answer: ${f.question}`);
      input.dataset.answer = f.id;
      input.addEventListener('input', () => { pick.answers[f.id] = input.value; tellOpen(run, pick); });
      const use = button('Use the recommendation', () => { pick.answers[f.id] = f.recommendation; render(); });
      use.dataset.use = f.id;
      row.append(input, use);
      box.appendChild(row);
    }
    box.appendChild(make('p', 'pc-hint', `Recommended: ${f.recommendation}`));
    return box;
  }

  /** One line per finding: what is wrong, where, what it saves. The rest opens below it. */
  function findingCard(f, run, pick) {
    const card = make('div', 'pc-finding');
    const result = (run.results || []).find((r) => r.id === f.id);
    if (canApply(run) && !f.outside) {
      const box = make('input');
      box.type = 'checkbox';
      box.checked = pick.picked.has(f.id);
      box.setAttribute('aria-label', titleOf(f));
      box.addEventListener('change', () => { if (box.checked) pick.picked.add(f.id); else pick.picked.delete(f.id); render(); });
      box.dataset.id = f.id;
      card.appendChild(box);
    }
    const main = make('div', 'pc-finding-main');
    const open = pick.open.has(f.id);
    const head = make('button', 'pc-finding-title');
    head.type = 'button';
    head.dataset.open = f.id;
    head.setAttribute('aria-expanded', String(open));
    head.appendChild(make('span', 'pc-finding-text', titleOf(f)));
    if (f.tokens) head.appendChild(make('span', 'pc-saves', `≈ ${num(f.tokens)} tokens less`));
    head.addEventListener('click', () => { if (open) pick.open.delete(f.id); else pick.open.add(f.id); render(); });
    const where = make('div', 'pc-finding-where');
    if (result) where.appendChild(make('span', `pc-level ${result.done ? 'pc-level-done' : 'pc-level-depends'}`, result.done ? 'Done' : 'Skipped'));
    if (GAINS[f.gain]) where.appendChild(make('span', `pc-level pc-gain-${f.gain}`, `${GAINS[f.gain]} · ${HELPS[f.helps] || ''}`));
    where.append(make('span', 'pc-tag', CHECKS[f.check] || f.check), place(f));
    if (!open && canApply(run) && isOpenQuestion(f, pick)) where.appendChild(make('span', 'pc-level pc-level-depends', 'Question'));
    main.append(head, where);
    if (result && result.note) main.appendChild(make('p', 'pc-part-text', result.note));
    if (open) {
      const more = make('div', 'pc-finding-more');
      more.append(part('Why it matters', f.problem), part('Change', f.proposal));
      if (f.files && f.files.length) more.appendChild(part('Also changes', f.files.join(', ')));
      if (f.byHand) more.appendChild(part('By hand, outside the project', f.byHand));
      if (f.outside) more.appendChild(make('p', 'pc-hint', 'This file lies outside the project and affects others too. It is only shown here.'));
      if (f.question) more.appendChild(questionPart(f, run, pick));
      main.appendChild(more);
    }
    card.appendChild(main);
    return card;
  }

  /** The findings in the groups the user decides by, and after applying by what became of them. */
  function findingGroups(run, pick) {
    const inside = run.findings.filter((f) => !f.outside);
    const taken = new Set(run.accepted || []);
    const groups = canApply(run)
      ? [['Quick and worth it', '', inside.filter((f) => groupOf(f) === 'now')], ['Worth it, but larger', 'Not ticked: each one is a decision of its own.', inside.filter((f) => groupOf(f) === 'larger')],
        ['Can wait', 'Little gain, so not ticked.', inside.filter((f) => groupOf(f) === 'later'), true]]
      : [[run.state === 'done' ? 'What was done' : 'Accepted', '', inside.filter((f) => taken.has(f.id))], ['Not accepted', '', inside.filter((f) => !taken.has(f.id))]];
    groups.push(['Outside the project', 'Only shown. A change there affects your other projects too.', run.findings.filter((f) => f.outside)]);
    return groups.filter(([, , list]) => list.length).map(([title, hint, list, folded]) => {
      const box = make(folded ? 'details' : 'section', 'pc-card');
      const head = make(folded ? 'summary' : 'div', 'pc-card-head');
      if (folded) {
        head.dataset.action = 'later';
        box.open = pick.later;
        box.addEventListener('toggle', () => { pick.later = box.open; });
      }
      const ticked = canApply(run) && list.some((f) => !f.outside) ? `${list.filter((f) => pick.picked.has(f.id)).length} of ${list.length} ticked` : '';
      head.append(make('h2', 'pc-card-title', title), make('span', 'pc-hint', [hint, ticked].filter(Boolean).join(' ')));
      box.append(head, ...list.map((f) => findingCard(f, run, pick)));
      return box;
    });
  }

  const underWay = (run) => ['running', 'applying', 'waiting'].includes(run.state);
  const mayStart = (run) => !run || run.state === 'waiting' || !underWay(run);
  const canApply = (run) => run.findings.length > 0 && (run.state === 'reported' || (run.state === 'stopped' && !run.results.length));
  const isOpenQuestion = (f, pick) => pick.way === 'clarify-first' && !!f.question && pick.picked.has(f.id) && !(pick.answers[f.id] || '').trim();
  const openQuestions = (run, pick) => run.findings.filter((f) => isOpenQuestion(f, pick)).length;

  /** The button follows the typing without a redraw, which would take the focus from the field. */
  function tellOpen(run, pick) {
    const btn = host.querySelector('[data-action="apply"]');
    const open = openQuestions(run, pick);
    if (!btn) return;
    btn.disabled = busy || !run.up || !pick.picked.size || open > 0;
    btn.textContent = `Apply ${count(pick.picked.size, 'finding', 'findings')}`;
    host.querySelector('.pc-open').textContent = !run.up ? 'The session is not running. Show it to start it again, then apply.'
      : open ? `${count(open, 'question is', 'questions are')} still open.` : '';
  }

  /** What is ticked and the way to apply it. It stays in reach at the lower edge while the findings scroll. */
  function applyRow(run, pick) {
    const row = make('div', 'pc-foot');
    const way = make('select', 'settings-select');
    way.setAttribute('aria-label', 'How to work through the findings');
    way.dataset.action = 'way';
    addChoices(way, WAYS, pick.way);
    way.addEventListener('change', () => { pick.way = way.value; render(); });
    const apply = button('', () => during(() => window.api.projectCheck.apply(project.path, { ids: [...pick.picked], answers: { ...pick.answers }, mode: pick.way, leave: run.other.filter((o) => run.choice.issues === 'on' && !pick.other.get(o.id)).map((o) => o.id) })), { main: true });
    apply.dataset.action = 'apply';
    const open = make('span', 'pc-text pc-open');
    open.setAttribute('role', 'status');
    row.append(open, make('span', 'pc-spacer'), way, apply);
    return row;
  }

  const FORM_TEXT = { split: 'a severe one becomes an issue of its own, the others go together into one', each: 'each one becomes an issue of its own', collect: 'all go together into one issue' };

  function otherHint(run) {
    const how = `${FORM_TEXT[run.choice.form]}. The session checks each once more before it files it.`;
    if (run.choice.issues !== 'on') return `Nothing was repaired. Tick the ones to file: ${how}`;
    const left = run.other.some((o) => !o.due) ? ' Below the level you chose they are only listed; tick one to file it too.' : '';
    return `Nothing was repaired. They are filed as you chose: ${how}${left}`;
  }

  function otherPart(run, pick) {
    const box = make('section', 'pc-card pc-other');
    box.append(make('h2', 'pc-card-title', 'Possible defects found on the way'), make('p', 'pc-hint', otherHint(run)));
    for (const o of run.other) {
      const row = make('label', 'pc-row');
      const tick = make('input');
      tick.type = 'checkbox';
      tick.checked = !o.recorded && pick.other.get(o.id);
      tick.disabled = !!o.recorded;
      tick.addEventListener('change', () => { pick.other.set(o.id, tick.checked); render(); });
      tick.dataset.id = o.id;
      row.appendChild(tick);
      row.appendChild(make('span', `pc-level${{ severe: ' pc-level-limit', medium: ' pc-level-depends' }[o.severity] || ''}`, SEVERITIES[o.severity] || o.severity));
      if (o.recorded) row.appendChild(make('span', 'pc-tag', 'handed over'));
      if (o.file) row.appendChild(place(o));
      row.appendChild(make('span', 'pc-text', o.problem));
      box.appendChild(row);
    }
    const ids = run.other.filter((o) => !o.recorded && pick.other.get(o.id)).map((o) => o.id);
    if (run.other.some((o) => !o.recorded)) {
      const row = make('div', 'pc-start-row');
      row.append(make('span', 'pc-spacer'), button(`File ${count(ids.length, 'defect', 'defects')}`, () => during(() => window.api.projectCheck.record(project.path, ids)), { main: true, disabled: !ids.length || !run.up }));
      box.appendChild(row);
    }
    return box;
  }

  // --- what applying changed ---

  const KINDS = { new: 'New', deleted: 'Deleted', changed: 'Changed' };

  /** Put files back, or forward again. A file somebody changed since is asked about first, on the card. */
  function take(pick, choice) {
    pick.ask = null;
    return during(async () => {
      const res = await window.api.projectCheck.take(project.path, choice);
      if (!res || !res.conflicts) return res;
      pick.ask = { ...choice, token: res.token, names: res.conflicts };
      return { ok: true };
    });
  }

  function takeButton(text, key, choice, pick) {
    const btn = button(text, () => take(pick, choice));
    btn.dataset.take = key;
    return btn;
  }

  async function toggleDiff(f, pick) {
    if (pick.diffs.delete(f.id)) { render(); return; }
    pick.diffs.set(f.id, null);
    render();
    let res = null;
    try { res = await window.api.projectCheck.diff(project.path, f.id); } catch { /* said in its place */ }
    if (pick.diffs.has(f.id)) pick.diffs.set(f.id, res || { ok: false, reason: 'The change could not be shown.' });
    render();
  }

  function diffPart(res) {
    const box = make('div', 'pc-diff');
    box.tabIndex = 0; // it scrolls
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'The change');
    if (res && res.ok && res.text) box.innerHTML = renderDiff(res.text); // escapes every line
    else box.appendChild(make('p', 'pc-hint', res ? res.note || res.reason : 'Loading…'));
    return box;
  }

  function changeRow(f, pick) {
    const row = make('div', 'pc-change');
    const line = make('div', 'pc-change-line');
    const open = pick.diffs.has(f.id);
    const name = make('button', 'pc-finding-title pc-change-name');
    name.type = 'button';
    name.dataset.diff = f.name;
    name.setAttribute('aria-expanded', String(open));
    name.appendChild(make('span', 'pc-finding-text', f.name));
    name.addEventListener('click', () => toggleDiff(f, pick));
    line.append(make('span', 'pc-tag', KINDS[f.kind]), name);
    if (f.state === 'back') line.appendChild(make('span', 'pc-level pc-level-done', 'Taken back'));
    if (f.state === 'unsure') line.appendChild(make('span', 'pc-level pc-level-depends', 'By the check or since'));
    if (f.state === 'edited') line.appendChild(make('span', 'pc-level pc-level-depends', 'Changed again since'));
    const back = f.state !== 'back';
    const btn = takeButton(back ? 'Take back' : 'Put the change back', f.name, { ids: [f.id], back }, pick);
    btn.setAttribute('aria-label', `${btn.textContent}: ${f.name}`);
    line.appendChild(btn);
    row.appendChild(line);
    if (open) row.appendChild(diffPart(pick.diffs.get(f.id)));
    return row;
  }

  /** Every file that is another one than before, with its change and the way back. */
  function changesPart(pick) {
    if (!changed || !(changed.files.length || changed.lost.length)) return [];
    const { files, lost } = changed;
    const box = make('section', 'pc-card pc-changes');
    const head = make('div', 'pc-card-head');
    head.appendChild(make('h2', 'pc-card-title', 'What changed'));
    if (files.length) {
      const back = files.some((f) => f.state !== 'back');
      head.appendChild(takeButton(back ? 'Take back all' : 'Put all changes back', 'all', { ids: null, back }, pick));
    }
    box.appendChild(head);
    if (pick.ask) {
      const { names, ...choice } = pick.ask;
      const ask = make('div', 'pc-ask');
      ask.setAttribute('role', 'alert');
      ask.append(make('p', 'pc-question', `${names.join(', ')} may hold changes made after the check. Going on loses them.`));
      const row = make('div', 'pc-start-row');
      const leave = button('Leave everything as it is', () => { pick.ask = null; render(); });
      leave.dataset.take = 'leave';
      row.append(takeButton('Go on and overwrite', 'over', choice, pick), leave);
      ask.appendChild(row);
      box.appendChild(ask);
    }
    box.append(...files.map((f) => changeRow(f, pick)));
    if (lost.length) box.appendChild(make('p', 'pc-hint pc-lost', `Changed, or possibly so. There is no copy from before, so take these back by hand: ${lost.join(', ')}.`));
    return [box];
  }

  function sayState(run) {
    const { findings, state } = run;
    if (state === 'running') return 'The session is reading the project. You can leave this page; you are told when it is done.';
    if (state === 'applying') return `The session is working on ${count(run.accepted.length, 'finding', 'findings')}. It asks there before it deletes a file or runs a command.`;
    if (state === 'waiting') return 'The session waits for your answer. Give it there.';
    if (state === 'done') return `${count(run.results.filter((r) => r.done).length, 'finding', 'findings')} applied, ${run.results.filter((r) => !r.done).length} skipped. Nothing was committed.`;
    if (state === 'reported') return findings.length ? `${count(findings.length, 'finding', 'findings')}, sorted by what they bring.` : 'Nothing to do. The setup fits.';
    if (findings.length) return run.accepted ? 'The session ended before it said what became of the findings.' : 'These are the findings of the last check.';
    return 'The session ended without a report.';
  }

  function totalPart(figure, label, cls = '') {
    const box = make('p', 'pc-total');
    box.append(make('span', `pc-total-figure${cls}`, figure), ` ${label}`);
    return box;
  }

  /** What the ticked findings would take off the text of every session, by the session's own estimates. */
  function savingCard(run, pick) {
    const paying = run.before.filter((b) => b.always > 0);
    // Whose text a finding is about: main says it (`loadedBy`). A run from before that leaves it open unless only one CLI loads anything.
    const isOf = (f, cli) => (f.loadedBy ? f.loadedBy.includes(cli.key) : paying.length === 1);
    const weight = (cli) => run.findings.filter((f) => isOf(f, cli)).length;
    const cli = [...paying].sort((a, b) => weight(b) - weight(a) || b.always - a.always)[0];
    if (!cli || !run.findings.some((f) => f.tokens && isOf(f, cli))) return [];
    const saved = Math.min(cli.always, run.findings.reduce((sum, f) => sum + (pick.picked.has(f.id) && isOf(f, cli) ? f.tokens || 0 : 0), 0));
    const box = make('section', 'pc-card');
    const words = make('div', 'pc-keys');
    for (const [cls, name, n] of [['pc-part-project', 'stays', cli.always - saved], ['pc-part-saved', 'goes with the ticked findings', saved]]) {
      const key = make('span', 'pc-key');
      key.append(make('span', `pc-dot ${cls}`), `${name} `, make('strong', null, `≈ ${num(n)}`));
      words.appendChild(key);
    }
    box.append(totalPart(`≈ ${num(cli.always)}`, `tokens in every session of ${cli.label}`), checkBar([[cli.always - saved, 'pc-part-project'], [saved, 'pc-part-saved']]), words);
    return [box];
  }

  /** Before and after, measured by the app. A CLI whose text did not change is not listed. */
  function sizeChange(run) {
    return run.after.flatMap((a) => {
      const was = run.before.find((b) => b.key === a.key);
      if (!was || was.always === a.always) return [];
      const share = Math.abs(((a.always - was.always) / was.always) * 100);
      const less = a.always < was.always;
      const box = make('section', 'pc-card');
      box.appendChild(totalPart(`${was.always ? `${share < 1 ? 'Under 1' : Math.round(share)} %` : `≈ ${num(a.always)} tokens`} ${less ? 'less' : 'more'}`, `text in every session of ${a.label}`, less ? ' pc-total-less' : ' pc-total-more'));
      const top = Math.max(a.always, was.always);
      for (const [name, n, cls] of [['Before', was.always, 'pc-part-was'], ['After', a.always, less ? 'pc-part-saved' : 'pc-part-more']]) {
        const row = make('div', 'pc-compare');
        row.append(make('span', 'pc-text', name), checkBar([[n, cls]], top), make('strong', null, `≈ ${num(n)}`));
        box.appendChild(row);
      }
      return [box];
    });
  }

  /** Where the check stands, in the page's head. */
  function drawSteps(run) {
    let at = 1;
    if (run && run.state === 'done') at = STEPS.length;
    else if (run && (run.state === 'applying' || run.state === 'waiting' || run.accepted)) at = 3;
    else if (run && (run.state === 'reported' || run.findings.length)) at = 2;
    const over = run && run.state === 'reported' && !run.findings.length; // nothing to do: no step is waiting
    host.steps.replaceChildren(...STEPS.map((name, i) => {
      const step = make('li', `pc-step${i < at ? ' pc-step-done' : ''}`);
      if (i === at && !over) step.setAttribute('aria-current', 'step');
      const mark = make('span', 'pc-step-mark', i < at ? '✓' : String(i + 1));
      mark.setAttribute('aria-hidden', 'true');
      step.append(mark, make('span', 'pc-step-name', name));
      return step;
    }));
  }

  /** Above the measurement while there is something to read or decide, below its totals otherwise. The page does the moving. */
  function tellPlace(run) {
    const leads = String(!!run && (underWay(run) || run.findings.length > 0 || run.other.length > 0));
    if (host.dataset.leads === leads) return;
    host.dataset.leads = leads;
    host.dispatchEvent(new CustomEvent('check-run-moves', { bubbles: true }));
  }

  function render() {
    if (!host || !shown) return;
    // The control in use is found again by what it is, so that neither a tick nor a notice takes the keyboard from it.
    const at = document.activeElement;
    const caret = at && at.dataset.answer ? [at.selectionStart, at.selectionEnd] : null;
    const inUse = host.contains(at) ? ['id', 'open', 'answer', 'use', 'diff', 'take', 'action'].find((k) => at.dataset[k]) : null;
    // The name may be a path, so it is compared and not written into a selector.
    const [key, name] = inUse ? [inUse, at.dataset[inUse]] : (at === document.body && held) || [];
    const { run } = shown;
    const body = [];
    if (run) {
      const pick = draftFor(run);
      const head = make('div', 'pc-run-head');
      const state = make('span', 'pc-run-state', sayState(run));
      state.setAttribute('role', 'status');
      const show = button('Show the session', () => showSessionOf(run));
      show.dataset.action = 'show';
      head.append(state, show);
      body.push(head, ...sizeChange(run), ...(canApply(run) ? savingCard(run, pick) : []));
      // First what became of the findings, then the files, then the rest.
      const groups = findingGroups(run, pick);
      if (!canApply(run)) body.push(...groups.splice(0, 1));
      body.push(...changesPart(pick), ...groups);
      if (canApply(run) && run.findings.some((f) => !f.outside)) body.push(applyRow(run, pick));
      if (run.other.length && !underWay(run) && (!canApply(run) || !pick.picked.size)) body.push(otherPart(run, pick));
    }
    if (error) {
      const said = make('p', 'pc-error', error);
      said.setAttribute('role', 'alert');
      // Beside the button that was refused: below the list nobody would see it.
      const foot = body.find((el) => el.classList.contains('pc-foot'));
      if (foot) foot.prepend(said); else body.push(said);
    }
    const keep = host.querySelector('.pc-start');
    host.replaceChildren(...body);
    if (mayStart(run)) {
      if (keep) { keep.querySelectorAll('button').forEach((b) => { b.disabled = busy; }); host.appendChild(keep); }
    }
    if (run && host.querySelector('[data-action="apply"]')) tellOpen(run, draftFor(run));
    drawSteps(run);
    tellPlace(run);
    const again = keep && keep.contains(at) && host.contains(keep) ? at : key && [...host.querySelectorAll(`[data-${key}]`)].find((el) => el.dataset[key] === name)
      || (key === 'take' && host.querySelector('[data-take="all"]')); // the question is answered, its buttons are gone
    held = key && again && again.disabled ? [key, name] : null;
    if (again && document.activeElement !== again) {
      again.focus({ preventScroll: true });
      if (caret) again.setSelectionRange(...caret);
    }
  }

  /** Read the run again and draw it. The start form is built anew only when the run is another one, so typed values stay. */
  async function refresh() {
    const ticket = ++asked;
    let res = null;
    try { res = await window.api.projectCheck.state(project.path); } catch { /* said below */ }
    if (ticket !== asked) return;
    let files = null;
    if (res && res.ok && res.run && res.run.accepted && !underWay(res.run)) {
      try { files = (await window.api.projectCheck.changes(project.path)).changes || null; } catch { /* then there is no list */ }
      if (ticket !== asked) return;
    }
    const before = shown;
    shown = res && res.ok ? res : { target: null, run: null };
    changed = files;
    if (!res || !res.ok) error = (res && res.reason) || 'The last check could not be read.';
    // Built anew when a backend came or went as well: the form says which one it runs on, or how to get one.
    const runsOn = (answer) => JSON.stringify([(answer.target || {}).id, answer.off]);
    const other = !!before && runsOn(before) !== runsOn(shown);
    if (mayStart(shown.run) && (!before || other || !host.querySelector('.pc-start'))) {
      const form = await startForm({ again: !!shown.run });
      if (ticket !== asked) return;
      host.querySelector('.pc-start')?.remove();
      host.appendChild(form); // beside what is there: `render` has to find the control in use
    }
    render();
  }

  /** The element for the page, filled as soon as main has answered. */
  function openCheckRun(next) {
    host = make('section', 'pc-run');
    host.steps = make('ol', 'pc-steps');
    host.steps.setAttribute('aria-label', 'Progress of the check');
    host.setAttribute('aria-label', 'Check by a session');
    project = next;
    shown = null;
    changed = null;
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

  // What was switched on in the settings or the welcome tour shows here without opening the page again (`reapplyGlobalSettings`, app.js).
  window.refreshCheckRun = () => { if (host && host.isConnected && shown && !busy) refresh(); };

  window.openCheckRun = openCheckRun;
  window.checkBar = checkBar;
})();
