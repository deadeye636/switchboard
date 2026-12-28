// --- Project check: what a project's agent setup costs and where it is broken (#964, spec 57, stage 1) ---
//
// A main-area view like Bookmarks and Tasks, opened from the project row's menu (shell/project-menu.js) and hosted as a pane
// tab in panes mode (VIEW_KINDS in views/panes-view.js). It shows one answer of `window.api.measureProject` and measures again
// on request; that starts no session and changes no file. Between the totals and the details stands the judging half (views/project-check-run.js).
//
// The answer is main's (`src/app/project-check.js`): which files a CLI loads, the limits and the sentences about them come from
// the backends. Nothing here names a CLI, a file or a number of theirs. Every text goes in with textContent, because names and
// passages come from the project's files.
//
// Reaches at call time: hideAllViewers (views/plans-memory-view.js), returnToTerminal, placeholder, terminalArea (app.js),
// showControlToast (dialogs/control-dialogs.js), openCheckRun, checkBar (views/project-check-run.js), window.api.

(function () {
  'use strict';

  const viewer = document.getElementById('project-check-viewer');
  if (!viewer) return;

  const LOADS = [
    ['always', 'At every start'],
    ['listing', 'Name and description at every start, the rest when used'],
    ['on-demand', 'When a matching file or folder is touched'],
  ];
  const LEVELS = { limit: 'Over the limit', depends: 'Depends on the model', advice: 'Advice' };
  const REF_KINDS = { path: 'path', link: 'link', script: 'npm script', import: 'import', hook: 'hook' };

  let project = null;        // { path, label }
  let answer = null;         // the last measurement of `project`
  let shownCli = null;       // the key of the CLI whose files are shown
  let runPart = null;        // the judging half's element, kept over every redraw of the measurement
  let asked = 0;             // a late answer of an earlier request is dropped
  const folded = new Map();  // section id -> open, as the user left it

  function make(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  const num = (n) => Number(n || 0).toLocaleString('en-US');
  const about = (n) => `≈ ${num(n)}`;
  const count = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;

  /** What the total takes of the window the CLI's last session here ran in. */
  function shareOf(entry) {
    const window = entry.windowTokens;
    if (!window) return '';
    const share = (entry.totals.always / window) * 100;
    const size = window >= 1e6 ? `${Math.round(window / 1e5) / 10}M` : `${Math.round(window / 1000)}K`;
    return `${share < 0.1 ? 'under 0.1' : share.toFixed(share < 10 ? 1 : 0)} % of the ${size} context window of the last session here`;
  }

  function fileButton(file, line) {
    const btn = make('button', 'pc-file', line ? `${file.name}:${line}` : file.name);
    btn.type = 'button';
    btn.title = `${file.path}\nOpen in your editor`;
    btn.addEventListener('click', async () => {
      let res = null;
      try { res = await window.api.openInEditor(file.path); } catch { /* said below */ }
      if (!res || !res.ok) showControlToast({ message: (res && res.error) || 'The file could not be opened.', timeoutMs: 3000 });
    });
    return btn;
  }

  /** A foldable part of the page. `rows` are elements; with none, `empty` is said instead. */
  function section(id, title, n, rows, { empty = '', open = true, hint = '' } = {}) {
    const box = make('details', `pc-section${n === '0' ? ' pc-section-none' : ''}`);
    box.open = folded.has(id) ? folded.get(id) : open;
    box.addEventListener('toggle', () => { folded.set(id, box.open); });
    const head = make('summary', 'pc-section-head');
    head.append(make('span', 'pc-section-title', title), make('span', 'pc-count', n));
    box.appendChild(head);
    if (hint && rows.length) box.appendChild(make('p', 'pc-hint', hint));
    if (rows.length) box.append(...rows); else box.appendChild(make('p', 'pc-hint', empty));
    return box;
  }

  /** The words to a bar: a colour, a name and a figure each. */
  function keys(rows) {
    const box = make('span', 'pc-keys');
    for (const [part, name, n] of rows) {
      const key = make('span', 'pc-key');
      if (part) key.appendChild(make('span', `pc-dot ${part}`));
      key.append(`${name} `, make('strong', null, num(n)));
      box.appendChild(key);
    }
    return box;
  }

  /** What the run says about this CLI's figure: what the ticked findings would save, or what applying them changed. */
  function changeText(figure) {
    if (!figure) return null;
    if (figure.saved) return make('span', 'pc-cli-change', `${about(figure.saved)} less with the ticked findings`);
    const less = figure.is < figure.was;
    const share = Math.abs(((figure.is - figure.was) / figure.was) * 100);
    const words = figure.was ? `${share < 1 ? 'Under 1' : Math.round(share)} % ${less ? 'less' : 'more'} than before the check (${about(figure.was)}, then ${about(figure.is)})`
      : `${about(figure.is)} more than before the check`;
    return make('span', `pc-cli-change${less ? '' : ' pc-cli-more'}`, words);
  }

  function cliCard(entry) {
    const figure = runPart && runPart.figures && runPart.figures.of[entry.cli.key];
    const change = changeText(figure);
    const saved = Math.min((figure && figure.saved) || 0, entry.totals.always);
    const fromProject = Math.min(saved, entry.totals.project);
    const fromGlobal = saved - fromProject;
    const on = entry.cli.key === shownCli;
    const card = make('button', 'pc-cli');
    card.type = 'button';
    card.dataset.cli = entry.cli.key;
    card.setAttribute('aria-pressed', String(on));
    card.append(
      make('span', 'pc-cli-name', entry.cli.label),
      make('span', 'pc-cli-total', `${about(entry.totals.always)} tokens`),
      make('span', 'pc-cli-sub', 'in every session, before the first prompt'),
      window.checkBar([[entry.totals.global - fromGlobal, 'pc-part-global'], [entry.totals.project - fromProject, 'pc-part-project'], [saved, 'pc-part-saved']]),
      ...(change ? [change] : []),
      keys([['pc-part-global', 'Global', entry.totals.global], ['pc-part-project', 'Project', entry.totals.project], ['', 'On demand up to', entry.totals.onDemand]]),
      ...(shareOf(entry) ? [make('span', 'pc-cli-sub', shareOf(entry))] : []),
    );
    card.addEventListener('click', () => {
      if (shownCli === entry.cli.key) return;
      shownCli = entry.cli.key;
      renderBody();
      viewer.querySelector('.pc-cli[aria-pressed="true"]')?.focus();
    });
    return card;
  }

  function sizeRows(files) {
    const order = Object.keys(LEVELS);
    return files.flatMap((f) => (f.flags || []).map((flag) => ({ f, flag })))
      .sort((a, b) => order.indexOf(a.flag.level) - order.indexOf(b.flag.level))
      .map(({ f, flag }) => {
        const row = make('div', 'pc-row');
        row.append(make('span', `pc-level pc-level-${flag.level}`, LEVELS[flag.level] || flag.level), fileButton(f), make('span', 'pc-text', flag.text));
        return row;
      });
  }

  function referenceRows(rows) {
    return rows.map((r) => {
      const row = make('div', 'pc-row');
      row.append(make('span', 'pc-tag', REF_KINDS[r.kind] || r.kind), make('code', 'pc-target', r.target), make('span', 'pc-text', 'in'), fileButton(r, r.line));
      return row;
    });
  }

  function duplicateRows(rows) {
    return rows.map((d) => {
      const box = make('div', 'pc-passage');
      const places = make('div', 'pc-places');
      places.append(make('span', 'pc-tag', d.exact ? 'same text' : 'nearly the same'), make('span', 'pc-text', `${about(d.tokens)} tokens each`));
      for (const p of d.places) {
        const place = fileButton(p, p.line);
        if (p.always) place.appendChild(make('span', 'pc-tag', 'every start'));
        places.appendChild(place);
      }
      box.append(make('blockquote', 'tv-quote', d.text), places);
      return box;
    });
  }

  function fileRows(files) {
    const out = [];
    for (const [load, title] of LOADS) {
      const rows = files.filter((f) => f.load === load);
      if (!rows.length) continue;
      out.push(make('h3', 'pc-load', title));
      for (const f of rows) {
        const row = make('div', 'pc-row');
        const cost = load === 'on-demand' ? about(f.demandTokens)
          : (load === 'listing' ? `${about(f.tokens)} + ${num(f.demandTokens)} when used` : about(f.tokens));
        row.append(fileButton(f), make('span', 'pc-tag', f.kind), make('span', 'pc-cost', cost));
        out.push(row);
      }
    }
    return out;
  }

  /** The cards alone, when the run has something else to say about their figures. */
  function drawCards() {
    const cards = viewer.querySelector('.pc-clis');
    if (!cards) return;
    const at = cards.contains(document.activeElement) ? document.activeElement.dataset.cli : null;
    cards.classList.toggle('pc-clis-compact', !!(runPart && runPart.figures && runPart.figures.compact));
    cards.replaceChildren(...answer.clis.map(cliCard));
    if (at) [...cards.children].find((c) => c.dataset.cli === at)?.focus({ preventScroll: true });
  }
  viewer.addEventListener('check-run-figures', drawCards);

  function renderBody() {
    const body = viewer.querySelector('.tv-body');
    // The order never changes: the totals, the run, what was measured, the form for the next run, the notes. The run and its form stay in
    // the page while the rest is drawn around them: taking them out would take the keyboard from them.
    const again = runPart && runPart.again;
    const kept = answer.ok ? [runPart, again].filter(Boolean) : [];
    for (const el of [...body.children]) if (!kept.includes(el)) el.remove();
    for (const el of kept) if (el.parentNode !== body) body.appendChild(el);
    if (!answer.ok) { body.appendChild(make('div', 'tv-empty', answer.reason || 'The project could not be measured.')); return; }
    const entry = answer.clis.find((c) => c.cli.key === shownCli) || answer.clis[0];
    if (entry) {
      shownCli = entry.cli.key;
      const cards = make('div', 'pc-clis');
      cards.setAttribute('role', 'group');
      cards.setAttribute('aria-label', 'Show the files of');
      if (runPart) runPart.before(cards); else body.appendChild(cards);
      drawCards();
      const put = (el) => { if (again) again.before(el); else body.appendChild(el); };

      const sizes = sizeRows(entry.files);
      const refs = answer.references.filter((r) => r.clis.includes(shownCli));
      const twice = answer.duplicates.filter((d) => d.cli.key === shownCli);
      const checks = make('div', 'pc-checks');
      checks.append(
        section('size', 'Size', num(sizes.length), sizes, { open: false, empty: `No file is over a limit of ${entry.cli.label}.` }),
        section('references', 'References that lead nowhere', num(refs.length + entry.more.references), referenceRows(refs), { open: false, empty: 'Every path, link and script that was looked for is there.' }),
        section('duplicates', 'Passages that stand more than once', num(twice.length + entry.more.duplicates), duplicateRows(twice), {
          open: false, empty: 'No passage is repeated.', hint: 'Whether a repetition is intended is yours to judge.',
        }),
      );
      put(checks);
      for (const [scope, title] of [['project', 'Files of the project'], ['global', 'Global files']]) {
        const files = entry.files.filter((f) => f.scope === scope);
        put(section(`files-${scope}`, title, count(files.length, 'file', 'files'), fileRows(files), {
          empty: 'None.', open: false, hint: scope === 'global' ? 'These load in every project. A change here affects all of them.' : '',
        }));
      }
    }
    const said = [
      'Token figures are estimates: characters divided by four. Nothing was sent to a model.',
      ...(entry ? entry.notes : []), ...answer.notes,
      ...(entry && entry.more.references ? [`${count(entry.more.references, 'more reference is', 'more references are')} not listed.`] : []),
      ...(entry && entry.more.duplicates ? [`${count(entry.more.duplicates, 'more passage is', 'more passages are')} not listed.`] : []),
      ...answer.declines.map((d) => d.sentence),
    ];
    const notes = make('ul', 'pc-notes');
    notes.append(...said.map((s) => make('li', null, s)));
    body.appendChild(notes);
  }

  function renderFrame() {
    const head = make('div', 'tv-header pc-head');
    const heading = make('span', 'tv-heading', `Project check · ${project.label}`);
    heading.title = project.path;
    const again = make('button', 'tv-refresh', '⟳');
    again.type = 'button';
    again.title = 'Measure again';
    again.setAttribute('aria-label', 'Measure again');
    again.addEventListener('click', measure);
    const close = make('button', 'viewer-header-close', '×');
    close.type = 'button';
    close.title = 'Close (Esc)';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => returnToTerminal());
    head.append(heading, make('span', 'pc-spacer'), ...(runPart && runPart.steps ? [runPart.steps] : []), again, close);
    viewer.replaceChildren(head, make('div', 'tv-body pc-body'));
  }

  async function measure() {
    const ticket = ++asked;
    const body = viewer.querySelector('.tv-body');
    const again = viewer.querySelector('.tv-refresh');
    const scrolled = answer ? body.scrollTop : 0;
    const focused = document.activeElement === again; // a disabled button loses it
    again.disabled = true;
    if (!answer) {
      const wait = make('div', 'tv-loading', 'Measuring…');
      wait.setAttribute('role', 'status');
      body.replaceChildren(wait);
    }
    let res = null;
    try { res = await window.api.measureProject(project.path); } catch { /* said below */ }
    if (ticket !== asked) return;
    answer = res || { ok: false, reason: 'The project could not be measured.' };
    again.disabled = false;
    if (focused && document.activeElement === document.body) again.focus();
    renderBody();
    body.scrollTop = scrolled;
  }

  function openProjectCheck(projectPath, label) {
    // A fresh page, not a step back: closing it goes to the terminal, as after `openSession` (app.js).
    window.__tasksReturnTarget = null;
    window.__bookmarksReturnTarget = null;
    project = { path: projectPath, label };
    answer = null;
    runPart = window.openCheckRun ? window.openCheckRun(project) : null;
    folded.clear();
    hideAllViewers();
    // hideAllViewers puts the terminal area back, and that lies over this view (views/tasks-view.js does the same).
    placeholder.style.display = 'none';
    terminalArea.style.display = 'none';
    renderFrame();
    viewer.style.display = 'flex';
    return measure();
  }

  window.openProjectCheck = openProjectCheck;
  window.measureProjectCheck = measure;
})();
