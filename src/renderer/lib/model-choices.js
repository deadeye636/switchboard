// lib/model-choices.js — the model list and the levels per model in a launch form (#878).
//
// Two forms show a backend's launch options: the backend settings (`panels/backends-panel.js`) and the
// Configure and Resume dialogs (`dialogs/dialogs.js`). Both used to carry their own copy of the model datalist
// loader; this is the one copy, and it adds the second half: a select that declares `choicesPerModel: '<field>'`
// offers only the levels the chosen model takes.
//
// What a form writes, and nothing else:
//   - the model input:  `data-model-discovery="<backendId>" data-model-field="<field id>"` and a `list` attribute
//     naming its datalist (as before);
//   - the narrowed select: `data-choices-per-model="<field id>" data-model-backend="<backendId>"`, and
//     `data-choices-if-listed="<level> <level>"` for a field that declares `choicesIfListed` (#948).
// `bind(root)` wires both by delegation, once per root. The list comes from main (`window.api.backends.listModels`),
// whose rows may carry `effortLevels`: the levels that model takes, `[]` for none. A model without that field, a
// model typed by hand and an empty field narrow nothing — the backend's whole list is offered, as before, except the
// levels of `choicesIfListed`: those need a chosen model whose row names them.
// The empty choice ("the CLI decides") is always offered, and a stored level the model does not list stays
// selected and says so rather than vanishing: the form shows what a launch sends.
//
// The same two forms also draw a field's `more` (#919) behind a "?": `helpButtonHtml` / `moreHtml` write it and
// `bind(root)` wires the click by delegation, so the dialogs need no settings-panel.js.
//
// And the backend's notes about a typed value (#925): a field that declares `notesOnValue` gets `notesAttrs` on its
// input (`data-notes-backend` / `data-notes-field`), and `bind(root)` asks main (`window.api.backends.optionNotes`)
// for each enabled input's value after every change in the form and once at bind, drawing the answer as
// `.settings-field-notes` in the field's info column; `refreshNotes(root)` does the same for a form that repaints its
// fields. A disabled input (its value inherited) gets none. A note never blocks a save; the value is stored as typed.
//
// Names no backend and reads no format (reflex 5): it reads the rows main sends and the attributes the forms write.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.modelChoices = api;
}(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  // One request per backend while it is out, and its answer for a while after: the datalist and the select of
  // one form ask together, and a probe behind it can take seconds (Claude's starts the CLI).
  const CACHE_MS = 5 * 60 * 1000;
  const lists = new Map(); // backendId -> { at, models } | { pending: Promise }

  const NOT_OFFERED = ' (not offered by this model)';
  const NEEDS_MODEL = ' (needs a model that lists it)';

  function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /** The rows as `{ id, label, effortLevels }`; a bare string is a row with no levels. */
  function normalise(models) {
    return (Array.isArray(models) ? models : []).map((m) => {
      if (typeof m === 'string') return { id: m, label: '' };
      const id = m && (m.id || m.value) ? String(m.id || m.value) : '';
      return { id, label: m && m.label ? String(m.label) : '', effortLevels: Array.isArray(m && m.effortLevels) ? m.effortLevels.map(String) : undefined };
    }).filter((m) => m.id);
  }

  function cached(backendId) {
    const hit = lists.get(backendId);
    return hit && hit.models && Date.now() - hit.at < CACHE_MS ? hit.models : null;
  }

  /** The backend's rows, or null when it has none to give. A failure is not remembered. */
  function load(backendId) {
    const ready = cached(backendId);
    if (ready) return Promise.resolve(ready);
    const hit = lists.get(backendId);
    if (hit && hit.pending) return hit.pending;
    const api = typeof window !== 'undefined' && window.api && window.api.backends;
    if (!backendId || !api || typeof api.listModels !== 'function') return Promise.resolve(null);
    const pending = Promise.resolve()
      .then(() => api.listModels(backendId, ''))
      .then((result) => {
        if (!result || result.ok === false || !Array.isArray(result.models)) { lists.delete(backendId); return null; }
        const models = normalise(result.models);
        lists.set(backendId, { at: Date.now(), models });
        return models;
      })
      .catch(() => { lists.delete(backendId); return null; });
    lists.set(backendId, { pending });
    return pending;
  }

  /** The levels a model takes, or null when the list says nothing about it (narrow nothing). */
  function levelsFor(models, modelValue) {
    const value = String(modelValue == null ? '' : modelValue).trim();
    if (!value || !Array.isArray(models)) return null;
    const row = models.find((m) => m.id === value);
    return row && Array.isArray(row.effortLevels) ? row.effortLevels : null;
  }

  /**
   * Show only the levels in `levels`; for null all of them but the ones that need a model listing them. The empty choice
   * and the selected one always stay. `listed: false` says the backend's list is not here yet, so nothing is marked.
   */
  function narrowSelect(select, levels, { listed = true } = {}) {
    const ifListed = (select.dataset.choicesIfListed || '').split(' ').filter(Boolean);
    for (const option of Array.from(select.options)) {
      if (option.dataset.label == null) option.dataset.label = option.textContent;
      const offered = option.value === '' || (levels == null ? !ifListed.includes(option.value) : levels.includes(option.value));
      const keep = offered || option.selected;
      const mark = levels == null ? NEEDS_MODEL : NOT_OFFERED;
      option.hidden = !keep;
      option.textContent = offered || !listed ? option.dataset.label : option.dataset.label + mark;
    }
  }

  function fillDatalist(input, models) {
    const list = input.list || (input.getAttribute('list') && input.ownerDocument
      ? input.ownerDocument.getElementById(input.getAttribute('list')) : null);
    if (!list || list.dataset.loaded === '1') return;
    list.dataset.loaded = '1';
    list.innerHTML = models.map((m) =>
      `<option value="${escapeAttr(m.id)}"${m.label && m.label !== m.id ? ` label="${escapeAttr(m.label)}"` : ''}></option>`).join('');
  }

  function modelInputFor(root, select) {
    const backendId = select.dataset.modelBackend;
    const field = select.dataset.choicesPerModel;
    if (!backendId || !field) return null;
    return root.querySelector(`input[data-model-discovery="${CSS.escape(backendId)}"][data-model-field="${CSS.escape(field)}"]`);
  }

  function selectsFor(root, input) {
    const backendId = input.dataset.modelDiscovery;
    const field = input.dataset.modelField;
    if (!backendId || !field) return [];
    return Array.from(root.querySelectorAll(
      `select[data-model-backend="${CSS.escape(backendId)}"][data-choices-per-model="${CSS.escape(field)}"]`));
  }

  function narrowFrom(root, input, models) {
    for (const select of selectsFor(root, input)) narrowSelect(select, levelsFor(models, input.value));
  }

  /** Narrow every linked select, by its backend's list where that is already here. No request. */
  function refresh(root) {
    root.querySelectorAll('select[data-choices-per-model]').forEach((select) => {
      const models = cached(select.dataset.modelBackend);
      const input = modelInputFor(root, select);
      narrowSelect(select, input ? levelsFor(models, input.value) : null, { listed: !!models });
    });
  }

  /**
   * Wire a form root once: the datalist on focus, the narrowing on focus and on every change of the model. A form that
   * redraws its fields calls it again, and the new fields are then brought up to date without a second listener.
   */
  function bind(root) {
    if (!root) return;
    if (root.dataset.modelChoicesBound === '1') { refresh(root); refreshNotes(root); return; }
    root.dataset.modelChoicesBound = '1';
    root.addEventListener('focusin', (e) => {
      const t = e.target;
      if (!t || !t.matches) return;
      if (t.matches('input[data-model-discovery]')) {
        load(t.dataset.modelDiscovery).then((models) => {
          if (!models) return;
          fillDatalist(t, models);
          narrowFrom(root, t, models);
        });
      } else if (t.matches('select[data-choices-per-model]')) {
        load(t.dataset.modelBackend).then((models) => {
          const input = modelInputFor(root, t);
          if (models && input) narrowSelect(t, levelsFor(models, input.value));
        });
      }
    });
    const onModel = (e) => {
      const t = e.target;
      if (!t || !t.matches || !t.matches('input[data-model-discovery]')) return;
      const models = cached(t.dataset.modelDiscovery);
      if (models) narrowFrom(root, t, models);
    };
    root.addEventListener('input', onModel);
    root.addEventListener('change', onModel);
    // After the form's own handlers (a "use the default" tick disables the input in one of them), so the notes
    // follow what is in effect: only an enabled input's own value is judged.
    root.addEventListener('change', () => { setTimeout(() => refreshNotes(root), 0); });
    bindHelp(root);
    refresh(root);
    refreshNotes(root);
  }

  /** Bring every notes input under `root` up to date: asked for a value not yet judged, cleared when disabled or empty. */
  function refreshNotes(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('input[data-notes-backend]').forEach((input) => {
      if (input.disabled || !input.value.trim()) {
        input.dataset.notesSeq = String((Number(input.dataset.notesSeq) || 0) + 1);
        input.dataset.notesFor = '';
        drawNotes(input, []);
        return;
      }
      if (input.dataset.notesFor !== input.value) askNotes(input);
    });
  }

  /** Ask main what the backend says about this input's value and draw it; a later answer replaces an earlier one. */
  function askNotes(input) {
    const api = typeof window !== 'undefined' && window.api && window.api.backends;
    if (!api || typeof api.optionNotes !== 'function') return;
    const seq = String((Number(input.dataset.notesSeq) || 0) + 1);
    const value = input.value;
    input.dataset.notesSeq = seq;
    input.dataset.notesFor = value;
    Promise.resolve()
      .then(() => api.optionNotes(input.dataset.notesBackend, input.dataset.notesField, value))
      .catch(() => [])
      .then((notes) => { if (input.dataset.notesSeq === seq) drawNotes(input, Array.isArray(notes) ? notes : []); });
  }

  function drawNotes(input, notes) {
    const field = input.closest('.settings-field');
    const holder = (field && field.querySelector('.settings-field-info')) || input.parentElement;
    if (!holder) return;
    let box = holder.querySelector('.settings-field-notes');
    if (!notes.length) { if (box) box.remove(); return; }
    if (!box) {
      box = holder.ownerDocument.createElement('div');
      box.className = 'settings-field-notes';
      box.setAttribute('role', 'status');
      holder.appendChild(box);
    }
    box.replaceChildren(...notes.map((text) => {
      const line = holder.ownerDocument.createElement('div');
      line.textContent = String(text);
      return line;
    }));
  }

  /** The attributes a form puts on a select that declares `choicesPerModel`, or '' for any other field. */
  function selectAttrs(field, backendId) {
    return field && field.choicesPerModel
      ? ` data-choices-per-model="${escapeAttr(field.choicesPerModel)}" data-model-backend="${escapeAttr(backendId)}"`
        + (Array.isArray(field.choicesIfListed) && field.choicesIfListed.length ? ` data-choices-if-listed="${escapeAttr(field.choicesIfListed.join(' '))}"` : '')
      : '';
  }

  /** The attributes a form puts on a model input: the backend to ask, and the field id a select links to. */
  function inputAttrs(field, backendId, listId) {
    return field && field.modelDiscovery
      ? ` list="${escapeAttr(listId)}" data-model-discovery="${escapeAttr(backendId)}" data-model-field="${escapeAttr(field.id)}"`
      : '';
  }

  /** The attributes a form puts on an input whose field declares `notesOnValue` (#925), or ''. */
  function notesAttrs(field, backendId) {
    return field && field.notesOnValue
      ? ` data-notes-backend="${escapeAttr(backendId)}" data-notes-field="${escapeAttr(field.id)}"`
      : '';
  }

  /**
   * The "?" a form draws beside a field's label when the descriptor carries `more` (#919): the longer text
   * behind the field's one short `description`. '' for a field without it. The same `.settings-help` the rest of
   * the settings use; the block it opens is `moreHtml`'s, inside the same `.settings-field-info`.
   */
  function helpButtonHtml(field) {
    return field && field.more
      ? '<button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button>'
      : '';
  }

  /** The hidden `.settings-more` block of a field's `more` (plain text, escaped), or ''. */
  function moreHtml(field) {
    if (!field || !field.more) return '';
    const paras = String(field.more).includes('\n') ? ' settings-more-paras' : '';
    return `<div class="settings-more${paras}">${escapeAttr(field.more)}</div>`;
  }

  // A click on a "?" opens the `.settings-more` of its own `.settings-field-info`. One delegated listener per root:
  // the settings screen (`bindHelpToggles` in settings-panel.js) and the Configure and Resume dialogs all use it.
  // Roots may nest (the settings body and a pane inside it), so an event is answered by the first listener only.
  function onHelpClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('.settings-help') : null;
    if (!btn || e.helpHandled) return;
    e.helpHandled = true;
    const info = btn.closest('.settings-field-info');
    const more = info && info.querySelector('.settings-more');
    if (!more) return;
    const open = more.classList.toggle('open');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  /** Wire only the "?" of a form root, once (a form that needs no model list, such as the template editor). */
  function bindHelp(root) {
    if (!root || root.dataset.helpDelegated === '1') return;
    root.dataset.helpDelegated = '1';
    root.addEventListener('click', onHelpClick);
  }

  function _reset() { lists.clear(); }

  return { bind, bindHelp, refresh, refreshNotes, load, levelsFor, narrowSelect, normalise, selectAttrs, inputAttrs, notesAttrs, helpButtonHtml, moreHtml, NOT_OFFERED, NEEDS_MODEL, _reset };
}));
