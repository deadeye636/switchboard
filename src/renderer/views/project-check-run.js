// --- Project check, the judging half: start the session, pick from its findings, have them applied (#964, spec 57) ---
//
// The middle part of the project check's page (views/project-check-view.js, which hosts the element `openCheckRun` answers, its `steps`,
// its `again` with the form for the next run, and draws its `figures` into the token cards).
// Main keeps the run (`src/app/check-run.js`); this shows it and starts the session through the same `launchNewSession` every new
// session goes through. What was ticked and typed is kept here until the run changes, so a redraw loses nothing.
//
// Everything a session reported goes in with textContent. No CLI is named: the target, its options and the fields the user may set
// come from main.
//
// Reaches at call time: launchNewSession, openSession, sessionMap (app.js), getBackend (backends/backend-registry.js),
// storedDefaultsFor, textControlHtml (dialogs/dialogs.js), modelChoices (lib/model-choices.js), showControlToast
// (dialogs/control-dialogs.js), findProjectGroup (lib/project-name.js), renderDiff (diff-render.js), formatElapsedMs (session/shell-line-status.js), buildApprovalCard (session/approval-card.js), openProjectCheck, measureProjectCheck (views/project-check-view.js), window.api.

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

  // Each step before, while and after it is the one the check stands at.
  const STEPS = [['Measure', 'Measuring', 'Measured'], ['Check', 'Check', 'Checked'], ['Pick', 'Your pick', 'Picked'], ['Apply', 'Applying', 'Applied']];

  let host = null;       // the element on the page; `host.steps` goes into the page's head
  let project = null;    // { path, label }
  let shown = null;      // the last answer of `projectCheck.state`
  let changed = null;    // what applying changed (`projectCheck.changes`), null while there is nothing to show
  let pending = true;    // whether that is still to come
  const drafts = new Map(); // project path -> what the user picked for the run `draft.of` names
  let busy = false;      // a start or a send is on its way
  let error = '';
  let errorAt = '';      // 'form' when starting was refused
  let asked = 0;
  let form = null;       // the start form: in the run's place before the first one, below everything after that
  let activity = null;   // `projectCheck.activity`, while the session works
  let askCard = null;    // { id, el } of the permission it asks for, kept over a redraw with what is unfolded in it
  let timer = null;
  let asking = false;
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
  async function during(work, at = '') {
    busy = true;
    error = '';
    errorAt = at;
    render();
    const of = project;
    let res = null;
    try { res = await work(); } catch { /* said below */ }
    busy = false;
    if (project !== of) { render(); return; }
    if (!res || !res.ok) error = (res && res.reason) || 'That did not work.';
    await refresh();
  }

  // Main sorts and groups (`group`). A run from before has only the size of the change.
  const groupOf = (f) => f.group || (f.effort === 'large' ? 'larger' : 'now');

  function draftFor(run) {
    // A run is drawn before it has findings; the pick starts with them, and anew when what is open is not the same any more.
    // A round that was applied begins with nothing ticked; while it goes on the pick stays, in case it is refused.
    const of = `${project.path}|${run.at}|${(run.round || 0) - (underWay(run) ? 1 : 0)}|${run.findings.map((f) => f.id + (f.tried ? f.tried.how : '')).join()}`;
    let draft = drafts.get(project.path);
    if (!draft || draft.of !== of) {
      // Once the user has decided about the findings, none is ticked by itself again.
      const first = !run.accepted && !run.closed;
      const same = draft && draft.at === run.at ? { way: draft.way, answers: draft.answers, other: draft.other } : {};
      draft = { of, at: run.at, way: WAYS[0][0], answers: {}, other: null, ...same,
        picked: new Set(run.findings.filter((f) => first && !f.outside && groupOf(f) === 'now').map((f) => f.id)), open: null, deciding: null, later: false, diffs: new Map(), ask: null, discard: false, keep: null, closed: false, reply: '' };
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
    if (!choice.areas.length) { error = 'Tick at least one thing to look at.'; errorAt = 'form'; render(); return; }
    await during(async () => {
      const at = project;
      const ready = await window.api.projectCheck.prepare(at.path, choice);
      if (!ready.ok) return ready;
      const opened = await launchNewSession({ projectPath: at.path }, { ...options, ...ready.options, backendId: target.id }, ready.prompt);
      if (opened === null) return { ok: false, reason: 'The session could not be started. Its tab says why.' };
      // The new session took the screen; the check is what the user is looking at.
      if (project === at) window.openProjectCheck(at.path, at.label);
      return { ok: true };
    }, 'form');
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
    const last = (shown.run && shown.run.choice) || shown.choice || { areas: Object.keys(CHECKS), issues: 'on', from: 'medium', form: 'split' };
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
    const go = button(again ? 'Check again' : 'Start check', () => start(box), { main: !again });
    go.dataset.action = 'start';
    row.append(make('span', 'pc-spacer'), go);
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

  // What became of a finding that is open again: the session ended without a word, it skipped it, or the user took its file back.
  const TRIED = { unsure: 'Not confirmed', skipped: 'Skipped before', back: 'Taken back' };
  const isUnsure = (run) => (f) => !!f.tried && f.tried.how === 'unsure' && !(run.results || []).some((r) => r.id === f.id);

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
    else if (f.tried && !underWay(run)) where.appendChild(make('span', 'pc-level pc-level-depends', TRIED[f.tried.how]));
    if (GAINS[f.gain]) where.appendChild(make('span', `pc-level pc-gain-${f.gain}`, `${GAINS[f.gain]} · ${HELPS[f.helps] || ''}`));
    where.append(make('span', 'pc-tag', CHECKS[f.check] || f.check), place(f));
    if (!open && canApply(run) && isOpenQuestion(f, pick)) where.appendChild(make('span', 'pc-level pc-level-depends', 'Question'));
    main.append(head, where);
    const note = result ? result.note : f.tried && f.tried.note;
    if (note) main.appendChild(make('p', 'pc-part-text', note));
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
    const unsure = inside.filter(isUnsure(run));
    const open = (group) => inside.filter((f) => groupOf(f) === group && !unsure.includes(f));
    const groups = canApply(run)
      ? [['Picked, but not confirmed', 'It is not known whether these are done.', unsure],
        ['Quick and worth it', '', open('now')], ['Worth it, but larger', 'Not ticked: each one is a decision of its own.', open('larger')],
        ['Can wait', 'Little gain, so not ticked.', open('later'), true]]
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
  const mayStart = (run) => !run || (!run.filing && (run.state === 'waiting' || !underWay(run)));
  // Nothing the page could apply: every finding lies outside the project.
  const onlyShown = (run) => run.findings.length > 0 && run.findings.every((f) => f.outside);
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
      row.append(make('span', 'pc-spacer'), button(`File ${count(ids.length, 'defect', 'defects')}`, () => during(() => window.api.projectCheck.record(project.path, ids)), { main: true, disabled: !ids.length || !run.up || run.filing }));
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
  function changesPart(run, pick) {
    if (!run.accepted || works(run) || pending) return [];
    const { files, lost } = changed || { files: [], lost: [] };
    const box = make('section', 'pc-card pc-changes');
    const head = make('div', 'pc-card-head');
    head.appendChild(make('h2', 'pc-card-title', 'What changed'));
    const does = make('div', 'pc-card-does');
    if (files.length) {
      const back = files.some((f) => f.state !== 'back');
      does.appendChild(takeButton(back ? 'Take back all' : 'Put all changes back', 'all', { ids: null, back }, pick));
    }
    const go = button(keepText(), () => { pick.keep = pick.keep || new Set(); pick.discard = false; render(); }, { main: !canApply(run) });
    go.dataset.action = 'keep';
    does.appendChild(go);
    head.appendChild(does);
    box.appendChild(head);
    if (pick.keep) box.appendChild(keepPart(run, pick));
    if (!files.length && !lost.length) box.appendChild(make('p', 'pc-hint', 'The app knows of no changed file.'));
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

  const keepText = () => (changed && changed.files.length ? 'Keep the changes' : 'Go on with the findings');
  // Main says which changed files are whose (`touched`), so the page and the keeping cannot tell it differently.
  const touchedBy = (f) => (changed && changed.touched.find((t) => t.id === f.id)) || { changed: [], back: [], lost: [] };
  function touchedText(f) {
    if (!changed) return 'No changed file is known';
    const { changed: now, back, lost } = touchedBy(f);
    const said = [now.length ? `Changed: ${now.join(', ')}` : '', back.length ? `Taken back: ${back.join(', ')}` : '', lost.length ? `Changed, or possibly so: ${lost.join(', ')}` : ''].filter(Boolean);
    return said.join(' · ') || 'None of its files changed';
  }

  /** Before the changes are kept: what leaves the list, and what the user has to say because the session did not. */
  function keepPart(run, pick) {
    const inside = run.findings.filter((f) => !f.outside);
    const unsure = inside.filter(isUnsure(run));
    const isDone = (f) => run.results.some((r) => r.id === f.id && r.done) || (unsure.includes(f) && pick.keep.has(f.id));
    const reopened = inside.some((f) => isDone(f) && touchedBy(f).back.length);
    const done = inside.filter((f) => isDone(f) && !touchedBy(f).back.length).length;
    const left = inside.length - done;
    const box = make('div', 'pc-ask');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', keepText());
    if (unsure.length) {
      box.append(make('p', 'pc-question', 'Which of these are done? The session did not say.'));
      for (const f of unsure) {
        const row = make('label', 'pc-row');
        const tick = make('input');
        tick.type = 'checkbox';
        tick.checked = pick.keep.has(f.id);
        tick.dataset.id = `keep-${f.id}`;
        tick.addEventListener('change', () => { if (tick.checked) pick.keep.add(f.id); else pick.keep.delete(f.id); render(); });
        row.append(tick, make('span', 'pc-text', titleOf(f)), make('span', 'pc-hint', touchedText(f)));
        box.appendChild(row);
      }
    }
    box.appendChild(make('p', 'pc-hint', [`${count(done, 'finding is', 'findings are')} done and leave${done === 1 ? 's' : ''} the list${left ? `, ${left} stay${left === 1 ? 's' : ''} open to be ticked again` : ', none stays open'}.`,
      reopened ? 'A finding whose file you took back stays open.' : '', changed && changed.files.length ? 'After this the files cannot be taken back here any more.' : ''].filter(Boolean).join(' ')));
    const row = make('div', 'pc-start-row');
    const go = button(keepText(), () => during(async () => {
      const res = await window.api.projectCheck.keep(project.path, { done: [...pick.keep] });
      if (res && res.ok) {
        pick.keep = null;
        window.measureProjectCheck(); // the next round starts from what is there now
      }
      return res;
    }), { main: true });
    go.dataset.action = 'keep-go';
    const not = button('Not yet', () => { pick.keep = null; render(); });
    not.dataset.action = 'keep-not';
    row.append(go, not);
    box.appendChild(row);
    return box;
  }

  /** What earlier rounds of this check finished, in one line. */
  function closedPart(run, pick) {
    if (!run.closed || !run.closed.length) return [];
    const box = make('details', 'pc-card');
    const head = make('summary', 'pc-card-head');
    head.dataset.action = 'closed';
    head.append(make('h2', 'pc-card-title', `${run.closed.length} done`));
    box.open = pick.closed;
    box.addEventListener('toggle', () => { pick.closed = box.open; });
    box.append(head, ...run.closed.map((c) => make('p', 'pc-part-text', c.title)));
    return [box];
  }

  /** What is lost with the result, before it is. */
  function discardPart(run, pick) {
    const lost = [run.findings.length ? 'the findings' : '', run.other.some((o) => !o.recorded) ? 'the defects that were not filed' : '', changed && changed.files.length ? 'the way to take the changes back' : ''].filter(Boolean);
    const box = make('div', 'pc-ask');
    box.setAttribute('role', 'alert');
    box.append(make('p', 'pc-question', 'Discard the result of this check?'),
      make('p', 'pc-hint', `${lost.length ? `Gone then: ${lost.join(', ')}. ` : ''}The project's files stay as they are now.`));
    const row = make('div', 'pc-start-row');
    const go = button('Discard', () => during(() => window.api.projectCheck.discard(project.path)));
    go.dataset.action = 'discard-go';
    const keep = button('Keep it', () => { pick.discard = false; render(); });
    keep.dataset.action = 'discard-keep';
    row.append(go, keep);
    box.appendChild(row);
    return box;
  }

  /** The session ended before it said what it was to say. The user must not take what is there for a result. */
  const unfinished = (run) => run.state === 'stopped' && (!run.findings.length || !!run.accepted);

  function sayState(run) {
    const { findings, state } = run;
    if (works(run) && waits(run)) return answersHere(run) ? 'The session waits for your answer.' : 'The session waits for you. It goes on when you have answered there.';
    if (run.filing) return 'The session is filing the defects you chose. You are asked here before it runs a command.';
    if (state === 'running') return 'The session is reading the project. You can leave this page; you are told when it is done.';
    if (state === 'applying') return `The session is working on ${count(run.accepted.length, 'finding', 'findings')}. You are asked here before it deletes a file or runs a command.`;
    if (state === 'done') return `${count(run.results.filter((r) => r.done).length, 'finding', 'findings')} applied, ${run.results.filter((r) => !r.done).length} skipped. Nothing was committed.`;
    if (unfinished(run)) {
      if (!findings.length) return 'The check did not finish. The session stopped before it reported, so there is no result, and nothing was changed. You can start it again below.';
      const some = run.accepted.length === 1 ? 'the finding you picked: it may be done, only half or not at all.' : `the ${run.accepted.length} findings you picked: some may be done, others only half or not at all.`;
      return `This run did not finish. The session stopped before it said what became of ${some} Look at what changed before you go on.`;
    }
    if (run.closed && state === 'reported') {
      const left = findings.filter((f) => !f.outside).length;
      return left ? `${run.closed.length} done, ${left} still open. Tick what you want and apply it. Until then nothing is changed.` : `${count(run.closed.length, 'finding is', 'findings are')} done. Nothing is left open.`;
    }
    if (onlyShown(run) && !run.accepted) return `${count(findings.length, 'finding', 'findings')}, all outside the project, so they are only shown here.`;
    if (state === 'reported') return findings.length ? `${count(findings.length, 'finding', 'findings')}, sorted by what they bring. Tick what you want and apply it. Until then nothing is changed.` : 'Nothing to do. The setup fits.';
    return 'These are the findings of the last check.';
  }

  /**
   * What the run says about the text of each CLI's sessions, for the cards above it: what the ticked findings would take off, by the
   * session's own estimates, or the figures before and after applying, measured by the app. `compact`: there is something to read below.
   */
  function figuresOf(run, pick) {
    const of = {};
    if (!run) return { compact: false, of };
    const paying = run.before.filter((b) => b.always > 0);
    // Whose text a finding is about: main says it (`loadedBy`). A run from before that leaves it open unless only one CLI loads anything.
    const isOf = (f, cli) => (f.loadedBy ? f.loadedBy.includes(cli.key) : paying.length === 1);
    if (canApply(run)) {
      for (const cli of paying) {
        const saved = run.findings.reduce((sum, f) => sum + (pick.picked.has(f.id) && isOf(f, cli) ? f.tokens || 0 : 0), 0);
        if (saved) of[cli.key] = { saved: Math.min(cli.always, saved) };
      }
    }
    for (const a of run.after) {
      const was = run.before.find((b) => b.key === a.key);
      if (was && was.always !== a.always) of[a.key] = { was: was.always, is: a.always };
    }
    return { compact: run.findings.length > 0 || works(run), of };
  }

  /** The page draws the cards, so it hears when what they say changed. */
  function tellFigures(run) {
    const figures = figuresOf(run, run && draftFor(run));
    if (JSON.stringify(figures) === JSON.stringify(host.figures)) return;
    host.figures = figures;
    host.dispatchEvent(new CustomEvent('check-run-figures', { bubbles: true }));
  }

  // --- what the session does right now ---

  const works = (run) => !!run && (underWay(run) || run.filing);
  const waits = (run) => run.state === 'waiting' || !!(activity && activity.waits);

  const answersHere = (run) => !!askCard || (run.state === 'waiting' && !!(activity && activity.said));

  /** Asked before each point, the session's turn ends with a question in its own words: they stand here, with a field for the answer. */
  function replyPart(pick) {
    const box = make('section', 'pc-card pc-reply');
    const row = make('div', 'pc-start-row');
    const input = make('input', 'settings-input');
    input.type = 'text';
    if (pick.replyTo !== activity.turn) { pick.replyTo = activity.turn; pick.reply = ''; } // meant for the question before
    input.value = pick.reply;
    input.placeholder = 'Your answer';
    input.setAttribute('aria-label', 'Your answer to the session');
    input.dataset.answer = 'reply';
    input.addEventListener('input', () => { pick.reply = input.value; });
    const send = () => during(async () => {
      const res = await window.api.projectCheck.answer(project.path, { text: pick.reply, to: activity && activity.turn });
      if (res && res.ok) pick.reply = '';
      return res;
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && !busy) send(); });
    const go = button('Send', send, { main: true });
    go.dataset.action = 'reply';
    row.append(input, go);
    box.append(make('p', 'pc-part-text pc-said', activity.said), row);
    return box;
  }

  function workText(run) {
    if (!activity) return '';
    if (waits(run)) return activity.question || '';
    return [activity.since ? formatElapsedMs(Date.now() - activity.since) : '', activity.text].filter(Boolean).join(' · ');
  }

  /** Asked once a second while it works and the page is in view. Only a change of who waits for whom draws the page again. */
  function followWork(run) {
    if (works(run) && !timer) { timer = setInterval(askWork, 1000); askWork(); }
    if (!works(run)) { clearInterval(timer); timer = null; takeActivity(null); }
  }

  /** What main says about the session now. A new permission gets its card, one that was answered loses it. */
  function takeActivity(res) {
    const ask = res && res.activity && res.activity.ask;
    if (ask && !ask.kind && known() !== ask.id) return; // a late word about one that is gone; the next one tells
    activity = (res && res.activity) || null;
    if (!ask) { askCard = null; return; }
    if (askCard && askCard.id === ask.id) return;
    const at = project;
    const { card } = buildApprovalCard(ask, {
      block: { type: 'tool_use', id: ask.toolCallId, name: ask.tool, input: ask.input }, drawContext: undefined,
      send: async (value) => {
        const answered = await window.api.projectCheck.answer(at.path, { id: ask.id, value });
        if (answered && answered.ok) askWork();
        return { ok: !!(answered && answered.ok), error: answered && answered.reason };
      },
      failed: (text) => { error = text; errorAt = ''; render(); },
    });
    askCard = { id: ask.id, el: card };
  }
  const known = () => (askCard ? askCard.id : null);

  async function askWork() {
    if (asking || !host || !host.isConnected || host.offsetParent === null || document.hidden) return;
    asking = true;
    const at = host;
    let res = null;
    try { res = await window.api.projectCheck.activity(project.path, known()); } catch { /* the next one tells */ }
    asking = false;
    if (at !== host || !timer) return;
    const asks = () => JSON.stringify(activity && [activity.waits, known(), activity.question, activity.said, activity.turn]);
    const before = asks();
    takeActivity(res);
    if (before !== asks()) render();
    else { const line = host.querySelector('.pc-work'); if (line) line.textContent = workText(shown.run); }
  }

  /** Where the check stands, in the page's head. */
  function drawSteps(run) {
    let at = 1;
    if (run && (run.state === 'done' || (run.state === 'reported' && run.closed && !run.findings.some((f) => !f.outside)))) at = STEPS.length;
    else if (run && (run.state === 'applying' || run.state === 'waiting' || run.accepted)) at = 3;
    else if (run && (run.state === 'reported' || run.findings.length)) at = 2;
    const over = run && run.state === 'reported' && (!run.findings.length || onlyShown(run)); // nothing to do: no step is waiting
    host.steps.classList.toggle('pc-works', works(run) && !waits(run));
    const now = works(run) && waits(run) ? 'Your answer' : { running: 'Checking' }[run && run.state] || (run && unfinished(run) ? 'Not finished' : '');
    host.steps.replaceChildren(...STEPS.map((names, i) => {
      const current = i === at && !over;
      const name = current ? now || names[1] : names[i < at ? 2 : 0];
      const step = make('li', `pc-step${i < at ? ' pc-step-done' : ''}`);
      if (current) step.setAttribute('aria-current', 'step');
      const mark = make('span', 'pc-step-mark', i < at ? '✓' : String(i + 1));
      mark.setAttribute('aria-hidden', 'true');
      step.append(mark, make('span', 'pc-step-name', name));
      return step;
    }));
  }

  function render() {
    if (!host || !shown) return;
    // The control in use is found again by what it is, so that neither a tick nor a notice takes the keyboard from it.
    const at = document.activeElement;
    const caret = at && at.dataset.answer ? [at.selectionStart, at.selectionEnd] : null;
    const inUse = host.contains(at) || (form && form.contains(at)) ? ['id', 'open', 'answer', 'use', 'diff', 'take', 'action'].find((k) => at.dataset[k]) : null;
    // The name may be a path, so it is compared and not written into a selector.
    // The card of a permission keeps the keyboard only while it is the same card: the next one asks something else.
    const onCard = askCard && askCard.el.contains(at) ? at : null;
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
      if (works(run)) {
        if (waits(run)) head.classList.add('pc-ask');
        if (waits(run) && !answersHere(run)) {
          show.textContent = 'Go to the question';
          show.className = 'new-session-start-btn pc-main';
        }
        const sign = make('span', waits(run) ? 'pc-spin pc-spin-waits' : 'pc-spin');
        sign.setAttribute('aria-hidden', 'true');
        const said = make('div', 'pc-run-says');
        said.append(state, make('span', 'pc-work', workText(run)));
        const halt = button('Stop', () => during(() => window.api.projectCheck.stop(project.path)));
        halt.dataset.action = 'stop';
        head.append(sign, said, show, halt);
      } else {
        if (unfinished(run)) head.classList.add('pc-ask');
        head.append(state, show);
        const drop = button('Discard the result', () => { pick.discard = true; pick.keep = null; render(); });
        drop.dataset.action = 'discard';
        head.appendChild(drop);
      }
      if (works(run) && askCard) body.push(head, askCard.el);
      else if (run.state === 'waiting' && activity && activity.said) body.push(head, replyPart(pick));
      else body.push(head);
      body.push(...(pick.discard && !works(run) ? [discardPart(run, pick)] : []));
      // First what became of the findings, then the files, then the rest.
      const groups = findingGroups(run, pick);
      if (!canApply(run)) body.push(...groups.splice(0, 1));
      body.push(...changesPart(run, pick), ...groups, ...closedPart(run, pick));
      if (canApply(run) && run.findings.some((f) => !f.outside)) body.push(applyRow(run, pick));
      if (run.other.length && !underWay(run) && (!canApply(run) || !pick.picked.size)) body.push(otherPart(run, pick));
    }
    form?.querySelector('.pc-error')?.remove();
    const inForm = error && errorAt === 'form' && form && mayStart(run);
    if (error) {
      const said = make('p', 'pc-error', error);
      said.setAttribute('role', 'alert');
      // Beside the button that was refused: elsewhere nobody would see it.
      const foot = body.find((el) => el.classList.contains('pc-foot'));
      if (inForm) form.appendChild(said); else if (foot) foot.prepend(said); else body.push(said);
    }
    if (form && !mayStart(run)) { form.remove(); form = null; }
    // The form is not taken out and put back: a field in it may be in use.
    for (const el of [...host.children]) if (el !== form) el.remove();
    host.prepend(...body);
    if (form) {
      form.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
      const slot = run ? host.again : host;
      if (form.parentNode !== slot) slot.appendChild(form);
    }
    if (run && host.querySelector('[data-action="apply"]')) tellOpen(run, draftFor(run));
    drawSteps(run);
    followWork(run);
    tellFigures(run);
    const all = (attr) => [host, ...(form ? [form] : [])].flatMap((el) => [...el.querySelectorAll(attr)]);
    const again = key ? all(`[data-${key}]`).find((el) => el.dataset[key] === name)
      // The question is answered and its buttons are gone.
      || (key === 'take' && all('[data-take="all"]')[0]) || (/^discard|^stop$/.test(name) && all('[data-action="discard"], [data-action="start"]')[0])
      || (/^keep/.test(name) && all('[data-action="keep"], .pc-finding input, [data-action="closed"], [data-action="later"]').find((el) => el.tagName === 'SUMMARY' || !el.closest('details:not([open])'))) : null;
    held = again && again.disabled ? [key, name] : null;
    if (onCard && host.contains(onCard) && document.activeElement !== onCard) onCard.focus({ preventScroll: true });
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
    let open = true;
    let does = null;
    if (res && res.ok && works(res.run)) {
      try { does = await window.api.projectCheck.activity(project.path, known()); } catch { /* the next one tells */ }
      if (ticket !== asked) return;
    }
    if (res && res.ok && res.run && res.run.accepted && !underWay(res.run)) {
      let known = null;
      try { known = await window.api.projectCheck.changes(project.path); } catch { /* then there is no list */ }
      files = (known && known.changes) || null;
      open = !known || !known.ok || !!known.pending;
      if (ticket !== asked) return;
    }
    shown = res && res.ok ? res : { target: null, run: null };
    changed = files;
    pending = open;
    takeActivity(does);
    if (!res || !res.ok) { error = (res && res.reason) || 'The last check could not be read.'; errorAt = ''; }
    // Built anew when a backend came or went, and when the result did: the form says which one it runs on, or how to get one.
    const now = JSON.stringify([(shown.target || {}).id, shown.off, !!shown.run]);
    if (mayStart(shown.run) && (!form || form.madeFor !== now)) {
      const next = await startForm({ again: !!shown.run });
      if (ticket !== asked) return;
      next.madeFor = now;
      form?.remove();
      form = next;
    }
    render();
  }

  /** The element for the page, filled as soon as main has answered. */
  function openCheckRun(next) {
    host = make('section', 'pc-run');
    host.again = make('div', 'pc-again');
    form = null;
    clearInterval(timer);
    timer = null;
    takeActivity(null);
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

  const told = new Map(); // project -> the round whose end without a result was said

  window.api.projectCheck?.onChanged(async (projectPath) => {
    const here = project && project.path === projectPath && host && host.isConnected && host.offsetParent !== null;
    if (project && project.path === projectPath && host) await refresh();
    if (here) {
      if (shown && shown.run && (shown.run.after.length || (unfinished(shown.run) && shown.run.accepted))) window.measureProjectCheck(); // the figures are from before
      return;
    }
    let run = null;
    try { ({ run } = await window.api.projectCheck.state(projectPath)); } catch { return; }
    if (run && run.state === 'reported' && run.closed) return; // the user's own doing, not a result
    if (!run || run.after.length || !(['reported', 'done'].includes(run.state) || unfinished(run))) return;
    if (unfinished(run)) { // main says more than once that a run has ended
      const round = `${run.at}|${run.round || 0}`;
      if (told.get(projectPath) === round) return;
      told.set(projectPath, round);
    }
    const group = findProjectGroup(window.sidebarProjects || [], projectPath);
    const label = group ? (group.displayName || window.sidebarShortName(projectPath)) : window.sidebarShortName(projectPath);
    showControlToast({
      message: unfinished(run) ? `Project check · ${label}: did not finish.` : run.state === 'done' ? `Project check · ${label}: applied.` : `Project check · ${label}: ${count(run.findings.length, 'finding', 'findings')}.`,
      actionLabel: 'Show', onAction: () => window.openProjectCheck(projectPath, label),
    });
  });

  // What was switched on in the settings or the welcome tour shows here without opening the page again (`reapplyGlobalSettings`, app.js).
  window.refreshCheckRun = () => { if (host && host.isConnected && shown && !busy) refresh(); };

  window.openCheckRun = openCheckRun;
  window.checkBar = checkBar;
})();
