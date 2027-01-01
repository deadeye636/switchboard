// Settings panel component
// Manages the global and project settings viewer UI.

(function () {
  const settingsViewer = document.getElementById('settings-viewer');
  const settingsViewerTitle = document.getElementById('settings-viewer-title');
  const settingsViewerBody = document.getElementById('settings-viewer-body');

  // Which panel is on screen right now. Anything deferred — Apply's rebuild (#177) — has to
  // check that the panel it was started for is still the one in front of the user before it
  // touches the DOM, or it reopens the settings over whatever came after it.
  let viewerGeneration = 0;
  // Owns the document-level listeners of the panel currently rendered (see openSettingsViewer).
  let viewerListeners = new AbortController();
  // The window is hidden, not closed (#175) — and since #365 this panel only ever runs in that
  // window, so there is no second answer to give.
  const viewerIsOpen = () => !document.hidden;

  // The category an Apply-rebuild has to come back to. It outlives one render on purpose: a project's
  // backend panes are built after main answers, so the category the user was on may not exist yet when
  // the rebuilt panel asks for it (#490). `addBackendNav` asks again once they do.
  let pendingCatRestore = null;
  function restoreCat(cat) {
    if (cat !== undefined) pendingCatRestore = cat || null;
    if (!pendingCatRestore) return;
    const btn = settingsViewerBody.querySelector(`.settings-nav-item[data-cat="${CSS.escape(pendingCatRestore)}"]`);
    if (!btn) return;   // not drawn yet — the next caller tries again
    btn.click();
    pendingCatRestore = null;
  }

  // #823 T7: a deep link to this window while it is open ({ cat, item }, from main). The handler belongs to the render
  // on screen (an Apply rebuild replaces it); the listener is bound once.
  // A goto that arrives while no render owns a handler (the window is loading or rebuilding) is kept in
  // `pendingGoto` and taken by the render once its handler is set (`takePendingGoto`); the last one wins.
  let settingsGotoHandler = null;
  let pendingGoto = null;
  function takePendingGoto() {
    if (!pendingGoto || !settingsGotoHandler) return;
    const goto = pendingGoto;
    pendingGoto = null;
    settingsGotoHandler(goto);
  }
  if (window.api && typeof window.api.onSettingsGoto === 'function') {
    window.api.onSettingsGoto((goto) => {
      if (settingsGotoHandler) settingsGotoHandler(goto);
      else pendingGoto = goto;
    });
  }

  function closeSettingsViewer() {
    viewerGeneration++;
    viewerListeners.abort();   // nothing of the closed panel keeps listening (see openSettingsViewer)
    // Put the window away. Hiding rather than closing keeps the renderer warm for the next open
    // (#175); window.close() would destroy it, and main cannot intercept that.
    //
    // The branch that restored the main window's terminal area was here, for when this panel was an
    // overlay inside it. That is gone with the overlay (#365): this page has nothing behind it.
    if (typeof window.api.hideSettingsWindow === 'function') window.api.hideSettingsWindow();
    else { try { window.close(); } catch {} }
  }

  // The project page's line about the documentation tools (#973); the words are lib/docs-status-text.js.
  // Writes into the line of the render that asked. A later render replaced that line, so its late answer is dropped.
  async function fillDocsStatus(projectPath, generation) {
    const line = settingsViewerBody.querySelector('#sv-docs-status');
    if (!line) return;
    let res = null;
    try { res = await window.api.getDocsStatus(projectPath); } catch { res = null; }
    if (viewerGeneration !== generation || !line.isConnected) return;
    line.textContent = docsStatusText(res);
  }

  async function openSettingsViewer(scope, projectPath) {
    settingsGotoHandler = null;   // the previous render's handler addresses a body that is being replaced
    viewerGeneration++;
    const renderGeneration = viewerGeneration;
    // Every render of the panel binds a few listeners to `document` (the click-away that
    // commits a colour). They outlive the DOM they were bound for — their closures keep the
    // whole replaced settings form alive — and the panel is now re-rendered on every Apply,
    // not just when Settings is opened. One controller per render, aborted by the next, takes
    // them all with it.
    viewerListeners.abort();
    viewerListeners = new AbortController();
    const listenerSignal = viewerListeners.signal;
    const isProject = scope === 'project';
    const settingsKey = isProject ? 'project:' + projectPath : 'global';
    const current = (await window.api.getSetting(settingsKey)) || {};
    const globalSettings = isProject ? ((await window.api.getSetting('global')) || {}) : {};
    // Backends that leave the refresh to their own runtime say so (#861): the section names them, so Keep warm is not read as ours.
    let runtimeWarm = [];
    try { runtimeWarm = (await window.api.agent?.idleMaintenanceRuntimeWarm?.()) || []; } catch { /* the note is optional */ }
    // Project tags (#98) live in their own store, not the settings blob. Load the
    // current chips so the editor can seed itself; saved back via projectTagsSet.
    // Existing chips carry their stored color (may differ from the deterministic
    // default when the user recolored them via the picker, #98).
    const projectTagsData = isProject
      ? ((await window.api.projectTagsGet(projectPath).catch(() => [])) || [])
      : [];
    // All tags used across projects, with their stored colour — feeds the suggestion
    // combobox so existing tags are reused rather than retyped (#98 follow-up, #134).
    // Suggestions come from the tag definitions (#138), not from what is currently
    // assigned — a tag created in settings and never used must still be offered.
    // Hidden and disabled tags are withheld: hidden means "keep it, stop showing it",
    // disabled means "not assignable".
    const allTagRows = isProject
      ? ((await window.api.projectTagsListAll().catch(() => [])) || [])
      : [];
    const allProjectTags = allTagRows
      .filter(r => r && r.tag && !r.hidden && !r.disabled)
      .map(r => ({ tag: r.tag, color: r.color || null }));
    // Deterministic tag hue, shared with session-tag chips (bookmarks-tags.js).
    const tagColor = (tag) => (window.bookmarksTags && typeof window.bookmarksTags.pickColor === 'function')
      ? window.bookmarksTags.pickColor(tag)
      : '#61afef';
    // The fixed chip palette for the recolor picker.
    const tagPalette = (window.bookmarksTags && Array.isArray(window.bookmarksTags.palette) && window.bookmarksTags.palette.length)
      ? window.bookmarksTags.palette
      : ['#e06c75', '#e5c07b', '#98c379', '#56b6c2', '#61afef', '#c678dd', '#d19a66'];

    // The tag management lists, their live-update push and the colour picker moved to
    // panels/settings-tags.js (#218). They are built per OPEN because the click-away listener must hang
    // off THIS open's AbortSignal — openSettingsViewer replaces the controller every time, and a stale
    // signal is already aborted, so the picker would never dismiss.
    const { initTagDefsSection, buildColorPopover } =
      window.settingsTags.create({ body: settingsViewerBody, tagColor, tagPalette, signal: listenerSignal });

    // The project tag chip editor moved to panels/settings-project-tags.js (#218, #98, #134). It is built
    // here, before the markup, because the chip markup is ITS — `renderTagChip` seeds the chip box below,
    // and the Add Project dialog in index.html renders its chips with the same function (#675). The
    // editor is wired further down, once the markup is in.
    const projectTags = isProject
      ? window.settingsProjectTags.create({
          body: settingsViewerBody,
          allProjectTags,
          tagColor,
          buildColorPopover,
          signal: listenerSignal,
        })
      : null;
    const renderTagChip = projectTags ? projectTags.renderTagChip : () => '';

    // The Maintenance section (export / import / rebuild) moved to panels/settings-maintenance.js
    // (#218). It takes `openSettingsViewer` as `reopen` because a successful import has to re-render
    // this form from the blob it just wrote.
    const { initMaintenanceSection } =
      window.settingsMaintenance.create({ body: settingsViewerBody, reopen: openSettingsViewer });


    const shortName = isProject
      ? projectPath.split('/').filter(Boolean).slice(-2).join('/')
      : 'Global';

    const titleName = isProject && typeof current.displayName === 'string' && current.displayName.trim()
      ? current.displayName.trim()
      : shortName;
    settingsViewerTitle.textContent = (isProject ? 'Project Settings — ' : 'Global Settings — ') + titleName;

    // Opened from a worktree, this screen is about the PROJECT — a worktree has no settings of its own
    // and reads its project's (#593), so the scope is resolved before the window loads. Saying so is the
    // difference between "the right screen" and "a screen with someone else's name on it": the row that
    // was clicked said one name, and the title says another. `textContent` above wipes the element's
    // children on every render, so this appends afterwards rather than being merged into the string.
    const fromWorktree = isProject ? window.__SETTINGS_FROM_WORKTREE__ : null;
    if (fromWorktree) {
      const note = document.createElement('span');
      note.className = 'settings-hint settings-scope-note';
      note.textContent = `opened from the worktree ${fromWorktree} — a worktree has no settings of its own`;
      settingsViewerTitle.appendChild(note);
    }

    // Show settings viewer, hide others. Null-safe: the standalone settings
    // window (settings.html) has none of these main-app elements.
    ['placeholder', 'terminal-area', 'plan-viewer', 'stats-viewer', 'jsonl-viewer'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = 'none';
    });
    settingsViewer.style.display = 'flex';

    function useGlobalCheckbox(fieldName) {
      if (!isProject) return '';
      const useGlobal = current[fieldName] === undefined || current[fieldName] === null;
      return `<label class="settings-use-global"><input type="checkbox" data-field="${fieldName}" class="use-global-cb" ${useGlobal ? 'checked' : ''}> Use global default</label>`;
    }

    // What each global field was filled with: what the save compares with, to tell an edited field from an old one.
    const filledWith = {};
    function fieldValue(fieldName, fallback) {
      if (isProject && (current[fieldName] === undefined || current[fieldName] === null)) {
        return globalSettings[fieldName] !== undefined ? globalSettings[fieldName] : fallback;
      }
      return (filledWith[fieldName] = current[fieldName] !== undefined ? current[fieldName] : fallback);
    }

    function fieldDisabled(fieldName) {
      if (!isProject) return '';
      return (current[fieldName] === undefined || current[fieldName] === null) ? 'disabled' : '';
    }

    // The "?" button; the field builders below and the two-pane markup further down share it.
    const help = `<button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button>`;
    // Idle maintenance (spec 45): the same fields in both windows, so they are written once. Defaults as in SETTING_DEFAULTS.
    const idleModeValue = fieldValue('idleMaintenanceMode', 'off');
    const idleModeOption = (value, label) => `<option value="${value}" ${idleModeValue === value ? 'selected' : ''}>${label}</option>`;
    const numberField = (field, id, label, description, fallback, min, max, more) => `
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">${label}</span>${more ? help : ''}${useGlobalCheckbox(field)}</div>
                    <div class="settings-description">${description}</div>${more ? `
                    <div class="settings-more">${more}</div>` : ''}
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input" id="${id}" min="${min}" max="${max}" value="${escapeHtml(String(fieldValue(field, fallback)))}" ${fieldDisabled(field)}>
                  </div>
                </div>`;
    // What the documentation tools index at most and leave out (#1005, spec 59): the same fields in both windows.
    const DOCS_LIMIT_TEXTS = {
      docsMaxFiles: ['sv-docs-max-files', 'Documentation files at most', 'Files past this are not searched.', 'Files are taken in alphabetical order, the extra folders of a project last. A higher limit takes more memory while a session uses the tools, and makes the first search slower. A change to these fields applies at the next call of a tool.'],
      docsMaxTotalMB: ['sv-docs-max-total', 'Documentation size at most, in MB', 'All files together; a file that no longer fits is left out.', 'One file of more than 1 MB is always left out.'],
      docsMaxSections: ['sv-docs-max-sections', 'Documentation sections at most', 'A section reaches from one heading to the next.', 'Past the limit files are still read and outlined, but their sections are not found by a search.'],
    };
    const docsExcludeValue = fieldValue('docsExclude', []);
    const docsToolFields = DOCS_LIMITS.map((l) => {
      const [id, label, description, more] = DOCS_LIMIT_TEXTS[l.key];
      return numberField(l.key, id, label, description, l.fallback, l.min, l.max, more);
    }).join('') + `
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Excluded documentation folders</span>${help}${useGlobalCheckbox('docsExclude')}</div>
                    <div class="settings-description">Folders the documentation tools leave out, relative to the project folder.</div>
                    <div class="settings-more">Separated by commas, for example a large vendor manual that hides your own documentation. Files in them are neither searched nor read by these tools and do not count against the limits; an agent can still open them as files. A list set globally applies to every project that has such a folder. A project's own list replaces it. A change applies at the next call of a tool.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-docs-exclude" placeholder="vendor/manual, archive" value="${escapeHtml((Array.isArray(docsExcludeValue) ? docsExcludeValue : []).join(', '))}" autocomplete="off" spellcheck="false" ${fieldDisabled('docsExclude')}>
                  </div>
                </div>`;
    function docsLimitReaders() {
      return Object.fromEntries(DOCS_LIMITS.map(({ key }) => [key, () => docsLimitValue(key, settingsViewerBody.querySelector('#' + DOCS_LIMIT_TEXTS[key][0])?.value)]));
    }
    // The excluded folders as they may be stored, or null when main refused one: the page with the field is shown then.
    async function checkedDocsExclude() {
      const input = settingsViewerBody.querySelector('#sv-docs-exclude');
      const names = (input?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!names.length) return [];
      const checked = await window.api.checkDocsExclude(names);
      if (checked && checked.ok) return checked.folders || names;
      settingsViewerBody.querySelector(`.settings-nav-item[data-cat="${isProject ? 'project' : 'app-tools'}"]`)?.click();
      showControlMessage({ title: 'Excluded documentation folders', message: (checked && checked.text) || 'The folders could not be checked.' });
      return null;
    }

    const runtimeWarmNote = runtimeWarm.length
      ? `<div class="settings-description settings-idle-runtime-warm">${runtimeWarm.map((r) => `${escapeHtml(r.label || r.backendId)}: ${escapeHtml(r.note)}`).join('<br>')} Compact stays Switchboard's.</div>`
      : '';
    const idleMaintenanceFields = `
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Maintenance while idle</span>${help}${useGlobalCheckbox('idleMaintenanceMode')}</div>
                    <div class="settings-description">Keeps an idle pipe-driven session's prompt cache warm, compacts its context, or both.</div>
                    <div class="settings-more">Each refresh and compaction is a real model turn that counts against your plan or your API bill. Compaction can lose detail and cannot be undone. The CLI's own automatic compaction is separate and stays as it is: it runs when the context is full, not while the session is idle.</div>
                    ${runtimeWarmNote}
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-idle-maintenance-mode" class="settings-select" ${fieldDisabled('idleMaintenanceMode')}>
                      ${idleModeOption('off', 'Off')}${idleModeOption('warm', 'Keep warm')}${idleModeOption('compact', 'Compact only')}${idleModeOption('warm-compact', 'Warm then compact')}
                    </select>
                  </div>
                </div>${numberField('idleMaintenanceRefreshMinutes', 'sv-idle-refresh-minutes', 'Minutes between refreshes', 'Measured from the last turn; 0 uses the longest the CLI allows.', 0, 0, 60, 'A longer value than the CLI allows is refused, because the cache would already be cold.')}${numberField('idleMaintenanceRefreshLimit', 'sv-idle-refresh-limit', 'Refreshes per idle period', 'A real turn of yours starts a new period; a refresh does not.', 3, 1, 10)}${numberField('idleMaintenanceIdleMinutes', 'sv-idle-minutes', 'Minutes idle before Compact only', 'How long the session sits idle before it is compacted.', 10, 1, 1440)}${numberField('idleMaintenanceCeilingMinutes', 'sv-idle-ceiling-minutes', 'Stop after minutes', 'No maintenance runs later than this after your last turn.', 180, 1, 1440)}
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Compact after a cold refresh</span>${help}${useGlobalCheckbox('idleMaintenanceBestEffortCompact')}</div>
                    <div class="settings-description">When a refresh finds the cache cold, keeping it warm stops; this still compacts.</div>
                    <div class="settings-more">Off also skips the compaction, which would read the whole context at full price.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-idle-best-effort" ${fieldValue('idleMaintenanceBestEffortCompact', false) ? 'checked' : ''} ${fieldDisabled('idleMaintenanceBestEffortCompact')}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>`;

    // Whether an agent may have its own session compacted (#963, spec 56), in the same category.
    const agentCompactionValue = fieldValue('agentCompaction', 'off');
    const agentCompactionOption = (value, label) => `<option value="${value}" ${agentCompactionValue === value ? 'selected' : ''}>${label}</option>`;
    const agentCompactionField = `
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Compaction requested by the agent</span>${help}${useGlobalCheckbox('agentCompaction')}</div>
                    <div class="settings-description">Whether an agent may have its own pipe-driven session compacted.</div>
                    <div class="settings-more">It needs the launch option "Offer the context tools". The compaction runs after the agent's turn, and a prompt you have queued goes first. The agent can leave itself a prompt that is sent afterwards, so the work goes on without you. Ask shows you each request, with that prompt; without an answer within 45 seconds it is refused. Compaction is a real model turn, can lose detail and cannot be undone. Switchboard refuses a request until the context is halfway to the point where the CLI compacts by itself (half of the window where that point is not known), and after 5 compactions without a prompt from you.</div>
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-agent-compaction" class="settings-select" ${fieldDisabled('agentCompaction')}>
                      ${agentCompactionOption('off', 'Off')}${agentCompactionOption('ask', 'Ask each time')}${agentCompactionOption('auto', 'Automatic')}
                    </select>
                  </div>
                </div>`;

    // What the fields above hold, each cut to its range; a field left empty takes its default.
    function idleMaintenanceReaders() {
      const number = (id, fallback, min, max) => () => {
        const n = Math.round(Number(settingsViewerBody.querySelector('#' + id)?.value));
        return settingsViewerBody.querySelector('#' + id)?.value === '' || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
      };
      return {
        idleMaintenanceMode: () => settingsViewerBody.querySelector('#sv-idle-maintenance-mode')?.value || 'off',
        idleMaintenanceRefreshMinutes: number('sv-idle-refresh-minutes', 0, 0, 60),
        idleMaintenanceRefreshLimit: number('sv-idle-refresh-limit', 3, 1, 10),
        idleMaintenanceIdleMinutes: number('sv-idle-minutes', 10, 1, 1440),
        idleMaintenanceCeilingMinutes: number('sv-idle-ceiling-minutes', 180, 1, 1440),
        idleMaintenanceBestEffortCompact: () => !!settingsViewerBody.querySelector('#sv-idle-best-effort')?.checked,
        agentCompaction: () => settingsViewerBody.querySelector('#sv-agent-compaction')?.value || 'off',
      };
    }

    const displayNameValue = isProject && typeof current.displayName === 'string' ? current.displayName : '';
    // #450 where this project keeps its plans. In the cascade, so a project that keeps them somewhere
    // else says so; the default has to match SETTING_DEFAULTS in src/app/settings.js.
    const planDirValue = fieldValue('planDir', '.plans');
    // #470 the directories the Plans list LOOKS IN, beside the one it writes to. The pair handoffs
    // already had (#468): a read list and a write target, both in the cascade. The default has to match
    // SETTING_DEFAULTS in src/app/settings.js.
    const planDirNamesRaw = fieldValue('planDirNames', ['.plans', 'docs/plans', 'plans', '.agent/plans']);
    const planDirNamesValue = Array.isArray(planDirNamesRaw) ? planDirNamesRaw.join(', ') : '';
    // `normalizeAfk` lived here and was never called — by anything, anywhere. Deleted with #218's first
    // cut of this function: a 2250-line body is exactly where a dead helper survives being read past.
    const visCountValue = fieldValue('visibleSessionCount', 10);
    const maxAgeValue = fieldValue('sessionMaxAgeDays', 3);
    const autoHideDaysValue = fieldValue('autoHideDays', 0);
    const usage5hWarnValue = fieldValue('usage5hWarn', 60);
    const usage5hCritValue = fieldValue('usage5hCrit', 80);
    const usage7dWarnValue = fieldValue('usage7dWarn', 75);
    const usage7dCritValue = fieldValue('usage7dCrit', 90);

    // The status-bar usage selection (#191). A row exists only for a backend that has its usage READ (`usage.read`, #885: its own switch or a driver's) and DECLARES
    // a usage capability — the list is derived, never a hardcoded set. An ABSENT key means "not decided"
    // and shows the segment; only an explicit false hides it, which is why the stored value is a map.
    // Disabling a backend drops its row but must NOT erase the tick, or turning Codex off for a day
    // silently forgets that its usage was wanted and the bar comes back empty.
    //
    // Asked over IPC rather than read from `window._backendsById`: Settings is its OWN window
    // (settings.html) and does not load backend-registry.js, so that cache is empty here. Reading it
    // would have produced no rows at all, in the one window where the rows live.
    const usageSelection = fieldValue('usageBackends', {}) || {};
    let usageCapable = [];
    try {
      const res = await window.api.backends.list();
      usageCapable = ((res && res.backends) || [])
        .filter(b => b.usage && b.usage.read === true)
        .sort((a, b) => String(a.label || a.id).localeCompare(String(b.label || b.id)));
    } catch { /* no list, no rows — the thresholds below still render */ }
    // One row per tool group of the app's own MCP server (#970), from the list every launch reader uses.
    const appToolValues = isProject ? {} : (fieldValue('appToolDefaults', {}) || {});
    const appToolRowsHtml = window.backendModes.APP_TOOL_GROUPS.map(g => `
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">${escapeHtml(g.label)}</span>${help}</div>
                    <div class="settings-description">${escapeHtml(g.description)}</div>
                    <div class="settings-more">${escapeHtml(g.more)}</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" class="sv-app-tool" data-tool="${g.id}" id="sv-app-tool-${g.id}" ${appToolValues[g.id] === true ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>`).join('');

    const usageBackendRowsHtml = usageCapable.map(b => `
        <div class="settings-field">
          <div class="settings-field-info">
            <div class="settings-field-header"><span class="settings-label"><span class="settings-usage-backend-icon backend-icon-slot" data-icon="${escapeHtml(b.icon || b.id)}" data-size="16"></span>${escapeHtml(b.label || b.id)}</span>${b.usage.live ? '' : help}</div>
            <div class="settings-description">${b.usage.live
              ? 'Fetched live, so the bar shows the current figure.'
              : 'Read from its session files; the figure is as of its last run.'}</div>${b.usage.live ? '' : '\n            <div class="settings-more">The bar dims the figure once it is older than an hour.</div>'}
          </div>
          <div class="settings-field-control">
            <label class="settings-toggle"><input type="checkbox" class="sv-usage-backend" data-backend="${escapeHtml(b.id)}" ${usageSelection[b.id] === false ? '' : 'checked'}><span class="settings-toggle-slider"></span></label>
          </div>
        </div>`).join('');
    // The tray icon's own settings (#113). Its backend list is the SAME `usageCapable` set the rows above
    // are built from — a tray that could name a backend the bar cannot show would be a second, invisible
    // selection, and the one promise this feature makes is that it reuses what the app already has.
    const usageTrayStored = fieldValue('usageTray', {}) || {};
    const usageTrayEnabledValue = usageTrayStored.enabled === true;
    const usageTrayModeValue = usageTrayStored.mode === 'rotate' ? 'rotate' : 'fixed';
    const usageTraySecondsValue = Number(usageTrayStored.rotateSeconds) > 0 ? Number(usageTrayStored.rotateSeconds) : 8;
    const usageTrayStyleValue = usageTrayStored.style === 'badge' ? 'badge' : 'ring';
    // A stored backend that is not in the list right now — switched off, or uninstalled — gets an option
    // of its own, disabled-looking but selected, so that Save writes it back unchanged. Without it the
    // select would hand back the first listed backend and an unrelated Save would silently rewrite the
    // choice, which is the failure the `usageBackends` merge below exists to prevent.
    const usageTrayStoredMissing = usageTrayStored.backendId
      && !usageCapable.some(b => b.id === usageTrayStored.backendId);
    const usageTrayBackendOptionsHtml = usageCapable.map(b => `
                      <option value="${escapeHtml(b.id)}"${usageTrayStored.backendId === b.id ? ' selected' : ''}>${escapeHtml(b.label || b.id)}</option>`).join('')
      + (usageTrayStoredMissing
        ? `
                      <option value="${escapeHtml(usageTrayStored.backendId)}" selected>${escapeHtml(usageTrayStored.backendId)} (not available)</option>`
        : '');
    const themeValue = fieldValue('terminalTheme', 'switchboard');
    // Terminal font (size + family). Family presets carry a monospace fallback;
    // a value not in the list is treated as a custom family.
    const DEFAULT_TERMINAL_FONT = "'SF Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace";
    const TERMINAL_FONT_PRESETS = [
      { label: 'Default (SF Mono / Fira / Cascadia)', value: DEFAULT_TERMINAL_FONT },
      { label: 'Cascadia Code', value: "'Cascadia Code', 'Cascadia Mono', monospace" },
      { label: 'Consolas', value: 'Consolas, monospace' },
      { label: 'Fira Code', value: "'Fira Code', monospace" },
      { label: 'JetBrains Mono', value: "'JetBrains Mono', monospace" },
      { label: 'Source Code Pro', value: "'Source Code Pro', monospace" },
      { label: 'Menlo / SF Mono', value: "'SF Mono', Menlo, monospace" },
    ];
    const terminalFontSizeValue = fieldValue('terminalFontSize', 12);
    const terminalFontFamilyValue = fieldValue('terminalFontFamily', DEFAULT_TERMINAL_FONT);
    const terminalFontIsPreset = TERMINAL_FONT_PRESETS.some(f => f.value === terminalFontFamilyValue);
    const terminalFontSelectValue = terminalFontIsPreset ? terminalFontFamilyValue : 'custom';
    const terminalFontCustomValue = terminalFontIsPreset ? '' : terminalFontFamilyValue;
    // A stored `copy` selects the option it now means rather than none of them (#464). The resolver
    // itself lives in terminal-context-menu.js, which the settings window does not load — so this one
    // rule is written twice on purpose and pinned against it by test/terminal-right-click.test.js.
    const rightClickStored = fieldValue('terminalRightClick', 'menu');
    const rightClickValue = rightClickStored === 'copy' ? 'copy-on-select' : rightClickStored;
    const mouseReportingRaw = fieldValue('terminalMouseReporting', 'select');
    const mouseModeValue = mouseReportingRaw === 'on' ? 'native' : mouseReportingRaw; // legacy 'on' → native
    const externalEditorValue = fieldValue('externalEditorCommand', '');
    // #453 what the plan picker types into the prompt. Kept in the cascade, so a project may phrase it
    // its own way; the default has to match SETTING_DEFAULTS in src/app/settings.js.
    const planInsertTemplateValue = fieldValue('planInsertTemplate', 'Follow the plan at {path}');
    // #462 what the skill picker types when the CLI has no skill command of its own, and where the app's
    // own skills live. Both in the cascade; the defaults have to match SETTING_DEFAULTS in src/app/settings.js.
    const skillInsertTemplateValue = fieldValue('skillInsertTemplate', 'Use the skill at {path}');
    const skillsDirValue = fieldValue('skillsDir', '');
    // #857 what the task picker and the sidebar's task rows type. In the cascade; the default matches SETTING_DEFAULTS.
    const taskInsertTemplateValue = fieldValue('taskInsertTemplate', '{title} (task #{id})');
    // #468/#469 where this project's handoff packets are read from and written to, and what the handoff
    // picker types. All three in the cascade; the defaults have to match SETTING_DEFAULTS in
    // src/app/settings.js. The read list is one comma-separated field rather than a list editor: it is
    // half a dozen directory names, and a widget for that costs more than it explains.
    const handoffDirValue = fieldValue('handoffDir', '.handoffs');
    const handoffDirNamesRaw = fieldValue('handoffDirNames',
      ['.handoffs', 'docs/handoffs', 'handoffs', '.agent/handoffs']);
    const handoffDirNamesValue = Array.isArray(handoffDirNamesRaw) ? handoffDirNamesRaw.join(', ') : '';
    const handoffInsertTemplateValue = fieldValue('handoffInsertTemplate', 'Continue from the handoff at {path}');
    const submitSkillOnPickValue = fieldValue('submitSkillOnPick', true) !== false;
    // #280 default target for a terminal file link (Ctrl/Cmd+click opens the other one).
    const fileClickTargetValue = fieldValue('fileClickTarget', 'internal');
    // #279 how a Markdown file first opens in the internal editor (per-file toggle still overrides).
    const markdownDefaultViewValue = fieldValue('markdownDefaultView', 'code');
    // #281 which of the two source modes the setting above means, and whether the
    // Markdown bar offers the four commands that write HTML tags.
    const editorToolbarModeValue = fieldValue('editorToolbarMode', 'toolbar');
    const editorToolbarHtmlTagsValue = fieldValue('editorToolbarHtmlTags', 'on');
    // #281 where the bar sits, and whether it waits for the pointer.
    const editorToolbarPlacementValue = fieldValue('editorToolbarPlacement', 'bar');
    const editorToolbarVisibilityValue = fieldValue('editorToolbarVisibility', 'always');
    // gpuAcceleration ports VSCode's auto|on|off model (#87); migrate the old boolean
    // terminalWebgl (false → off, else auto).
    const gpuAccelRaw = fieldValue('gpuAcceleration', undefined);
    const gpuAccelValue = (gpuAccelRaw === 'on' || gpuAccelRaw === 'off' || gpuAccelRaw === 'auto')
      ? gpuAccelRaw
      : (fieldValue('terminalWebgl', true) === false ? 'off' : 'auto');
    const terminalCloseValue = fieldValue('terminalCloseBehavior', 'kill');
    // Panes is the default (#374) — the same answer `resolveSessionDisplayMode` gives a stored
    // nothing, so the select shows what the app is actually doing.
    const displayModeValue = fieldValue('sessionDisplayMode', 'panes');
    // #310 where a pane's session tools sit: their own bar, or inside the tab strip.
    const paneToolsPlacementValue = fieldValue('paneToolsPlacement', 'bar');
    // #352 the two panes-mode behaviours that are opinions rather than defaults: close a pane the
    // moment it is empty, and shrink the scrollback of a pane tab that is not on top.
    const paneCloseEmptyValue = fieldValue('paneCloseEmpty', false);
    const paneBackgroundScrollbackValue = String(fieldValue('paneBackgroundScrollback', 0) || 0);
    const collapseDefaultValue = fieldValue('sidebarCollapseDefault', 'auto');
    const collapseAgeValue = fieldValue('sidebarCollapseAgeDays', 3);
    // #277 VCS chip (global): master switch, poll interval, untracked counting.
    const vcsChipEnabledValue = fieldValue('vcsChipEnabled', true);
    const vcsShowBadgeValue = fieldValue('vcsShowBadge', false);
    const vcsPollSecondsValue = fieldValue('vcsPollSeconds', 20);
    const vcsCountUntrackedValue = fieldValue('vcsCountUntracked', true);
    const tabCloseValue = fieldValue('tabCloseBehavior', 'closeView');
    const tabMiddleClickValue = fieldValue('tabMiddleClickCloses', true);
    const tabDragValue = fieldValue('tabDragReorder', true);
    const tabAutoCloseModeValue = fieldValue('tabAutoCloseMode', 'always');
    const tabAutoCloseDelayValue = fieldValue('tabAutoCloseDelaySec', 5);
    // #339: renamed from `tabsLiveRender` when panes started obeying it. The old key is the fallback,
    // so a stored preference survives the rename.
    const liveRenderBackgroundValue = fieldValue('liveRenderBackground', fieldValue('tabsLiveRender', true));
    const restoreSessionsValue = fieldValue('restoreSessionsOnLaunch', true);
    const confirmQuitValue = fieldValue('confirmQuitWithRunningSessions', true);
    const expandToolOutputValue = fieldValue('expandToolOutput', false);
    const conversationEnterWhileBusyValue = fieldValue('conversationEnterWhileBusy', 'hold');
    const conversationConfirmStopValue = fieldValue('conversationConfirmStop', true);
    const conversationFileInsertValue = fieldValue('conversationFileInsert', 'path');
    const sessionSidebarDefaultValue = fieldValue('sessionSidebarDefault', 'closed');
    const sessionSidebarScopeValue = sessionSidebarScopeOf(current);
    const sessionSidebarTaskRowsValue = fieldValue('sessionSidebarTaskRows', 30);
    // #835: what the window opened with; each switch re-reads the stored list before it writes (wired below).
    const sidebarHidden = hiddenSidebarGroups(fieldValue('sessionSidebarHidden', []));
    // Built here, like `idleMaintenanceFields`: the names come from lib/sidebar-groups.js, and the template stays a pure
    // function of its values.
    const sessionSidebarGroupsHtml = SESSION_SIDEBAR_GROUP_NAMES.map((g) => `<label class="settings-sidebar-group"><span>${escapeHtml(g.label)}</span>`
      + `<span class="settings-toggle"><input type="checkbox" data-sidebar-group="${escapeHtml(g.id)}" aria-label="Show ${escapeHtml(g.label)}"${sidebarHidden.includes(g.id) ? '' : ' checked'}>`
      + '<span class="settings-toggle-slider"></span></span></label>').join('');
    const forgeEnabledValue = fieldValue('forgeIssuesEnabled', false) === true;
    const forgeProviderValue = fieldValue('forgeProvider', 'auto');
    const forgeGhPathValue = fieldValue('forgeGhPath', '');
    const forgeGlabPathValue = fieldValue('forgeGlabPath', '');
    const spellCheckValue = fieldValue('spellCheck', true);
    const spellCheckLanguagesValue = fieldValue('spellCheckLanguages', '');
    const documentPreviewValue = fieldValue('documentPreview', 'card');
    const documentPreviewMaxKBValue = fieldValue('documentPreviewMaxKB', 2048);
    const documentPdfThumbnailsValue = fieldValue('documentPdfThumbnails', true);
    const attentionHooksValue = fieldValue('attentionHooks', false);
    const isolatedGlobalInstructionsValue = fieldValue('isolatedGlobalInstructions', 'off');
    const secretRefCleanupValue = fieldValue('secretRefCleanupOnSessionStop', true);
    const secretRefSweepValue = fieldValue('secretRefSweepMinutes', 0);
    // Two shells, split by intent (T-2.5): `shellProfile` hosts Claude and every backend CLI
    // spawn; `terminalShellProfile` is the plain Terminal / External Terminal bucket. 'inherit'
    // falls back to the CLI shell — the default, so nothing changes until it is set.
    const shellProfileValue = fieldValue('shellProfile', 'auto');
    const terminalShellProfileValue = fieldValue('terminalShellProfile', 'inherit');
    // #17 project list (global only): sort mode + favorites presentation.
    const projectSortValue = !isProject ? (current.projectSortMode || 'activity') : 'activity';
    const favoritesOwnListValue = !isProject ? !!current.favoritesOwnList : false;
    // #383 pixel Sessions icon (global only). Default OFF, so an unset key must read false — hence
    // `=== true` rather than the `!== false` the default-on toggles above use.
    const pixelSessionIconValue = !isProject ? current.pixelSessionIcon === true : false;
    // #741 project second line (global only), default off.
    const sidebarProjectSecondLineValue = !isProject ? current.sidebarProjectSecondLine === true : false;
    // #620 session health (global only): how full the context window must be before a handoff is
    // recommended (1..100, default 80 — anything else reads as the default, like session-health.js does),
    // and whether the fill is shown as text in the session row (default ON, so only an explicit false hides it).
    const contextFillHandoffPercentValue = (() => {
      const n = Number(current.contextFillHandoffPercent);
      return !isProject && Number.isFinite(n) && n >= 1 && n <= 100 ? n : 80;
    })();
    const showContextFillValue = !isProject ? current.showContextFill !== false : true;
    // #691: default ON, so only an explicit false hides the row's background count.
    const showBackgroundTasksValue = !isProject ? current.showBackgroundTasks !== false : true;
    const subagentLiveStatusValue = !isProject ? current.subagentLiveStatus !== false : true;
    // Subagent sidebar (#231), gated on the capability (#230): the section is hidden entirely when no
    // launchable backend has subagents, so a Codex-only user sees no subagent controls at all.
    const showSubagentsValue = !isProject ? current.showSubagents !== false : true;
    const subagentLayoutValue = !isProject ? (current.subagentLayout || 'a') : 'a';
    // #248: how long an orphan subagent stays in the sidebar. 0 = never hide, like the other two
    // day/count limits (#144). A stored 0 must survive, so test for a finite number, not truthiness.
    const orphanSubagentMaxAgeDaysValue = !isProject && Number.isFinite(current.orphanSubagentMaxAgeDays)
      ? current.orphanSubagentMaxAgeDays : 14;
    // Fail-open: the standalone settings window does not load backend-registry.js, so launchableBackends is
    // absent there — hiding the section then would make the setting UNREACHABLE. When we cannot tell, show
    // it (worst case a Codex-only window-mode user sees a section that does not apply, which is harmless).
    const hasSubagentsValue = typeof window.launchableBackends !== 'function'
      || window.launchableBackends().some(b => b && b.supportsSubagents);
    const logLevelValue = !isProject ? (current.logLevel || 'info') : 'info';
    const projectAutoAddValue = !isProject ? (current.projectAutoAdd !== false) : true;
    // Handoff library (global only): toggle + editable request prompt.
    const defaultHandoffPrompt = (typeof window !== 'undefined' && window.DEFAULT_HANDOFF_PROMPT) || '';
    const defaultHandoffReadPrompt = (typeof window !== 'undefined' && window.DEFAULT_HANDOFF_READ_PROMPT) || '';
    const handoffReadPromptValue = !isProject
      ? ((typeof current.handoffReadPrompt === 'string' && current.handoffReadPrompt.length) ? current.handoffReadPrompt : defaultHandoffReadPrompt)
      : '';
    const handoffPromptValue = !isProject
      ? ((typeof current.handoffPrompt === 'string' && current.handoffPrompt.length) ? current.handoffPrompt : defaultHandoffPrompt)
      : '';
    // The plan prompt (#486). Global only, same shape as the handoff pair: an empty stored value means
    // the built-in default, and the field shows that default rather than an empty box.
    const defaultPlanPrompt = (typeof window !== 'undefined' && window.DEFAULT_PLAN_PROMPT) || '';
    const planPromptValue = !isProject
      ? ((typeof current.planPrompt === 'string' && current.planPrompt.length) ? current.planPrompt : defaultPlanPrompt)
      : '';
    // Notifications (global only) — alert sound on attention + read-only hotkey hint.
    const attentionSoundValue = !!((current.notifications || {}).sound);
    const isMacPlatform = !!(window.api && window.api.platform === 'darwin');
    const isWinPlatform = !!(window.api && window.api.platform === 'win32');
    const nextAttentionShortcutLabel = isMacPlatform ? '⌘⇧A' : 'Ctrl+Shift+A';
    // ConPTY backend (#114, Windows only): bundled conpty.dll vs OS pseudo-console.
    const conptyBackendValue = fieldValue('conptyBackend', 'bundled') === 'system' ? 'system' : 'bundled';

    // Notifications live in the global blob under `notifications`.
    const notificationsValue = (!isProject && current.notifications) || {};
    const notifyEnabledValue = notificationsValue.enabled !== false; // default on
    const notifyOnReadyValue = !!notificationsValue.notifyOnReady; // default off

    // Sticky attention inbox (global only): pin the inbox to the top of the sidebar.
    const awaySummaryValue = !isProject ? current.awaySummary !== false : true;
    const awayIdleMinutesValue = fieldValue('awayIdleMinutes', 10);
    const stickyAttentionInboxValue = !isProject ? current.stickyAttentionInbox !== false : true;

    // Running-in-inbox (global only): how live-but-idle sessions appear in the attention inbox.
    const runningInboxValue = (!isProject && current.runningInbox) || {};
    const runningInboxModeValue = ['always', 'never', 'after-finish', 'until-read', 'timed'].includes(runningInboxValue.mode)
      ? runningInboxValue.mode : 'until-read';
    const runningInboxMinutesValue = runningInboxValue.minutes > 0 ? runningInboxValue.minutes : 5;

    // Working copy of the (global-only) re-bindable keyboard shortcuts.
    let scShortcuts = normalizeShortcuts(isProject ? null : current.shortcuts);
    const scIsMac = typeof isMac !== 'undefined' ? isMac : /Mac|iPhone|iPad/.test(navigator.platform);

    // Discover available shell profiles
    let shellProfiles = [];
    try { shellProfiles = await window.api.getShellProfiles(); } catch {};

    // Shared button row (both scopes), mounted into the pinned footer below.
    // Two groups, pushed apart: what this page can do TO the project on the left, what it
    // does with the EDITS on the right, ending on the one button that commits and closes.
    const btnRow = `
      <div class="settings-btn-row">
        ${isProject ? '<button class="settings-remove-btn" id="sv-remove-btn" title="Keep it on the project list, but stop showing it. New sessions do not bring it back.">Hide Project</button>' : ''}
        ${isProject ? '<button class="settings-remove-btn" id="sv-remove-project-btn" title="Take it off the project list and clear its cached sessions. The transcripts stay on disk; a new session there brings the project back.">Remove Project</button>' : ''}
        <span class="settings-btn-spacer"></span>
        <button class="settings-cancel-btn" id="sv-cancel-btn">Cancel</button>
        <button class="settings-apply-btn" id="sv-apply-btn" title="Save without closing the settings">Apply</button>
        <button class="settings-save-btn" id="sv-save-btn">Save Settings</button>
      </div>`;

    // The actions sit OUTSIDE the scrolling body, on the bottom edge of the viewer:
    // at the end of a long category they were only reachable by scrolling all the way
    // down (#176). Only the settings content scrolls now; Save and Cancel do not move.
    // Rebuilt on every open, so the listeners bound below always belong to the buttons
    // currently on screen.
    let settingsFooter = settingsViewer.querySelector('#settings-viewer-footer');
    if (!settingsFooter) {
      settingsFooter = document.createElement('div');
      settingsFooter.id = 'settings-viewer-footer';
      settingsViewer.appendChild(settingsFooter);
    }
    // The footer is indented past the category nav, so the buttons line up with the settings column
    // rather than with the window. Both scopes have that nav since #490 — this used to be the one place
    // that could tell them apart from the outside.
    settingsFooter.classList.add('two-pane');
    settingsFooter.innerHTML = btnRow;
    // The buttons no longer live in the body — look them up in the viewer.
    const svBtn = (sel) => settingsViewer.querySelector(sel);

    // Small building blocks for the two-pane layout.
    const advChev = `<svg class="settings-adv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>`;

    // --- Two-pane wiring: category nav, live search, "?" help toggles ---
    //
    // BOTH scopes since #490. The nav and the panes are markup, and the markup differs; everything below
    // is about `.settings-nav-item` and `.settings-cat`, which is all it ever needed to know.
    //
    // Nothing here is captured in a list. The nav and the panes are queried on every use and the clicks
    // are delegated, because the project scope grows a nav entry and a pane PER BACKEND after main has
    // answered — a snapshot taken at wiring time would leave every one of those entries dead.
    let twoPane = null;
    // The Plugins group of this render (#803): asked before a search, Cancel, Save or Apply drops a page's work.
    let pluginsCtl = null;
    const pluginsMayLeave = (opts) => !pluginsCtl || pluginsCtl.leave(opts);
    // A link to this open window: the pages are asked first, so one with unsaved work stays and says so.
    settingsGotoHandler = (goto) => {
      if (!goto || typeof goto.cat !== 'string' || !navHasCat(goto.cat)) return;
      if (!pluginsMayLeave()) {
        if (typeof showControlMessage === 'function') {
          showControlMessage({ title: 'Unsaved changes', message: 'This page has unsaved changes. Save or discard them, then open the link again.', confirmLabel: 'OK', tone: 'warning' });
        }
        return;
      }
      restoreCat(goto.cat);
      if (goto.item && pluginsCtl) pluginsCtl.openItem(goto.cat, goto.item);
    };
    // A deep link names a category of either window; one this window does not have is ignored, not left pending.
    const navHasCat = (cat) => !!settingsViewerBody.querySelector(`.settings-nav-item[data-cat="${CSS.escape(cat)}"]`);
    function wireTwoPane() {
      const navRoot = settingsViewerBody.querySelector('.settings-nav');
      if (!navRoot) return null;
      const searchInput = settingsViewerBody.querySelector('#sv-search');
      const noResults = settingsViewerBody.querySelector('#sv-no-results');
      const mainScroll = settingsViewerBody.querySelector('.settings-main');
      const navItems = () => Array.from(settingsViewerBody.querySelectorAll('.settings-nav-item'));
      const cats = () => Array.from(settingsViewerBody.querySelectorAll('.settings-cat'));

      // The counts beside the category names are COUNTED, not written down (#471). They used to be
      // numbers typed into the markup, and they were wrong long before anyone looked: Terminal said 10
      // while holding 26 fields. A category whose contents another module fills in later — Backends,
      // Tags, Custom launchers — counts nothing and shows nothing, which is what it did before.
      // `data-count-own` means the entry writes its own badge: a project's backend says how many launch
      // options it OVERRIDES, which is the question that screen exists to answer, and every backend has
      // the same number of fields anyway.
      function refreshNavCounts() {
        const sections = cats();
        for (const nav of navItems()) {
          const badge = nav.querySelector('.settings-nav-count');
          if (!badge || nav.dataset.countOwn === '1') continue;
          const section = sections.find(c => c.dataset.cat === nav.dataset.cat);
          const n = section ? section.querySelectorAll('.settings-field').length : 0;
          badge.textContent = n ? String(n) : '';
          badge.hidden = !n;
        }
      }

      // A "?" opens the explainer under its own field. One delegated listener on the root, shared with the
      // Configure dialog (lib/model-choices.js `bindHelp`), so a pane that arrives later needs nothing more and
      // a nested root is answered once.
      function bindHelpToggles(root = settingsViewerBody) {
        window.modelChoices.bindHelp(root);
      }

      function showCat(cat) {
        cats().forEach(c => c.classList.toggle('active', c.dataset.cat === cat));
        navItems().forEach(n => n.classList.toggle('active', n.dataset.cat === cat));
        if (mainScroll) mainScroll.scrollTop = 0;
        // A pane may want to know it is on screen — the project's backend panes read their resources on
        // first sight rather than before anyone looked (#472, #490).
        const shown = cats().find(c => c.dataset.cat === cat);
        if (shown) shown.dispatchEvent(new CustomEvent('settings-cat-shown', { bubbles: true }));
      }

      function activeCat() {
        const active = navItems().find(n => n.classList.contains('active')) || navItems()[0];
        return active ? active.dataset.cat : null;
      }

      function applyGlobalSearch(q) {
        q = (q || '').trim().toLowerCase();
        if (!q) {
          settingsViewerBody.querySelectorAll('.settings-cat .settings-field').forEach(f => { f.style.display = ''; });
          settingsViewerBody.querySelectorAll('.settings-cat-head, .settings-section, .settings-hint, details.settings-adv, .plugins-section, .plugins-filter-row, .plugins-chip-row').forEach(e => { e.style.display = ''; });
          if (pluginsCtl && typeof pluginsCtl.resume === 'function') pluginsCtl.resume();
          // A search force-opens every disclosure so a hit inside one is visible. Leaving the search must
          // put the EXPLAINERS back — they are prose that defaults to collapsed, and without this one
          // search left them open for the rest of the session. An Advanced block is a settings surface the
          // user may have opened deliberately, so it is left as it is.
          settingsViewerBody.querySelectorAll('details.settings-explainer').forEach(d => { d.open = false; });
          if (noResults) noResults.style.display = 'none';
          const cat = activeCat();
          if (cat) showCat(cat);
          return;
        }
        // A Plugins page holding unsaved work (#803) is not searched away: the search stops and says why. Every other
        // page of the group goes back to its list first, so its rows are where the search can show them.
        if (!pluginsMayLeave({ clearFilter: true })) {
          if (searchInput) searchInput.value = '';
          return;
        }
        // Search across all categories at once.
        cats().forEach(c => c.classList.add('active'));
        // A view's own filter box and count have nothing to do with this search.
        settingsViewerBody.querySelectorAll('.plugins-filter-row, .plugins-chip-row').forEach(e => { e.style.display = 'none'; });
        settingsViewerBody.querySelectorAll('.settings-cat-head').forEach(e => e.style.display = 'none');
        settingsViewerBody.querySelectorAll('details.settings-adv').forEach(d => {
          d.style.display = '';
          // A resources disclosure is not a settings surface: opening one READS that backend's files. Every
          // ready backend now has a pane in the project scope, so force-opening them all would turn the
          // first keystroke into a filesystem walk per backend — the cost #472 removed, coming back through
          // the search box #490 added. One already read has nothing left to pay, so it opens like the rest;
          // one that has not been looked at stays closed and is not searched. `data-lazy` is how a disclosure
          // says it costs a read to open; the "Resources from" preview (#632) is the second one.
          if (d.dataset.lazy !== '1' || d.dataset.loaded === '1') d.open = true;
        });
        let any = false;
        cats().forEach(cat => {
          cat.querySelectorAll('.settings-field').forEach(f => {
            // A row under a hidden list page (a kit view showing a detail page) is not on screen, so it is no match.
            // Defensive: `pluginsMayLeave` above has already sent every view back to its list, so today no row is
            // hidden this way; it keeps a later path that searches without asking first from matching unseen rows.
            const match = !f.closest('.plugins-list-page[hidden]') && f.textContent.toLowerCase().includes(q);
            f.style.display = match ? '' : 'none';
            if (match) any = true;
          });
          // A list kit's section (#803) is a titled container of rows, the same shape as a settings section.
          cat.querySelectorAll('.settings-section, .plugins-section').forEach(s => {
            const vis = Array.from(s.querySelectorAll('.settings-field')).some(f => f.style.display !== 'none');
            s.style.display = vis ? '' : 'none';
          });
          cat.querySelectorAll('details.settings-adv').forEach(d => {
            const vis = Array.from(d.querySelectorAll('.settings-field')).some(f => f.style.display !== 'none');
            d.style.display = vis ? '' : 'none';
          });
          // The CATEGORY's own hint, not one that belongs to a field or to a field's withheld lines (#731): a
          // "No effect while … is off" line under a matching field must stay visible during a search.
          const hint = [...cat.querySelectorAll('.settings-hint')].find(h => !h.closest('.settings-field, .backend-withheld'));
          if (hint) hint.style.display = 'none';
        });
        if (noResults) noResults.style.display = any ? 'none' : 'block';
      }

      navRoot.addEventListener('click', (e) => {
        const n = e.target.closest && e.target.closest('.settings-nav-item');
        if (!n || !navRoot.contains(n)) return;
        if (searchInput) searchInput.value = '';
        applyGlobalSearch('');
        showCat(n.dataset.cat);
      });
      if (searchInput) searchInput.addEventListener('input', (e) => applyGlobalSearch(e.target.value));

      refreshNavCounts();
      bindHelpToggles();
      twoPane = { showCat, activeCat, refreshNavCounts, bindHelpToggles };
      return twoPane;
    }

    // The BACKENDS group of the project nav, built from what backends-panel.js found (#490). It runs after
    // the panel has drawn its panes, which is why the group's heading and separator start hidden: a machine
    // with no backend installed must not show an empty heading.
    //
    // The badge is the backend's OVERRIDE count, not its field count — every backend has roughly the same
    // number of launch options, and what a project screen is asked is which of them this project changes.
    function addBackendNav(list) {
      const host = settingsViewerBody.querySelector('#sv-nav-backends');
      if (!host) return;
      const rows = Array.isArray(list) ? list : [];
      host.innerHTML = rows.map(b => `
        <button class="settings-nav-item settings-nav-backend" data-cat="backend:${escapeHtml(b.id)}" data-count-own="1">
          <span class="backend-icon-slot" data-icon="${escapeHtml(b.icon || b.id)}" data-size="14" ${b.monogram ? `data-monogram="${escapeHtml(b.monogram)}"` : ''}></span>
          <span class="settings-nav-backend-label">${escapeHtml(b.label)}</span>
          <span class="settings-nav-count" ${b.overrides ? '' : 'hidden'}>${b.overrides || ''}</span>
        </button>`).join('');
      const head = settingsViewerBody.querySelector('#sv-nav-backends-head');
      const sep = settingsViewerBody.querySelector('#sv-nav-backends-sep');
      if (head) head.hidden = !rows.length;
      if (sep) sep.hidden = !rows.length;
      // The nav entry wears the same badge the sidebar and the launch picker draw — a new control in this
      // renderer inherits no styling, and a second hand-rolled icon would be one more thing to keep true.
      if (typeof window.renderBackendIcon === 'function') {
        host.querySelectorAll('.backend-icon-slot').forEach(slot => {
          slot.appendChild(window.renderBackendIcon(slot.dataset.icon, Number(slot.dataset.size) || 14, {
            monogram: slot.dataset.monogram || undefined,
          }));
        });
      }
      if (twoPane) twoPane.bindHelpToggles(settingsViewerBody.querySelector('#sv-backends-root') || settingsViewerBody);
      // An Apply re-render lands here too: the category the user was on may be a backend's, and that pane
      // did not exist when the panel reopened.
      restoreCat();
    }

    if (isProject) {
      // ---- Project scope: two-pane layout (nav + category panes), #490 ----
      // The same shell the global scope has had since #471, for the same reason: a subject is a category,
      // and a screen that answers "what does this project change" cannot be one column a screen and a half
      // long. The nav is built here rather than in a module of its own because it is short and because the
      // BACKENDS group cannot be written down at all — its entries are one per installed backend, and that
      // list arrives after `backendsPanel.mount` has asked main (see `addBackendNav` below).
      settingsViewerBody.classList.add('sv-two-pane');
      settingsViewerBody.innerHTML = `
      <div class="settings-shell">
        <nav class="settings-nav">
          <div class="settings-search">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#7a7a90" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
            <input id="sv-search" type="text" placeholder="Search settings…" autocomplete="off">
          </div>
          <div class="settings-nav-head">Project</div>
          <button class="settings-nav-item active" data-cat="project">Project <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="shells">Shells <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="idle-maintenance">Session idle maintenance <span class="settings-nav-count"></span></button>
          <div class="settings-nav-sep"></div>
          <div class="settings-nav-head">Documents</div>
          <button class="settings-nav-item" data-cat="plans">Plans <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="skills">Skills <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="handoffs">Handoffs <span class="settings-nav-count"></span></button>
          <div class="settings-nav-sep"></div>
          <div class="settings-nav-head">Extensions</div>
          <button class="settings-nav-item" data-cat="launchers">Terminal tools</button>
          ${window.settingsInstructions.navHtml()}
          ${window.settingsSsh ? window.settingsSsh.navHtml() : ''}
          ${window.settingsPlugins.navHtml('project')}
          <div class="settings-nav-sep" id="sv-nav-backends-sep" hidden></div>
          <div class="settings-nav-head" id="sv-nav-backends-head" hidden>Backends</div>
          <div id="sv-nav-backends"></div>
        </nav>

        <div class="settings-main">
        <div class="settings-form">
        <div class="settings-no-results" id="sv-no-results">No settings match your search.</div>

        <section class="settings-cat active" data-cat="project">
        <div class="settings-cat-head"><h2>Project</h2><p>What this project is called, and how it is filed.</p></div>
        <div class="settings-section">
          <div class="settings-section-title">Project</div>
          <div class="settings-field">
            <div class="settings-field-info">
              <span class="settings-label">Display name</span>
              <div class="settings-description">Shown in the sidebar instead of the folder name; empty uses <code>${escapeHtml(shortName)}</code>.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-display-name" placeholder="${escapeHtml(shortName)}" value="${escapeHtml(displayNameValue)}">
            </div>
          </div>
          <div class="settings-field settings-field-wide">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Tags</span>${help}</div>
              <div class="settings-description">Colored labels for this project, used as sidebar filters.</div>
              <div class="settings-more">Filter the sidebar by tag using the chips above the project list. Start typing to reuse an existing tag or create a new one; click × to remove.</div>
            </div>
            <div class="settings-field-control">
              <div id="sv-project-tags" class="settings-tag-editor">
                <span id="sv-project-tags-chips" class="settings-tag-chips">${projectTagsData.map(t => renderTagChip(t.tag, t.color)).join('')}</span>
                <input type="text" id="sv-project-tags-input" class="settings-tag-input" placeholder="Add a tag…"
                       autocomplete="off" role="combobox" aria-expanded="false" aria-autocomplete="list"
                       aria-controls="sv-project-tags-suggest">
                <div id="sv-project-tags-suggest" class="settings-tag-suggest" role="listbox" hidden></div>
              </div>
            </div>
          </div>
        </div>

        <div class="settings-section">
          <div class="settings-section-title">Documentation</div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Documentation tools</span>${help}</div>
              <div class="settings-description" id="sv-docs-status">Counting the documentation files…</div>
              <div class="settings-more">Documentation is every Markdown (.md, .markdown) and reStructuredText (.rst) file of this project folder. Files that git ignores are left out, except in the extra folders named below; without git, folders with generated files are skipped. The files are read as they are at each call, so there is nothing to reindex. The tools are switched on per backend or under Switchboard tools.</div>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Extra documentation folders</span>${help}</div>
              <div class="settings-description">Folders the tools read although git ignores them.</div>
              <div class="settings-more">Names relative to the project folder, separated by commas, for example a framework manual cloned into the project. Everything in them that is documentation is read, repositories inside included; folders with generated files are skipped. A link is not followed, and the project folder itself cannot be named. A git worktree reads its own copy of these folders. A settings export does not carry them.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-docs-folders" placeholder="vendor-docs, manual" value="${escapeHtml((Array.isArray(current.docsFolders) ? current.docsFolders : []).join(', '))}" autocomplete="off" spellcheck="false">
            </div>
          </div>${docsToolFields}
        </div>

        <div class="settings-section">
          <div class="settings-section-title">Issues</div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Show GitHub or GitLab issues</span>${help}${useGlobalCheckbox('forgeIssuesEnabled')}</div>
              <div class="settings-description">Lists this project's open issues, read-only, in Tasks &amp; notes.</div>
              <div class="settings-more">Reads them through the gh or glab CLI when that view opens.</div>
            </div>
            <div class="settings-field-control">
              <label class="settings-toggle"><input type="checkbox" id="sv-forge-enabled" ${fieldValue('forgeIssuesEnabled', false) === true ? 'checked' : ''} ${fieldDisabled('forgeIssuesEnabled')}><span class="settings-toggle-slider"></span></label>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Issue provider</span>${help}${useGlobalCheckbox('forgeProvider')}</div>
              <div class="settings-description">Auto decides from the remote's host.</div>
              <div class="settings-more">A self-hosted name that says neither GitHub nor GitLab needs a choice here.</div>
            </div>
            <div class="settings-field-control">
              <select class="settings-select" id="sv-forge-provider" ${fieldDisabled('forgeProvider')}>
                <option value="auto" ${fieldValue('forgeProvider', 'auto') === 'auto' ? 'selected' : ''}>Auto</option>
                <option value="github" ${fieldValue('forgeProvider', 'auto') === 'github' ? 'selected' : ''}>GitHub</option>
                <option value="gitlab" ${fieldValue('forgeProvider', 'auto') === 'gitlab' ? 'selected' : ''}>GitLab</option>
              </select>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Issue remote</span>${useGlobalCheckbox('forgeRemote')}</div>
              <div class="settings-description">The git remote whose issues are listed.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-forge-remote" placeholder="origin" value="${escapeHtml(String(fieldValue('forgeRemote', 'origin')))}" autocomplete="off" spellcheck="false" ${fieldDisabled('forgeRemote')}>
            </div>
          </div>
        </div>

        </section>

        <section class="settings-cat" data-cat="plans">
        <div class="settings-cat-head"><h2>Plans</h2><p>Where this project's plans are read from, and where a CLI is told to write them.</p></div>
        <div class="settings-section">
          <div class="settings-section-title">Plans</div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Plan directories</span>
                ${help}
                ${useGlobalCheckbox('planDirNames')}
              </div>
              <div class="settings-description">Where this project's plans are read from: comma-separated, relative to the project root.</div>
              <div class="settings-more">Every directory that exists is listed. Discovery only — nothing is created here. Switchboard does not produce plans; the list is what lets a directory this project already uses show up beside the one a CLI writes to.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-plan-dir-names" placeholder=".plans, docs/plans" value="${escapeHtml(planDirNamesValue)}" ${fieldDisabled('planDirNames')}>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Plans directory</span>
                ${help}
                ${useGlobalCheckbox('planDir')}
              </div>
              <div class="settings-description">Where this project keeps its plan documents, relative to the project root.</div>
              <div class="settings-more">Switchboard lists what is there; it never writes a plan itself. Pointing a CLI at it is the button below. Claude refuses a directory outside the project root, one reached through a link, and one whose real path disagrees — and it falls back to its own without saying so, which is why the list shows what actually arrived rather than what was configured.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-plan-dir" placeholder=".plans" value="${escapeHtml(planDirValue)}" ${fieldDisabled('planDir')}>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Point this project's CLIs at it</span>${help}</div>
              <div class="settings-description">Sets each installed CLI to write plans to the directory above.</div>
              <div class="settings-more">Plans then land there instead of in the CLI's own home. You are shown every file it would change before anything is written.</div>
            </div>
            <div class="settings-field-control">
              <button type="button" class="settings-action-btn" id="sv-plan-convention">Set up…</button>
            </div>
          </div>
        </div>

        </section>

        <section class="settings-cat" data-cat="skills">
        <div class="settings-cat-head"><h2>Skills</h2><p>Skills this project offers in every session, whatever CLI is running.</p></div>
        <div class="settings-section">
          <div class="settings-section-title">Skills</div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Skills directory</span>
                ${help}
                ${useGlobalCheckbox('skillsDir')}
              </div>
              <div class="settings-description">Where this project's own skills live, offered in every session; relative to the project root, or absolute.</div>
              <div class="settings-more">A skill is a folder holding <code>SKILL.md</code>, or a single markdown file. These are handed over as text, because they belong to no CLI — the CLI's own skills are offered beside them and run through its own command.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-skills-dir" placeholder="the app's own skills" value="${escapeHtml(skillsDirValue)}" ${fieldDisabled('skillsDir')}>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Skill insert template</span>
                ${help}
                ${useGlobalCheckbox('skillInsertTemplate')}
              </div>
              <div class="settings-description">What the skill picker types for this project's own skills, or when a CLI cannot run one itself.</div>
              <div class="settings-more">Placeholders: <code>{path}</code> the full path to <code>SKILL.md</code>, <code>{name}</code> the skill's name. Leave empty for the default.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-skill-insert-template" placeholder="Use the skill at {path}" value="${escapeHtml(skillInsertTemplateValue)}" ${fieldDisabled('skillInsertTemplate')}>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Task insert template</span>
                ${help}
                ${useGlobalCheckbox('taskInsertTemplate')}
              </div>
              <div class="settings-description">What the task picker and the sidebar's task rows type into the prompt here.</div>
              <div class="settings-more">Shift keeps to the bare title. Placeholders: <code>{title}</code> the task's title, <code>{id}</code> its number, <code>{status}</code> <code>open</code> or <code>in_progress</code>, <code>{note}</code> its note (empty when it has none). Leave empty for the default.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-task-insert-template" placeholder="{title} (task #{id})" value="${escapeHtml(taskInsertTemplateValue)}" ${fieldDisabled('taskInsertTemplate')}>
            </div>
          </div>
        </div>

        </section>

        <section class="settings-cat" data-cat="handoffs">
        <div class="settings-cat-head"><h2>Handoffs</h2><p>Where a handoff packet is read from, and the one directory a new one is written to.</p></div>
        <div class="settings-section">
          <div class="settings-section-title">Handoffs</div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Handoff directories</span>
                ${help}
                ${useGlobalCheckbox('handoffDirNames')}
              </div>
              <div class="settings-description">Where this project's handoff packets are read from: comma-separated, relative to the project root.</div>
              <div class="settings-more">Every directory that exists is listed. Discovery only — nothing is created here. The list is what lets a packet a handoff skill wrote into the project show up beside the ones this app saved.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-handoff-dir-names" placeholder=".handoffs, docs/handoffs" value="${escapeHtml(handoffDirNamesValue)}" ${fieldDisabled('handoffDirNames')}>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Save handoffs to</span>
                ${help}
                ${useGlobalCheckbox('handoffDir')}
              </div>
              <div class="settings-description">The one directory a new packet is written to, relative to the project root; created on the first save.</div>
              <div class="settings-more">Its own setting rather than the first entry above, so reordering the read list cannot silently move where future packets land. A packet is full of paths and machine names, which is why the default is a dot-directory.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-handoff-dir" placeholder=".handoffs" value="${escapeHtml(handoffDirValue)}" ${fieldDisabled('handoffDir')}>
            </div>
          </div>
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Handoff insert template</span>
                ${help}
                ${useGlobalCheckbox('handoffInsertTemplate')}
              </div>
              <div class="settings-description">What the handoff picker types into the prompt.</div>
              <div class="settings-more">The packet itself is never inserted; an agent reads it with its own file tools. Placeholders: <code>{path}</code> the full path, <code>{title}</code> the packet's heading, <code>{filename}</code> the file name. Leave empty for the default.</div>
            </div>
            <div class="settings-field-control">
              <input type="text" class="settings-input" id="sv-handoff-insert-template" placeholder="Continue from the handoff at {path}" value="${escapeHtml(handoffInsertTemplateValue)}" ${fieldDisabled('handoffInsertTemplate')}>
            </div>
          </div>
        </div>

        </section>

        <section class="settings-cat" data-cat="idle-maintenance">
        <div class="settings-cat-head"><h2>Session idle maintenance</h2><p>What happens to this project's pipe-driven sessions while they sit idle, and whether an agent may compact its own.</p></div>
        <div class="settings-section">${idleMaintenanceFields}${agentCompactionField}
        </div>
        </section>

        <section class="settings-cat" data-cat="shells">
        <div class="settings-cat-head"><h2>Shells</h2><p>What hosts a CLI here, and what hosts a plain terminal.</p></div>
        <div class="settings-section">
          <div class="settings-section-title">Shells</div>

          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">CLI shell</span>
                ${useGlobalCheckbox('shellProfile')}
              </div>
              <div class="settings-description">Shell that hosts every backend CLI in this project; new sessions only.</div>
            </div>
            <div class="settings-field-control">
              <select class="settings-select" id="sv-shell-profile" ${fieldDisabled('shellProfile')}>
                <option value="auto" ${shellProfileValue === 'auto' ? 'selected' : ''}>Auto (detect)</option>
                ${shellProfiles.map(p =>
                  `<option value="${escapeHtml(p.id)}" ${shellProfileValue === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
                ).join('')}
              </select>
            </div>
          </div>

          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header">
                <span class="settings-label">Terminal shell</span>
                ${useGlobalCheckbox('terminalShellProfile')}
              </div>
              <div class="settings-description">Shell for the in-app and external Terminal; Inherit uses the CLI shell.</div>
            </div>
            <div class="settings-field-control">
              <select class="settings-select" id="sv-terminal-shell-profile" ${fieldDisabled('terminalShellProfile')}>
                <option value="inherit" ${terminalShellProfileValue === 'inherit' ? 'selected' : ''}>Inherit from CLI shell</option>
                <option value="auto" ${terminalShellProfileValue === 'auto' ? 'selected' : ''}>Auto (detect)</option>
                ${shellProfiles.map(p =>
                  `<option value="${escapeHtml(p.id)}" ${terminalShellProfileValue === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
                ).join('')}
              </select>
            </div>
          </div>
        </div>

        </section>

        <!-- Terminal tools (T-3.10) — the project's own custom launchers, on top of the global ones. -->
        <section class="settings-cat" data-cat="launchers">
        <div class="settings-cat-head"><h2>Terminal tools</h2><p>This project's own launchers, on top of the global ones.</p></div>
        <div id="sv-launchers-root"></div>
        </section>
${window.settingsExternalMcp.sectionHtml(current[window.settingsExternalMcp.SETTING_KEY], current[window.settingsExternalMcp.PRUNE_KEY])}
${window.settingsPlugins.sectionsHtml('project')}
${window.settingsInstructions.sectionHtml('project')}
${window.settingsSsh ? window.settingsSsh.sectionHtml('project') : ''}

        <!-- Per-backend launch defaults (T-2.6) + that backend's resources (#490). One SECTION per
             backend, appended by backends-panel.js once main has answered which backends there are —
             which is why this host is empty rather than holding a list written down here. -->
        <div id="sv-backends-root"></div>
        </div>
        </div>
      </div>`;
      wireTwoPane();
      // Not awaited: the page is usable while the files are counted.
      fillDocsStatus(projectPath, renderGeneration);
      window.settingsExternalMcp.bind(settingsViewerBody, listenerSignal, projectPath);
      // #803: the Plugins group (the views, the Marketplace with "Add to this project", the counts).
      pluginsCtl = window.settingsPlugins.bind(settingsViewerBody, listenerSignal, { scope, projectPath, restoreCat });
      // #790: opened from the global catalog's "Add to project" — show MCP servers with the Add form prefilled. The
      // seed is one-shot (settings-window.js sets it from the URL): taken and cleared here, so Apply's rebuild, which
      // calls this function again without a reload, does not open the form a second time. #803 adds `cat`: land on a
      // category of the Plugins group.
      const addonSeed = window.__SETTINGS_SEED__;
      window.__SETTINGS_SEED__ = null;
      if (addonSeed && addonSeed.addon && window.settingsExternalMcp.openSeeded(settingsViewerBody, listenerSignal, addonSeed.addon)) restoreCat('mcp');
      else if (addonSeed && addonSeed.cat && navHasCat(addonSeed.cat)) {
        restoreCat(addonSeed.cat);
        if (addonSeed.item) pluginsCtl.openItem(addonSeed.cat, addonSeed.item);
      }
      takePendingGoto();
    } else {
      // ---- Global scope: two-pane layout (nav + category panes) ----
      settingsViewerBody.classList.add('sv-two-pane');
      // The form itself — the nav and every category pane — is panels/settings-global-html.js
      // (#218). It is pure string building, so it moved out whole and unchanged; what stays here is the
      // values it renders and the wiring below. The names are passed as one object and destructured
      // there, so the template text never had to be rewritten — see that file's header for why that
      // mattered: a mistyped read renders an empty field rather than throwing.
      settingsViewerBody.innerHTML = window.settingsGlobalHtml({
        DEFAULT_TERMINAL_FONT, TERMINAL_FONT_PRESETS, advChev, attentionSoundValue, autoHideDaysValue,
        collapseDefaultValue, collapseAgeValue, vcsChipEnabledValue, vcsShowBadgeValue, vcsPollSecondsValue, vcsCountUntrackedValue,
        confirmQuitValue, conptyBackendValue, displayModeValue, paneToolsPlacementValue,
        paneCloseEmptyValue, paneBackgroundScrollbackValue,
        externalEditorValue, planInsertTemplateValue, planDirValue, planDirNamesValue, skillInsertTemplateValue, skillsDirValue, taskInsertTemplateValue,
        handoffDirValue, handoffDirNamesValue, handoffInsertTemplateValue,
        submitSkillOnPickValue, fileClickTargetValue, markdownDefaultViewValue,
        editorToolbarModeValue, editorToolbarHtmlTagsValue, editorToolbarPlacementValue, editorToolbarVisibilityValue,
        favoritesOwnListValue, gpuAccelValue, handoffPromptValue, planPromptValue, idleMaintenanceFields, agentCompactionField, appToolRowsHtml, docsToolFields,
        handoffReadPromptValue, help, isMacPlatform, isWinPlatform, logLevelValue, maxAgeValue,
        mouseModeValue, nextAttentionShortcutLabel, notifyEnabledValue, notifyOnReadyValue,
        pixelSessionIconValue, sidebarProjectSecondLineValue, contextFillHandoffPercentValue, showContextFillValue, showBackgroundTasksValue,
        projectAutoAddValue, projectSortValue, restoreSessionsValue, rightClickValue, expandToolOutputValue, conversationEnterWhileBusyValue, conversationConfirmStopValue, conversationFileInsertValue, sessionSidebarDefaultValue, sessionSidebarScopeValue, sessionSidebarTaskRowsValue, sessionSidebarGroupsHtml, spellCheckValue, spellCheckLanguagesValue, forgeEnabledValue, forgeProviderValue, forgeGhPathValue, forgeGlabPathValue, documentPreviewValue, documentPreviewMaxKBValue, documentPdfThumbnailsValue,
        runningInboxMinutesValue, runningInboxModeValue, scIsMac, scShortcuts, secretRefCleanupValue,
        secretRefSweepValue, shellProfileValue, shellProfiles,
        awaySummaryValue,
        awayIdleMinutesValue,
        stickyAttentionInboxValue, subagentLiveStatusValue, showSubagentsValue, subagentLayoutValue, hasSubagentsValue,
        orphanSubagentMaxAgeDaysValue,
        tabAutoCloseDelayValue, tabAutoCloseModeValue,
        tabCloseValue, tabDragValue, tabMiddleClickValue, liveRenderBackgroundValue,
        terminalCloseValue, terminalFontCustomValue, terminalFontSelectValue, terminalFontSizeValue,
        terminalShellProfileValue, themeValue, usage5hCritValue, usage5hWarnValue, usage7dCritValue,
        usage7dWarnValue, usageBackendRowsHtml, visCountValue,
        usageTrayEnabledValue, usageTrayModeValue, usageTrayBackendOptionsHtml, usageTraySecondsValue, usageTrayStyleValue,
      });

      // --- Tag management (#138) ---
      // Writes straight through to the tag store rather than waiting for Save: tags
      // live in their own tables, not in the settings blob, and a half-applied
      // rename would be worse than an immediate one. The hint under the lists says so.
      initTagDefsSection('project');
      initTagDefsSection('session');

      // Fill the About pane's version + runtime fields (async, best-effort).
      if (window.api.getAboutInfo) {
        window.api.getAboutInfo().then(info => {
          const set = (id, v) => { const el = settingsViewerBody.querySelector(id); if (el) el.textContent = v; };
          set('#sv-about-version', info.version);
          if (info.build) set('#sv-about-build', `${info.build.branch} @ ${info.build.commit}${info.build.dirty ? ' (dirty)' : ''}`);
          set('#sv-about-electron', info.electron);
          set('#sv-about-chrome', info.chrome);
          set('#sv-about-node', info.node);
          set('#sv-about-v8', info.v8);
          set('#sv-about-platform', `${info.platform} / ${info.arch}`);
        }).catch(() => {});
      }

      // Show the welcome tour again (#146), from Maintenance. The tour lives in the MAIN window, and this panel also runs
      // inside the standalone settings window — so the click relays through main rather than opening
      // anything locally. Main hides this window and raises the main one; a tour behind the settings
      // window would be a button that appears to do nothing.
      const tourBtn = settingsViewerBody.querySelector('#sv-show-welcome-tour');
      if (tourBtn) tourBtn.addEventListener('click', () => window.api.showWelcomeTour?.());

      // #829: the session sidebar's section order back to the default. Written at once, not on Save: the order is
      // not a form key, so Save neither holds nor overwrites it. The windows with sidebars apply it from the broadcast;
      // this window has none, and the broadcast skips it.
      const orderResetBtn = settingsViewerBody.querySelector('#sv-sidebar-order-reset');
      if (orderResetBtn) orderResetBtn.addEventListener('click', async () => {
        const label = orderResetBtn.textContent;
        orderResetBtn.disabled = true;
        try {
          await window.api.mergeSetting('global', { sessionSidebarOrder: null });
          window.api.notifySettingsChanged?.();
          orderResetBtn.textContent = 'Done';
        } catch {
          orderResetBtn.textContent = 'Not saved';
        }
        setTimeout(() => { orderResetBtn.textContent = label; orderResetBtn.disabled = false; }, 1500);
      }, listenerSignal ? { signal: listenerSignal } : undefined);

      // #835: the sections shown in the session sidebar. Written at once like the order, and not a form key either. This
      // window holds a snapshot, and a sidebar may have hidden a section since it opened, so each switch reads the stored
      // list fresh and changes only its own section in it.
      const sidebarGroupsBox = settingsViewerBody.querySelector('#sv-sidebar-groups');
      if (sidebarGroupsBox) sidebarGroupsBox.addEventListener('change', async (e) => {
        const box = e.target;
        const id = box && box.dataset ? box.dataset.sidebarGroup : null;
        if (!id) return;
        box.disabled = true;
        try {
          const fresh = (await window.api.getSetting('global')) || {};
          const next = withSidebarGroupHidden(fresh.sessionSidebarHidden, id, !box.checked);
          await window.api.mergeSetting('global', { sessionSidebarHidden: next });
          window.api.notifySettingsChanged?.();
          // The other switches show what is stored now, a section hidden from a sidebar meanwhile included.
          for (const other of sidebarGroupsBox.querySelectorAll('input[data-sidebar-group]')) other.checked = !next.includes(other.dataset.sidebarGroup);
        } catch {
          box.checked = !box.checked;
          showControlMessage({ title: 'Not saved', message: 'The sections shown in the session sidebar could not be saved.' });
        }
        box.disabled = false;
      }, listenerSignal ? { signal: listenerSignal } : undefined);

      // #790: the MCP servers catalog. Bound before the nav wiring, so its rows exist and its `settings-cat-shown`
      // listener is in place before anything can show the category (the PATH check waits for that first show).
      // Its nav entry has no count badge.
      if (window.settingsExternalMcp) window.settingsExternalMcp.bindAddons(settingsViewerBody, listenerSignal, { mayLeave: () => pluginsMayLeave() });

      // --- Two-pane wiring: category nav, live search, "?" help toggles ---
      // The same call the project scope makes (#490) — see wireTwoPane above.
      wireTwoPane();
      // #816: the test runs the SAVED path, because main takes no path from a window. A typed one is applied first.
      for (const [providerId, key, id] of [['github', 'forgeGhPath', 'gh'], ['gitlab', 'forgeGlabPath', 'glab']]) {
        settingsViewerBody.querySelector(`#sv-forge-${id}-test`).addEventListener('click', async () => {
          const note = settingsViewerBody.querySelector(`#sv-forge-${id}-note`);
          const typed = settingsViewerBody.querySelector(`#sv-forge-${id}-path`).value.trim();
          const saved = ((await window.api.getSetting('global')) || {})[key] || '';
          if (typed !== saved) { note.textContent = 'Apply first: the test uses the saved path.'; return; }
          note.textContent = 'Testing…';
          const r = await window.api.forgeCliCheck(providerId);
          note.textContent = r.message;
        }, { signal: listenerSignal });
      }
      // #815: which languages the typed list comes to. Unknown codes are dropped by main, so the field says which.
      {
        const langInput = settingsViewerBody.querySelector('#sv-spell-check-languages');
        const langNote = settingsViewerBody.querySelector('#sv-spell-check-languages-note');
        const showLangs = async () => {
          const r = await window.api.spellCheckLanguages(langInput.value);
          if (!r || !Array.isArray(r.languages)) return;
          if (r.osDecides) {
            settingsViewerBody.querySelector('#sv-spell-check-languages-field').style.display = 'none';
            return;
          }
          // With nothing usable main sets nothing, so the languages in force before stay in force.
          const parts = [r.languages.length ? `In use: ${r.languages.join(', ')}.` : 'The current languages stay.'];
          if (r.unknown.length) parts.push(`Not available: ${r.unknown.join(', ')}.`);
          langNote.textContent = parts.join(' ');
        };
        langInput.addEventListener('input', showLangs, { signal: listenerSignal });
        showLangs();
      }
      // #803: the Plugins group, and a deep link into it (`openSettingsWindow('global', null, { cat })`, one-shot).
      pluginsCtl = window.settingsPlugins.bind(settingsViewerBody, listenerSignal, { scope, projectPath: null, restoreCat });
      const globalSeed = window.__SETTINGS_SEED__;
      window.__SETTINGS_SEED__ = null;
      if (globalSeed && globalSeed.cat && navHasCat(globalSeed.cat)) {
        restoreCat(globalSeed.cat);
        if (globalSeed.item) pluginsCtl.openItem(globalSeed.cat, globalSeed.item);
      }
      takePendingGoto();
    }

    // The switches of the "Switchboard tools" category (#970); only an ON group is stored, off is the absence.
    function readAppToolSwitches() {
      const out = {};
      settingsViewerBody.querySelectorAll('.sv-app-tool').forEach(el => { if (el.checked) out[el.dataset.tool] = true; });
      return out;
    }
    // A backend page already drawn follows a switch at once.
    settingsViewerBody.querySelectorAll('.sv-app-tool').forEach(el => el.addEventListener('change', () => window.backendsPanel?.refreshAppTools()));

    // --- Backends (T-2.3/T-2.6): backends-panel.js owns the section's DOM. Global scope gets the
    // full manage UI (enable toggles, profiles, templates, default launch target + launch
    // defaults); project scope only gets the launch-defaults block, since activation and the
    // default target are global-only settings.
    const backendsRoot = settingsViewerBody.querySelector('#sv-backends-root');
    if (backendsRoot && window.backendsPanel) {
      window.backendsPanel.mount(backendsRoot, {
        isProject,
        projectPath: isProject ? projectPath : null,
        settings: current,
        // The project scope needs BOTH: what it overrides itself (`settings.backendDefaults`) and what
        // it would inherit (`globalDefaults`) — the launch defaults cascade per OPTION, so a row must
        // be able to show the inherited value while the project stores nothing for it (#149).
        globalDefaults: (globalSettings || {}).backendDefaults || {},
        fieldValue,
        useGlobalCheckbox,
        // The global switches of the app's tool groups (#970), under every backend value. Global scope: what the
        // switches on this screen show now, saved or not. Project scope: what is stored.
        appToolDefaults: isProject ? () => (globalSettings || {}).appToolDefaults || {} : readAppToolSwitches,
        // The project scope draws one PANE per backend (#490). Which backends exist is known here first,
        // so the nav entries that reach those panes are built from what the panel reports rather than
        // written down in the markup, where the list would be a guess.
        onBackendPanes: isProject ? addBackendNav : null,
      }).catch(() => {
        backendsRoot.innerHTML = '<div class="settings-hint">Could not load the backend list.</div>';
      });
    }

    // The usage rows carry the backend's real badge, not a bare label — the same SVG the sidebar and
    // the status bar draw, so a row is recognisably the thing it switches on (#191). A new control in
    // this renderer inherits no styling; reuse the badge, never hand-roll a second one.
    if (typeof window.renderBackendIcon === 'function') {
      settingsViewerBody.querySelectorAll('.settings-usage-backend-icon').forEach(slot => {
        const size = Number(slot.dataset.size) || 16;
        slot.appendChild(window.renderBackendIcon(slot.dataset.icon, size));
      });
    }

    // What the tray controls show for the stored value, defaults filled in: a save that finds them so writes the value
    // back as it was stored.
    const usageTrayShown = isProject ? null : (filledWith.usageTray = readUsageTray());
    function readUsageTray() {
      const enabled = settingsViewerBody.querySelector('#sv-usage-tray');
      const mode = settingsViewerBody.querySelector('#sv-usage-tray-mode');
      const backend = settingsViewerBody.querySelector('#sv-usage-tray-backend');
      const seconds = parseInt(settingsViewerBody.querySelector('#sv-usage-tray-seconds')?.value, 10);
      const style = settingsViewerBody.querySelector('#sv-usage-tray-style');
      return {
        enabled: !!(enabled && enabled.checked),
        mode: (mode && mode.value === 'rotate') ? 'rotate' : 'fixed',
        // Kept even in rotate mode, so switching back does not lose the choice — and falling back to
        // what was STORED rather than to null, because a select with no usable option must not be
        // read as "the user cleared this".
        backendId: (backend && backend.value) || usageTrayStored.backendId || null,
        rotateSeconds: Math.max(2, Math.min(600, Number.isFinite(seconds) ? seconds : 8)),
        style: (style && style.value === 'badge') ? 'badge' : 'ring',
      };
    }

    // Terminal tools (T-3.10) — the custom-launcher list of THIS scope. The panel owns its DOM and
    // hands the edited list back at save time (launchersPanel.read).
    const launchersRoot = settingsViewerBody.querySelector('#sv-launchers-root');
    if (launchersRoot && window.launchersPanel) {
      window.launchersPanel.mount(launchersRoot, {
        isProject,
        settings: current,
        globalSettings: isProject ? globalSettings : current,
        useGlobalCheckbox,
      });
    }

    // Use-global checkboxes toggle field disabled state
    settingsViewerBody.querySelectorAll('.use-global-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        const field = cb.dataset.field;
        // Claude's launch options are NOT here any more — they live in Settings → Backends → Claude →
        // Launch defaults, like every other backend's (backendDefaults.<id>, §4a).
        const fieldMap = {
          shellProfile: 'sv-shell-profile',
          terminalShellProfile: 'sv-terminal-shell-profile',
          forgeIssuesEnabled: 'sv-forge-enabled',
          forgeProvider: 'sv-forge-provider',
          forgeRemote: 'sv-forge-remote',
          idleMaintenanceMode: 'sv-idle-maintenance-mode',
          idleMaintenanceRefreshMinutes: 'sv-idle-refresh-minutes',
          idleMaintenanceRefreshLimit: 'sv-idle-refresh-limit',
          idleMaintenanceIdleMinutes: 'sv-idle-minutes',
          idleMaintenanceCeilingMinutes: 'sv-idle-ceiling-minutes',
          idleMaintenanceBestEffortCompact: 'sv-idle-best-effort',
          agentCompaction: 'sv-agent-compaction',
          ...Object.fromEntries(DOCS_LIMITS.map(({ key }) => [key, DOCS_LIMIT_TEXTS[key][0]])),
          docsExclude: 'sv-docs-exclude',
          planDir: 'sv-plan-dir',
          planDirNames: 'sv-plan-dir-names',
          skillsDir: 'sv-skills-dir',
          skillInsertTemplate: 'sv-skill-insert-template',
          taskInsertTemplate: 'sv-task-insert-template',
          handoffDir: 'sv-handoff-dir',
          handoffDirNames: 'sv-handoff-dir-names',
          handoffInsertTemplate: 'sv-handoff-insert-template',
        };
        const input = settingsViewerBody.querySelector('#' + fieldMap[field]);
        if (input) input.disabled = cb.checked;
      });
    });

    // #742: a PROJECT shows the branch & change counts badge only in its second line. The switch still
    // drives worktrees and grid cards, so it stays a normal control; while the line is off a hint says
    // where a project's badge went. It follows the second-line toggle live.
    const secondLineCb = settingsViewerBody.querySelector('#sv-sidebar-second-line');
    const syncVcsBadgeRequires = () => {
      const note = settingsViewerBody.querySelector('#sv-vcs-badge-requires');
      if (note) note.hidden = !!secondLineCb?.checked;
    };
    secondLineCb?.addEventListener('change', syncVcsBadgeRequires);

    // The Maintenance buttons — export, import, rebuild — moved to panels/settings-maintenance.js
    // (#218). Global-only: on a project panel the section is not in the markup and this does nothing.
    initMaintenanceSection();

    // The keyboard shortcut rebinding moved to panels/settings-shortcuts.js (#218). Global-only: on a
    // project panel there are no shortcut buttons and this does nothing.
    //
    // `scShortcuts` stays HERE because both its readers are here — the template above renders the current
    // bindings, and persistSettings writes them — so the module takes ACCESSORS, not the value. Every
    // rebind replaces the object rather than mutating it, so a snapshot would leave this `let`, and
    // therefore the Save, on the bindings from before the user touched anything.
    //
    // Built here and not up with the other modules: `scIsMac` is evaluated at this call, and it is
    // declared further down (with `scShortcuts`) — reading it earlier is a TDZ ReferenceError.
    // `stopShortcutCapture` is kept because two paths below call it — persistSettings and the Cancel
    // button — so leaving the panel by either route ends a capture that is still running. Those two
    // calls are this section's only tie to the rest of this file.
    const { initShortcutSection, stopShortcutCapture } = window.settingsShortcuts.create({
      body: settingsViewerBody,
      isMac: scIsMac,
      getShortcuts: () => scShortcuts,
      setShortcuts: (next) => { scShortcuts = next; },
    });
    initShortcutSection();

    // The project tag chip editor (created above, with the chip markup). The chips it produces ARE the
    // state: persistSettings below re-queries the chip box out of the DOM rather than being handed
    // anything from here, so nothing about the save path changes with this.
    if (projectTags) projectTags.initProjectTagsEditor();

    // #450 — pointing this project's CLIs at its plans directory.
    //
    // Two calls, never one: the preview says what would be written, and the apply recomputes it in the
    // main process rather than writing back whatever the dialog was holding. A dialog that describes one
    // thing and writes another is exactly the failure a preview is supposed to prevent.
    if (isProject) {
      const planBtn = settingsViewerBody.querySelector('#sv-plan-convention');
      if (planBtn) planBtn.addEventListener('click', async () => {
        // Only a directory the user actually TYPED is sent (#630). An untouched field still holds the
        // effective setting, and passing that made the main process treat every setup as a path somebody
        // had just named: a `planDir` the app cannot use — one that leaves the project, one that names
        // the root — was refused here while the plan prompt beside it had already replaced it with
        // `.plans`. That is the divergence #630 closed everywhere else, and this call reopened it.
        // `defaultValue` is the value the markup was rendered with, so this compares against the seed
        // rather than against a second reading of the cascade.
        const planDirInput = settingsViewerBody.querySelector('#sv-plan-dir');
        // An EMPTIED field is still a change, and it means the default — the same thing Save would store.
        // Sending nothing there would set up whatever the setting still says, which is the value the user
        // has just cleared in front of them.
        const planDirChanged = !!planDirInput
          && planDirInput.value.trim() !== (planDirInput.defaultValue || '').trim();
        const typedPlanDir = planDirChanged ? (planDirInput.value.trim() || '.plans') : '';
        // Left out entirely when nothing was typed, so the main process answers from the setting.
        const planOpts = typedPlanDir ? { planDir: typedPlanDir, shared: false } : { shared: false };
        let preview = null;
        try {
          preview = await window.api.planConventionPreview(projectPath, planOpts);
        } catch (err) {
          showControlMessage({ title: 'Could not check', message: err.message, tone: 'danger' });
          return;
        }
        if (!preview || !preview.ok) {
          showControlMessage({ title: 'Cannot set this up', message: (preview && preview.error) || 'unknown error', tone: 'warning' });
          return;
        }
        if (preview.unchanged && preview.dirExists) {
          showControlMessage({ title: 'Already set up', message: `Every installed CLI already writes its plans to ${preview.planDir}.` });
          return;
        }
        // Every file by name, so nothing is written that was not read out first.
        const details = preview.writes.map(w => ({ label: w.backendLabel, value: w.file }));
        details.push({ label: 'Directory', value: preview.dir + (preview.dirExists ? '' : ' (will be created)') });
        const ok = await showControlDialog({
          title: 'Point this project\'s CLIs at its plans directory',
          message: preview.notes.length
            ? preview.notes.join('\n\n')
            : `The setting is added to the files below. Everything already in them is kept.`,
          details,
          confirmLabel: 'Write it',
          tone: preview.versioned ? 'warning' : 'default',
        });
        if (!ok) return;
        const res = await window.api.planConventionApply(projectPath, planOpts);
        if (res && res.ok) {
          showControlToast({ message: `Plans for this project now go to ${res.planDir}`, timeoutMs: 4000 });
        } else {
          showControlMessage({ title: 'Could not write it', message: (res && res.error) || 'unknown error', tone: 'danger' });
        }
      }, { signal: listenerSignal });
    }


    // Everything Save writes — the settings blob plus the stores that are not in it
    // (project tags, templates, the profiles default, the attention hook, the log
    // level) — and everything it applies live. Apply runs exactly this and stays
    // open; Save runs it and closes (#177). One body, so the two can never drift.
    /**
     * The handoff read list, from its comma-separated field.
     *
     * An empty field is not "no directories": it means the user cleared it, and storing an empty list
     * would hide every packet they have. It falls back to the defaults, which is what the main process
     * does with an empty list anyway — the two agreeing is the point.
     */
    // Comma separated, and an emptied field means the DEFAULT rather than "no directories": a list that
    // can be emptied is a setting that hides every plan the project has (#470, the handoff rule below).
    function readPlanDirNames() {
      const raw = settingsViewerBody.querySelector('#sv-plan-dir-names')?.value || '';
      const names = raw.split(',').map(n => n.trim()).filter(Boolean);
      return names.length ? names : ['.plans', 'docs/plans', 'plans', '.agent/plans'];
    }

    function readHandoffDirNames() {
      const raw = settingsViewerBody.querySelector('#sv-handoff-dir-names')?.value || '';
      const names = raw.split(',').map(n => n.trim()).filter(Boolean);
      return names.length ? names : ['.handoffs', 'docs/handoffs', 'handoffs', '.agent/handoffs'];
    }

    /**
     * Say what became of the attention hook (#146/O19).
     *
     * A DIALOG rather than a note beside the toggle, and that is forced rather than chosen: Save closes
     * the panel and Apply rebuilds it 600 ms later, so anything inserted into the DOM here is gone before
     * it can be read. It is not noisy either — it appears only when the toggle actually CHANGED and the
     * write did not fully take effect, which is `devBlocked` (an unpackaged build refuses to write into
     * the CLI's shared settings file) or a refused write. A success says nothing.
     *
     * Until this existed the answer was discarded, and the toggle then read as on with no hook behind
     * it — the one failure a hook-based feature must not have silently.
     */
    async function noteHookOutcome(outcome) {
      if (!outcome || (outcome.ok && !outcome.devBlocked)) return;
      if (typeof showControlMessage !== 'function') return;
      await showControlMessage(outcome.devBlocked
        ? {
          title: 'Setting saved, hook not installed',
          message: 'An unpackaged build does not write into the CLI\'s shared settings file, so no hook was added. The setting is stored and takes effect from the packaged app.',
          tone: 'warning',
        }
        : {
          title: 'Setting saved, hook not written',
          message: 'The setting is stored, but the CLI\'s settings file could not be updated, so attention detection still runs off the terminal check alone.',
          details: { Reason: outcome.error || 'unknown error' },
          tone: 'warning',
        });
    }

    // This window is a snapshot (#146): a field nobody touched here, and another writer has changed since, keeps the newer
    // value. It can stay open behind the main window for as long as an install takes (#977). `savedAs` is the blob the
    // form stands on: what it was filled from, then what the last Save wrote (Apply rebuilds the form a moment later). Where
    // that Save kept a newer value the form still shows the old one, so that is what it stands on there (`kept`, #985).
    let savedAs = current;
    let kept = {};
    function keepNewer(settings, stored) {
      kept = {};
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      // A project's blob is written whole, so a key added or taken away meanwhile counts there as well.
      for (const key of isProject ? new Set([...Object.keys(savedAs), ...Object.keys(stored)]) : Object.keys(settings)) {
        const was = savedAs[key] !== undefined || isProject ? savedAs[key] : filledWith[key];
        if (same(stored[key], was) || !same(settings[key], was)) continue;
        kept[key] = was;
        if (stored[key] !== undefined) settings[key] = stored[key];
        else if (isProject) delete settings[key];
      }
    }
    async function persistSettings() {
      let settings = {};
      // Checked by main before anything is written (#1005); a project that uses the global list stores none.
      const docsExclude = isProject && settingsViewerBody.querySelector('.use-global-cb[data-field="docsExclude"]')?.checked ? undefined : await checkedDocsExclude();
      if (docsExclude === null) return false;

      if (isProject) {
        // The MCP servers list (#789) is checked BEFORE anything is written: an entry the launch would drop
        // silently is refused here, with the reason on screen, and the whole save waits for the fix.
        const mcp = window.settingsExternalMcp.read(settingsViewerBody);
        if (mcp.problem) {
          settingsViewerBody.querySelector('.settings-nav-item[data-cat="mcp"]')?.click();
          return false;
        }
        if (mcp.list !== undefined) settings[window.settingsExternalMcp.SETTING_KEY] = mcp.list;
        settings[window.settingsExternalMcp.PRUNE_KEY] = mcp.prune === true;
        // The documentation folders (#974) are checked by main before anything is written, like the list above.
        const named = (settingsViewerBody.querySelector('#sv-docs-folders')?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
        if (named.length) {
          const checked = await window.api.checkDocsFolders(projectPath, named);
          if (!checked || !checked.ok) {
            settingsViewerBody.querySelector('.settings-nav-item[data-cat="project"]')?.click();
            showControlMessage({ title: 'Documentation folders', message: (checked && checked.text) || 'The folders could not be checked.' });
            return false;
          }
          settings.docsFolders = checked.folders || named;
        }
        // Only save fields where "use global" is unchecked
        settingsViewerBody.querySelectorAll('.use-global-cb').forEach(cb => {
          if (!cb.checked) {
            const field = cb.dataset.field;
            const fieldMap = {
              // Both shells cascade per project (T-2.5). `terminalShellProfile` is not consumed yet
              // (Phase 3, T-3.7); 'inherit' means "use the CLI shell", so this is a no-op today.
              shellProfile: () => settingsViewerBody.querySelector('#sv-shell-profile').value || 'auto',
              forgeIssuesEnabled: () => settingsViewerBody.querySelector('#sv-forge-enabled').checked,
              forgeProvider: () => settingsViewerBody.querySelector('#sv-forge-provider').value || 'auto',
              forgeRemote: () => (settingsViewerBody.querySelector('#sv-forge-remote')?.value || '').trim() || 'origin',
              ...idleMaintenanceReaders(),
              ...docsLimitReaders(),
              docsExclude: () => docsExclude,
              planDir: () => (settingsViewerBody.querySelector('#sv-plan-dir')?.value || '').trim() || '.plans',
              planDirNames: () => readPlanDirNames(),
              handoffDir: () => (settingsViewerBody.querySelector('#sv-handoff-dir')?.value || '').trim() || '.handoffs',
              handoffDirNames: () => readHandoffDirNames(),
              // #859: both were shown with a "use global" box and never read here, so a project override was dropped.
              skillsDir: () => (settingsViewerBody.querySelector('#sv-skills-dir')?.value || '').trim(),
              skillInsertTemplate: () => (settingsViewerBody.querySelector('#sv-skill-insert-template')?.value || '').trim(),
              taskInsertTemplate: () => (settingsViewerBody.querySelector('#sv-task-insert-template')?.value || '').trim(),
              handoffInsertTemplate: () => (settingsViewerBody.querySelector('#sv-handoff-insert-template')?.value || '').trim(),
              terminalShellProfile: () => settingsViewerBody.querySelector('#sv-terminal-shell-profile').value || 'inherit',
              // Custom launchers (T-3.10): the project stores only its OWN entries. The effective
              // list a launch menu shows is global ⊕ project (project wins by id) — merged at read
              // time in custom-launchers.js, NOT here, so the global list stays a live template.
              customLaunchers: () => (window.launchersPanel
                ? (window.launchersPanel.read(settingsViewerBody.querySelector('#sv-launchers-root')) || [])
                : []),
            };
            if (fieldMap[field]) settings[field] = fieldMap[field]();
          }
        });
        // Project-only field (no "use global"): custom display name, '' = use directory.
        const dnInput = settingsViewerBody.querySelector('#sv-display-name');
        if (dnInput) settings.displayName = dnInput.value.trim();
        // Project tags (#98) persist to their own store, not the settings blob.
        // Per-backend launch options cascade per OPTION (#149): the project stores ONLY what it
        // overrides. There is no "use global" checkbox for the whole blob any more — each option has
        // its own — so this is written unconditionally, and an empty object legitimately means "this
        // project overrides nothing".
        if (window.backendsPanel && settingsViewerBody.querySelector('#sv-backends-root')) {
          settings.backendDefaults = window.backendsPanel.readProjectDefaults(
            settingsViewerBody.querySelector('#sv-backends-root'));
        }

        const chipsBox = settingsViewerBody.querySelector('#sv-project-tags-chips');
        if (chipsBox && projectTags) {
          // Definitions read NOW, not at open: a typed chip for an existing tag sends that tag's colour
          // rather than recolouring it (#675), and the tag lists above can create one mid-edit.
          const defs = (await window.api.projectTagsListAll().catch(() => [])) || [];
          const tags = projectTags.readChipTags(defs);
          try { await window.api.projectTagsSet(projectPath, tags); } catch {}
        }
      } else {
        // Claude's launch options are saved by the Backends panel now (backendDefaults.claude), not
        // here — this section keeps only the settings that are NOT a backend's launch option.
        {
          // 0 = no limit — preserve a literal 0; only fall back to the default
          // for blank/garbage/negative input (#144).
          const parseLimit = (sel, def) => {
            const v = parseInt(settingsViewerBody.querySelector(sel).value, 10);
            return Number.isNaN(v) || v < 0 ? def : v;
          };
          settings.visibleSessionCount = parseLimit('#sv-visible-count', 10);
          settings.sessionMaxAgeDays = parseLimit('#sv-max-age', 3);
          // #278: the age Auto folds a project at. Same 0-is-a-value reading as the two above.
          settings.sidebarCollapseAgeDays = parseLimit('#sv-collapse-age', 3);
        }
        settings.autoHideDays = parseInt(settingsViewerBody.querySelector('#sv-auto-hide-days').value) || 0;
        {
          // Clamp semantics shared with the status bar via utils.js (#79).
          const clampPair = (warnSel, critSel, dWarn, dCrit) => clampUsageThreshold(
            parseInt(settingsViewerBody.querySelector(warnSel).value, 10) || dWarn,
            parseInt(settingsViewerBody.querySelector(critSel).value, 10) || dCrit,
            dWarn, dCrit);
          const five = clampPair('#sv-usage-5h-warn', '#sv-usage-5h-crit', 60, 80);
          const seven = clampPair('#sv-usage-7d-warn', '#sv-usage-7d-crit', 75, 90);
          settings.usage5hWarn = five.warn;
          settings.usage5hCrit = five.crit;
          settings.usage7dWarn = seven.warn;
          settings.usage7dCrit = seven.crit;
        }
        {
          // Which backends the status bar shows (#191). Global-only — and it already is: this whole
          // branch is the global one, like backend activation itself.
          //
          // MERGE over the stored map, never replace it: the rows on screen are only the backends that
          // are enabled right now, so writing a fresh object from them would silently drop the tick of a
          // backend the user has temporarily switched off. Turning Codex off for a day must not erase
          // the wish to see its usage when it comes back.
          //
          // A row nobody touched is left as it is stored, a missing key included (it means shown).
          const stored = { ...usageSelection };
          settingsViewerBody.querySelectorAll('.sv-usage-backend').forEach(cb => {
            if (cb.checked !== (stored[cb.dataset.backend] !== false)) stored[cb.dataset.backend] = !!cb.checked;
          });
          settings.usageBackends = stored;
        }
        {
          // The tray icon (#113). One object rather than four flat keys: it is one feature with one
          // switch, and a mode that is meaningless without the backend beside it.
          const tray = readUsageTray();
          // The seconds as typed: what is read from the field is clamped, so a stored 1000 and a typed 600 read the same.
          const untouched = JSON.stringify(tray) === JSON.stringify(usageTrayShown)
            && settingsViewerBody.querySelector('#sv-usage-tray-seconds')?.value === String(usageTraySecondsValue);
          settings.usageTray = (untouched && current.usageTray) || tray;
        }
        settings.terminalTheme = settingsViewerBody.querySelector('#sv-terminal-theme').value || 'switchboard';
        {
          const famSel = settingsViewerBody.querySelector('#sv-terminal-font-family').value;
          const famCustom = settingsViewerBody.querySelector('#sv-terminal-font-custom').value.trim();
          settings.terminalFontFamily = famSel === 'custom' ? (famCustom || DEFAULT_TERMINAL_FONT) : famSel;
          const size = parseInt(settingsViewerBody.querySelector('#sv-terminal-font-size').value, 10);
          settings.terminalFontSize = Math.max(8, Math.min(28, Number.isFinite(size) ? size : 12));
        }
        settings.terminalRightClick = settingsViewerBody.querySelector('#sv-right-click').value || 'menu';
        settings.terminalMouseReporting = settingsViewerBody.querySelector('#sv-mouse-reporting').value || 'native';
        settings.externalEditorCommand = (settingsViewerBody.querySelector('#sv-external-editor')?.value || '').trim();
        // Empty means "use the default", so it is stored as an empty string rather than as the default
        // text — otherwise changing the default later would not reach anyone who had ever opened Settings.
        settings.planInsertTemplate = (settingsViewerBody.querySelector('#sv-plan-insert-template')?.value || '').trim();
        for (const [field, read] of Object.entries({ ...idleMaintenanceReaders(), ...docsLimitReaders() })) settings[field] = read();
        settings.docsExclude = docsExclude;
        const svPlanDir = settingsViewerBody.querySelector('#sv-plan-dir');
        if (svPlanDir) settings.planDir = (svPlanDir.value || '').trim() || '.plans';
        if (settingsViewerBody.querySelector('#sv-plan-dir-names')) settings.planDirNames = readPlanDirNames();
        // Same rule for the skill fields: empty is stored as empty, meaning "whatever the default is",
        // so changing a default later still reaches everyone who has opened Settings once.
        const svSkillTemplate = settingsViewerBody.querySelector('#sv-skill-insert-template');
        if (svSkillTemplate) settings.skillInsertTemplate = (svSkillTemplate.value || '').trim();
        const svTaskTemplate = settingsViewerBody.querySelector('#sv-task-insert-template');
        if (svTaskTemplate) settings.taskInsertTemplate = (svTaskTemplate.value || '').trim();
        const svSkillsDir = settingsViewerBody.querySelector('#sv-skills-dir');
        if (svSkillsDir) settings.skillsDir = (svSkillsDir.value || '').trim();
        const svSubmitSkill = settingsViewerBody.querySelector('#sv-submit-skill-on-pick');
        if (svSubmitSkill) settings.submitSkillOnPick = !!svSubmitSkill.checked;
        // The handoff fields (#468/#469). Same empty-means-default rule as the two above; the read list
        // is a comma-separated field, so an empty one falls back rather than storing "no directories at
        // all" — which would be a setting that hides every packet the user has.
        const svHandoffTemplate = settingsViewerBody.querySelector('#sv-handoff-insert-template');
        if (svHandoffTemplate) settings.handoffInsertTemplate = (svHandoffTemplate.value || '').trim();
        const svHandoffDir = settingsViewerBody.querySelector('#sv-handoff-dir');
        if (svHandoffDir) settings.handoffDir = (svHandoffDir.value || '').trim() || '.handoffs';
        if (settingsViewerBody.querySelector('#sv-handoff-dir-names')) settings.handoffDirNames = readHandoffDirNames();
        settings.fileClickTarget = settingsViewerBody.querySelector('#sv-file-click-target')?.value === 'external' ? 'external' : 'internal';
        settings.markdownDefaultView = settingsViewerBody.querySelector('#sv-markdown-default-view')?.value === 'preview' ? 'preview' : 'code';
        settings.editorToolbarMode = settingsViewerBody.querySelector('#sv-editor-toolbar-mode')?.value === 'plain' ? 'plain' : 'toolbar';
        settings.editorToolbarHtmlTags = settingsViewerBody.querySelector('#sv-editor-toolbar-html-tags')?.value === 'off' ? 'off' : 'on';
        {
          const placement = settingsViewerBody.querySelector('#sv-editor-toolbar-placement')?.value;
          settings.editorToolbarPlacement = (placement === 'overlay' || placement === 'selection') ? placement : 'bar';
        }
        settings.editorToolbarVisibility = settingsViewerBody.querySelector('#sv-editor-toolbar-visibility')?.value === 'hover' ? 'hover' : 'always';
        settings.gpuAcceleration = settingsViewerBody.querySelector('#sv-gpu-acceleration').value || 'auto';
        // Select only rendered on Windows — keep the stored value elsewhere.
        {
          const conptyEl = settingsViewerBody.querySelector('#sv-conpty-backend');
          if (conptyEl) settings.conptyBackend = conptyEl.value === 'system' ? 'system' : 'bundled';
        }
        settings.terminalCloseBehavior = settingsViewerBody.querySelector('#sv-terminal-close-behavior').value || 'kill';
        // `settingsOpenMode` was written here. Settings open in a window of their own and there is
        // nothing left to choose (#365); a migration takes the stored value out of the blob, so a
        // save from here does not put it back.
        settings.sidebarCollapseDefault = settingsViewerBody.querySelector('#sv-collapse-default').value || 'auto';
        // #277 VCS chip settings (global).
        // A field that is not on screen keeps what was there, like the subagent fields below (#745): the
        // section used to sit inside the subagent conditional, and a Save then wrote every one of these off.
        { const el = settingsViewerBody.querySelector('#sv-vcs-enabled'); settings.vcsChipEnabled = el ? !!el.checked : vcsChipEnabledValue; }
        { const el = settingsViewerBody.querySelector('#sv-vcs-badge'); settings.vcsShowBadge = el ? !!el.checked : vcsShowBadgeValue; }
        {
          const el = settingsViewerBody.querySelector('#sv-vcs-poll');
          const n = el ? parseInt(el.value, 10) : vcsPollSecondsValue;
          settings.vcsPollSeconds = Number.isFinite(n) && n > 0 ? n : 20;
        }
        { const el = settingsViewerBody.querySelector('#sv-vcs-count-untracked'); settings.vcsCountUntracked = el ? !!el.checked : vcsCountUntrackedValue; }
        settings.sessionDisplayMode = settingsViewerBody.querySelector('#sv-display-mode').value || 'panes';
        settings.paneToolsPlacement = settingsViewerBody.querySelector('#sv-pane-tools')?.value || 'bar';
        settings.paneCloseEmpty = !!settingsViewerBody.querySelector('#sv-pane-close-empty')?.checked;
        { const n = parseInt(settingsViewerBody.querySelector('#sv-pane-bg-scrollback')?.value, 10); settings.paneBackgroundScrollback = Number.isFinite(n) && n > 0 ? n : 0; }
        settings.projectSortMode = settingsViewerBody.querySelector('#sv-project-sort')?.value || 'activity';
        settings.favoritesOwnList = !!settingsViewerBody.querySelector('#sv-favorites-own-list')?.checked;
        settings.pixelSessionIcon = !!settingsViewerBody.querySelector('#sv-pixel-session-icon')?.checked;
        settings.sidebarProjectSecondLine = !!settingsViewerBody.querySelector('#sv-sidebar-second-line')?.checked;
        {
          // #620. The blob is REPLACED on save, so both keys are always written. A number outside 1–100 is
          // clamped to the nearest bound (the `min`/`max` attributes do not stop typing); only a value that is
          // not a number at all falls back to the default.
          const n = parseInt(settingsViewerBody.querySelector('#sv-context-fill-handoff')?.value, 10);
          settings.contextFillHandoffPercent = Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 80;
          const el = settingsViewerBody.querySelector('#sv-show-context-fill');
          settings.showContextFill = el ? !!el.checked : showContextFillValue;
          const bg = settingsViewerBody.querySelector('#sv-show-background-tasks');
          settings.showBackgroundTasks = bg ? !!bg.checked : showBackgroundTasksValue;
        }
        // The subagent controls are absent when the capability gate hid the section (#230/#231). set-setting
        // REPLACES the blob (no merge), so an omitted key is an ERASED key — a bare `if (el)` would reset a
        // stored preference to its default on the next unrelated Save. Write the remembered value when the
        // control is absent, exactly like the attention-hook toggle below.
        { const el = settingsViewerBody.querySelector('#sv-subagent-live-status'); settings.subagentLiveStatus = el ? !!el.checked : subagentLiveStatusValue; }
        { const el = settingsViewerBody.querySelector('#sv-show-subagents'); settings.showSubagents = el ? !!el.checked : showSubagentsValue; }
        { const el = settingsViewerBody.querySelector('#sv-subagent-layout'); settings.subagentLayout = el ? (el.value || 'a') : subagentLayoutValue; }
        {
          // 0 = never hide, so a literal 0 must survive — same rule as the two limits above (#144/#248).
          const el = settingsViewerBody.querySelector('#sv-orphan-subagent-max-age');
          const v = el ? parseInt(el.value, 10) : NaN;
          settings.orphanSubagentMaxAgeDays = Number.isNaN(v) || v < 0 ? orphanSubagentMaxAgeDaysValue : v;
        }
        settings.stickyAttentionInbox = !!settingsViewerBody.querySelector('#sv-sticky-attention-inbox')?.checked;
        settings.awaySummary = !!settingsViewerBody.querySelector('#sv-away-summary')?.checked;
        settings.awayIdleMinutes = Math.max(1, Math.min(240, parseInt(settingsViewerBody.querySelector('#sv-away-idle-minutes')?.value, 10) || 10));
        {
          // The two handoff prompts. Empty, or unchanged from the built-in default ⇒ store '' so the
          // runtime default is used (never freeze a copy of it into the user's settings).
          const hp = settingsViewerBody.querySelector('#sv-handoff-prompt')?.value || '';
          settings.handoffPrompt = (hp.trim() && hp.trim() !== defaultHandoffPrompt.trim()) ? hp : '';
          const rp = settingsViewerBody.querySelector('#sv-handoff-read-prompt')?.value || '';
          settings.handoffReadPrompt = (rp.trim() && rp.trim() !== defaultHandoffReadPrompt.trim()) ? rp : '';
          // The plan prompt follows the same rule — a copy of the default frozen into the settings blob
          // is a prompt that stops improving when the default does.
          const pp = settingsViewerBody.querySelector('#sv-plan-prompt')?.value || '';
          settings.planPrompt = (pp.trim() && pp.trim() !== defaultPlanPrompt.trim()) ? pp : '';
        }
        settings.tabCloseBehavior = settingsViewerBody.querySelector('#sv-tab-close').value || 'closeView';
        settings.tabMiddleClickCloses = settingsViewerBody.querySelector('#sv-tab-middle-click').checked;
        settings.tabDragReorder = settingsViewerBody.querySelector('#sv-tab-drag').checked;
        settings.tabAutoCloseMode = settingsViewerBody.querySelector('#sv-tab-autoclose-mode').value || 'always';
        {
          const d = parseInt(settingsViewerBody.querySelector('#sv-tab-autoclose-delay').value, 10);
          settings.tabAutoCloseDelaySec = Math.max(0, Math.min(120, Number.isFinite(d) ? d : 5));
        }
        settings.liveRenderBackground = settingsViewerBody.querySelector('#sv-live-render-background').checked;
        settings.restoreSessionsOnLaunch = settingsViewerBody.querySelector('#sv-restore-sessions').checked;
        settings.confirmQuitWithRunningSessions = settingsViewerBody.querySelector('#sv-confirm-quit').checked;
        settings.expandToolOutput = settingsViewerBody.querySelector('#sv-expand-tool-output').checked;
        settings.conversationEnterWhileBusy = settingsViewerBody.querySelector('#sv-conversation-enter-while-busy')?.value === 'steer' ? 'steer' : 'hold';
        settings.conversationConfirmStop = settingsViewerBody.querySelector('#sv-conversation-confirm-stop')?.checked !== false;
        settings.conversationFileInsert = settingsViewerBody.querySelector('#sv-conversation-file-insert')?.value === 'at' ? 'at' : 'path';
        settings.sessionSidebarDefault = settingsViewerBody.querySelector('#sv-session-sidebar-default')?.value === 'open' ? 'open' : 'closed';
        settings.sessionSidebarScope = sessionSidebarScopeOf({ sessionSidebarScope: settingsViewerBody.querySelector('#sv-session-sidebar-scope')?.value });
        {
          const rows = parseInt(settingsViewerBody.querySelector('#sv-session-sidebar-task-rows')?.value, 10);
          settings.sessionSidebarTaskRows = Number.isFinite(rows) ? Math.max(5, Math.min(200, rows)) : 30;
        }
        settings.forgeIssuesEnabled = settingsViewerBody.querySelector('#sv-forge-enabled').checked;
        settings.forgeProvider = settingsViewerBody.querySelector('#sv-forge-provider').value || 'auto';
        settings.forgeGhPath = (settingsViewerBody.querySelector('#sv-forge-gh-path').value || '').trim();
        settings.forgeGlabPath = (settingsViewerBody.querySelector('#sv-forge-glab-path').value || '').trim();
        settings.spellCheck = settingsViewerBody.querySelector('#sv-spell-check').checked;
        settings.spellCheckLanguages = (settingsViewerBody.querySelector('#sv-spell-check-languages')?.value || '').trim();
        settings.documentPreview = settingsViewerBody.querySelector('#sv-document-preview')?.value === 'inline' ? 'inline' : 'card';
        {
          const kb = parseInt(settingsViewerBody.querySelector('#sv-document-preview-max-kb')?.value, 10);
          settings.documentPreviewMaxKB = Number.isFinite(kb) ? Math.max(64, Math.min(65536, kb)) : 2048;
        }
        {
          // A field not in the DOM keeps the stored value rather than turning it back on.
          const el = settingsViewerBody.querySelector('#sv-document-pdf-thumbnails');
          settings.documentPdfThumbnails = el ? el.checked : documentPdfThumbnailsValue;
        }
        // The attention hook now lives on the CLAUDE backend page (it patches Claude's own
        // settings.json, so it belongs to Claude — but it is not a launch option, hence still a plain
        // global setting). That page is only in the DOM while it is open: keep the stored value when
        // it is not, instead of silently switching the hook off.
        {
          const el = settingsViewerBody.querySelector('#sv-attention-hooks');
          settings.attentionHooks = el ? el.checked : attentionHooksValue;
        }
        {
          // The same page, drawn only in an isolated instance (#938); without the control the stored value stays.
          const el = settingsViewerBody.querySelector('#sv-isolated-global-instructions');
          settings.isolatedGlobalInstructions = el ? el.value : isolatedGlobalInstructionsValue;
        }
        const svSecretCleanup = settingsViewerBody.querySelector('#sv-secret-ref-cleanup');
        if (svSecretCleanup) settings.secretRefCleanupOnSessionStop = svSecretCleanup.checked;
        const svSecretSweep = settingsViewerBody.querySelector('#sv-secret-ref-sweep');
        if (svSecretSweep) settings.secretRefSweepMinutes = Math.max(0, parseInt(svSecretSweep.value, 10) || 0);
        settings.shellProfile = settingsViewerBody.querySelector('#sv-shell-profile').value || 'auto';
        settings.terminalShellProfile = settingsViewerBody.querySelector('#sv-terminal-shell-profile')?.value || 'inherit';
        settings.logLevel = settingsViewerBody.querySelector('#sv-log-level')?.value || 'info';
        if (settingsViewerBody.querySelector('.sv-app-tool')) settings.appToolDefaults = readAppToolSwitches();
        // Backends (T-2.3/T-2.6): backendEnabled.<id> + defaultLaunchTarget (both global-only) and
        // backendDefaults.<id>.<opt>. Null when the section never mounted — then leave the stored
        // values alone rather than clobbering them with an empty object.
        {
          const bs = window.backendsPanel
            ? window.backendsPanel.readGlobal(settingsViewerBody.querySelector('#sv-backends-root'))
            : null;
          if (bs) {
            settings.backendEnabled = bs.backendEnabled;
            settings.defaultLaunchTarget = bs.defaultLaunchTarget;
            // Per CLI, the mode the New Session picker row starts with both modes on (#761 E6 d).
            settings.pickerModeByBackend = bs.pickerModeByBackend;
            settings.backendDefaults = bs.backendDefaults;
            // Per-backend environment variables. Only a template could carry a bundle before, so the
            // only way to give Codex a variable was to wrap it in a whole extra backend.
            settings.backendEnv = bs.backendEnv;
            // Per-backend handoff prompt override (empty = use the global one). NOT a launch option —
            // it is typed into the running agent, not put on its command line.
            settings.handoffPromptByBackend = bs.handoffPromptByBackend;
            settings.handoffReadPromptByBackend = bs.handoffReadPromptByBackend;
            // …and the plan prompt, which is typed into the agent the same way (#486).
            settings.planPromptByBackend = bs.planPromptByBackend;
          }
        }
        // Templates (profiles.json) are STAGED by their editor and committed here — so this one Save
        // means the same thing everywhere on the screen, and Cancel really cancels. They live in their
        // own store, not in the settings blob, hence the separate call rather than another key above.
        if (window.backendsPanel && typeof window.backendsPanel.commitTemplates === 'function') {
          const res = await window.backendsPanel.commitTemplates();
          if (res && !res.ok && typeof showControlMessage === 'function') {
            await showControlMessage({
              title: 'Some templates were not saved',
              message: res.errors.join('\n'),
              tone: 'danger',
            });
          }
        }
        // Terminal tools (T-3.10): the GLOBAL launcher list — the template every project inherits.
        // Null when the panel never mounted → leave the stored list alone.
        {
          const ls = window.launchersPanel
            ? window.launchersPanel.read(settingsViewerBody.querySelector('#sv-launchers-root'))
            : null;
          if (ls) settings.customLaunchers = ls;
        }
        // Build only the form-managed keys here; these sub-objects are re-based on
        // the freshly-read global below so a second settings window's changes since
        // this dialog opened aren't clobbered (issue #75) — hence no stale `current`
        // spread as a base.
        settings.notifications = {
          enabled: settingsViewerBody.querySelector('#sv-notify-enabled').checked,
          notifyOnReady: settingsViewerBody.querySelector('#sv-notify-ready').checked,
          sound: settingsViewerBody.querySelector('#sv-attention-sound').checked,
        };
        settings.runningInbox = {
          mode: settingsViewerBody.querySelector('#sv-running-inbox-mode')?.value || 'until-read',
          minutes: Math.max(1, Math.min(120, parseInt(settingsViewerBody.querySelector('#sv-running-inbox-minutes')?.value, 10) || 5)),
        };
        // scShortcuts carries only the session-nav/grid bindings; non-managed keys
        // (e.g. deadeye's nextAttention) are preserved by the re-base below.
        settings.shortcuts = scShortcuts;
      }
      stopShortcutCapture();

      // Merge form values into existing settings to preserve keys not managed by the form
      if (!isProject) {
        const existing = (await window.api.getSetting('global')) || {};
        keepNewer(settings, existing);
        // The welcome tour stores the switch alone. The select shows a backend then, so the save stores it: the icon would
        // otherwise pick one of its own.
        const trayBackend = !settings.usageTray.backendId && readUsageTray().backendId;
        if (trayBackend) {
          if (!('usageTray' in kept)) kept.usageTray = settings.usageTray; // what the untouched form gives the next Save too
          settings.usageTray = { ...settings.usageTray, backendId: trayBackend };
        }
        // Re-base the hand-merged sub-objects on the freshly-read global so keys another
        // settings window changed since this dialog opened aren't clobbered — a rebind of
        // the non-managed nextAttention shortcut, or any future notifications key. The
        // form's own toggles/bindings still win for the keys it manages (issue #75).
        settings.notifications = { ...(existing.notifications || {}), ...settings.notifications };
        settings.shortcuts = { ...(existing.shortcuts || {}), ...settings.shortcuts };
        settings = { ...existing, ...settings };
        // #892, #893: the scope changed, so the shared sidebar state starts again. The main window fills it from what its
        // active session shows when this save reaches it (`sessionSidebarSharedChanged`).
        if (settings.sessionSidebarScope !== sessionSidebarScopeOf(existing)) settings.sessionSidebarSharedState = null;
        delete settings.sessionSidebarShared; // the switch the scope replaced
      } else {
        keepNewer(settings, (await window.api.getSetting(settingsKey)) || {});
      }

      await window.api.setSetting(settingsKey, settings);
      savedAs = { ...settings, ...kept };

      // Keep the profiles store's own default in step with the single default marker: if the
      // default launch target is a user profile, it is also the default profile; otherwise no
      // profile is the default (a plain Claude launch must not pick one up).
      if (!isProject && settings.defaultLaunchTarget && window.api.profiles) {
        try {
          const res = await window.api.profiles.list();
          const isProfile = ((res && res.profiles) || []).some(p => p.id === settings.defaultLaunchTarget);
          await window.api.profiles.setDefault(isProfile ? settings.defaultLaunchTarget : null);
        } catch {}
      }

      // Standalone settings window: tell the main window to re-apply the changes
      // (it owns the live UI). The in-app overlay applies directly below instead.
      if (window.__SETTINGS_WINDOW__ && !isProject && typeof window.api.notifySettingsChanged === 'function') {
        window.api.notifySettingsChanged();
      }

      // Update visibleSessionCount, sessionMaxAgeDays, and theme
      if (!isProject) {
        if (settings.visibleSessionCount != null && typeof window._setVisibleSessionCount === 'function') {
          window._setVisibleSessionCount(settings.visibleSessionCount);
        }
        if (settings.sessionMaxAgeDays != null && typeof window._setSessionMaxAge === 'function') {
          window._setSessionMaxAge(settings.sessionMaxAgeDays);
        }
        // #278: the startup fold applies to the NEXT render, so it has to reach the sidebar's copy here
        // as well — a save that only wrote the blob would leave this session on the old mode.
        if (settings.sidebarCollapseDefault && typeof window._setSidebarCollapseDefault === 'function') {
          window._setSidebarCollapseDefault(settings.sidebarCollapseDefault);
        }
        if (settings.sidebarCollapseAgeDays != null && typeof window._setSidebarCollapseAgeDays === 'function') {
          window._setSidebarCollapseAgeDays(settings.sidebarCollapseAgeDays);
        }
        if (settings.terminalTheme && typeof window._applyTerminalTheme === 'function') {
          window._applyTerminalTheme(settings.terminalTheme);
        }
        if (settings.terminalFontFamily && typeof window._setTerminalFontFamily === 'function') {
          window._setTerminalFontFamily(settings.terminalFontFamily);
        }
        if (settings.terminalFontSize && typeof window._setTerminalFontSize === 'function') {
          window._setTerminalFontSize(settings.terminalFontSize);
        }
        if (settings.notifications && typeof window._setNotificationSettings === 'function') {
          window._setNotificationSettings(settings.notifications);
        }
        if (settings.runningInbox && typeof window._setRunningInboxSetting === 'function') {
          window._setRunningInboxSetting(settings.runningInbox);
        }
        if (typeof window._applyNotificationSettings === 'function') {
          window._applyNotificationSettings(settings);
        }
        if (typeof window._applySessionDisplaySettings === 'function') {
          window._applySessionDisplaySettings(settings);
        }
        if (settings.terminalRightClick && typeof window._applyTerminalRightClick === 'function') {
          window._applyTerminalRightClick(settings.terminalRightClick);
        }
        if (settings.terminalMouseReporting && typeof window._applyTerminalMouseReporting === 'function') {
          window._applyTerminalMouseReporting(settings.terminalMouseReporting);
        }
        if (typeof window._setGpuAcceleration === 'function') {
          window._setGpuAcceleration(settings.gpuAcceleration || 'auto');
        }
        if (typeof window._setUsageThresholds === 'function') {
          window._setUsageThresholds({ fiveHWarn: settings.usage5hWarn, fiveHCrit: settings.usage5hCrit, sevenDWarn: settings.usage7dWarn, sevenDCrit: settings.usage7dCrit });
        }
        if (settings.usageBackends && typeof window._setUsageBackendSelection === 'function') {
          window._setUsageBackendSelection(settings.usageBackends);
        }
        if (settings.usageTray && typeof window._setUsageTray === 'function') {
          window._setUsageTray(settings.usageTray);
        }
        {
          const autoAddEl = settingsViewerBody.querySelector('#sv-project-auto-add');
          if (autoAddEl && typeof window.api.setProjectAutoAdd === 'function') {
            // Owns projectAutoAdd + the addedProjects seed in main; notifies the
            // renderer to reload the sidebar. Not stored via the generic blob save.
            await window.api.setProjectAutoAdd(autoAddEl.checked);
          }
        }
        if (settings.shortcuts && typeof window._applyShortcuts === 'function') {
          window._applyShortcuts(settings.shortcuts);
        }
        // #17: apply project sort mode + favorites presentation from the saved blob.
        if (typeof window._applyProjectSortSettings === 'function') {
          window._applyProjectSortSettings(settings);
        }
        if (typeof refreshSidebar === 'function') refreshSidebar();
      }

      // No reload of the project list here: `loadProjects` lives in app.js, which this window does not
      // load — since the in-app overlay was dropped the project scope is served by the pop-out only, so
      // the branch that used to stand here was dead (#433). Main pushes projects-changed on a
      // `project:<path>` save instead, which reaches every window rather than just this one.
      // Rebuild the sidebar tag-filter chips so newly added/removed tags show up.
      if (isProject && typeof window._refreshProjectTagFilter === 'function') {
        window._refreshProjectTagFilter();
      }

      // Write/remove the reversible ~/.claude hook when the toggle changes.
      //
      // The ANSWER is shown, not discarded (#146/O19). Main returns `{ devBlocked }` for an unpackaged
      // build (it will not point a hook at a binary that is not there) and `{ ok: false, error }` for a
      // refused write — and its own comment says it returns them "so the renderer can note why the toggle
      // didn't take effect". Nothing noted it: the toggle read as on and no hook existed, which is the
      // one failure a hook-based feature must not have silently.
      if (!isProject && settings.attentionHooks !== attentionHooksValue) {
        let outcome = null;
        try {
          outcome = await window.api.configureAttentionHook(settings.attentionHooks);
        } catch (err) {
          outcome = { ok: false, error: (err && err.message) || 'unknown error' };
        }
        await noteHookOutcome(outcome);
      }

      // Log level applies live — no restart (#121).
      if (!isProject && settings.logLevel !== logLevelValue) {
        try { await window.api.setLogLevel(settings.logLevel); } catch {}
      }
    }

    // The green flash a pressed button shows before the panel does whatever comes next. Save and
    // Apply say "✓ Saved"; Hide and Remove say what THEY did (#565), which is why the wording is a
    // parameter rather than baked in. `.is-saved` is styled for every button in `.settings-btn-row`,
    // so the two project buttons wear it without a class of their own.
    const flashSaved = (btn, label = '✓ Saved') => {
      btn.textContent = label;
      btn.classList.add('is-saved');
    };

    // Save button
    svBtn('#sv-save-btn').addEventListener('click', async () => {
      if (!pluginsMayLeave()) return;   // a skill page with unsaved text says so on itself (#803)
      if (await persistSettings() === false) return;
      flashSaved(svBtn('#sv-save-btn'));
      setTimeout(() => closeSettingsViewer(), 600);
    });

    // Apply button (#177): save and stay, so several categories can be adjusted and
    // checked one after another. The panel is rebuilt from the SAVED state afterwards
    // — the editors, and the values this closure compares against (the attention hook,
    // the log level, the shortcuts working copy), all have to move on with it, or a
    // second Apply would re-fire changes that are no longer changes, and a Cancel would
    // still be holding the pre-Apply state. Rebuilding is what makes Apply idempotent
    // and leaves Cancel discarding only what was edited since.
    svBtn('#sv-apply-btn').addEventListener('click', async () => {
      if (!pluginsMayLeave()) return;   // the rebuild below would drop a skill page's unsaved text (#803)
      if (await persistSettings() === false) return;
      flashSaved(svBtn('#sv-apply-btn'));
      // Come back to the category the user was on, not to the top of the nav.
      const activeCat = settingsViewerBody.querySelector('.settings-nav-item.active')?.dataset.cat || null;
      const openedAt = viewerGeneration;
      setTimeout(async () => {
        // The rebuild must not outlive the panel it is rebuilding. Cancel, a click into a
        // session, or a second Apply within the 600 ms would otherwise be undone by this
        // timer — it reopens the settings over whatever the user is now looking at.
        if (viewerGeneration !== openedAt || !viewerIsOpen()) return;
        await openSettingsViewer(scope, projectPath);
        // A backend's pane is drawn after main answers, so this may find nothing yet — `addBackendNav`
        // asks again when it does (#490).
        restoreCat(activeCat);
      }, 600);
    });

    // Cancel button
    svBtn('#sv-cancel-btn').addEventListener('click', () => {
      if (!pluginsMayLeave()) return;   // unsaved skill text is not discarded by a Cancel meant for the settings (#803)
      stopShortcutCapture();
      closeSettingsViewer();
    });

    // Hide and Remove are different things (#167), so the project page offers both. It used to have one
    // button that said "Hide" and called removeProject — back when they were the same act.
    // No reload here either (#433): hide and remove both push projects-changed from projects.js, and
    // `loadProjects` would resolve to nothing in this window anyway.
    // WHERE THE VIEW GOES once the project this screen is about leaves the list (#565): the screen
    // closes, and the button that was pressed says what happened on the way out.
    //
    // Closing rather than going "back to the project list", for two reasons that are not preference:
    //   - The screen has exactly one subject. Every field writes to `project:<path>` and every entry
    //     under BACKENDS describes that project, so after the action there is nothing left to show.
    //   - There is no project list in this window to go back to. The scope is settled once, from the
    //     URL, while the window loads (`settings-window.js`); the list of projects lives in the main
    //     window. Landing on one here would mean building a surface that does not exist — and closing
    //     puts the user in front of that list anyway, with the row already gone.
    //
    // What stood here hid the viewer and showed `#placeholder`. That element is index.html's, and the
    // panel has not been an overlay in that page since #365 — so in the only window that runs this
    // code the first line blanked the window and the second threw on a null. The user was left with an
    // empty window and no word either way, which is also what made the failure in #566 invisible.
    const closeAfterProjectAction = (btn, label) => {
      flashSaved(btn, label);
      setTimeout(() => closeSettingsViewer(), 600);
    };

    // The same gap on the failure side: `toast` is app.js's, this window never loads it, and
    // `typeof toast === 'function'` is quietly false here — so a refused Hide or Remove reported
    // itself to nobody at all. `showControlMessage` is how the rest of this panel says something
    // went wrong, and it is loaded in both windows.
    const reportProjectActionError = (title, error) => {
      showControlMessage({ title, message: String(error || 'unknown error'), tone: 'danger' });
    };

    const hideBtn = svBtn('#sv-remove-btn');
    if (hideBtn) {
      hideBtn.addEventListener('click', async () => {
        if (!pluginsMayLeave()) return;   // this screen closes after it: a skill page's unsaved text is asked first (#803)
        const confirmed = await showControlDialog({
          title: 'Hide Project',
          message: 'The project stays on the list, Switchboard just stops showing it. New sessions do not bring it back — restore it from the hidden list. No files are deleted.',
          confirmLabel: 'Hide Project',
          tone: 'warning',
          details: { Project: shortName, Path: projectPath },
        });
        if (!confirmed) return;
        const res = await window.api.hideProject(projectPath);
        if (res && res.error) { reportProjectActionError('Could not hide the project', res.error); return; }
        closeAfterProjectAction(hideBtn, '✓ Hidden');
      });
    }

    const removeProjectBtn = svBtn('#sv-remove-project-btn');
    if (removeProjectBtn) {
      removeProjectBtn.addEventListener('click', async () => {
        if (!pluginsMayLeave()) return;   // as Hide above (#803)
        const confirmed = await showControlDialog({
          title: 'Remove Project',
          message: 'The project comes off the list and its cached sessions are cleared. Your transcripts stay on disk: the old ones will not bring it back, but a NEW session in this folder will. To delete the history itself, use Remove in Settings → Projects.',
          confirmLabel: 'Remove Project',
          tone: 'warning',
          details: { Project: shortName, Path: projectPath },
        });
        if (!confirmed) return;
        const res = await window.api.removeProject(projectPath);
        if (res && res.error) { reportProjectActionError('Could not remove the project', res.error); return; }
        closeAfterProjectAction(removeProjectBtn, '✓ Removed');
      });
    }
  }

  // Expose globally
  window.openSettingsViewer = openSettingsViewer;
  window.closeSettingsViewer = closeSettingsViewer;
})();
