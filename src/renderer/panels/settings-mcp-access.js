// settings-mcp-access.js — the "Other projects' access" section and the global ask setting (#918, spec 51 T8, O3, O10, O13).
//
// Two small pieces, both over the three access doors main serves (`window.api.mcpAccessGet`, `mcpAccessSet`,
// `mcpAccessProjects`, src/app/project-access.js):
//   - `bindProject(body, signal, projectPath)` fills `#sv-mcp-access` in the project's MCPs category: one line per
//     source project (name, folder, switches Read and Start, Remove), a "not in the project list" mark when main says
//     `listed: false`, and Add project. The Add picker is filled ONLY from `mcpAccessProjects({ projectPath })` (O13: main's
//     one project list rule; main also leaves out the project itself and its granted sources; no path is compared here).
//   - `bindAsk(body, signal)` fills `#sv-mcp-access-ask` in the global MCPs view: the select for `mcpAccessAsk`,
//     written through `mergeSetting('global', …)` so this window's snapshot cannot undo it.
// A change goes to main at once; it is not part of the settings Save (main re-attaches the stored grant on every
// project Save, so `settings-panel.js` has nothing to do here). The rows re-read when the category is shown and on
// `mcp-access-changed` (main sends it after every stored grant change; the settings window gets no `projects-changed`).
// The subscription is made once per bind and released on the bind's `signal`, so an Apply rebuild leaves no listener.
// While a write is out the row's controls are off, so no second change is built from a stale row. Every string is set as text. The pure model is exported for tests. It names no backend. Loaded in
// settings.html only, before settings-external-mcp.js and settings-plugins.js; `window.settingsMcpAccess`.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  } else {
    root.settingsMcpAccess = factory(root);
  }
}(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const HOST_ID = 'sv-mcp-access';
  const ASK_HOST_ID = 'sv-mcp-access-ask';
  const ASK_MODES = ['ask', 'refuse'];
  const FAILED = 'The change could not be saved.';
  const NOT_READ = 'The access list could not be read.';

  // ---- The pure model

  const tail = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);

  /** The rows of one `mcp-access-get` answer -> [{ path, label, read, start, listed }]; anything malformed is dropped. */
  function rowsOf(answer) {
    if (!answer || answer.ok !== true || !Array.isArray(answer.sources)) return [];
    return answer.sources
      .filter(s => s && typeof s.path === 'string' && s.path)
      .map(s => ({
        path: s.path,
        label: typeof s.label === 'string' && s.label ? s.label : tail(s.path),
        read: s.read === true,
        start: s.start === true,
        listed: s.listed !== false,
      }));
  }

  /** The picker's rows: exactly what `mcp-access-projects` answered for this project (main leaves out the project itself and the sources already granted; no path is compared here). */
  function addChoices(projects) {
    if (!Array.isArray(projects)) return [];
    return projects
      .filter(p => p && typeof p.path === 'string' && p.path)
      .map(p => ({ path: p.path, label: typeof p.label === 'string' && p.label ? p.label : tail(p.path) }));
  }

  /** What a switch change sends: the clicked switch changes, the other stays as it is (unchecking Read leaves Start). */
  function afterToggle(row, kind, on) {
    return { read: kind === 'read' ? !!on : !!row.read, start: kind === 'start' ? !!on : !!row.start };
  }

  /** The stored `mcpAccessAsk` as the select shows it: only 'ask' and 'refuse' exist, anything else is 'ask'. */
  function askValue(globalBlob) {
    const v = globalBlob && typeof globalBlob === 'object' ? globalBlob.mcpAccessAsk : undefined;
    return v === 'refuse' ? 'refuse' : 'ask';
  }

  // ---- The DOM

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function switchLabel(text, checked, ariaLabel, onChange, signal) {
    const wrap = el('label', 'sv-mcp-access-switch');
    wrap.style.display = 'inline-flex';
    wrap.style.alignItems = 'center';
    wrap.style.gap = '6px';
    const toggle = el('span', 'settings-toggle');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.setAttribute('aria-label', ariaLabel);
    toggle.append(input, el('span', 'settings-toggle-slider'));
    wrap.append(el('span', '', text), toggle);
    input.addEventListener('change', () => onChange(input.checked, input), { signal });
    return { wrap, input };
  }

  function rowEl(row, onToggle, onRemove, signal) {
    const field = el('div', 'settings-field sv-mcp-access-row');
    field.dataset.path = row.path;
    const info = el('div', 'settings-field-info');
    info.appendChild(el('span', 'settings-label', row.label));
    info.appendChild(el('div', 'settings-description', row.path));
    if (!row.listed) {
      const mark = el('div', 'settings-hint sv-mcp-access-unlisted', 'Not in the project list. It keeps its access, but no session can name it until it is back on the list.');
      mark.style.paddingLeft = '0';
      info.appendChild(mark);
    }
    const control = el('div', 'settings-field-control sv-mcp-row');
    const read = switchLabel('Read', row.read, 'Read access for ' + row.label, (on, input) => onToggle(row, 'read', on, input), signal);
    read.input.dataset.kind = 'read';
    const start = switchLabel('Start', row.start, 'Start access for ' + row.label, (on, input) => onToggle(row, 'start', on, input), signal);
    start.input.dataset.kind = 'start';
    const remove = el('button', 'settings-action-btn danger', 'Remove');
    remove.type = 'button';
    remove.dataset.action = 'remove';
    remove.setAttribute('aria-label', 'Remove access for ' + row.label);
    remove.addEventListener('click', () => onRemove(row), { signal });
    control.append(read.wrap, start.wrap, remove);
    field.append(info, control);
    return field;
  }

  /** Fill `#sv-mcp-access` of a project's settings body. A body without the host is left alone. */
  function bindProject(body, signal, projectPath) {
    const host = body.querySelector('#' + HOST_ID);
    const api = root.api;
    if (!host || !api || typeof api.mcpAccessGet !== 'function' || !projectPath) return;
    const list = el('div', 'sv-mcp-access-list');
    const addLine = el('div', 'sv-mcp-row sv-block-add sv-mcp-access-add');
    const picker = el('select', 'settings-select');
    picker.id = 'sv-mcp-access-picker';
    picker.setAttribute('aria-label', 'Project to give access to');
    const addBtn = el('button', 'settings-action-btn', 'Add project');
    addBtn.type = 'button';
    addBtn.id = 'sv-mcp-access-add';
    addLine.append(picker, addBtn);
    const msg = el('div', 'settings-hint sv-mcp-form-msg sv-block-msg', '');
    msg.id = 'sv-mcp-access-msg';
    msg.setAttribute('aria-live', 'polite');
    host.replaceChildren(list, addLine, msg);

    let rows = [];
    let seq = 0;
    let busy = false; // a write is out: the controls are off, so a second click cannot be built from a stale row

    const fillPicker = (projects) => {
      picker.textContent = '';
      const first = el('option', '', projects === null ? NOT_READ : 'Choose a project…');
      first.value = '';
      picker.appendChild(first);
      const choices = projects === null ? [] : addChoices(projects);
      for (const c of choices) {
        const o = el('option', '', c.label);
        o.value = c.path;
        o.title = c.path;
        picker.appendChild(o);
      }
      if (projects !== null && !choices.length) first.textContent = 'No other project to add';
      picker.disabled = !choices.length;
      addBtn.disabled = !choices.length;
    };

    const draw = () => {
      list.textContent = '';
      if (!rows.length) list.appendChild(el('div', 'sv-block-empty sv-mcp-access-empty', 'No other project has access to this one.'));
      for (const r of rows) list.appendChild(rowEl(r, onToggle, onRemove, signal));
    };

    async function load() {
      const mine = ++seq;
      let got = null;
      let projects = null;
      try { got = await api.mcpAccessGet({ projectPath }); } catch { got = null; }
      try { projects = await api.mcpAccessProjects({ projectPath }); } catch { projects = null; }
      if (signal.aborted || mine !== seq) return; // a newer read or a closed window answers for itself
      if (!got || got.ok !== true) {
        rows = [];
        list.textContent = '';
        list.appendChild(el('div', 'sv-block-empty', (got && typeof got.error === 'string' && got.error) || NOT_READ));
        fillPicker(null);
        return;
      }
      rows = rowsOf(got);
      draw();
      fillPicker(Array.isArray(projects) ? projects : null);
    }

    async function write(sourcePath, next) {
      if (busy) return;
      msg.textContent = '';
      host.querySelectorAll('input, button, select').forEach((c) => { c.disabled = true; });
      busy = true;
      seq++; // a read that started before this write would redraw the controls enabled while it is out: drop it
      let res = null;
      try { res = await api.mcpAccessSet({ projectPath, sourcePath, read: next.read, start: next.start }); } catch { res = null; }
      if (signal.aborted) return;
      if (!res || res.ok !== true) msg.textContent = (res && typeof res.error === 'string' && res.error) || FAILED;
      busy = false;
      await load(); // the screen shows what main stored, whether the write worked or not; it redraws every control enabled
    }

    function onToggle(row, kind, on) { return write(row.path, afterToggle(row, kind, on)); }
    function onRemove(row) { return write(row.path, { read: false, start: false }); }

    addBtn.addEventListener('click', () => {
      if (!picker.value) { msg.textContent = 'Choose a project first.'; return; }
      write(picker.value, { read: true, start: false });
    }, { signal });

    // The list re-reads when the category is shown and when main says a grant changed (an "Allow always" made while this
    // window was open). One subscription per bind, released when the bind's signal aborts.
    const sectionEl = body.querySelector('.settings-cat[data-cat="mcp"]');
    if (sectionEl) sectionEl.addEventListener('settings-cat-shown', () => { if (!busy) load(); }, { signal });
    if (typeof api.onMcpAccessChanged === 'function') {
      const off = api.onMcpAccessChanged(() => { if (!signal.aborted && !busy) load(); });
      if (typeof off === 'function') {
        if (signal.aborted) off();
        else signal.addEventListener('abort', off, { once: true });
      }
    }
    return load();
  }

  /** Fill `#sv-mcp-access-ask` of the global settings body. */
  function bindAsk(body, signal) {
    const host = body.querySelector('#' + ASK_HOST_ID);
    const api = root.api;
    if (!host || !api || typeof api.mergeSetting !== 'function') return;
    const select = el('select', 'settings-select');
    select.id = 'sv-mcp-access-ask-select';
    select.setAttribute('aria-label', 'When a session asks for another project');
    const labels = { ask: 'Ask me', refuse: 'Refuse without asking' };
    for (const mode of ASK_MODES) {
      const o = el('option', '', labels[mode]);
      o.value = mode;
      select.appendChild(o);
    }
    const msg = el('div', 'settings-hint sv-mcp-form-msg', '');
    msg.setAttribute('aria-live', 'polite');
    host.replaceChildren(select, msg);
    let shown = 'ask';
    select.value = shown;
    if (typeof api.getSetting === 'function') {
      Promise.resolve(api.getSetting('global')).then((blob) => {
        if (signal.aborted) return;
        shown = askValue(blob);
        select.value = shown;
      }).catch(() => { /* the select stays on its default */ });
    }
    select.addEventListener('change', async () => {
      msg.textContent = '';
      const next = select.value;
      try { await api.mergeSetting('global', { mcpAccessAsk: next }); shown = next; } catch {
        select.value = shown;
        if (!signal.aborted) msg.textContent = FAILED;
      }
    }, { signal });
  }

  return { HOST_ID, ASK_HOST_ID, rowsOf, addChoices, afterToggle, askValue, bindProject, bindAsk };
}));
