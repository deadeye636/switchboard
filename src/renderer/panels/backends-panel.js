// public/backends-panel.js — Settings → Backends: the manage list, the per-backend "Launch
// defaults" panels and the profile editor modal (Phase 2, T-2.3/T-2.4/T-2.6).
//
// Built on the EXISTING settings primitives (.settings-section / .settings-field / .settings-toggle
// / .settings-select) so the section reads like the rest of Settings, not a foreign panel. The
// editor modal reuses .new-session-overlay / .new-session-dialog.
//
// It owns the DOM of the section; settings-panel.js mounts it and reads the values back at save
// time (readGlobal / readProjectDefaults). The settings keys written:
//   backendEnabled.<id>          boolean, GLOBAL-only (a `planned` backend can never be enabled)
//   defaultLaunchTarget          backendId — the ONE "default" marker in the UI
//   pickerModeByBackend.<owner>  mode id the New Session picker row starts with both modes on, GLOBAL-only
//   backendDefaults.<id>.<opt>   per-backend launch options, generated from that backend's configFields
//
// Profiles (user Axis-A backends) are NOT settings — they live in profiles.json and are written
// through immediately via window.api.profiles.* (like the tag store), never on the Save button.
//
// Secrets: an env value is a `$VAR` reference resolved at spawn. Raw keys are blocked by the main
// process (profiles.save -> {ok:false, secretKeys}); the editor surfaces that and only retries with
// allowSecrets after an explicit confirm.
(function () {
  'use strict';

  const esc = (s) => (typeof escapeHtml === 'function'
    ? escapeHtml(String(s == null ? '' : s))
    : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  // Icons offered in the editor's icon grid (drives the badge colour + monogram).
  //
  // The ENDPOINT/provider icons — what a template is usually distinguished by. A backend's own icon is
  // added for the base the template runs on, and only for that one: the grid used to offer `codex`,
  // `hermes` and `pi` to every profile, so you could stick a Codex badge on a session that ran Claude.
  // A badge that names the wrong backend is worse than a dull one (#161).
  const PROVIDER_ICON_KEYS = ['anthropic', 'deepseek', 'glm', 'openrouter'];
  const iconKeysFor = (baseId) => {
    const keys = [...PROVIDER_ICON_KEYS];
    if (baseId && !keys.includes(baseId)) keys.unshift(baseId);
    return keys;
  };

  // Launch defaults live on a per-CLI page now, so at most one CLI's inputs exist in the DOM.
  // `storedDefaults` = what this settings scope has on disk; `pendingDefaults` = what the user changed
  // since the panel mounted, on any page. Save reads stored ⊕ pending — never the DOM alone.
  let storedDefaults = {};      // what THIS scope has on disk
  let inheritedDefaults = {};   // project scope only: what it would inherit from global
  let pendingDefaults = {};     // edited since the panel mounted, on any page
  let clearedDefaults = {};     // project scope: overrides the user handed back to the global default
  let storedPromptOverrides = {};  // the *PromptByBackend blobs on disk
  let pendingPromptOverrides = {}; // ...edited in this settings session

  // The global scope's two list-level values. They live HERE and not in the DOM, because opening a
  // backend's gear page replaces the list — including the enable toggles and the default-target select.
  // Reading them off the DOM at save time therefore found nothing whenever a gear page was open, and the
  // save silently dropped EVERY backend setting the user had just made on that page (#163).
  let mountedGlobal = false;      // has the global section been rendered in this settings session?
  // The ONE live answer to "is this id enabled", for every ready built-in: the rows' toggles and mode badges
  // write it, the default-target select, the gear page and the save read it (#761). Nothing reads a checkbox.
  let liveEnabled = {};           // backendId -> bool
  // Per CLI (owner id): the `liveEnabled` slice its toggle switched off, so switching it on again in this
  // settings session restores that mode (D14). Not stored: after a save and reopen, on means Terminal.
  let rememberedModes = {};
  // Per CLI (owner id): the mode the New Session picker row starts when more than one mode is on (#761 E6 d),
  // seeded from `pickerModeByBackend` when the list first mounts and saved with Save, like `liveEnabled`.
  let livePickerModes = {};
  // '' = "nothing has said what the target is yet", which is what this genuinely means before the list is
  // mounted. It used to start at 'claude' — a guess that outlived its truth once Claude became disablable
  // (#162): a user with Claude off could have this stale value reach the saved settings as their default.
  let liveLaunchTarget = '';

  // The two — and only two — honest reasons this panel may name a backend (#212).
  //
  // 1. A TEMPLATE RECORD SAVED BEFORE #161 carries no `backendId`. Back then a template was a bundle of
  //    ANTHROPIC_* variables and nothing else, because Claude was the only backend there was. Resolving
  //    such a record to Claude is a MIGRATION of an old record — it describes what was already true when
  //    it was written, not a guess about what should run now.
  const LEGACY_TEMPLATE_BASE = 'claude';
  // 2. An env-var FAMILY, which is not a backend id at all: Axis-A presets write ANTHROPIC_* variables,
  //    so they need whichever base declares it reads them (`endpointEnv`). Today that is Claude; the
  //    point is that this panel does not need to know.
  const ANTHROPIC_ENDPOINT_ENV = 'anthropic';


  // Per-backend ENVIRONMENT variables (`backendEnv.<id>`). A template could always carry an env bundle;
  // a plain backend could not, which meant the only way to give Codex a var was to wrap it in a template.
  // Same rules as everywhere else: a secret belongs in a `$VAR` reference, resolved at spawn, never
  // written to disk.
  let storedBackendEnv = {};      // what this scope has on disk
  let pendingBackendEnv = {};     // edited since the panel mounted, on any backend's page

  // TEMPLATES ARE STAGED, like every other setting on this screen.
  //
  // The editor used to write straight to the profiles store, and Delete removed a template there and
  // then — so two buttons on one screen meant two different things: "Save template" was final, while
  // "Save Settings" ten pixels below it was the thing that actually saved everything else. Cancel undid
  // one and not the other.
  //
  // Now a create/edit lands in `stagedTemplates` and a delete in `deletedTemplates`; both are applied by
  // `commitTemplates()`, which Save Settings calls. Closing Settings without saving discards them, which
  // is what Cancel has always promised.
  let stagedTemplates = new Map();   // id -> { profile, allowSecrets }
  let deletedTemplates = new Set();  // ids removed in this settings session
  let storedTemplateIds = new Set(); // which templates actually exist ON DISK right now

  function mergedBackendEnv() {
    const out = {};
    for (const [bid, env] of Object.entries(storedBackendEnv || {})) out[bid] = { ...env };
    for (const [bid, env] of Object.entries(pendingBackendEnv || {})) out[bid] = { ...env };
    return out;
  }

  const ENV_REF_RE = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;
  const envRefName = (value) => {
    const m = ENV_REF_RE.exec(String(value == null ? '' : value).trim());
    return m ? m[1] : null;
  };

  function iconEl(key, size, opts) {
    if (typeof window.renderBackendIcon === 'function') return window.renderBackendIcon(key, size, opts);
    const span = document.createElement('span');
    span.className = 'backend-icon';
    span.textContent = String(key || '?').slice(0, 2).toUpperCase();
    return span;
  }

  // Fill every <span class="backend-icon-slot" data-icon="…"> under `root` with a real SVG badge.
  // The slot pattern keeps the surrounding markup a plain HTML string while the icon itself is
  // built with createElementNS (XSS-safe for user-supplied profile names/icons).
  function paintIcons(root) {
    root.querySelectorAll('.backend-icon-slot').forEach(slot => {
      if (slot.firstChild) return;
      const size = parseInt(slot.dataset.size, 10) || 20;
      slot.appendChild(iconEl(slot.dataset.icon || 'default', size, {
        monogram: slot.dataset.monogram || undefined,
      }));
    });
  }

  async function confirmDialog(options) {
    if (typeof showControlDialog === 'function') return showControlDialog(options);
    return window.confirm(`${options.title}\n\n${options.message}`);
  }

  // A profile's auth reference, for the row's one-line description.
  function authRefOf(profile) {
    const env = (profile && profile.env) || {};
    for (const k of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
      const ref = envRefName(env[k]);
      if (ref) return '$' + ref;
    }
    return null;
  }

  function slugId(name, taken) {
    let base = String(name || 'profile').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!base) base = 'profile';
    base = base.slice(0, 56);
    let id = base;
    let n = 2;
    while (taken.has(id)) { id = `${base}-${n++}`; }
    return id;
  }

  // ---------------------------------------------------------------------------
  // Launch defaults (T-2.6) — generated from a backend's own `configFields`.
  // ---------------------------------------------------------------------------

  // `askAs` is the backend main is asked about for model discovery and value notes; the template editor names its
  // controls under 'be' and asks as the template's base (#925).
  // `inherited` (a tool group's toggle only) is what applies while the row is not set, kept on the control so that
  // handing the option back shows it again.
  function configFieldControl(backendId, field, value, disabled, askAs = backendId, inherited = undefined) {
    const name = `bd-${backendId}-${field.id}`;
    const dis = disabled ? 'disabled' : '';
    if (field.type === 'toggle') {
      return `<label class="settings-toggle"><input type="checkbox" class="backend-default-input" data-backend="${esc(backendId)}" data-opt="${esc(field.id)}" data-type="toggle" id="${esc(name)}" ${inherited === undefined ? '' : `data-inherited="${inherited ? '1' : ''}"`} ${value ? 'checked' : ''} ${dis}><span class="settings-toggle-slider"></span></label>`;
    }
    if (field.type === 'select') {
      const choices = Array.isArray(field.choices) ? field.choices : [];
      const labels = field.choiceLabels || {};   // a bare id like "acceptEdits" is not a UI label
      // A stored value the field does not offer — an import, a hand edit, a source that is gone — is shown
      // as what it is (#632). Without it the select falls back to its first choice, which reads as a choice
      // somebody made while the stored value is still the one a launch gets.
      const unknown = value !== undefined && value !== null && !choices.some(c => String(c) === String(value));
      // A field whose levels depend on the chosen model (#878) is linked to that model's input; lib/model-choices.js
      // narrows it once the backend's list is here.
      return `<select class="settings-select backend-default-input" data-backend="${esc(backendId)}" data-opt="${esc(field.id)}" data-type="select" id="${esc(name)}"${window.modelChoices.selectAttrs(field, askAs)} ${dis}>
        ${choices.map(c => `<option value="${esc(c)}" ${String(value) === String(c) ? 'selected' : ''}>${esc(labels[c] || c)}</option>`).join('')}
        ${unknown ? `<option value="${esc(value)}" selected>${esc(`${value} (not available)`)}</option>` : ''}
      </select>`;
    }
    // One entry per line (#731, a project's approval rules): a text area, stored as the text it holds.
    if (field.type === 'lines') {
      return `<textarea class="settings-input settings-input-lines backend-default-input" rows="4" spellcheck="false" data-backend="${esc(backendId)}" data-opt="${esc(field.id)}" data-type="lines" id="${esc(name)}" ${dis}>${esc(value == null ? '' : value)}</textarea>`;
    }
    const type = field.type === 'number' ? 'number' : 'text';
    const cls = field.type === 'number' ? 'settings-input settings-input-compact' : 'settings-input';
    // The model list (and the levels it narrows, #878) is loaded on focus by lib/model-choices.js.
    // A field with `notesOnValue` gets the backend's notes about its value under the label (#925).
    const modelList = window.modelChoices.inputAttrs(field, askAs, `${name}-models`) + window.modelChoices.notesAttrs(field, askAs);
    const datalist = field.modelDiscovery ? `<datalist id="${esc(name)}-models"></datalist>` : '';
    return `<input type="${type}" class="${cls} backend-default-input" data-backend="${esc(backendId)}" data-opt="${esc(field.id)}" data-type="${esc(field.type || 'text')}" id="${esc(name)}" value="${esc(value == null ? '' : value)}"${modelList} ${dis}>${datalist}`;
  }

  // The last segment of a path, whichever separator wrote it. The settings window has no project
  // registry — `app.js` and its display-name map are not loaded here — so the folder is what there is
  // to name a project by, and the full path is shown beside it because two projects may end the same.
  function projectFolderName(projectPath) {
    const parts = String(projectPath || '').split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || String(projectPath || '');
  }

  // The census of what a backend discovers (#472).
  //
  // The editable kinds live in Settings (Instructions, Plugins); plan stores belong to the Plans tab.
  // Plugins, packages, themes and extensions are directories, and a directory opened in a text editor
  // is a dead end: those exist only here, where "Open" hands one to the system. The old hint said what
  // this list cannot do and never where it could be done, which is what made it read as the worse copy.
  //
  // Closed by default since #472: it answers "does this CLI see my skills?", which is a question asked
  // occasionally, and expanded it pushed the launch options off the screen on every visit.
  function resourcesShell(backend, title, projectPath) {
    if (!backend.resourceDiscovery) return '';
    // A template reads its BASE's directories — same binary, same home — so since #605 it can answer the
    // listing, which is what lets a template session be offered its CLI's skills. Here that answer would
    // be the base's own inventory printed a second time under the template's name, so this surface does
    // not print it. Same call as #211 made for `projectMeta`, one hook along.
    if (backend.isProfile) return '';
    return `
      <details class="settings-adv backend-resources" data-lazy="1" data-resources-for="${esc(backend.id)}">
        <summary><svg class="settings-adv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>${esc(title || 'Resources')}</summary>
        <div class="backend-env-hint">Everything this backend discovers, read-only. Skills, rules and commands are edited in <b>Settings</b> (Instructions and Plugins); plugins, packages and themes are listed only here, because no text editor opens a directory — <b>Open</b> hands one to the system.</div>
        ${projectPath ? `<div class="backend-env-hint backend-resources-project">Project-scoped rows come from <code>${esc(projectPath)}</code>.</div>` : ''}
        <div class="backend-resource-list" data-resource-list="${esc(backend.id)}"><div class="settings-hint">Loading resources…</div></div>
      </details>`;
  }

  function renderResources(result) {
    if (!result || result.ok === false) return `<div class="settings-hint">Could not load resources${result && result.reason ? ': ' + esc(result.reason) : '.'}</div>`;
    const rows = Array.isArray(result.resources) ? result.resources : [];
    if (!rows.length) return '<div class="settings-hint">No configured or auto-discovered resources found.</div>';
    return rows.map(r => `
      <div class="settings-field backend-resource-row">
        <div class="settings-field-info">
          <div class="settings-field-header">
            <span class="backend-pill">${esc(r.kind || 'resource')}</span>
            <span class="settings-label">${esc(r.name || r.path || 'Resource')}</span>
            ${r.scope ? `<span class="backend-pill ${r.scope === 'project' ? 'scope-project' : ''}">${esc(r.scope)}</span>` : ''}
          </div>
          ${r.source ? `<div class="settings-description">${esc(r.source)}</div>` : ''}
          ${r.path ? `<div class="settings-more open"><code>${esc(r.path)}</code></div>` : ''}
          ${r.path ? '<div class="settings-description backend-resource-error" hidden></div>' : ''}
        </div>
        <div class="settings-field-control">
          ${r.path ? `<button type="button" class="backend-btn backend-resource-open" data-path="${esc(r.path)}">Open</button><button type="button" class="backend-btn backend-resource-copy" data-path="${esc(r.path)}">Copy path</button>` : ''}
        </div>
      </div>`).join('');
  }

  async function loadResources(root, backendId, projectPath) {
    const list = root && root.querySelector(`.backend-resource-list[data-resource-list="${CSS.escape(backendId)}"]`);
    if (!list || !window.api?.backends?.listResources) return;
    list.dataset.projectPath = projectPath || '';
    let result;
    try { result = await window.api.backends.listResources(backendId, projectPath || null); }
    catch { result = { ok: false, reason: 'Switchboard could not reach the backend list.' }; }
    list.innerHTML = renderResources(result);
  }

  // Resources load when their section is OPENED, not when the panel renders (#472).
  //
  // Rendering used to walk the filesystem once per backend for lists nobody had asked to see — five
  // installed backends meant five walks every time project settings opened. `toggle` covers both ways a
  // disclosure opens: a click, and the settings search force-opening it to show a hit inside.
  function bindLazyResources(root, projectPath) {
    root.querySelectorAll('details.backend-resources').forEach(d => {
      d.addEventListener('toggle', () => {
        if (!d.open || d.dataset.loaded === '1') return;
        d.dataset.loaded = '1';
        loadResources(root, d.dataset.resourcesFor, projectPath || null);
      });
    });
  }

  // What a session would take over from another backend (#632, "Resources from"). A field the core marked
  // `sourcePreview` gets this disclosure under it; the panel never learns which field or which backend that
  // is. Closed, and read when opened, for the same reason the resources list is (#472): it lists another
  // backend's directories. Once open it follows the select — and anything else on the page for this backend,
  // because whether a project's directories are passed can depend on another of its options.
  function sourcePreviewShell(backend, field) {
    if (!field || !field.sourcePreview) return '';
    // A template launches with its base's layers AND its own options, which this page does not assemble —
    // a preview here would describe a launch that never happens. Same refusal as `resourcesShell`.
    if (backend.isProfile) return '';
    return `
      <details class="settings-adv backend-source-preview" data-lazy="1" data-preview-backend="${esc(backend.id)}" data-preview-opt="${esc(field.id)}">
        <summary><svg class="settings-adv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>What a session would take over</summary>
        <div class="backend-env-hint">Read from the chosen backend's own directories each time a session starts, so this list follows them. A project's own directories are passed only when ${esc(backend.label)} trusts the project. Where ${esc(backend.label)} already has a skill, command or agent of the same name, its own wins; that, and which of an agent's tools are left out, is only known once the session runs.</div>
        <div class="backend-source-preview-list"><div class="settings-hint">Loading…</div></div>
      </details>`;
  }

  // What a field alone does NOT deliver (#645). A field may declare `withheld`: one entry per kind that
  // needs a second option switched on, each naming that option and the sentence to print while it is off.
  // The form compares the option's value and prints the note — it names no option and no backend of its
  // own, the way `sourcePreview` above names no field.
  //
  // Drawn from the OPTION STATE alone, never from a listing: the preview beside it answers "what would
  // this launch get", costs a walk of another backend's directories and is therefore closed until somebody
  // opens it (#472). This line answers the cheaper question — "is a kind switched off entirely" — so it
  // costs nothing and is there whether or not the preview was ever opened.
  // Each note CARRIES the declared default of the option it is about, because the stored blob holds only
  // what somebody set and the control beside it falls back to `f.default`. Without this a kind whose
  // switch defaults ON would render as a ticked toggle and a line saying the kind is withheld, on one
  // screen — nothing declares that combination today, and a backend already ships a toggle defaulting to
  // true, so the shape exists. Read from the same `configFields` the form is drawing, never a table here.
  function withheldShell(backend, field) {
    const rows = Array.isArray(field && field.withheld) ? field.withheld : [];
    // Same refusal as `sourcePreviewShell`: a template launches with layers this page does not assemble.
    if (!rows.length || backend.isProfile) return '';
    const declared = new Map((Array.isArray(backend.configFields) ? backend.configFields : []).map(f => [f.id, f.default]));
    const notes = rows
      .filter(r => r && r.requires && r.note)
      .map(r => `<div class="settings-hint backend-withheld-note" data-requires="${esc(r.requires)}" data-requires-default="${declared.get(r.requires) === true ? '1' : ''}" hidden>${esc(r.note)}</div>`)
      .join('');
    if (!notes) return '';
    return `
      <div class="backend-withheld" data-withheld-backend="${esc(backend.id)}" data-withheld-opt="${esc(field.id)}"
           data-opt-default="${esc(field.default === undefined || field.default === null ? '' : String(field.default))}" hidden>${notes}</div>`;
  }

  // An option that means nothing while another is off (`requires`, #731: the approval rules without the approval
  // gate) is greyed out while it is off, with a line saying why, and stays editable — somebody may prepare the rules
  // before switching the gate on. The row carries the required option and its declared default, for the same
  // reason `withheldShell` does: the stored blob holds only what somebody set.
  function requiresAttrs(backend, field) {
    if (!field || !field.requires || backend.isProfile) return '';
    const req = (Array.isArray(backend.configFields) ? backend.configFields : []).find(f => f.id === field.requires);
    if (!req) return '';
    return ` data-requires-backend="${esc(backend.id)}" data-requires="${esc(req.id)}" data-requires-default="${req.default === true ? '1' : ''}"`;
  }
  function requiresNote(backend, field) {
    if (!requiresAttrs(backend, field)) return '';
    const req = backend.configFields.find(f => f.id === field.requires);
    return `<div class="settings-hint backend-requires-note" hidden>${esc(`No effect while “${req.label || req.id}” is off.`)}</div>`;
  }
  function refreshRequires(root, backendId, optionsFor) {
    const options = (typeof optionsFor === 'function' && optionsFor(backendId)) || {};
    root.querySelectorAll(`.settings-field[data-requires-backend="${CSS.escape(backendId)}"]`).forEach(row => {
      const set = options[row.dataset.requires];
      const on = set === undefined ? row.dataset.requiresDefault === '1' : set === true;
      row.classList.toggle('settings-field-inactive', !on);
      const note = row.querySelector('.backend-requires-note');
      if (note) note.hidden = on;
    });
  }

  // A field is IN EFFECT when somebody chose something: `''`, `false`, `null` and `undefined` are all
  // "nothing chosen" here. A note about what a field does not deliver would read as a complaint about a
  // field nobody set.
  function optionInEffect(value) {
    if (value === undefined || value === null || value === false) return false;
    return typeof value === 'string' ? value.trim() !== '' : true;
  }

  // `optionsFor(backendId)` is the same live cascade the preview asks, so both describe one launch — and
  // where it holds nothing for an option, the declared default decides, the way the control does.
  function refreshWithheld(root, backendId, optionsFor) {
    const options = (typeof optionsFor === 'function' && optionsFor(backendId)) || {};
    root.querySelectorAll(`.backend-withheld[data-withheld-backend="${CSS.escape(backendId)}"]`).forEach(box => {
      const set = options[box.dataset.withheldOpt];
      const chosen = optionInEffect(set === undefined ? box.dataset.optDefault : set);
      let shown = false;
      box.querySelectorAll('.backend-withheld-note').forEach(note => {
        const required = options[note.dataset.requires];
        // Strictly `true`, the way the launch reads it (`declinesSharedResource`): a stored `'true'` is not on.
        const on = required === undefined ? note.dataset.requiresDefault === '1' : required === true;
        note.hidden = !(chosen && !on);
        if (!note.hidden) shown = true;
      });
      box.hidden = !shown;
    });
  }

  const DROP_REASONS = {
    'untrusted-project': 'not passed: the project is not trusted for this launch',
    'no-command-dialect': 'not passed: that backend\'s commands cannot be read here',
    'no-agent-dialect': 'not passed: that backend\'s agents cannot be read here',
    // #633 — why one of the source's MCP servers is not started.
    'transport-unsupported': 'not started: only servers run as a local process (stdio) come along',
    'not-approved': 'not started: this project server has not been approved in that CLI',
    'shadowed': 'not started: a server of the same name comes first in that CLI',
    'no-command': 'not started: no command to run',
    // #635 — why one of the source's hooks does not run. `source-declined` is deliberately absent: it
    // arrives with the source's own sentence in `note`, which says which moment or matcher it was.
    'no-event-here': 'not run: this session has no moment matching it',
    'no-hook-dialect': 'not run: that backend does not say what its hooks expect to read',
    'extension-not-written': 'not run: the file the session is given could not be written',
  };

  function renderSourcePreview(result, projectPath) {
    if (!result || result.ok === false) {
      return `<div class="settings-hint">Could not read what would be taken over${result && result.reason ? ': ' + esc(result.reason) : '.'}</div>`;
    }
    if (!result.source) return '<div class="settings-hint">Nothing is taken over. The session gets only its own skills, commands and agents.</div>';
    // An MCP server (#633) is an entry in a config file, not a directory: it is shown by its NAME (and the
    // command it starts), under the source's own word for where it is configured, with the file as tooltip.
    // A row with neither is about the whole kind (every MCP server, when the launch takes none of them).
    // A hook has no name: what identifies it is the moment it runs at and the command it runs.
    const label = (r) => (r.event ? `${r.event}: ${r.command || ''}` : (r.name ? (r.command ? `${r.name} (${r.command})` : r.name) : (r.path || '')));
    const row = (kind, r, note) => `
      <div class="settings-more open backend-source-preview-row">
        <span class="backend-pill">${esc(kind)}</span>
        <span class="backend-pill ${r.scope === 'project' ? 'scope-project' : ''}">${esc(r.where || r.origin || r.scope || 'global')}</span>
        ${label(r) ? `<code${r.path && (r.name || r.event) ? ` title="${esc(r.path)}"` : ''}>${esc(label(r))}</code>` : ''}${note ? ` <span class="backend-source-preview-note">${esc(note)}</span>` : ''}
      </div>`;
    const kindLabel = (kind) => (kind === 'mcp-server' ? 'mcp server' : kind);
    const taken = [
      ...(result.skills || []).map(r => row('skill', r)),
      ...(result.commands || []).map(r => row('command', r)),
      ...(result.agents || []).map(r => row('agent', r)),
      ...(result.mcpServers || []).map(r => row(kindLabel('mcp-server'), r)),
      // #635 — a hook is a COMMAND that will run on this machine, so the preview shows the command
      // itself: it is the one thing worth reading before switching this on. The moment is the label, and
      // the settings file it came from is the tooltip.
      ...(result.hooks || []).map(r => row('hook', r)),
    ];
    // A reason the core words is looked up here; one the TARGET gave (#639, e.g. "the subagent tool is off")
    // arrives with its own sentence, because this panel may not name the option that decided it.
    const dropped = (result.dropped || []).map(d => row(kindLabel(d.kind || 'resource'), d,
      DROP_REASONS[d.reason] || d.note || `not passed: ${d.reason}`));
    const from = result.sourceLabel || result.source;
    return [
      taken.length
        ? `<div class="backend-env-hint">From ${esc(from)}:</div>${taken.join('')}`
        : `<div class="settings-hint">${esc(from)} has nothing this session could take over${projectPath ? ' in this project' : ''}.</div>`,
      dropped.join(''),
      projectPath ? '' : '<div class="backend-env-hint">A project\'s own directories are listed on that project\'s settings.</div>',
    ].join('');
  }

  // `optionsFor(backendId)` answers what a launch from this scope would read for that backend — the same
  // cascade the spawn path applies — so the preview's trust answer is the launch's, saved or not yet.
  async function loadSourcePreview(details, projectPath, optionsFor) {
    const list = details.querySelector('.backend-source-preview-list');
    if (!list || !window.api?.backends?.previewSharedResources) return;
    const backendId = details.dataset.previewBackend;
    const options = optionsFor(backendId) || {};
    const sourceId = options[details.dataset.previewOpt];
    // The newest request wins: a select changed twice in quick succession must not end on the first answer.
    const seq = String((Number(details.dataset.seq) || 0) + 1);
    details.dataset.seq = seq;
    let result;
    try {
      result = await window.api.backends.previewSharedResources({
        backendId, sourceId: typeof sourceId === 'string' ? sourceId : '', projectPath: projectPath || null, options,
      });
    } catch { result = { ok: false, reason: 'Switchboard could not reach the backend list.' }; }
    if (details.dataset.seq !== seq) return;
    list.innerHTML = renderSourcePreview(result, projectPath || null);
  }

  // Bound AFTER the page's own `change` listener, so a changed option is already recorded when this reads it.
  function bindSourcePreviews(root, projectPath, optionsFor) {
    // The withheld lines (#645) are drawn on every render and followed on every change, whether or not
    // this page has a preview at all — they cost no request, so the preview's early return must not take
    // them with it. One `change` listener for both, because the two guard conditions are the same one.
    const withheld = root.querySelectorAll('.backend-withheld');
    withheld.forEach(box => refreshWithheld(root, box.dataset.withheldBackend, optionsFor));
    // An option that needs another one on (#731) follows it the same way, on the same listener.
    const needing = root.querySelectorAll('.settings-field[data-requires-backend]');
    new Set([...needing].map(r => r.dataset.requiresBackend)).forEach(bid => refreshRequires(root, bid, optionsFor));
    const previews = root.querySelectorAll('details.backend-source-preview');
    if (!withheld.length && !previews.length && !needing.length) return;
    previews.forEach(d => {
      d.addEventListener('toggle', () => {
        if (!d.open || d.dataset.loaded === '1') return;
        d.dataset.loaded = '1';
        loadSourcePreview(d, projectPath, optionsFor);
      });
    });
    root.addEventListener('change', (e) => {
      const t = e.target;
      const bid = t && t.dataset && t.dataset.backend;
      if (!bid || !t.classList || !(t.classList.contains('backend-default-input') || t.classList.contains('backend-inherit-cb'))) return;
      if (withheld.length) refreshWithheld(root, bid, optionsFor);
      if (needing.length) refreshRequires(root, bid, optionsFor);
      root.querySelectorAll(`details.backend-source-preview[data-preview-backend="${CSS.escape(bid)}"]`).forEach(d => {
        // A closed one is re-read when it opens again, not on every change while nobody looks at it.
        if (d.open && d.dataset.loaded === '1') loadSourcePreview(d, projectPath, optionsFor);
        else if (!d.open) delete d.dataset.loaded;
      });
    });
  }

  // Why a resource action reports into the ROW and not into its own button (#444).
  //
  // The failure used to be written into the button's label: "Open failed", and there it stayed. The
  // reason — `openResource` words several, "That path is not a discovered resource for this backend."
  // among them — was thrown away, and the control that a moment ago said what it does now said what
  // went wrong instead, permanently. Two things a control must not do at once.
  //
  // So the message goes into a line of its own inside the row, the button keeps its label, and the
  // next attempt clears the previous message rather than leaving the reader to guess whether it is
  // about this click or the last one.
  const RESOURCE_FLASH_MS = 1400;

  function showResourceError(button, message) {
    const row = button.closest && button.closest('.backend-resource-row');
    const line = row && row.querySelector('.backend-resource-error');
    if (!line) return;
    // A success still flashing from the previous click is called off. Otherwise a button reading
    // "Opened" sits above a line saying the open failed, for as long as that flash had left to run.
    endFlash(button);
    line.textContent = message;
    line.hidden = false;
  }

  function clearResourceError(button) {
    const row = button.closest && button.closest('.backend-resource-row');
    const line = row && row.querySelector('.backend-resource-error');
    if (!line) return;
    line.textContent = '';
    line.hidden = true;
  }

  /** Stop a pending flash and put the button's own label back. Safe on a button that is not flashing. */
  function endFlash(button) {
    const timer = Number(button.dataset.flashTimer) || 0;
    if (timer) clearTimeout(timer);
    delete button.dataset.flashTimer;
    if (button.dataset.label) { button.textContent = button.dataset.label; delete button.dataset.label; }
  }

  function flashButton(button, label) {
    // The label is captured BEFORE any flash is in flight, so a second flash cannot record "Opened" as
    // the thing to restore.
    const original = button.dataset.label || button.textContent;
    endFlash(button);
    button.dataset.label = original;
    button.textContent = label;
    button.dataset.flashTimer = String(setTimeout(() => {
      button.textContent = original;
      delete button.dataset.flashTimer;
      delete button.dataset.label;
    }, RESOURCE_FLASH_MS));
  }

  function bindResourceCopy(root) {
    root.addEventListener('click', async (e) => {
      const copy = e.target.closest && e.target.closest('.backend-resource-copy');
      if (copy) {
        e.preventDefault();
        clearResourceError(copy);
        try { await navigator.clipboard.writeText(copy.dataset.path || ''); flashButton(copy, 'Copied'); }
        catch { showResourceError(copy, 'Could not put that path on the clipboard.'); }
        return;
      }
      const open = e.target.closest && e.target.closest('.backend-resource-open');
      if (!open) return;
      e.preventDefault();
      clearResourceError(open);
      const list = open.closest('.backend-resource-list');
      const backendId = list && list.dataset.resourceList;
      const projectPath = list && list.dataset.projectPath;
      let res = null;
      try { res = await window.api.backends.openResource(backendId, open.dataset.path || '', projectPath || null); }
      catch { res = { ok: false, reason: 'Switchboard could not reach the backend.' }; }
      if (res && res.ok) { flashButton(open, 'Opened'); return; }
      showResourceError(open, (res && res.reason) || 'Could not open that resource.');
    });
  }

  // --- the app's tool groups (#970) ---------------------------------------------------------------------
  // Their toggles are Switchboard's, not a CLI's: under every backend value lies the global switch, which
  // `appToolSource` answers as it stands on screen. `mountedBackends` is the registry of the last mount.
  let appToolSource = () => ({});
  let mountedBackends = new Map();
  let mountedRoot = null;
  const isAppTool = (id) => backendModes.APP_TOOL_GROUPS.some(g => g.id === id);
  const appToolLayerOf = (backend) => backendModes.appToolLayer(appToolSource(), backend, mountedBackends);
  const toolValuesOf = (layer) => Object.fromEntries(Object.entries(layer).filter(([id]) => isAppTool(id)));

  /** Handing a tool toggle back shows the value that applies again. */
  function showInherited(input) {
    if (input && input.dataset.inherited !== undefined) input.checked = input.dataset.inherited === '1';
  }

  /** A global switch changed: the drawn pages of the global scope follow. A row somebody set keeps its value. */
  function refreshAppTools() {
    if (!mountedRoot) return;
    const app = appToolSource() || {};
    mountedRoot.querySelectorAll('.backend-default-input[data-inherited]').forEach(input => {
      input.dataset.inherited = app[input.dataset.opt] === true ? '1' : '';
      const cb = mountedRoot.querySelector(`.backend-inherit-cb[data-backend="${CSS.escape(input.dataset.backend)}"][data-opt="${CSS.escape(input.dataset.opt)}"]`);
      if (cb && cb.checked) showInherited(input);
    });
  }

  // A backend's launch options live on its OWN page, reached by the gear on its row (`launchDefaultsPage`
  // below). EVERY backend has one, Claude included (`backendDefaults.<id>.<opt>`, 00 §4a).
  //
  // How many launch options this project overrides for one backend. The number a project screen exists to
  // answer, and since #490 it is what that backend's entry in the settings nav shows.
  function overrideCount(backend, ownDefaults, group) {
    const own = ownDefaults || {};
    const set = (id, fields) => fields.filter(f => (own[id] || {})[f.id] !== undefined && (own[id] || {})[f.id] !== null).length;
    if (group && group.modes.length > 1) {
      // A CLI's pane counts every value it stores, across all its ids and hidden modes included: a hidden
      // mode's value applies again the moment that mode is switched on (#761).
      const split = backendModes.fieldSplit(group);
      const shared = split.shared.map(x => x.field);
      return set(group.owner.id, [...shared, ...split.own[group.owner.id]])
        + group.drivers.reduce((n, d) => n + set(d.id, split.own[d.id]), 0);
    }
    const fields = Array.isArray(backend.configFields) ? backend.configFields : [];
    return set(backend.id, fields);
  }

  // The PROJECT scope has no gear pages — since #490 each backend has a PANE of its own, reached from the
  // settings nav, holding its launch defaults and its resources together. Before that they were two flat
  // lists, and a backend was never next to the resources that belong to it. Since #761 a CLI's modes share
  // one pane (`modes = { group, shown }`, the same shape the global page takes).
  //
  // Each OPTION carries its own "Use global default" checkbox (#149). The defaults cascade per option:
  // a project stores only what it actually overrides, so overriding one Codex option does not freeze
  // every other backend's defaults at the value they happened to have that day.
  //
  // `backend` is the descriptor the row STORES under (`data-backend`): the owner for a field the modes share.
  // `inherited` is what the project would read from the global scope for that id (`launchLayer`).
  // A shared field has one "?", but its modes may word the longer text differently (`backendModes.fieldSplit`
  // lists them as `moreModes`). Each mode's text goes in as its own paragraph, headed by the mode's label.
  function withModeMore(f, moreModes) {
    if (!Array.isArray(moreModes) || !moreModes.length) return f;
    return { ...f, more: moreModes.map(m => `${m.label}: ${m.more}`).join('\n\n') };
  }

  function inlineFieldRow(backend, f, own, inherited, notes, moreModes) {
    f = withModeMore(f, moreModes);
    const overridden = own[f.id] !== undefined && own[f.id] !== null;
    const applies = inherited[f.id] !== undefined ? inherited[f.id] : f.default;
    const value = overridden ? own[f.id] : applies;
    return `
        <div class="settings-field"${requiresAttrs(backend, f)}>
          <div class="settings-field-info">
            <div class="settings-field-header">
              <span class="settings-label">${esc(f.label || f.id)}</span>${window.modelChoices.helpButtonHtml(f)}
              <label class="settings-use-global">
                <input type="checkbox" class="backend-inherit-cb" data-backend="${esc(backend.id)}" data-opt="${esc(f.id)}" ${overridden ? '' : 'checked'}>
                Use global default
              </label>
            </div>
            <div class="settings-description">${esc(f.description || `Used when you start a ${backend.label} session in this project without opening its configure dialog.`)}</div>
            ${(notes || []).map(n => `<div class="settings-hint backend-mode-note">${esc(`${n.label}: ${n.description}`)}</div>`).join('')}
            ${window.modelChoices.moreHtml(f)}
            ${requiresNote(backend, f)}
          </div>
          <div class="settings-field-control">${configFieldControl(backend.id, f, value, !overridden, backend.id, isAppTool(f.id) ? applies === true : undefined)}</div>
        </div>${withheldShell(backend, f)}${sourcePreviewShell(backend, f)}`;
  }

  function inlineDefaultsSection(backend, ownDefaults, globalDefaults, modes) {
    if (modes && modes.group) {
      const group = modes.group;
      const split = backendModes.fieldSplit(group);
      const members = [group.owner, ...group.drivers];
      const byId = new Map((modes.all || members).map(b => [b.id, b]));
      const own = (id) => (ownDefaults && ownDefaults[id]) || {};
      const inheritedOf = (b) => ({ ...appToolLayerOf(b), ...backendModes.launchLayer(globalDefaults || {}, b, byId) });
      const sharedRows = split.shared
        .map(({ field, notes, moreModes }) => inlineFieldRow(group.owner, field, own(group.owner.id), inheritedOf(group.owner), notes, moreModes)).join('');
      const sections = group.modes.filter(m => modes.shown.has(m.id)).map(m => {
        const b = members.find(x => x.id === m.id);
        const rows = split.own[b.id].map(f => inlineFieldRow(b, f, own(b.id), inheritedOf(b), [])).join('');
        return `
      <div class="backend-mode-section" data-mode-for="${esc(b.id)}">
        <div class="settings-section" data-defaults-for="${esc(b.id)}">
          <div class="settings-section-title">${esc(m.label)}</div>
          ${rows || '<div class="settings-hint">No launch options of its own.</div>'}
        </div>
      </div>`;
      }).join('');
      return `
      ${sharedRows ? `<div class="settings-section" data-defaults-for="${esc(group.owner.id)}"><div class="settings-section-title">Launch defaults</div>${sharedRows}</div>` : ''}
      ${sections}`;
    }
    const fields = Array.isArray(backend.configFields) ? backend.configFields : [];
    if (!fields.length) return '';
    const own = (ownDefaults && ownDefaults[backend.id]) || {};
    const stored = Object.fromEntries(Object.entries((globalDefaults && globalDefaults[backend.id]) || {})
      .filter(([, v]) => v !== undefined && v !== null));
    // A template also reads the tool toggles its base stores, globally and for this project, and its own record
    // lies on top of all of them (the order `storedDefaultsFor` in dialogs.js launches with).
    const base = backend.isProfile ? mountedBackends.get(backend.baseId) : null;
    const baseTools = base ? {
      ...toolValuesOf(backendModes.launchLayer(globalDefaults || {}, base, mountedBackends)),
      ...toolValuesOf(backendModes.launchLayer(ownDefaults || {}, base, mountedBackends)),
    } : {};
    const inherited = { ...appToolLayerOf(backend), ...baseTools, ...stored, ...(base ? toolValuesOf(backend.templateOptions || {}) : {}) };

    const rows = fields.map(f => inlineFieldRow(backend, f, own, inherited, [])).join('');

    // No disclosure around it any more (#490): the pane IS the disclosure, and the "N overrides" marker
    // the summary used to carry moved onto the nav entry — otherwise "what does this project override"
    // would mean opening every backend in turn, which is the question this screen exists to answer.
    return `
      <div class="settings-section" data-defaults-for="${esc(backend.id)}">
        ${rows}
      </div>`;
  }

  // One backend's pane: its launch defaults, then its own resources. The pair is the point — before #490
  // the panel drew every backend's defaults first and every backend's resources after them, so a backend
  // and the resources that belong to it were never on screen together.
  //
  // The inheritance sentence is here rather than once at the top, because there is no landing pane to put
  // it on: every entry under BACKENDS in the nav goes straight to a backend. It names the backend, so the
  // repetition reads as being about this one rather than as boilerplate.
  function backendPane(backend, ownDefaults, globalDefaults, projectPath, modes) {
    const defaults = inlineDefaultsSection(backend, ownDefaults, globalDefaults, modes);
    const resources = backend.resourceDiscovery
      ? resourcesShell(
        backend,
        `${backend.label} resources${projectPath ? ` · ${projectFolderName(projectPath)}` : ''}`,
        projectPath || null,
      )
      : '';
    return `
      <section class="settings-cat" data-cat="backend:${esc(backend.id)}">
        <div class="settings-cat-head">
          <h2><span class="backend-icon-slot" data-icon="${esc(backend.icon || backend.colour || backend.id)}" data-size="20" ${backend.monogram ? `data-monogram="${esc(backend.monogram)}"` : ''}></span>${esc(backend.label)}</h2>
          <p>Each launch option falls back to the global default unless you override it here. Enabling ${esc(backend.label)} and the default launch target stay global settings.</p>
        </div>
        ${defaults || '<div class="settings-hint">This backend has no launch options of its own.</div>'}
        ${resources}
      </section>`;
  }

  // The way into the capability matrix (#439), as one string, because there are two ways in (#446): the
  // global Backends page and a single backend's own page. Both are the GLOBAL branch — the project scope
  // deliberately has none. What a backend can do is the same everywhere, so the answer does not belong
  // beside per-project launch options; a project scope reaches it through global settings, like it
  // reaches enabling a backend and the default launch target.
  //
  // The same id in both: only ever ONE of them is in the DOM — the per-backend page replaces the root.
  function capabilityMatrixButtonHtml() {
    return '<button type="button" class="backend-btn" id="sv-capability-matrix">What each backend supports</button>';
  }

  // The GLOBAL scope's page for one backend. Each option carries its own "Use the backend's default"
  // checkbox — the same marker the project scope has had since #149, for the same reason one level up
  // (#163): without it, saving this page pinned EVERY option of this backend at whatever happened to be
  // in the box, including options the user never touched. A better default shipped later then never
  // reached them, and nothing said so, because the frozen value still looked right.
  //
  // Ticked = this backend decides (the option is absent from the blob and follows `configFields.default`).
  // Unticked = YOU decide, and the value is stored — including an empty string or a `false`, which are
  // values, not absences (§ decision 3: an option whose default is ON can only be switched off by
  // storing the `false`).
  // One launch-option row of the global page. `backend` is the descriptor whose id the row STORES under
  // (`data-backend`): for a field the CLI's modes share that is the owner (#761), whichever mode's gear opened
  // the page. `notes` are the per-mode description lines of a shared field, data from the descriptors.
  function launchFieldRow(backend, f, stored, disabled, notes, moreModes) {
    f = withModeMore(f, moreModes);
    const set = stored[f.id] !== undefined;              // undefined = not set; '' / false ARE set
    const tool = isAppTool(f.id);
    const applies = tool ? appToolSource()[f.id] === true : f.default;
    const value = set ? stored[f.id] : applies;
    return `
        <div class="settings-field"${disabled ? '' : requiresAttrs(backend, f)}>
          <div class="settings-field-info">
            <div class="settings-field-header">
              <span class="settings-label">${esc(f.label || f.id)}</span>${window.modelChoices.helpButtonHtml(f)}
              ${disabled ? '' : `
                <label class="settings-use-global">
                  <input type="checkbox" class="backend-inherit-cb" data-backend="${esc(backend.id)}" data-opt="${esc(f.id)}" ${set ? '' : 'checked'}>
                  ${tool ? 'Use the global setting' : 'Use the backend\'s default'}
                </label>`}
            </div>
            <div class="settings-description">${esc(f.description || `Used when you start a ${backend.label} session without opening its configure dialog.`)}</div>
            ${(notes || []).map(n => `<div class="settings-hint backend-mode-note">${esc(`${n.label}: ${n.description}`)}</div>`).join('')}
            ${window.modelChoices.moreHtml(f)}
            ${disabled ? '' : requiresNote(backend, f)}
          </div>
          <div class="settings-field-control">${configFieldControl(backend.id, f, value, disabled || !set, backend.id, tool ? applies : undefined)}</div>
        </div>${disabled ? '' : withheldShell(backend, f) + sourcePreviewShell(backend, f)}`;
  }

  // `modes` (optional) turns the page into a CLI's page (#761): `{ group, shown, extras }` where `group` is
  // a `backendModes.cliGroups` entry with more than one mode, `shown` the ids whose section is drawn and
  // `extras[id]` that id's prompt overrides and integrations. `backend` is then the group's owner. Without it
  // the page is the single backend's, as it always was.
  function launchDefaultsPage(backend, defaults, disabled, extraHtml, modes) {
    const fields = Array.isArray(backend.configFields) ? backend.configFields : [];
    const stored = (defaults && defaults[backend.id]) || {};
    let body;
    if (modes && modes.group) {
      const group = modes.group;
      const split = backendModes.fieldSplit(group);
      const members = [group.owner, ...group.drivers];
      const sharedRows = split.shared.map(({ field, notes, moreModes }) => launchFieldRow(group.owner, field, stored, disabled, notes, moreModes)).join('');
      const sections = group.modes.filter(m => modes.shown.has(m.id)).map(m => {
        const b = members.find(x => x.id === m.id);
        const own = (defaults && defaults[b.id]) || {};
        const rows = split.own[b.id].map(f => launchFieldRow(b, f, own, disabled, [])).join('');
        return `
        <div class="backend-mode-section" data-mode-for="${esc(b.id)}">
          <div class="settings-section">
            <div class="settings-section-title">${esc(m.label)}</div>
            ${rows || '<div class="settings-hint">No launch options of its own.</div>'}
          </div>
          ${disabled ? '' : backendEnvSection(b)}
          ${(modes.extras && modes.extras[b.id]) || ''}
        </div>`;
      }).join('');
      body = `
        ${sharedRows ? `<div class="settings-section"><div class="settings-section-title">Launch defaults</div>${sharedRows}</div>` : ''}
        ${sections}
        ${extraHtml || ''}`;
    } else {
      const rows = fields.map(f => launchFieldRow(backend, f, stored, disabled, [])).join('');
      body = `
        ${rows
          ? `<div class="settings-section"><div class="settings-section-title">Launch defaults</div>${rows}</div>`
          : '<div class="settings-hint">This backend declares no launch options.</div>'}
        ${disabled ? '' : backendEnvSection(backend)}
        ${extraHtml || ''}`;
    }

    return `
      <div class="backend-page" data-backend-page="${esc(backend.id)}">
        <div class="backend-page-head">
          <button type="button" class="backend-back" data-act="back">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
            Backends
          </button>
          <div class="backend-page-title">
            <span class="backend-icon-slot" data-icon="${esc(backend.icon || backend.colour || backend.id)}" data-size="20" ${backend.monogram ? `data-monogram="${esc(backend.monogram)}"` : ''}></span>
            <h3>${esc(backend.label)}</h3>
            ${capabilityMatrixButtonHtml()}
          </div>
        </div>
        ${backend.caveat ? `<div class="settings-notice backend-caveat">${esc(backend.caveat)}</div>` : ''}
        ${body}
      </div>`;
  }

  // A backend's own ENVIRONMENT variables. Only a template could carry an env bundle before, so the only
  // way to hand Codex a variable was to wrap it in a template — which is a whole extra backend in the
  // launch menu just to set one var.
  //
  // The rules are the ones that already apply to a template's bundle: a secret belongs in a `$VAR`
  // reference, resolved from your environment at spawn and never written to disk. Main enforces it at the
  // trust boundary; the UI only says so.
  function backendEnvSection(backend) {
    const env = (mergedBackendEnv()[backend.id]) || {};
    const keys = Object.keys(env);
    const rows = keys.length
      ? keys.map(k => `
        <div class="backend-env-row" data-backend="${esc(backend.id)}" data-key="${esc(k)}">
          <input type="text" class="settings-input bde-env-key" value="${esc(k)}" spellcheck="false" placeholder="MY_VAR">
          <input type="text" class="settings-input bde-env-value" value="${esc(env[k])}" spellcheck="false" placeholder="$MY_TOKEN">
          <button type="button" class="backend-btn danger bde-env-remove" aria-label="Remove ${esc(k)}">&times;</button>
        </div>`).join('')
      : '<div class="backend-env-empty">No environment variables.</div>';

    return `
      <details class="settings-adv backend-env-adv">
        <summary><svg class="settings-adv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>Environment variables</summary>
        ${shortNoteHtml(`Given to every ${esc(backend.label)} session; keep secrets in a <code>$VAR</code> reference.`,
          'For example <code>$MY_TOKEN</code>, resolved from your environment when the CLI starts. Switchboard never writes a secret to disk.', 'backend-env-hint')}
        <div class="backend-env-rows" data-env-for="${esc(backend.id)}">${rows}</div>
        <button type="button" class="backend-btn bde-env-add" data-backend="${esc(backend.id)}">+ Add variable</button>
      </details>`;
  }

  /** Read the env rows of the page currently in the DOM back into `pendingBackendEnv`. */
  function readBackendEnvFromDom(root) {
    if (!root) return;
    root.querySelectorAll('.backend-env-rows[data-env-for]').forEach(box => {
      const bid = box.dataset.envFor;
      const env = {};
      box.querySelectorAll('.backend-env-row').forEach(row => {
        const key = row.querySelector('.bde-env-key').value.trim();
        const value = row.querySelector('.bde-env-value').value;
        if (key) env[key] = value;
      });
      pendingBackendEnv[bid] = env;
    });
  }

  // The prompts we TYPE INTO a running agent, per backend: the two handoff prompts and the plan prompt
  // (#486). None of them is a launch option — they reach no argv and no env — so each is its own setting:
  // `handoffPromptByBackend.<id>`, `handoffReadPromptByBackend.<id>`, `planPromptByBackend.<id>`.
  // Empty = use the global prompt.
  //
  // Why per backend at all: a CLI may want different wording, or have its own skill. And a slash command
  // is a Claude skill — the handoff path refuses to type one into a CLI that has none (it would be read
  // as plain text, the agent would answer nothing useful, and the capture step would then offer its
  // previous message as the "fresh" packet).
  const firstLine = (text) => String(text || '').split('\n')[0].trim();

  // A note under a section title: one short line (`short`) and the rest (`more`, markup) behind a "?" (#919).
  // The wiring is the one the settings screen and the template dialog already bind.
  const shortNoteHtml = (short, more, cls = 'settings-hint') => `
        <div class="settings-field-info">
          <div class="settings-field-header"><div class="${cls}">${short}</div><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
          <div class="settings-more">${more}</div>
        </div>`;

  function promptOverridesHtml(backend, values, globals) {
    const row = (kind, id, label, hint, more, value, placeholder) => `
        <div class="settings-field settings-field-wide">
          <div class="settings-field-info">
            <div class="settings-field-header"><span class="settings-label">${esc(label)}</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
            <div class="settings-description">${hint}</div>
            <div class="settings-more">${more}</div>
          </div>
          <div class="settings-field-control">
            <textarea class="settings-input backend-prompt-override" rows="4"
              data-backend="${esc(backend.id)}" data-kind="${esc(kind)}"
              placeholder="${esc(firstLine(placeholder) || 'Use the global prompt')}">${esc(value || '')}</textarea>
          </div>
        </div>`;

    return `
      <div class="settings-section">
        <div class="settings-section-title">Handoff</div>
        ${shortNoteHtml('A handoff is written by this session\'s agent or by a new one; empty uses the global prompt.',
          'THIS session\'s agent summarises what it holds; a NEW one reads this session\'s transcript. Each has its own prompt, and a field left empty uses the global one.')}
        ${row('summarise', 'sum', `Summarise prompt — asked of a ${backend.label} session`,
          `Sent to the ${esc(backend.label)} agent that ran the session.`,
          `A slash command is sent to it exactly as you write it — use ${esc(backend.label)}'s own command or skill here.`,
          (values || {}).summarise, (globals || {}).summarise)}
        ${row('read', 'read', `Read prompt — given to a new ${backend.label} session`,
          `Sent to a fresh ${esc(backend.label)} agent that reads the old session's transcript.`,
          '<code>{transcript}</code> is the path it can open.',
          (values || {}).read, (globals || {}).read)}
      </div>
      <div class="settings-section">
        <div class="settings-section-title">Plan</div>
        ${shortNoteHtml(`Typed into a ${esc(backend.label)} session by Write a plan; empty uses the global prompt.`,
          'This is what the command palette\'s <b>Write a plan</b> action types.')}
        ${row('plan', 'plan', `Plan prompt — asked of a ${backend.label} session`,
          `Sent to the ${esc(backend.label)} agent, which writes the plan file itself.`,
          `<code>{planPath}</code> is where this project keeps plans. This override matters more here than it does for handoffs: a CLI with a plan mode of its own names its files differently from one that has none.`,
          (values || {}).plan, (globals || {}).plan)}
      </div>`;
  }

  // The backend's declared integrations (#212). This function knows no backend: it renders the
  // `integrations` block off the descriptor, and a backend that declares none renders nothing at all.
  // The block used to be gated on `backend.id === 'claude'` — the one `if (backendId === …)` the
  // settings surface still had, and the one CLAUDE.md says the renderer must not carry.
  //
  // Each field is a plain GLOBAL setting keyed by `f.id` (not a backendDefaults option — these reach no
  // argv), so the value comes from `ctx.fieldValue` and settings-panel.js reads the control back by
  // `f.domId` at save time. `f.description` is descriptor-authored markup, not user input, so it is
  // interpolated raw the way promptOverridesHtml's hints are.
  function integrationsHtml(backend, ctx) {
    const spec = backend.integrations;
    if (!spec || !Array.isArray(spec.fields)) return '';
    // `toggle` and `select` are the types that exist. An unknown type must render NOTHING rather than fall
    // through to a checkbox — a control that stores something other than what it shows is worse than an
    // absent one. A new type adds a branch here.
    const fields = spec.fields.filter(f => f.type === 'toggle' || f.type === 'select');
    if (!fields.length) return '';
    const control = (f) => {
      if (f.type === 'toggle') return `<label class="settings-toggle"><input type="checkbox" id="${esc(f.domId)}" ${ctx.fieldValue(f.id, false) ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>`;
      const value = ctx.fieldValue(f.id, f.default);
      return `<select class="settings-select" id="${esc(f.domId)}">${(f.choices || []).map(c =>
        `<option value="${esc(c)}" ${c === value ? 'selected' : ''}>${esc((f.choiceLabels || {})[c] || c)}</option>`).join('')}</select>`;
    };
    return `
      <div class="settings-section">
        <div class="settings-section-title">${esc(spec.title || 'Integrations')}</div>
        ${fields.map(f => `
        <div class="settings-field">
          <div class="settings-field-info">
            <div class="settings-field-header">
              <span class="settings-label">${esc(f.label || f.id)}</span>${window.modelChoices.helpButtonHtml(f)}
            </div>
            <div class="settings-description">${f.description || ''}</div>
            ${window.modelChoices.moreHtml(f)}
          </div>
          <div class="settings-field-control">
            ${control(f)}
          </div>
        </div>`).join('')}
      </div>`;
  }

  // ---------------------------------------------------------------------------
  // The profile editor modal (T-2.3 / T-2.4).
  // ---------------------------------------------------------------------------

  // `seed` = { id?, name, icon, env, model, haikuModel, backendId } — an existing template or a preset.
  // `bases` = the built-in backends a template may run on. Resolves to true when one was saved.
  //
  // A template is a named set of defaults FOR A BACKEND (#161). Which backend was previously not a
  // question the user could answer — it was always Claude, hardcoded, and this dialog never said so: the
  // word "Claude" did not appear in it once. You picked a name, an icon and some env vars and were left
  // to infer the binding from the ANTHROPIC_* variable names.
  function openEditor(seed, takenIds, bases) {
    return new Promise((resolve) => {
      const isNew = !seed.id;
      // Working copy: `env` is the source of truth; the Model field writes the whole model var set
      // into it via applyPresetModel (an un-redirected haiku model leaks the host key).
      let env = Object.assign({}, seed.env || {});
      // The template's launch options — values for the BASE backend's configFields. They live in the
      // template record, not in the settings blob: a template is one thing, with one save button.
      let options = Object.assign({}, seed.options || {});
      // With no bases at all there is nothing to bind a template to. It used to synthesise a fake Claude
      // here, which put a base in the select that the caller had not offered — and, with Claude disabled,
      // one that cannot launch. An empty list is the truth; `baseOf` already tolerates it.
      const baseList = (bases && bases.length ? bases : []);
      // ABSENT and EMPTY are different answers, and conflating them made a BRAND-NEW template bind to
      // Claude whenever nothing was launchable — the legacy constant firing on a record that is not
      // legacy. A missing key means a template stored before #161, when a template WAS always Claude.
      // An empty string means the caller had no launchable base to name, so take the first one actually
      // on offer, and '' if there is none — never a backend the user cannot start.
      let baseId = seed.backendId === undefined
        ? LEGACY_TEMPLATE_BASE
        : (seed.backendId || (baseList[0] || {}).id || '');
      const baseOf = (id) => baseList.find(b => b.id === id) || baseList[0];
      // A template is a launch, so an option read from the settings alone (`perSession: false`, #731) is not its.
      const fieldsOf = (id) => ((baseOf(id) || {}).configFields || []).filter(f => f.perSession !== false);
      // The endpoint fields below write the base's endpoint variables (ANTHROPIC_* today). They only mean
      // anything on a base that READS them — offering them on one that does not would be a control that
      // lies. The base declares it (`endpointEnv`); this editor does not know which backend that is.
      const baseHasEndpoint = () => !!(baseOf(baseId) || {}).endpointEnv;
      let icon = seed.icon || 'anthropic';

      // The base backend's options, each with the same per-option "is this set?" marker every other scope
      // has (#163). Ticked = this template says nothing and the option falls through to the backend's own
      // cascade. Unticked = the template decides, and the value is stored — `''` and `false` included.
      const optionsHtml = () => {
        const fields = fieldsOf(baseId);
        if (!fields.length) return '<div class="settings-description">This backend has no launch options.</div>';
        // What an unset tool toggle gives: the global switch, then the base's own value, then a legacy entry
        // stored under the template's id (the order `storedDefaultsFor` reads).
        const base = baseOf(baseId);
        const defaults = mergedDefaults();
        const toolApplies = {
          ...appToolLayerOf(base),
          ...toolValuesOf(backendModes.launchLayer(defaults, base, mountedBackends)),
          ...toolValuesOf((seed.id && defaults[seed.id]) || {}),
        };
        return fields.map(f => {
          const set = options[f.id] !== undefined;
          const applies = isAppTool(f.id) ? toolApplies[f.id] === true : f.default;
          const value = set ? options[f.id] : applies;
          return `
            <div class="settings-field">
              <div class="settings-field-info">
                <div class="settings-field-header">
                  <span class="settings-label">${esc(f.label || f.id)}</span>${window.modelChoices.helpButtonHtml(f)}
                  <label class="settings-use-global">
                    <input type="checkbox" class="be-opt-inherit" data-opt="${esc(f.id)}" ${set ? '' : 'checked'}>
                    Use the backend's default
                  </label>
                </div>
                ${f.description ? `<div class="settings-description">${esc(f.description)}</div>` : ''}
                ${window.modelChoices.moreHtml(f)}
              </div>
              <div class="settings-field-control">${configFieldControl('be', f, value, !set, baseId, isAppTool(f.id) ? applies : undefined)}</div>
            </div>`;
        }).join('');
      };

      const overlay = document.createElement('div');
      overlay.className = 'new-session-overlay';
      const dialog = document.createElement('div');
      dialog.className = 'new-session-dialog backend-editor';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', isNew ? 'New template' : 'Edit template');
      overlay.appendChild(dialog);
      // The "?", the model list and the value notes of the base's fields (#925), asked as the base.
      window.modelChoices.bind(dialog);

      const modelSeed = seed.model !== undefined ? seed.model : (env.ANTHROPIC_MODEL || '');
      const haikuSeed = seed.haikuModel !== undefined ? seed.haikuModel : (env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '');

      dialog.innerHTML = `
        <h3>${isNew ? 'New template' : 'Edit template'}</h3>
        ${shortNoteHtml('A template is a named set of defaults that launches its backend\'s binary.',
          'For example <em>Codex with this model and sandbox</em>, or <em>Claude Code pointed at another endpoint</em>. Its launch options live on the backend\'s own page, reachable from the gear on its row.')}
        <div class="settings-field">
          <div class="settings-field-info">
            <span class="settings-label">Backend</span>
            <div class="settings-description">Which CLI this template runs; its options and sessions are that backend's.</div>
          </div>
          <div class="settings-field-control">
            <select class="settings-select" id="be-base" ${isNew ? '' : 'disabled'}>
              ${baseList.map(b => `<option value="${esc(b.id)}" ${b.id === baseId ? 'selected' : ''}>${esc(b.label)}</option>`).join('')}
            </select>
          </div>
        </div>
        ${isNew ? '' : '<div class="settings-hint">The backend is fixed once created: its sessions belong to the one it launched with.</div>'}
        <div class="settings-field">
          <div class="settings-field-info">
            <span class="settings-label">Name</span>
            <div class="settings-description">Shown in the launch menu and the session badge.</div>
          </div>
          <div class="settings-field-control">
            <input type="text" class="settings-input" id="be-name" maxlength="100" value="${esc(seed.name || '')}" placeholder="DeepSeek (my key)">
          </div>
        </div>
        <div class="settings-field settings-field-wide">
          <div class="settings-field-info">
            <span class="settings-label">Icon</span>
            <div class="settings-description">Badge shown next to this backend's sessions.</div>
          </div>
          <div class="settings-field-control">
            <div class="backend-icon-grid" id="be-icons">
              ${iconKeysFor(baseId).map(k => `<button type="button" class="backend-icon-choice" data-icon="${esc(k)}" aria-label="${esc(k)}" aria-pressed="false"><span class="backend-icon-slot" data-icon="${esc(k)}" data-size="22"></span></button>`).join('')}
            </div>
          </div>
        </div>
        <!-- The heading belongs ON TOP of the first option, on every backend. The endpoint fields are
             launch options too (they are what a Claude template launches against), so they live INSIDE
             this section — hanging them above it left Claude's first field sitting under no heading at
             all, while Codex's first field had one (#190). Title + fields: paintOptions() below. -->
        <div class="settings-section">
          <div class="settings-section-title" id="be-options-title"></div>
          ${shortNoteHtml('What this template starts its backend with.',
            'An option you leave on <em>Use the backend\'s default</em> follows that backend\'s own settings — now and after you change them.')}
          <!-- Hidden on a base that declares no endpoint variables: there they would be two boxes
               writing variables that CLI never reads. -->
          <div id="be-endpoint" ${baseHasEndpoint() ? '' : 'hidden'}>
            <div class="settings-field">
              <div class="settings-field-info">
                <span class="settings-label">Endpoint model</span>
                <div class="settings-description">Writes the whole model variable set at once (opus/sonnet/subagent).</div>
              </div>
              <div class="settings-field-control">
                <input type="text" class="settings-input" id="be-model" value="${esc(modelSeed)}" placeholder="e.g. deepseek-v4-pro">
              </div>
            </div>
            <div class="settings-field">
              <div class="settings-field-info">
                <div class="settings-field-header"><span class="settings-label">Endpoint fast model</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
                <div class="settings-description">The small/fast model, redirected to this endpoint; empty reuses the model above.</div>
                <div class="settings-more">Never leave it pointing at Anthropic: that would send the host key to the wrong endpoint.</div>
              </div>
              <div class="settings-field-control">
                <input type="text" class="settings-input" id="be-haiku" value="${esc(haikuSeed)}" placeholder="same as Model">
              </div>
            </div>
          </div>
          <div id="be-options"></div>
        </div>
        <details class="settings-adv backend-env-adv" open>
          <summary><svg class="settings-adv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>Advanced — environment variables</summary>
          ${shortNoteHtml('Keep secrets in a <code>$VAR</code> reference; a literal key is rejected.',
            'For example <code>$DEEPSEEK_API_KEY</code>, resolved from your environment at launch.', 'backend-env-hint')}
          <div class="backend-env-rows" id="be-env-rows"></div>
          <button type="button" class="backend-btn" id="be-env-add">+ Add variable</button>
        </details>
        <div class="backend-editor-error" id="be-error" hidden></div>
        <!-- A template is its own record (profiles.json), not part of the settings blob — so this button
             writes it there and then. Say so: the settings dialog's own Cancel behind this one does NOT
             undo it, and a save button that silently means something different from the one below it is
             a trap. -->
        <div class="settings-hint">Saved straight away, separately from the settings below — closing Settings with <em>Cancel</em> will not undo it.</div>
        <div class="settings-btn-row">
          <button class="settings-cancel-btn" id="be-cancel">Cancel</button>
          <button class="settings-save-btn" id="be-save">Save template</button>
        </div>`;

      // The editor grew with the backends (#160/#161): base, name, icon, endpoint fields, the base's full
      // option set, the env rows. On a short screen it ran past the bottom and took its own Save button
      // with it. Cap the frame, scroll the MIDDLE, and pin the title and the buttons — done here by DOM
      // surgery rather than by threading a wrapper through the template, so the markup above stays
      // readable and no field can be forgotten in the move.
      dialog.classList.add('new-session-dialog-scroll');
      {
        const body = document.createElement('div');
        body.className = 'new-session-dialog-body';
        // Pinned: the title, the ERROR box (an error you have to scroll to find is an error you miss),
        // and the buttons. Everything else scrolls.
        for (const child of [...dialog.children]) {
          if (child.tagName === 'H3') continue;
          if (child.classList.contains('settings-btn-row')) continue;
          if (child.classList.contains('backend-editor-error')) continue;
          body.appendChild(child);
        }
        const errorBoxEl = dialog.querySelector('.backend-editor-error');
        dialog.insertBefore(body, errorBoxEl || dialog.querySelector('.settings-btn-row'));
      }

      document.body.appendChild(overlay);
      const releaseFocus = trapControlDialogFocus(overlay, dialog);
      paintIcons(dialog);

      const nameInput = dialog.querySelector('#be-name');
      const baseSelect = dialog.querySelector('#be-base');
      const endpointBox = dialog.querySelector('#be-endpoint');
      const optionsBox = dialog.querySelector('#be-options');
      const optionsTitle = dialog.querySelector('#be-options-title');
      const modelInput = dialog.querySelector('#be-model');
      const haikuInput = dialog.querySelector('#be-haiku');
      const rowsBox = dialog.querySelector('#be-env-rows');
      const errorBox = dialog.querySelector('#be-error');

      const showError = (html) => { errorBox.innerHTML = html; errorBox.hidden = false; };
      const clearError = () => { errorBox.hidden = true; errorBox.innerHTML = ''; };

      // Title AND fields come from here, so the heading can never name a backend other than the one whose
      // options are below it. It used to be written twice — statically in the markup (unsuffixed) and again
      // on `change` — so the backend the dialog OPENS on was the one whose header never got named (#190).
      const paintOptions = () => {
        // `baseOf` answers undefined when there is no base at all (every backend disabled), so name the
        // section without one rather than throwing halfway through painting the dialog.
        const base = baseOf(baseId);
        optionsTitle.textContent = base ? `Launch options — ${base.label}` : 'Launch options';
        optionsBox.innerHTML = optionsHtml();
        window.modelChoices.refresh(optionsBox);
        window.modelChoices.refreshNotes(optionsBox);
      };
      paintOptions();

      // --- base backend: it decides what the rest of this dialog even means.
      baseSelect.addEventListener('change', () => {
        baseId = baseSelect.value;
        endpointBox.hidden = !baseHasEndpoint();
        // A different backend has different options. Keeping the old values would carry, say, a Claude
        // permission mode into a Codex template — a setting that backend has never heard of.
        options = {};
        paintOptions();
        // The grid offers the provider icons plus THIS base's own — so a template can never wear another
        // backend's badge. If the current pick just left the grid, fall back to a neutral one.
        const grid = dialog.querySelector('#be-icons');
        const keys = iconKeysFor(baseId);
        if (!keys.includes(icon)) icon = keys[0];
        grid.innerHTML = keys.map(k =>
          `<button type="button" class="backend-icon-choice" data-icon="${esc(k)}" aria-label="${esc(k)}" aria-pressed="false"><span class="backend-icon-slot" data-icon="${esc(k)}" data-size="22"></span></button>`
        ).join('');
        paintIcons(grid);
        paintIconChoice();
        clearError();
      });

      // An option's marker: ticked hands it back to the backend, unticked starts an override at the value
      // currently shown. Same behaviour as the settings pages, so there is one thing to learn.
      optionsBox.addEventListener('change', (e) => {
        const cb = e.target.closest && e.target.closest('.be-opt-inherit');
        if (!cb) { readOptionsFromDom(); return; }
        const input = optionsBox.querySelector(`.backend-default-input[data-opt="${CSS.escape(cb.dataset.opt)}"]`);
        if (input) input.disabled = cb.checked;
        if (cb.checked) { delete options[cb.dataset.opt]; showInherited(input); }
        else if (input) options[cb.dataset.opt] = valueOfInput(input);
      });
      optionsBox.addEventListener('input', () => readOptionsFromDom());

      function readOptionsFromDom() {
        optionsBox.querySelectorAll('.be-opt-inherit').forEach(cb => {
          const opt = cb.dataset.opt;
          if (cb.checked) { delete options[opt]; return; }
          const input = optionsBox.querySelector(`.backend-default-input[data-opt="${CSS.escape(opt)}"]`);
          if (input) options[opt] = valueOfInput(input);   // '' and false are values, not absences
        });
      }

      // --- icon grid
      const paintIconChoice = () => {
        dialog.querySelectorAll('.backend-icon-choice').forEach(b => {
          const on = b.dataset.icon === icon;
          b.classList.toggle('selected', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      };
      dialog.querySelector('#be-icons').addEventListener('click', (e) => {
        const btn = e.target.closest('.backend-icon-choice');
        if (!btn) return;
        icon = btn.dataset.icon;
        paintIconChoice();
      });
      paintIconChoice();

      // --- env rows (KEY / value) with a live resolve status per $VAR row (UX#3)
      function renderRows() {
        const keys = Object.keys(env);
        rowsBox.innerHTML = keys.length
          ? keys.map(k => `
            <div class="backend-env-row" data-key="${esc(k)}">
              <input type="text" class="settings-input backend-env-key" value="${esc(k)}" spellcheck="false" placeholder="ANTHROPIC_BASE_URL">
              <input type="text" class="settings-input backend-env-value" value="${esc(env[k])}" spellcheck="false" placeholder="$MY_API_KEY">
              <span class="backend-env-status" data-state="literal">literal</span>
              <button type="button" class="backend-btn danger backend-env-remove" aria-label="Remove ${esc(k)}">&times;</button>
            </div>`).join('')
          : '<div class="backend-env-empty">No environment variables yet.</div>';
        refreshResolveStatus();
      }

      // Ask main which host vars are actually set — presence only, never values.
      async function refreshResolveStatus() {
        const rows = Array.from(rowsBox.querySelectorAll('.backend-env-row'));
        const refs = [];
        rows.forEach(row => {
          const ref = envRefName(row.querySelector('.backend-env-value').value);
          if (ref) refs.push(ref);
        });
        let presence = {};
        if (refs.length && window.api && typeof window.api.checkEnvRefs === 'function') {
          try { presence = (await window.api.checkEnvRefs(refs)) || {}; } catch { presence = {}; }
        }
        rows.forEach(row => {
          const status = row.querySelector('.backend-env-status');
          const ref = envRefName(row.querySelector('.backend-env-value').value);
          if (!ref) {
            status.dataset.state = 'literal';
            status.textContent = 'literal';
            status.title = 'A plain value, stored as-is. Never put a secret here.';
            return;
          }
          const ok = !!presence[ref];
          status.dataset.state = ok ? 'ok' : 'missing';
          status.textContent = ok ? 'resolves ✓' : 'not set ✗';
          status.title = ok
            ? `$${ref} is set in your environment.`
            : `$${ref} is not set — it would be dropped at launch and the CLI would fail to authenticate.`;
        });
      }

      // Read the rows back into `env` (rows are the editable surface, env the store).
      function syncEnvFromRows() {
        const next = {};
        rowsBox.querySelectorAll('.backend-env-row').forEach(row => {
          const k = row.querySelector('.backend-env-key').value.trim();
          if (!k) return;
          next[k] = row.querySelector('.backend-env-value').value;
        });
        env = next;
      }

      let statusTimer = null;
      rowsBox.addEventListener('input', (e) => {
        if (!e.target.classList.contains('backend-env-value') && !e.target.classList.contains('backend-env-key')) return;
        clearTimeout(statusTimer);
        statusTimer = setTimeout(refreshResolveStatus, 250);
      });
      rowsBox.addEventListener('click', (e) => {
        const rm = e.target.closest('.backend-env-remove');
        if (!rm) return;
        // Drop the row first, then re-read: the key input may have been renamed since the last sync.
        rm.closest('.backend-env-row').remove();
        syncEnvFromRows();
        renderRows();
      });
      dialog.querySelector('#be-env-add').addEventListener('click', () => {
        syncEnvFromRows();
        let k = 'NEW_VAR';
        let n = 2;
        while (env[k] !== undefined) k = `NEW_VAR_${n++}`;
        env[k] = '';
        renderRows();
      });

      // The structured Model field writes the whole consistent var set (haiku redirected).
      const applyModel = () => {
        syncEnvFromRows();
        const model = modelInput.value.trim();
        if (!model) return;
        env = window.applyPresetModel
          ? window.applyPresetModel(env, model, haikuInput.value.trim())
          : env;
        renderRows();
      };
      modelInput.addEventListener('change', applyModel);
      haikuInput.addEventListener('change', applyModel);

      renderRows();

      // --- save
      const close = (saved) => {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        releaseFocus();
        resolve(saved);
      };
      const onKey = (e) => { if (e.key === 'Escape' && dialogOfKey(e) === overlay) { e.preventDefault(); close(false); } };
      document.addEventListener('keydown', onKey);
      overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(false); });
      dialog.querySelector('#be-cancel').addEventListener('click', () => close(false));

      dialog.querySelector('#be-save').addEventListener('click', async () => {
        clearError();
        applyModel();
        syncEnvFromRows();

        const name = nameInput.value.trim();
        if (!name) { showError('Give the template a name.'); nameInput.focus(); return; }

        // Warn before saving with an unresolved $VAR: resolveEnv drops it silently at spawn, so the
        // user would only see a cryptic auth error in the terminal on first launch.
        const refs = Object.keys(env).map(k => envRefName(env[k])).filter(Boolean);
        if (refs.length && window.api && typeof window.api.checkEnvRefs === 'function') {
          let presence = {};
          try { presence = (await window.api.checkEnvRefs(refs)) || {}; } catch {}
          const missing = refs.filter(r => !presence[r]);
          if (missing.length) {
            const go = await confirmDialog({
              title: 'Unresolved environment reference',
              message: `${missing.map(m => '$' + m).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set in your environment. `
                + 'The reference is dropped at launch, so the CLI will fail to authenticate. Save anyway?',
              confirmLabel: 'Save anyway',
              cancelLabel: 'Back to editor',
              tone: 'warning',
            });
            if (!go) return;
          }
        }

        readOptionsFromDom();
        const id = seed.id || slugId(name, takenIds || new Set());
        const profile = { id, name, backendId: baseId, icon, options, env };

        // CHECK, do not write. The template is staged and only committed by Save Settings — but the
        // checks that matter (a pasted raw key, a host-key leak) belong here, while the user is looking
        // at the dialog, not minutes later at a Save button somewhere else.
        let allowSecrets = false;
        let res = await window.api.profiles.validate(profile, false)
          .catch(e => ({ ok: false, error: String(e && e.message || e) }));
        if (!res || !res.ok) {
          // T-2.4: a value that looks like a pasted raw key is blocked. Name the offending keys and only
          // proceed behind an explicit confirm.
          if (res && Array.isArray(res.secretKeys) && res.secretKeys.length) {
            showError(`<b>Raw secret blocked.</b> ${res.secretKeys.map(k => `<code>${esc(k)}</code>`).join(', ')} `
              + `${res.secretKeys.length === 1 ? 'holds what looks like' : 'hold what look like'} a literal API key. `
              + 'Set the key in your environment and reference it here as <code>$MY_API_KEY</code> — Switchboard never writes a secret to disk.');
            const go = await confirmDialog({
              title: 'Store a literal secret?',
              message: `${res.secretKeys.join(', ')} looks like a raw API key. It would be written to profiles.json in plain text. `
                + 'Use a $VAR reference instead unless you know exactly what you are doing.',
              confirmLabel: 'Store it anyway',
              cancelLabel: 'Cancel',
              tone: 'danger',
            });
            if (!go) return;
            allowSecrets = true;
            res = await window.api.profiles.validate(profile, true)
              .catch(e => ({ ok: false, error: String(e && e.message || e) }));
            if (!res || !res.ok) { showError(esc((res && res.error) || 'Could not save the template.')); return; }
          } else {
            showError(esc((res && res.error) || 'Could not save the template.'));
            return;
          }
        }
        close({ profile, allowSecrets });
      });

      nameInput.focus();
    });
  }

  // ---------------------------------------------------------------------------
  // The Backends section (global) / the launch-defaults block (project).
  // ---------------------------------------------------------------------------

  // ctx = { isProject, settings, fieldValue(key, fallback), useGlobalCheckbox(key) }
  async function mount(root, ctx) {
    if (!root) return;
    const isProject = !!ctx.isProject;
    appToolSource = typeof ctx.appToolDefaults === 'function' ? ctx.appToolDefaults : () => ctx.appToolDefaults || {};
    mountedRoot = isProject ? null : root;
    // GLOBAL scope: the stored blob IS the effective one. PROJECT scope: the project stores ONLY the
    // options it overrides (#149), so the panel needs its own blob to know what is overridden, and the
    // global one to show what the rest inherits.
    storedDefaults = isProject
      ? ((ctx.settings || {}).backendDefaults || {})
      : (ctx.fieldValue('backendDefaults', {}) || {});
    inheritedDefaults = isProject ? (ctx.globalDefaults || {}) : {};
    // Edits are remembered across the per-backend pages WITHIN one settings session — but a settings
    // window that is closed without saving must not smuggle its abandoned edits into the next save.
    // `mount` runs when the panel opens (and on a fresh re-render), so that is where they are dropped.
    storedBackendEnv = isProject ? {} : (ctx.fieldValue('backendEnv', {}) || {});
    if (!ctx.keepPending) {
      pendingDefaults = {}; clearedDefaults = {}; pendingPromptOverrides = {};
      pendingBackendEnv = {}; mountedGlobal = false; rememberedModes = {}; livePickerModes = {};
      stagedTemplates = new Map(); deletedTemplates = new Set();
    }
    storedPromptOverrides = {
      summarise: ctx.fieldValue('handoffPromptByBackend', {}) || {},
      read: ctx.fieldValue('handoffReadPromptByBackend', {}) || {},
      plan: ctx.fieldValue('planPromptByBackend', {}) || {},
    };
    const backendDefaults = mergedDefaults();

    // Everything is rendered into a FRESH child element and the delegated listeners hang off it —
    // a re-mount (after a profile was saved/deleted) throws the old box away with its listeners
    // instead of stacking another copy on the persistent root.
    const box = document.createElement('div');
    box.className = 'backends-panel';

    let backends = [];
    // '' until the registry answers. Not a backend id: rebuildSelect() below resolves an unset or
    // unlaunchable target to the first LAUNCHABLE one, which is the only honest guess (#212).
    let defaultLaunchTarget = '';
    let profiles = [];
    // The capability rows + their labels, straight from main (#439). Held as it arrived: the matrix
    // overlay is the only reader, and it draws whatever is in here.
    let capabilityCatalog = null;
    try {
      const res = await window.api.backends.list();
      backends = (res && res.backends) || [];
      defaultLaunchTarget = (res && res.defaultLaunchTarget) || '';
      capabilityCatalog = (res && res.capabilityCatalog) || null;
    } catch {
      root.innerHTML = '<div class="settings-hint">Could not load the backend list.</div>';
      return;
    }
    try {
      const res = await window.api.profiles.list();
      profiles = (res && res.profiles) || [];
    } catch { profiles = []; }

    // The matrix is a read-only overlay, so it hangs off its own listener rather than any of the
    // delegated handlers below — nothing about it survives the surface being re-mounted. Reads
    // `backends` at CLICK time on purpose: the variable is rebuilt further down (built-ins plus the
    // templates as shown), and the overlay wants that list, not the one that had just arrived.
    const bindCapabilityMatrix = (container) => {
      const btn = container.querySelector('#sv-capability-matrix');
      if (!btn) return;
      btn.addEventListener('click', () => {
        if (typeof window.openBackendCapabilityMatrix !== 'function') return;
        window.openBackendCapabilityMatrix({ backends, catalog: capabilityCatalog });
      });
    };

    const builtins = backends.filter(b => !b.isProfile);

    // The first LAUNCHABLE backend, for the one caller that needs it: a blank template has no base yet, and
    // seeding it with a hardcoded id bound it to a backend the user may have switched off (#212). The
    // default-target select needs no such helper — rebuildSelect() below already resolves that, and its
    // answer is what a save reads.
    //
    // Deliberately NOT backend-registry.js's `firstLaunchableBackendId`: this file is loaded by both
    // index.html and settings.html, and only index.html loads the registry — it would be undefined in the
    // settings window, which is where this panel actually lives.
    const firstLaunchableId = () => {
      const b = backends.find(x => x.status === 'ready' && isEnabledLive(x));
      return b ? b.id : '';
    };

    // What is actually ON DISK. A template staged in this session is not — and deleting one that never
    // got there must not ask the store to remove it (it would answer "not found", which is a true
    // statement about a thing the user never created and a nonsense one to show them).
    storedTemplateIds = new Set(profiles.map(p => p.id));

    // What the list SHOWS: the stored templates, minus the ones staged for deletion, with the staged
    // edits laid over them, plus the staged new ones. The store on disk is untouched until Save Settings
    // calls commitTemplates() — so the screen shows what you will get, and Cancel really cancels.
    profiles = profiles
      .filter(p => !deletedTemplates.has(p.id))
      .map(p => (stagedTemplates.get(p.id) || {}).profile || p)
      .concat(
        [...stagedTemplates.values()]
          .map(s => s.profile)
          .filter(p => !profiles.some(existing => existing.id === p.id))
      );

    const profileById = new Map(profiles.map(p => [p.id, p]));

    /** A staged template has no descriptor from main yet — synthesise the one the rows need. */
    const templateDescriptor = (p) => {
      const baseId = p.backendId || LEGACY_TEMPLATE_BASE;   // no backendId -> a record from before #161
      const base = builtins.find(b => b.id === baseId);
      return {
        id: p.id,
        label: p.name,
        isProfile: true,
        status: base && base.status === 'ready' ? 'ready' : 'planned',
        baseId,
        baseLabel: base ? base.label : baseId,
        icon: p.icon || null,
        colour: p.icon || 'default',
        caveat: base ? undefined : `Its backend (${p.backendId}) is not available, so this template cannot start.`,
      };
    };

    const stagedIds = new Set([...stagedTemplates.keys()]);
    const profileBackends = profiles.map(p => {
      const fromMain = backends.find(b => b.id === p.id && b.isProfile);
      // A staged edit must render its NEW name/base, not the one still on disk.
      return (fromMain && !stagedIds.has(p.id)) ? fromMain : templateDescriptor(p);
    });

    // Everything the rest of this function reasons about: built-ins plus the templates AS SHOWN.
    backends = builtins.concat(profileBackends);
    mountedBackends = new Map(backends.map(b => [b.id, b]));
    const readyBackends = backends.filter(b => b.status === 'ready');
    const templatesDirty = stagedTemplates.size > 0 || deletedTemplates.size > 0;

    // --- project scope: only the launch defaults cascade down; enable + default target are global.
    if (isProject) {
      // "Use global default" is checked while the project stores no own backendDefaults — then the
      // controls show the inherited values, disabled (same convention as the other project fields).
      //
      // One PANE per backend since #490, holding that backend's defaults and its own resources. The panes
      // are `.settings-cat` sections like every other category; what the settings panel cannot write down
      // is the nav entries that reach them, because the backend list arrives here — hence `onBackendPanes`.
      //
      // One pane per CLI since #761: the modes of a CLI share a pane under the owner's id, and a mode that
      // is switched off draws no section (none enabled: all of them, D15). Nothing navigates to a mode's id.
      const cliGroups = backendModes.cliGroups(backends).filter(g => g.modes.length > 1);
      const modeIds = new Set(cliGroups.flatMap(g => g.ids));
      const groupOf = new Map(cliGroups.map(g => [g.owner.id, g]));
      const panes = readyBackends.filter(b => !modeIds.has(b.id) || groupOf.has(b.id));
      const modesOf = (b) => {
        const g = groupOf.get(b.id);
        if (!g) return null;
        const on = g.ids.filter(id => (backends.find(x => x.id === id) || {}).enabled);
        return { group: g, shown: new Set(on.length ? on : g.ids), all: backends };
      };
      box.innerHTML = panes
        .map(b => backendPane(b, mergedOwnDefaults(), inheritedDefaults, ctx.projectPath, modesOf(b)))
        .join('');
      bindResourceCopy(box);
      bindLazyResources(box, ctx.projectPath || null);
      // A pane reads its resources the first time it is SHOWN, not before anyone looked (#472). Opening
      // the disclosure is what fetches them (`bindLazyResources` listens for `toggle`), so entering the
      // pane opens it — one backend's walk of the filesystem, never every backend's at once.
      box.addEventListener('settings-cat-shown', (e) => {
        const details = e.target.querySelector && e.target.querySelector('details.backend-resources');
        if (details && !details.open) details.open = true;
      });
      box.addEventListener('input', (e) => recordDefault(e.target));
      box.addEventListener('change', (e) => {
        // Un-checking "use global default" starts an override at the value currently shown; re-checking
        // it drops the override, so the option follows the global default again from now on.
        const cb = e.target.closest && e.target.closest('.backend-inherit-cb');
        if (cb) {
          const input = box.querySelector(`.backend-default-input[data-backend="${CSS.escape(cb.dataset.backend)}"][data-opt="${CSS.escape(cb.dataset.opt)}"]`);
          if (input) input.disabled = cb.checked;
          if (cb.checked) { clearOverride(cb.dataset.backend, cb.dataset.opt); showInherited(input); }
          else if (input) recordDefault(input);
          return;
        }
        recordDefault(e.target);
      });
      // A launch here reads global ⊕ this project's own overrides — what the spawn path reads.
      // Each scope is layered through the launch readers' function (a driver reads the owner's shared values),
      // then the project's over the global, per option (#761).
      const byIdAll = new Map(backends.map(b => [b.id, b]));
      bindSourcePreviews(box, ctx.projectPath || null, (bid) => {
        const b = byIdAll.get(bid) || { id: bid };
        return { ...appToolLayerOf(b), ...backendModes.launchLayer(inheritedDefaults, b, byIdAll), ...backendModes.launchLayer(mergedOwnDefaults(), b, byIdAll) };
      });
      root.replaceChildren(box);
      paintIcons(box);
      if (typeof ctx.onBackendPanes === 'function') {
        ctx.onBackendPanes(panes.map(b => ({
          id: b.id,
          label: b.label,
          icon: b.icon || b.colour || b.id,
          monogram: b.monogram || null,
          overrides: overrideCount(b, mergedOwnDefaults(), groupOf.get(b.id)),
        })));
      }
      return;
    }

    // --- global scope: the full manage UI.
    const enabledMap = ((ctx.settings || {}).backendEnabled) || {};
    const isEnabled = (b) => {
      if (b.status !== 'ready') return false;
      if (enabledMap[b.id] !== undefined) return !!enabledMap[b.id];
      return !!b.enabled;
    };
    // The live map is seeded from the stored state when the panel opens. A re-mount inside the same settings
    // session (Back from a gear page, a staged template) keeps what the user switched, and the target with it.
    if (!mountedGlobal) {
      liveEnabled = {};
      livePickerModes = { ...(((ctx.settings || {}).pickerModeByBackend) || {}) };
    } else if (liveLaunchTarget) defaultLaunchTarget = liveLaunchTarget;
    for (const b of builtins) if (b.status === 'ready' && liveEnabled[b.id] === undefined) liveEnabled[b.id] = isEnabled(b);

    // One row per CLI (#761): the modes of a CLI share the owner's row; a planned built-in keeps a row of its own.
    const groups = backendModes.cliGroups(builtins);
    const groupByOwner = new Map(groups.map(g => [g.owner.id, g]));
    const ownerOnly = (g) => Object.fromEntries(g.ids.map(id => [id, id === g.owner.id]));
    const groupOn = (g) => g.ids.some(id => liveEnabled[id] === true);
    // What the mode badge shows: the enabled modes; while the toggle is off, the mode it would switch back on (D14).
    const shownChoice = (g) => backendModes.choiceFor(g, liveEnabled)
      || backendModes.choiceFor(g, rememberedModes[g.owner.id] || ownerOnly(g));
    // The picker default (#761 E6 d) is offered only while more than one mode of the CLI is on.
    const pickerModesOn = (g) => g.modes.filter(m => liveEnabled[m.id] === true);
    const pickerLabel = (g) => {
      const id = backendModes.pickerModeOf(g, livePickerModes[g.owner.id], liveEnabled);
      const mode = g.modes.find(m => m.id === id);
      return `Picker: ${mode ? mode.label : ''}`;
    };
    // The mode badge and the picker-default badge (#761 E6, the owner's second look): a pill that names the current
    // choice and opens a popover with the choices side by side, the session line's idle chooser in the settings
    // window. A combination the choices cannot offer (three modes and up) is the badge's text, with no choice marked,
    // and is never rewritten by opening the page (D13). The mode badge is disabled while the CLI's toggle is off (D14).
    const modeBadgeHtml = (g, on) => {
      const shown = shownChoice(g);
      return `<span class="backend-badge-anchor">
          <button type="button" class="conversation-bg-chip backend-mode-badge" data-group="${esc(g.owner.id)}"
                  aria-haspopup="dialog" aria-expanded="false" title="Mode of ${esc(g.owner.label)}. Click to change it."
                  aria-label="Mode of ${esc(g.owner.label)}: ${esc(shown ? shown.label : '')}" ${on ? '' : 'disabled'}>${esc(shown ? shown.label : '')}</button>
        </span>`;
    };
    const pickerBadgeHtml = (g) => {
      const shown = pickerModesOn(g).length > 1;
      return `<span class="backend-badge-anchor backend-picker-anchor" ${shown ? '' : 'hidden'}>
          <button type="button" class="conversation-bg-chip backend-picker-badge" data-group="${esc(g.owner.id)}"
                  aria-haspopup="dialog" aria-expanded="false"
                  title="Which mode the New Session list starts for ${esc(g.owner.label)}. Click to change it."
                  aria-label="Default in the picker for ${esc(g.owner.label)}: ${esc(pickerLabel(g))}">${esc(pickerLabel(g))}</button>
        </span>`;
    };

    // Same affordance as the launch picker's gear: this icon means "configure this backend".
    const gearBtn = (b) => `
      <button type="button" class="backend-gear" data-act="configure" data-id="${esc(b.id)}"
              title="Launch defaults for ${esc(b.label)}" aria-label="Launch defaults for ${esc(b.label)}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>`;

    // A CLI's row: the owner's face and a line per mode that is not installed; then, with more than one mode, the
    // mode badge and the picker-default badge, the toggle and the gear last. A planned built-in is passed as
    // `{ owner, modes: [] }`.
    const cliRow = (g) => {
      const b = g.owner;
      const ready = b.status === 'ready';
      const on = ready && groupOn(g);
      const multi = g.modes.length > 1;
      const missing = ready ? g.modes
        .map(m => ({ m, d: m.id === b.id ? b : g.drivers.find(x => x.id === m.id) }))
        .filter(x => x.d && x.d.available === false && x.d.unavailableReason) : [];
      return `
        <div class="settings-field backend-row ${ready ? '' : 'backend-row-planned'}" data-backend-row="${esc(b.id)}">
          <div class="settings-field-info">
            <div class="settings-field-header">
              <span class="backend-icon-slot" data-icon="${esc(b.colour || b.id)}" data-size="20" ${b.monogram ? `data-monogram="${esc(b.monogram)}"` : ''}></span>
              <span class="settings-label">${esc(b.label)}</span>
              ${ready ? '<span class="backend-pill">built-in</span>' : '<span class="backend-pill soon">Coming soon</span>'}
              ${ready && b.available === false ? '<span class="backend-pill missing">not installed</span>' : ''}
            </div>
            <div class="settings-description">${esc(b.description || '')}</div>
            ${multi ? `<span class="visually-hidden backend-mode-labels" aria-hidden="true">${g.drivers.map(d => esc(d.label || d.id)).join(', ')}</span>` : ''}
            ${missing.map(x =>
              `<div class="settings-description backend-unavailable">${multi ? `${esc(x.m.label)}: ` : ''}${esc(x.d.unavailableReason)}</div>`).join('')}
          </div>
          <div class="settings-field-control">
            ${ready && multi ? modeBadgeHtml(g, on) + pickerBadgeHtml(g) : ''}
            ${ready
              ? `<label class="settings-toggle"><input type="checkbox" class="backend-cli-toggle" data-group="${esc(b.id)}" aria-label="Enable ${esc(b.label)}" ${on ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>`
              : '<span class="backend-planned-note">not built yet</span>'}
            ${ready ? gearBtn(b) : ''}
          </div>
        </div>`;
    };
    const listRows = () => builtins.map(b => {
      if (b.status !== 'ready') return cliRow({ owner: b, drivers: [], modes: [], ids: [b.id] });
      const g = groupByOwner.get(b.id);
      return g ? cliRow(g) : '';   // a mode of a CLI is drawn in its owner's row
    }).join('');

    // Say what the template actually runs. It used to read "Claude Code on an alternative endpoint" for
    // every profile, which was true only because Claude was the only base there could be (#161).
    const templateBlurb = (b, p) => {
      if (b.status !== 'ready') return b.caveat || 'This template cannot start.';
      const base = b.baseLabel || 'Claude Code';
      const redirected = p && p.env && p.env.ANTHROPIC_BASE_URL;
      return redirected ? `${base} on an alternative endpoint` : `${base} with your own defaults`;
    };

    const profileRow = (b) => {
      const p = profileById.get(b.id);
      const auth = authRefOf(p);
      return `
        <div class="settings-field backend-row" data-profile-row="${esc(b.id)}">
          <div class="settings-field-info">
            <div class="settings-field-header">
              <span class="backend-icon-slot" data-icon="${esc(b.icon || b.id)}" data-size="20"></span>
              <span class="settings-label">${esc(b.label)}</span>
              <span class="backend-pill default-pill" data-for="${esc(b.id)}" hidden>default</span>
              ${stagedIds.has(b.id) ? '<span class="backend-pill soon">not saved yet</span>' : ''}
            </div>
            <div class="settings-description">${esc(templateBlurb(b, p))}${auth ? ` · <code>${esc(auth)}</code>` : ''}</div>
          </div>
          <div class="settings-field-control">
            <!-- No gear here. A template's launch options live in the template itself, edited in its own
                 dialog — a second page writing them into the settings blob would give one thing two
                 homes and two save buttons, which is exactly what it had. -->
            <button type="button" class="backend-btn" data-act="default" data-id="${esc(b.id)}">Set default</button>
            <button type="button" class="backend-btn" data-act="edit" data-id="${esc(b.id)}">Edit</button>
            <button type="button" class="backend-btn danger" data-act="delete" data-id="${esc(b.id)}">Delete</button>
          </div>
        </div>`;
    };

    box.innerHTML = `
      <div class="settings-section">
        <div class="settings-section-title backend-defaults-head">
          <span>Built-in</span>
          ${capabilityMatrixButtonHtml()}
        </div>
        ${listRows()}
      </div>

      <div class="settings-section">
        <div class="settings-section-title">Templates</div>
        ${templatesDirty ? '<div class="settings-notice backend-caveat">Your template changes are applied when you save your settings.</div>' : ''}
        ${profileBackends.length
          ? profileBackends.map(profileRow).join('')
          : `<div class="settings-field">${shortNoteHtml('No templates yet; start one from the list below.',
              'A template is a named set of defaults for a backend — <em>Codex with this model and sandbox</em>, or <em>Claude Code pointed at another endpoint</em>.', 'settings-description')}</div>`}
      </div>

      <div class="settings-section">
        <div class="settings-section-title">New template</div>
        <div class="backend-template-chips" id="sv-backend-templates">
          ${(window.BACKEND_PRESETS || []).map(p => `
            <button type="button" class="backend-chip" data-preset="${esc(p.id)}">
              <span class="backend-icon-slot" data-icon="${esc(p.icon || p.id)}" data-size="18"></span>${esc(p.name)}
            </button>`).join('')}
          <button type="button" class="backend-chip backend-chip-blank" data-preset="">+ New (blank)</button>
        </div>
      </div>

      <div class="settings-section">
        <div class="settings-field">
          <div class="settings-field-info">
            <div class="settings-field-header"><span class="settings-label">Default for new sessions</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
            <div class="settings-description">What a plain new-session action launches.</div>
            <div class="settings-more">Only enabled backends and the templates that run on them are listed.</div>
            <div class="settings-notice backend-caveat" id="sv-no-backend-warning" hidden>No backend is enabled — nothing can be launched until you switch one on. Your existing sessions stay visible and searchable.</div>
          </div>
          <div class="settings-field-control">
            <select class="settings-select" id="sv-default-launch-target"></select>
          </div>
        </div>
      </div>

      `;

    root.replaceChildren(box);
    paintIcons(box);

    bindCapabilityMatrix(box);

    // --- the per-CLI page (gear) -------------------------------------------------------------
    // Only ONE CLI's inputs are in the DOM at a time, so the Save button can no longer read the
    // others off the page. Edits are therefore recorded as they happen (`pendingDefaults`) and merged
    // over the stored blob at save time — otherwise opening Claude's page and saving would wipe Codex's
    // defaults, which is the sort of quiet data loss a settings screen must never do.
    function openBackendPage(clickedId) {
      const clicked = backends.find(b => b.id === clickedId);
      if (!clicked) return;
      // The gear of either mode of a CLI opens the CLI's one page (#761); a backend with no twin is its own.
      const group = backendModes.cliGroups(backends).find(g => g.ids.includes(clickedId));
      const modal = group && group.modes.length > 1 ? group : null;
      const backend = modal ? modal.owner : clicked;
      const bySummarise = ctx.fieldValue('handoffPromptByBackend', {}) || {};
      const byRead = ctx.fieldValue('handoffReadPromptByBackend', {}) || {};
      const byPlan = ctx.fieldValue('planPromptByBackend', {}) || {};
      const extrasOf = (b) => promptOverridesHtml(
        b,
        { summarise: bySummarise[b.id], read: byRead[b.id], plan: byPlan[b.id] },
        {
          summarise: ctx.fieldValue('handoffPrompt', ''),
          read: ctx.fieldValue('handoffReadPrompt', ''),
          plan: ctx.fieldValue('planPrompt', ''),
        },
      ) + integrationsHtml(b, ctx);
      let modes = null;
      if (modal) {
        // A mode that is switched off draws no section; with none switched on every section shows, so a
        // switched-off CLI stays editable (D15). Hidden values stay in `pendingDefaults` / the stored blob.
        const on = modal.ids.filter(id => isEnabledLive(backends.find(b => b.id === id)));
        const perMode = {};
        for (const id of modal.ids) perMode[id] = extrasOf(backends.find(b => b.id === id));
        modes = { group: modal, shown: new Set(on.length ? on : modal.ids), extras: perMode };
      }
      const extras = (modal ? '' : extrasOf(backend)) + resourcesShell(backend, 'Global resources');
      const page = document.createElement('div');
      page.className = 'backends-panel';
      page.innerHTML = launchDefaultsPage(backend, mergedDefaults(), false, extras, modes);
      root.replaceChildren(page);
      paintIcons(page);

      // The matrix answers "can THIS one do X", which is the question someone on a single backend's page
      // is already asking — and the neighbouring column is the answer, so it opens unfiltered (#446).
      bindCapabilityMatrix(page);
      bindResourceCopy(page);
      bindLazyResources(page, null);
      page.addEventListener('click', (e) => {
        if (e.target.closest('[data-act="back"]')) mount(root, { ...ctx, keepPending: true });
      });
      // Env rows: add / remove / edit. Recorded as they happen, like every other edit on this page, so a
      // Save from anywhere in the settings dialog carries them.
      page.addEventListener('click', (e) => {
        const add = e.target.closest('.bde-env-add');
        if (add) {
          readBackendEnvFromDom(page);
          const bid = add.dataset.backend;
          const env = pendingBackendEnv[bid] || (pendingBackendEnv[bid] = {});
          let n = 1;
          while (env[`NEW_VAR_${n}`] !== undefined) n++;
          env[`NEW_VAR_${n}`] = '';
          const box = page.querySelector(`.backend-env-rows[data-env-for="${CSS.escape(bid)}"]`);
          const backend = backends.find(b => b.id === bid);
          if (box && backend) {
            const section = document.createElement('div');
            section.innerHTML = backendEnvSection(backend);
            box.replaceWith(section.querySelector('.backend-env-rows'));
          }
          return;
        }
        const remove = e.target.closest('.bde-env-remove');
        if (remove) {
          const row = remove.closest('.backend-env-row');
          row.remove();
          readBackendEnvFromDom(page);
        }
      });
      window.modelChoices.bind(page);
      page.addEventListener('input', (e) => {
        recordDefault(e.target);
        recordPromptOverride(e.target);
        if (e.target.classList && (e.target.classList.contains('bde-env-key') || e.target.classList.contains('bde-env-value'))) {
          readBackendEnvFromDom(page);
        }
      });
      page.addEventListener('change', (e) => {
        // Same rule as the project scope (#149), one level up (#163): un-ticking "use the backend's
        // default" starts an override at the value currently shown; re-ticking it REMOVES the option
        // from the blob, so it follows the backend's own default again — now and after we change it.
        const cb = e.target.closest && e.target.closest('.backend-inherit-cb');
        if (cb) {
          const input = page.querySelector(`.backend-default-input[data-backend="${CSS.escape(cb.dataset.backend)}"][data-opt="${CSS.escape(cb.dataset.opt)}"]`);
          if (input) input.disabled = cb.checked;
          if (cb.checked) { clearOverride(cb.dataset.backend, cb.dataset.opt); showInherited(input); }
          else if (input) recordDefault(input);
          return;
        }
        recordDefault(e.target);
        recordPromptOverride(e.target);
      });
      // What a launch of that id would read: the same layering function the launch readers call, over the
      // FULL descriptor list, so a driver's preview sees the values stored once under its owner (#761).
      const byId = new Map(backends.map(b => [b.id, b]));
      bindSourcePreviews(page, null, (bid) => {
        const b = byId.get(bid) || { id: bid };
        return { ...appToolLayerOf(b), ...backendModes.launchLayer(mergedDefaults(), b, byId) };
      });
    }

    window.modelChoices.bind(box);

    box.addEventListener('click', (e) => {
      const gear = e.target.closest('.backend-gear');
      if (gear) { e.preventDefault(); openBackendPage(gear.dataset.id); }
    });

    // The one "default" marker: a select over ready && enabled backends/profiles. Rebuilt whenever
    // an enable toggle flips so a disabled backend can never stay the default target.
    const select = box.querySelector('#sv-default-launch-target');
    // `want` is a target the caller just moved (a mode change, D6); it is kept when it is launchable.
    function rebuildSelect(want) {
      const eligible = backends.filter(b => b.status === 'ready' && isEnabledLive(b));
      const keep = want || select.value || defaultLaunchTarget;
      // Fall back to the first LAUNCHABLE backend, not to a hardcoded 'claude' — Claude can be disabled
      // now (#162), and a default that points at a disabled backend is a spawn that gets refused.
      const target = eligible.some(b => b.id === keep) ? keep : (eligible[0] ? eligible[0].id : '');
      select.innerHTML = eligible.length
        ? eligible.map(b =>
          `<option value="${esc(b.id)}" ${b.id === target ? 'selected' : ''}>${esc(b.label)}${b.isProfile ? '' : ' (built-in)'}</option>`
        ).join('')
        : '<option value="">No backend is enabled</option>';
      box.querySelectorAll('.default-pill').forEach(pill => {
        pill.hidden = pill.dataset.for !== select.value;
      });
      // Turning off every backend leaves nothing to launch. Say it here, where the switch was flipped.
      const warn = box.querySelector('#sv-no-backend-warning');
      if (warn) warn.hidden = eligible.length > 0;
    }
    // Live enabled state = `liveEnabled`. A TEMPLATE has no toggle of its own: it follows the backend it
    // runs on (#162) — a driver base included, since every ready built-in id is in the map.
    function isEnabledLive(b) {
      if (liveEnabled[b.id] !== undefined) return liveEnabled[b.id];
      if (b.isProfile) {
        const baseId = b.baseId || LEGACY_TEMPLATE_BASE;
        return liveEnabled[baseId] !== undefined ? liveEnabled[baseId] : true;
      }
      return isEnabled(b);
    }
    // Snapshot the list-level target into module state on every change, so a save that happens while a
    // gear page is open (i.e. with this list not in the DOM) still knows it. `liveEnabled` needs no
    // snapshot: it IS the state.
    function snapshotList() {
      // `select.value` IS the resolved answer: rebuildSelect() runs first and lands it on the stored
      // default when that is still launchable, on the first launchable backend when it is not, and on ''
      // when nothing is. Reaching past it to the raw stored `defaultLaunchTarget` — as this did — is what
      // let a disabled backend survive as the target: the select showed Codex and the save wrote Claude.
      liveLaunchTarget = select.value;
      mountedGlobal = true;
    }

    rebuildSelect();
    snapshotList();
    select.addEventListener('change', () => { rebuildSelect(); snapshotList(); });
    // Repaints a CLI row's badges and toggle in place, so a badge that has the focus keeps it.
    function paintGroupControls(g) {
      const row = box.querySelector(`.backend-row[data-backend-row="${CSS.escape(g.owner.id)}"]`);
      if (!row) return;
      const on = groupOn(g);
      const toggle = row.querySelector('.backend-cli-toggle');
      if (toggle) toggle.checked = on;
      const badge = row.querySelector('.backend-mode-badge');
      if (badge) {
        const shown = shownChoice(g);
        badge.textContent = shown ? shown.label : '';
        badge.setAttribute('aria-label', `Mode of ${g.owner.label}: ${badge.textContent}`);
        badge.disabled = !on;
      }
      const anchor = row.querySelector('.backend-picker-anchor');
      if (anchor) {
        anchor.hidden = pickerModesOn(g).length < 2;
        const pb = anchor.querySelector('.backend-picker-badge');
        pb.textContent = pickerLabel(g);
        pb.setAttribute('aria-label', `Default in the picker for ${g.owner.label}: ${pb.textContent}`);
      }
    }
    // A CLI's toggle or mode choice writes `liveEnabled` for the group's ids, moves the default target along
    // when it pointed at a mode that is now off (D6), then repaints the row's controls and the target select.
    function applyGroupState(g, next) {
      Object.assign(liveEnabled, next);
      const moved = backendModes.targetAfterModeChange(select.value, g, next);
      paintGroupControls(g);
      rebuildSelect(moved);
      snapshotList();
    }

    // One popover at a time: `.conversation-bg-pop` with the choices in `.conversation-idle-choices`, the current one
    // `aria-pressed`. A pick applies and closes; Escape, a click outside, a second click on the badge, a scroll or a
    // resize closes and hands the focus back to the badge (the session line's #832 pattern); focus moving on to
    // anything else closes it without taking the focus back. It lives on
    // `document.body` with `position: fixed`, placed from the badge's rect: inside the row the settings list clipped it.
    let openPop = null;   // { pop, badge, onDown, onMove, onFocusOut }
    function closeRowPop(refocus) {
      if (!openPop) return;
      const { pop, badge, onDown, onMove, onFocusOut } = openPop;
      openPop = null;
      pop.remove();
      badge.removeEventListener('focusout', onFocusOut);
      badge.setAttribute('aria-expanded', 'false');
      const doc = box.ownerDocument;
      doc.removeEventListener('mousedown', onDown, true);
      doc.removeEventListener('scroll', onMove, true);
      if (doc.defaultView) doc.defaultView.removeEventListener('resize', onMove);
      if (refocus && badge.isConnected) badge.focus();
    }
    // Below the badge and right-aligned to it; above it when below would leave the viewport; clamped horizontally.
    function placeRowPop(pop, badge) {
      const doc = box.ownerDocument;
      const win = doc.defaultView || {};
      const vw = doc.documentElement.clientWidth || win.innerWidth || 0;
      const vh = doc.documentElement.clientHeight || win.innerHeight || 0;
      const r = badge.getBoundingClientRect();
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      const GAP = 6;
      const EDGE = 8;
      let left = r.right - w;
      if (vw) left = Math.max(EDGE, Math.min(left, vw - w - EDGE));
      let top = r.bottom + GAP;
      if (vh && top + h > vh - EDGE && r.top - GAP - h >= EDGE) top = r.top - GAP - h;
      pop.style.left = left + 'px';
      pop.style.top = top + 'px';
    }
    function openRowPop(badge, g, kind) {
      closeRowPop(false);
      const doc = box.ownerDocument;
      const pop = doc.createElement('div');
      pop.className = 'conversation-bg-pop backend-badge-pop';
      pop.tabIndex = -1;
      pop.setAttribute('role', 'dialog');
      const head = doc.createElement('div');
      head.className = 'conversation-bg-head';
      const row = doc.createElement('div');
      row.className = 'conversation-idle-choices';
      const choice = (label, attr, value, pressed) => {
        const c = doc.createElement('button');
        c.type = 'button';
        c.className = 'new-session-secondary-btn conversation-bg-btn';
        c.dataset[attr] = value;
        c.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        c.textContent = label;
        row.appendChild(c);
      };
      if (kind === 'mode') {
        head.textContent = 'Mode';
        pop.setAttribute('aria-label', `Mode of ${g.owner.label}`);
        const shown = shownChoice(g);
        for (const c of backendModes.modeChoices(g)) {
          choice(c.label, 'choice', c.value, !!shown && !shown.readOnly && shown.value === c.value);
        }
      } else {
        head.textContent = 'Default in the picker';
        pop.setAttribute('aria-label', `Default in the picker for ${g.owner.label}`);
        const current = backendModes.pickerModeOf(g, livePickerModes[g.owner.id], liveEnabled);
        for (const m of pickerModesOn(g)) choice(m.label, 'pickerMode', m.id, m.id === current);
      }
      pop.append(head, row);
      if (kind === 'mode' && shownChoice(g) && shownChoice(g).readOnly) {
        const note = doc.createElement('div');
        note.className = 'conversation-idle-info';
        note.textContent = `Enabled now: ${shownChoice(g).label}. Pick a mode to change it.`;
        pop.appendChild(note);
      }
      pop.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        closeRowPop(true);
      });
      pop.addEventListener('click', (e) => {
        const c = e.target.closest('button');
        if (!c) return;
        if (c.dataset.choice !== undefined) applyGroupState(g, backendModes.enabledForChoice(g, c.dataset.choice));
        else livePickerModes[g.owner.id] = c.dataset.pickerMode;
        paintGroupControls(g);
        closeRowPop(true);
      });
      const onDown = (e) => {
        if (pop.contains(e.target) || e.target === badge) return;
        closeRowPop(true);
      };
      // A scroll anywhere but inside the popover, and a resize, would leave it floating away from its badge.
      const onMove = (e) => {
        if (e && e.type === 'scroll' && e.target && e.target.nodeType === 1 && pop.contains(e.target)) return;
        closeRowPop(true);
      };
      // Focus that moves on to something that is neither the popover nor its badge (Tab to the gear, then Enter)
      // closes it, so no popover is left behind. A focusout with no new target (the window lost focus) keeps it.
      const onFocusOut = (e) => {
        const to = e.relatedTarget;
        if (!to || pop.contains(to) || to === badge) return;
        closeRowPop(false);
      };
      pop.addEventListener('focusout', onFocusOut);
      badge.addEventListener('focusout', onFocusOut);
      doc.addEventListener('mousedown', onDown, true);
      doc.body.appendChild(pop);
      placeRowPop(pop, badge);
      badge.setAttribute('aria-expanded', 'true');
      openPop = { pop, badge, onDown, onMove, onFocusOut };
      doc.addEventListener('scroll', onMove, true);
      if (doc.defaultView) doc.defaultView.addEventListener('resize', onMove);
      (pop.querySelector('[aria-pressed="true"]') || pop.querySelector('button') || pop).focus();
    }
    box.addEventListener('click', (e) => {
      const badge = e.target && e.target.closest && e.target.closest('.backend-mode-badge, .backend-picker-badge');
      if (!badge || badge.disabled) return;
      const g = groupByOwner.get(badge.dataset.group);
      if (!g) return;
      if (openPop && openPop.badge === badge) { closeRowPop(true); return; }
      openRowPop(badge, g, badge.classList.contains('backend-mode-badge') ? 'mode' : 'picker');
    });
    box.addEventListener('change', (e) => {
      const t = e.target;
      const g = t && t.dataset && groupByOwner.get(t.dataset.group);
      if (!g) return;
      if (t.classList.contains('backend-cli-toggle')) {
        if (t.checked) {
          applyGroupState(g, rememberedModes[g.owner.id] || ownerOnly(g));
        } else {
          rememberedModes[g.owner.id] = Object.fromEntries(g.ids.map(id => [id, liveEnabled[id] === true]));
          applyGroupState(g, Object.fromEntries(g.ids.map(id => [id, false])));
        }
      }
    });

    const refresh = () => mount(root, { ...ctx, keepPending: true });

    // The backends a template may RUN ON: the ready built-ins. A template on a template would be a
    // chain to resolve and buys nothing; a `planned` backend cannot run at all.
    // `endpointEnv` rides along: the editor offers its Endpoint fields only on a base that declares one,
    // and this projection is the only thing it ever sees of the backend (#212).
    const templateBases = builtins
      .filter(b => b.status === 'ready')
      .map(b => ({ id: b.id, label: b.label, configFields: b.configFields || [], endpointEnv: b.endpointEnv || null }));

    // Templates → editor. The result is STAGED, not written: Save Settings commits it, Cancel drops it.
    box.querySelector('#sv-backend-templates').addEventListener('click', async (e) => {
      const chip = e.target.closest('.backend-chip');
      if (!chip) return;
      const preset = (window.BACKEND_PRESETS || []).find(p => p.id === chip.dataset.preset);
      const taken = new Set(backends.map(b => b.id));
      // An Axis-A preset IS a bundle of ANTHROPIC_* endpoint variables (backend-presets.js), so it can
      // only run on a base that READS that family. Ask the descriptors which one does — that used to be
      // spelled `|| 'claude'`, which was right only for as long as Claude was the sole such backend
      // (#212). 'anthropic' here names an env-var family, not a backend.
      // A blank template carries no such bundle, so it just starts on the first launchable base.
      const presetBase = (templateBases.find(b => b.endpointEnv === ANTHROPIC_ENDPOINT_ENV) || {}).id || '';
      const seed = preset
        ? { name: preset.name, icon: preset.icon, env: Object.assign({}, preset.env), model: preset.model, haikuModel: preset.haikuModel, backendId: preset.backendId || presetBase }
        : { name: '', icon: 'anthropic', env: {}, model: '', haikuModel: '', backendId: firstLaunchableId() };
      const staged = await openEditor(seed, taken, templateBases);
      if (staged) {
        stagedTemplates.set(staged.profile.id, staged);
        deletedTemplates.delete(staged.profile.id);
        refresh();
      }
    });

    // Template actions.
    box.addEventListener('click', async (e) => {
      const btn = e.target.closest('.backend-row [data-act]');
      if (!btn) return;
      const id = btn.dataset.id;
      if (btn.dataset.act === 'edit') {
        const p = profileById.get(id);
        if (!p) return;
        const taken = new Set(backends.map(b => b.id).filter(x => x !== id));
        const seed = {
          id: p.id, name: p.name, icon: p.icon, env: p.env,
          backendId: p.backendId || LEGACY_TEMPLATE_BASE, options: p.options || {},   // pre-#161 record
        };
        const staged = await openEditor(seed, taken, templateBases);
        if (staged) {
          stagedTemplates.set(staged.profile.id, staged);
          refresh();
        }
      } else if (btn.dataset.act === 'delete') {
        const p = profileById.get(id);
        const go = await confirmDialog({
          title: `Delete “${p ? p.name : id}”?`,
          message: 'The template is removed when you save your settings. Sessions already started with it keep their history.',
          confirmLabel: 'Delete',
          cancelLabel: 'Cancel',
          tone: 'danger',
        });
        if (!go) return;
        // Staged, like everything else on this screen. It disappears from the list now; it leaves the
        // disk when Save Settings says so.
        //
        // ...unless it was never ON the disk. Creating a template and then deleting it again, both
        // before saving, is a no-op — the two stagings cancel out. Recording a delete for it would send
        // Save Settings looking for a record that was never written, and report "not found" about a thing
        // the user never created.
        stagedTemplates.delete(id);
        if (storedTemplateIds.has(id)) deletedTemplates.add(id);
        refresh();
      } else if (btn.dataset.act === 'default') {
        // The select is the single source of truth for the default marker; it is persisted with
        // Save Settings (defaultLaunchTarget) and mirrored into the profiles store there.
        select.value = id;
        rebuildSelect();
      }
    });
  }

  // Read the global-only keys back at save time. Returns null when the section never mounted, so a
  // save can't clobber the stored values with an empty object.
  // Read the global-only keys back at save time. Returns null when the Backends section was never
  // rendered in this settings session, so a save cannot clobber the stored values with an empty object.
  //
  // It used to decide that by looking for the default-target select IN THE DOM — but opening a backend's
  // gear page REPLACES the list, select and all. So hitting Save while a gear page was open returned
  // null, and settings-panel.js skipped every backend key: the option the user had just changed on that
  // page was silently discarded unless they happened to click "Backends" first. The panel's own state is
  // the source of truth now; the DOM is only where the current page's edits are read from (#163).
  function readGlobal(root) {
    if (!mountedGlobal) return null;
    // The live map, whether the list or a gear page is on screen (#163, #761).
    const backendEnabled = { ...liveEnabled };
    const select = root && root.querySelector('#sv-default-launch-target');
    readBackendEnvFromDom(root);
    const backendEnv = mergedBackendEnv();
    for (const [bid, env] of Object.entries(backendEnv)) {
      if (!env || !Object.keys(env).length) delete backendEnv[bid];
    }
    return {
      backendEnabled,
      // Both sides are already resolved to something launchable (see snapshotList): the select when the
      // list is on screen, the snapshot when a gear page replaced it. '' when nothing can launch, which
      // is the truth and must not be turned back into a backend id.
      defaultLaunchTarget: (select && select.value) || liveLaunchTarget,
      // Per CLI, the mode the New Session picker row starts with both modes on (#761 E6 d). The picker falls
      // back to the terminal mode for an id that is not, or no longer, an enabled mode (`pickerModeOf`).
      pickerModeByBackend: { ...livePickerModes },
      backendDefaults: readDefaults(root),
      backendEnv,
      handoffPromptByBackend: readPromptOverrides(root, 'summarise'),
      handoffReadPromptByBackend: readPromptOverrides(root, 'read'),
      planPromptByBackend: readPromptOverrides(root, 'plan'),
    };
  }

  // Per-backend prompt overrides, one `kind` at a time. Same rule as the launch defaults: only ONE
  // backend's page is in the DOM
  // at a time, so the stored blob is the source of truth and the open page is merged over it. An emptied
  // field is REMOVED (= "use the global prompt"), not stored as an empty string.
  function readPromptOverrides(root, kind) {
    const stored = (storedPromptOverrides[kind] || {});
    const pending = (pendingPromptOverrides[kind] || {});
    const out = { ...stored, ...pending };
    if (root) {
      root.querySelectorAll(`.backend-prompt-override[data-kind="${kind}"]`).forEach(el => {
        const id = el.dataset.backend;
        if (!id) return;
        const v = el.value.trim();
        if (v) out[id] = v; else delete out[id];
      });
    }
    for (const [id, v] of Object.entries(out)) if (!v) delete out[id];
    return out;
  }

  // backendDefaults.<backendId>.<optionId> — the GLOBAL scope's blob.
  //
  // The DOM only ever holds ONE CLI's page, so it is not the source of truth: the stored blob is,
  // with the edits made in this settings session merged over it. Reading the DOM alone would drop every
  // backend the user did not happen to have open when they hit Save.
  // Store ONLY what the user actually decided (#163). This used to write every option on the open page,
  // which pinned the shipped defaults into the user's settings the first time they hit Save — after
  // which no improved default could ever reach them again. Now an option with its "use the backend's
  // default" box ticked is REMOVED from the blob and resolved from `configFields.default` at launch.
  //
  // Values already on disk are left alone. They are indistinguishable from deliberate choices, and
  // silently dropping someone's settings is worse than carrying a few redundant ones.
  function readDefaults(root) {
    const merged = mergedDefaults();
    if (root) {
      root.querySelectorAll('.backend-inherit-cb').forEach(cb => {
        const bid = cb.dataset.backend;
        const opt = cb.dataset.opt;
        if (!bid || !opt) return;
        if (cb.checked) {                                  // follows the backend's default -> store nothing
          if (merged[bid]) delete merged[bid][opt];
          return;
        }
        const input = root.querySelector(`.backend-default-input[data-backend="${CSS.escape(bid)}"][data-opt="${CSS.escape(opt)}"]`);
        if (!input) return;
        if (!merged[bid]) merged[bid] = {};
        merged[bid][opt] = valueOfInput(input);            // '' and false are VALUES — stored as such
      });
      // A page rendered without the checkboxes (a read-only/disabled view) must not silently drop the
      // options it is showing.
      root.querySelectorAll('.backend-default-input').forEach(el => {
        const bid = el.dataset.backend;
        const opt = el.dataset.opt;
        if (!bid || !opt || el.disabled) return;
        if (root.querySelector(`.backend-inherit-cb[data-backend="${CSS.escape(bid)}"][data-opt="${CSS.escape(opt)}"]`)) return;
        if (!merged[bid]) merged[bid] = {};
        merged[bid][opt] = valueOfInput(el);
      });
    }
    for (const [bid, opts] of Object.entries(merged)) {
      if (!opts || !Object.keys(opts).length) delete merged[bid];
    }
    return merged;
  }

  // The PROJECT scope's blob: ONLY the options this project overrides (#149). Everything else must stay
  // absent, or the project would freeze a copy of today's global defaults and never see them change again.
  function readProjectDefaults(root) {
    const own = mergedOwnDefaults();
    if (root) {
      root.querySelectorAll('.backend-inherit-cb').forEach(cb => {
        const bid = cb.dataset.backend;
        const opt = cb.dataset.opt;
        if (!bid || !opt) return;
        if (cb.checked) {                              // inherits -> the project stores nothing for it
          if (own[bid]) delete own[bid][opt];
          return;
        }
        const input = root.querySelector(`.backend-default-input[data-backend="${CSS.escape(bid)}"][data-opt="${CSS.escape(opt)}"]`);
        if (!input) return;
        if (!own[bid]) own[bid] = {};
        own[bid][opt] = valueOfInput(input);
      });
    }
    for (const [bid, opts] of Object.entries(own)) {
      if (!opts || !Object.keys(opts).length) delete own[bid];
    }
    return own;
  }

  /** The project's OWN overrides ⊕ what was edited in this settings session. */
  function mergedOwnDefaults() {
    const out = {};
    for (const [bid, opts] of Object.entries(storedDefaults || {})) out[bid] = { ...opts };
    for (const [bid, opts] of Object.entries(pendingDefaults || {})) out[bid] = { ...(out[bid] || {}), ...opts };
    for (const [bid, opts] of Object.entries(clearedDefaults || {})) {
      for (const opt of Object.keys(opts)) if (out[bid]) delete out[bid][opt];
    }
    return out;
  }

  /** Mark an option as "inherit again" — it must be REMOVED from the project's blob, not set to ''. */
  function clearOverride(backendId, opt) {
    if (!backendId || !opt) return;
    if (pendingDefaults[backendId]) delete pendingDefaults[backendId][opt];
    if (!clearedDefaults[backendId]) clearedDefaults[backendId] = {};
    clearedDefaults[backendId][opt] = true;
  }

  function valueOfInput(el) {
    if (el.dataset.type === 'toggle') return !!el.checked;
    if (el.dataset.type === 'number') return el.value.trim() === '' ? '' : Number(el.value);
    return el.value;
  }

  function recordPromptOverride(el) {
    if (!el || !el.classList || !el.classList.contains('backend-prompt-override')) return;
    const id = el.dataset.backend;
    const kind = el.dataset.kind;
    if (!id || !kind) return;
    if (!pendingPromptOverrides[kind]) pendingPromptOverrides[kind] = {};
    pendingPromptOverrides[kind][id] = el.value.trim();   // '' -> dropped on read
  }

  function recordDefault(el) {
    if (!el || !el.classList || !el.classList.contains('backend-default-input')) return;
    const bid = el.dataset.backend;
    const opt = el.dataset.opt;
    if (!bid || !opt) return;
    if (clearedDefaults[bid]) delete clearedDefaults[bid][opt];   // editing it overrides it again
    if (!pendingDefaults[bid]) pendingDefaults[bid] = {};
    pendingDefaults[bid][opt] = valueOfInput(el);
  }

  /** stored (this scope) ⊕ everything edited since the panel mounted, MINUS what was handed back. */
  function mergedDefaults() {
    const out = {};
    for (const [bid, opts] of Object.entries(storedDefaults || {})) out[bid] = { ...opts };
    for (const [bid, opts] of Object.entries(pendingDefaults || {})) out[bid] = { ...(out[bid] || {}), ...opts };
    // #163: handing an option back to the backend's default must REMOVE it here too — otherwise a
    // re-ticked box would still be saved from the stored blob, and the option would never come loose.
    for (const [bid, opts] of Object.entries(clearedDefaults || {})) {
      for (const opt of Object.keys(opts)) if (out[bid]) delete out[bid][opt];
    }
    return out;
  }

  /**
   * Apply the staged template changes. Called by Save Settings — and ONLY by it.
   *
   * The editor used to write straight to the profiles store, and Delete removed a template there and
   * then. So one screen had two save buttons that meant different things, and Cancel undid one of them.
   * Now both paths stage, and this is where they land.
   *
   * Deletes go first: a rename that frees an id, followed by a new template claiming it, must not collide
   * with the row that is on its way out.
   *
   * Returns { ok, errors[] }. A failure is reported, not swallowed — a template the user believes they
   * saved and that never reached the disk is the worst outcome of the three.
   */
  async function commitTemplates() {
    const errors = [];
    if (!window.api || !window.api.profiles) return { ok: true, errors };

    for (const id of deletedTemplates) {
      // Only ever ask the store to remove something the store actually has. A template created and
      // deleted again within one settings session never reached it — the staging cancels out, and asking
      // anyway would report "not found" about a record the user never created.
      if (!storedTemplateIds.has(id)) continue;
      try {
        const res = await window.api.profiles.delete(id);
        if (res && res.ok === false) errors.push(`${id}: ${res.error || 'could not be deleted'}`);
      } catch (err) {
        errors.push(`${id}: ${(err && err.message) || err}`);
      }
    }

    for (const { profile, allowSecrets } of stagedTemplates.values()) {
      try {
        const res = await window.api.profiles.save(profile, !!allowSecrets);
        if (!res || res.ok === false) errors.push(`${profile.name}: ${(res && res.error) || 'could not be saved'}`);
      } catch (err) {
        errors.push(`${profile.name}: ${(err && err.message) || err}`);
      }
    }

    stagedTemplates = new Map();
    deletedTemplates = new Set();
    return { ok: errors.length === 0, errors };
  }

  window.backendsPanel = { mount, readGlobal, readProjectDefaults, openEditor, commitTemplates, refreshAppTools };
})();
