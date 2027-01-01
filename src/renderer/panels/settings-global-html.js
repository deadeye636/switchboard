// --- Settings: the global settings form's markup (#218) ---
//
// One function, one template literal: the whole two-pane global settings form — the nav and every
// category pane. It is the largest single thing that was inside `openSettingsViewer`, and the only part
// of this file's #218 split that is pure string building: it reads values, it touches no DOM and binds no
// listener. settings-panel.js assigns the result to `settingsViewerBody.innerHTML` and then wires the
// controls the usual way.
//
// WHY IT TAKES ONE OBJECT AND DESTRUCTURES IT
//
//   Every name below used to be a local of `openSettingsViewer`, read directly by the template. Rewriting
//   ~57 reads to `v.thing` would have been ~57 chances to typo one — and a typo does not throw. It renders
//   the literal text `undefined` where a value was interpolated, or an empty control where a ternary read
//   it, silently, in a form nothing tests and nothing loads. So the template text moved unchanged (bar one
//   dropped leading newline — a whitespace text node before a block element); the destructure below is what
//   makes the old names resolve again. The diff is a move, not a rewrite, which is the only reason it can
//   be checked by reading it.
//
//   The list was computed, not hand-written: walk the template for identifiers, keep the ones declared as
//   locals of `openSettingsViewer`. Two of them (handoffPromptValue, handoffReadPromptValue) appear only in
//   the last ninety lines — a hand-picked list would plausibly have missed exactly those, and the result
//   would have been two blank textareas and a green suite. The walk is not infallible either: its first
//   version matched identifiers in the template's TEXT, so it also "found" `current` in the prose "the
//   current projects stay" and passed a value nothing reads. Match `${...}` expressions, not words.
//
// A NAME DROPPED FROM THE DESTRUCTURE THROWS rather than rendering blank — it becomes a free identifier
// with no global to catch it. That is worth knowing and worth not over-trusting: it holds only as long as
// no top-level declaration anywhere in the shared scope happens to share the name (nothing guards that),
// and it does NOT cover the other direction — drop a key from the CALL SITE while it stays in the
// destructure and you get `undefined`, silently.
//
// EVERY VALUE IS A SNAPSHOT, AND THAT IS CORRECT: the form is rendered once per open, before any of the
// sections wire themselves. `scShortcuts` is a `let` that the shortcut section later rebinds — this
// renders the bindings as they are at open time, which is exactly what the old inline template did.
//
// NOT passed, because they are not locals — this is the file's silent-capture register, and it is complete:
//   escapeHtml                                        lib/utils.js
//   SHORTCUT_DEFS, SHORTCUT_GROUPS,
//   shortcutDefsByGroup, formatBinding                shell/shortcuts.js
//   TERMINAL_THEMES                                   terminal/terminal-themes.js
// All six are top-level declarations of classic scripts, so they resolve at call time from the shared
// global scope, and both index.html and settings.html load all three defining files. Keep this list
// honest: it is the only place that records what this file reaches for outside its own arguments.

(function () {
  'use strict';

  function settingsGlobalHtml(v) {
    const {
      DEFAULT_TERMINAL_FONT, TERMINAL_FONT_PRESETS, advChev, attentionSoundValue, autoHideDaysValue,
      collapseDefaultValue, collapseAgeValue, vcsChipEnabledValue, vcsShowBadgeValue, vcsPollSecondsValue, vcsCountUntrackedValue,
      confirmQuitValue, conptyBackendValue, displayModeValue, paneToolsPlacementValue,
      paneCloseEmptyValue, paneBackgroundScrollbackValue,
      externalEditorValue, planInsertTemplateValue, planDirValue, planDirNamesValue, skillInsertTemplateValue, skillsDirValue, taskInsertTemplateValue, submitSkillOnPickValue,
      handoffDirValue, handoffDirNamesValue, handoffInsertTemplateValue, fileClickTargetValue, markdownDefaultViewValue, editorToolbarModeValue, editorToolbarHtmlTagsValue, editorToolbarPlacementValue, editorToolbarVisibilityValue,
      favoritesOwnListValue, gpuAccelValue, handoffPromptValue, planPromptValue, idleMaintenanceFields, agentCompactionField,
      handoffReadPromptValue, help, isMacPlatform, isWinPlatform, logLevelValue, maxAgeValue,
      mouseModeValue, nextAttentionShortcutLabel, notifyEnabledValue, notifyOnReadyValue,
      pixelSessionIconValue, sidebarProjectSecondLineValue, contextFillHandoffPercentValue, showContextFillValue, showBackgroundTasksValue,
      projectAutoAddValue, projectSortValue, restoreSessionsValue, rightClickValue, expandToolOutputValue, conversationEnterWhileBusyValue, conversationConfirmStopValue, conversationFileInsertValue, sessionSidebarDefaultValue, sessionSidebarScopeValue, sessionSidebarTaskRowsValue, sessionSidebarGroupsHtml, spellCheckValue, spellCheckLanguagesValue, forgeEnabledValue, forgeProviderValue, forgeGhPathValue, forgeGlabPathValue, documentPreviewValue, documentPreviewMaxKBValue, documentPdfThumbnailsValue,
      runningInboxMinutesValue, runningInboxModeValue, scIsMac, scShortcuts, secretRefCleanupValue,
      secretRefSweepValue, shellProfileValue, shellProfiles,
      appToolRowsHtml, docsToolFields,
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
    } = v;

    return `      <div class="settings-shell">
        <nav class="settings-nav">
          <div class="settings-search">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#7a7a90" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
            <input id="sv-search" type="text" placeholder="Search settings…" autocomplete="off">
          </div>
          <div class="settings-nav-head">Switchboard</div>
          <button class="settings-nav-item active" data-cat="sessions">Sessions <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="idle-maintenance">Session idle maintenance <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="terminal">Terminal <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="editor">Editor &amp; files <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="documents">Documents <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="layout">Layout &amp; tabs <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="projects">Projects &amp; sidebar <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="usage">Usage &amp; notifications <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="secrets">Secrets <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="shortcuts">Hotkeys <span class="settings-nav-count"></span></button>
          <div class="settings-nav-sep"></div>
          <div class="settings-nav-head">Extensions</div>
          <button class="settings-nav-item" data-cat="backends">Backends</button>
          <button class="settings-nav-item" data-cat="app-tools">Switchboard tools <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="launchers">Custom launchers</button>
          <button class="settings-nav-item" data-cat="tags">Tags</button>
          ${window.settingsInstructions.navHtml()}
          ${window.settingsSsh ? window.settingsSsh.navHtml() : ''}
          ${window.settingsPlugins.navHtml('global')}
          <div class="settings-nav-sep"></div>
          <div class="settings-nav-head">App</div>
          <button class="settings-nav-item" data-cat="maintenance">Maintenance <span class="settings-nav-count"></span></button>
          <button class="settings-nav-item" data-cat="about">About</button>
        </nav>

        <div class="settings-main">
          <div class="settings-form">
            <div class="settings-no-results" id="sv-no-results">No settings match your search.</div>

            <!-- ===== Sessions ===== -->
            <section class="settings-cat active" data-cat="sessions">
              <div class="settings-cat-head"><h2>Sessions</h2><p>How Claude launches and what it may touch.</p></div>

              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Restore sessions on launch</span>${help}</div>
                    <div class="settings-description">Reopen the sessions you had open when you last quit.</div>
                    <div class="settings-more">Restores the active session and grid view too. Sessions are resumed, not kept running in the background.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-restore-sessions" ${restoreSessionsValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Ask before closing while sessions run</span>${help}</div>
                    <div class="settings-description">Confirm before closing, because it stops every running session and terminal.</div>
                    <div class="settings-more">The processes are children of the app: when it goes, they go. A CLI in the middle of a turn loses what it was doing, and an accidental Alt+F4 is enough. Switch this off and the window closes without asking.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-confirm-quit" ${confirmQuitValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show tool calls expanded</span>${help}</div>
                    <div class="settings-description">A tool call's input and output start open in the conversation and history.</div>
                    <div class="settings-more">Off: click the tool's name to open it. Applies to what is drawn next.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-expand-tool-output" ${expandToolOutputValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Enter while a turn runs</span>${help}</div>
                    <div class="settings-description">What Enter does with a prompt while the agent works; ${isMacPlatform ? 'Cmd' : 'Ctrl'}+Enter does the other.</div>
                    <div class="settings-more">Applies in the conversation view. Queue holds the prompt until the turn has ended; it can still be edited or withdrawn. Steer sends it into the running turn at its next tool call, as the CLI's own terminal does; it can be taken back only until it is delivered, and in Codex not at all.</div>
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-conversation-enter-while-busy" class="settings-select">
                      <option value="hold" ${conversationEnterWhileBusyValue !== 'steer' ? 'selected' : ''}>Queue</option>
                      <option value="steer" ${conversationEnterWhileBusyValue === 'steer' ? 'selected' : ''}>Steer</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Confirm before Stop</span>${help}</div>
                    <div class="settings-description">Stop and Escape need a second press in the conversation view.</div>
                    <div class="settings-more">Off: the first click or Escape stops the turn or the running shell line. The Stop on a single task or shell line in a list is always one press.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-conversation-confirm-stop" ${conversationConfirmStopValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Pasted or dropped file</span>${help}</div>
                    <div class="settings-description">How a file that is not attached is named in the conversation input.</div>
                    <div class="settings-more">Path writes its path; the agent reads the file only if it needs it. @path writes the form the @ completion writes, and Claude then puts the whole file into the turn before the model sees it, a large file or a secret one included, unless a permissions deny rule forbids reading it. Pi and Codex treat both the same.</div>
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-conversation-file-insert" class="settings-select">
                      <option value="path" ${conversationFileInsertValue !== 'at' ? 'selected' : ''}>Path</option>
                      <option value="at" ${conversationFileInsertValue === 'at' ? 'selected' : ''}>@path</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Check spelling</span>${help}</div>
                    <div class="settings-description">Marks misspelled words in text fields such as the conversation input.</div>
                    <div class="settings-more">A right click on a marked word offers corrections, where its language has them, and adds it to the dictionary.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-spell-check" ${spellCheckValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field" id="sv-spell-check-languages-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Spelling languages</span>
                    <div class="settings-description">Language codes separated by commas; empty means de-DE, en-US.</div>
                    <div class="settings-description" id="sv-spell-check-languages-note"></div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" id="sv-spell-check-languages" class="settings-input" value="${escapeHtml(spellCheckLanguagesValue)}" placeholder="de-DE, en-US" autocomplete="off" spellcheck="false">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Documents in the conversation</span>${help}</div>
                    <div class="settings-description">How a document an agent read is drawn: as a card or inline.</div>
                    <div class="settings-more">Card: one card with the first page, a viewer to page and zoom, and Open buttons. Inline: the tool output as before, every page image in the conversation.</div>
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-document-preview" class="settings-select">
                      <option value="card" ${documentPreviewValue !== 'inline' ? 'selected' : ''}>Card</option>
                      <option value="inline" ${documentPreviewValue === 'inline' ? 'selected' : ''}>Inline</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Largest first page shown as a thumbnail (KB)</span>${help}</div>
                    <div class="settings-description">No thumbnail when the first page image is larger than this (64 to 65536 KB).</div>
                    <div class="settings-more">The card keeps its name and buttons. Applies to what is drawn next.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-document-preview-max-kb" min="64" max="65536" value="${documentPreviewMaxKBValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">First-page thumbnail for a whole PDF</span>${help}</div>
                    <div class="settings-description">Show a PDF's first page once its card scrolls into view.</div>
                    <div class="settings-more">Applies to a PDF read without page images: the file is read when the card scrolls into view. Off: nothing is read before you click the card. Applies to what is drawn next.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-document-pdf-thumbnails" ${documentPdfThumbnailsValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">CLI shell</span>
                    <div class="settings-description">Shell that hosts Claude and every backend CLI; applies to new sessions only.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-shell-profile">
                      <option value="auto" ${shellProfileValue === 'auto' ? 'selected' : ''}>Auto (detect)</option>
                      ${shellProfiles.map(p =>
                        `<option value="${escapeHtml(p.id)}" ${shellProfileValue === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
                      ).join('')}
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Terminal shell</span>
                    <div class="settings-description">Shell for the in-app Terminal and External Terminal; inherit = use the CLI shell above.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-terminal-shell-profile">
                      <option value="inherit" ${terminalShellProfileValue === 'inherit' ? 'selected' : ''}>Inherit from CLI shell</option>
                      <option value="auto" ${terminalShellProfileValue === 'auto' ? 'selected' : ''}>Auto (detect)</option>
                      ${shellProfiles.map(p =>
                        `<option value="${escapeHtml(p.id)}" ${terminalShellProfileValue === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
                      ).join('')}
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Session sidebar on a new session</span>${help}</div>
                    <div class="settings-description">Whether the sidebar starts open in a session that has no setting yet.</div>
                    <div class="settings-more">A session you have already opened or closed it in keeps its own state. Applies to sessions opened from now on.</div>
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-session-sidebar-default" class="settings-select">
                      <option value="closed" ${sessionSidebarDefaultValue !== 'open' ? 'selected' : ''}>Closed</option>
                      <option value="open" ${sessionSidebarDefaultValue === 'open' ? 'selected' : ''}>Open</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Session sidebar state applies to</span>${help}</div>
                    <div class="settings-description">Whether sidebar state is kept per session, per project, or for all sessions.</div>
                    <div class="settings-more">State means whether the sidebar is open, its width and which sections are expanded. A shared state starts from the active session in the main window. To leave it for one session, right-click its tab or its sidebar's heading and choose Keep own sidebar state.</div>
                  </div>
                  <div class="settings-field-control">
                    <select id="sv-session-sidebar-scope" class="settings-select">
                      <option value="session" ${sessionSidebarScopeValue === 'session' ? 'selected' : ''}>Each session</option>
                      <option value="project" ${sessionSidebarScopeValue === 'project' ? 'selected' : ''}>Each project</option>
                      <option value="global" ${sessionSidebarScopeValue === 'global' ? 'selected' : ''}>All sessions</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Tasks and issues shown in the session sidebar</span>${help}</div>
                    <div class="settings-description">Rows per list before Show more, from 5 to 200.</div>
                    <div class="settings-more">Counts for the tasks and for the issues separately. Issues are read from GitHub or GitLab 100 at a time, and &quot;Show more&quot; reads the next ones when it needs them.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-session-sidebar-task-rows" min="5" max="200" value="${sessionSidebarTaskRowsValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Order of the session sidebar's sections</span>${help}</div>
                    <div class="settings-description">Drag a section by its grip, or press Alt+Up or Alt+Down on it.</div>
                    <div class="settings-more">The grip is at the right of the section's heading. One order for every session sidebar. The button puts the default order back at once, without Save.</div>
                  </div>
                  <div class="settings-field-control">
                    <button type="button" class="settings-action-btn" id="sv-sidebar-order-reset">Reset order</button>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Sections shown in the session sidebar</span>${help}</div>
                    <div class="settings-description">Switch a section off to hide it in every session sidebar.</div>
                    <div class="settings-more">A hidden section reads nothing. Right-clicking a section's heading in the sidebar shows the same list. Applies at once, without Save.</div>
                  </div>
                  <div class="settings-field-control settings-sidebar-groups" id="sv-sidebar-groups">
                    ${sessionSidebarGroupsHtml}
                  </div>
                </div>
              </div>


            </section>

            <!-- ===== Session idle maintenance (spec 45) ===== -->
            <section class="settings-cat" data-cat="idle-maintenance">
              <div class="settings-cat-head"><h2>Session idle maintenance</h2><p>What happens to pipe-driven sessions while they sit idle, and whether an agent may compact its own.</p></div>
              <div class="settings-section">${idleMaintenanceFields}${agentCompactionField}
              </div>
            </section>

            <!-- ===== Maintenance ===== -->
            <section class="settings-cat" data-cat="maintenance">
              <div class="settings-cat-head"><h2>Maintenance</h2><p>Repair and move your Switchboard data.</p></div>
              <!-- The welcome tour, reachable again (#146). It lives in MAINTENANCE rather than About:
                   About is a plate — version, lineage, license, runtime — and this is a thing you DO, next
                   to the other things you do to an installation. It OPENS the tour rather than resetting
                   the welcomeDismissed flag, because resetting it would make the tour reappear unasked on
                   the next launch, which is the one thing that flag exists to prevent. The tour lives in
                   the main window, so the click relays through main and this window closes on the way.
                   NO BACKTICKS IN HERE: this comment sits inside a template literal, and one ends it. -->
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header">
                      <span class="settings-label">Welcome tour</span>
                    </div>
                    <div class="settings-description">What a new installation does not explain by itself.</div>
                  </div>
                  <div class="settings-field-control">
                    <button class="settings-action-btn" id="sv-show-welcome-tour" type="button">Show the tour</button>
                  </div>
                </div>
              </div>

              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Export settings</span>${help}</div>
                    <div class="settings-description">Write the global settings to a JSON file, as a backup or to move your setup.</div>
                    <div class="settings-more">Project settings are not exported (they are tied to a path on this machine). The file does contain the paths <b>you</b> configured — added and hidden projects, a pre-launch command, a launcher's working directory. It never contains a secret: those live in your environment, and Switchboard only stores <code>$VAR</code> references to them.</div>
                  </div>
                  <div class="settings-field-control">
                    <button type="button" class="settings-action-btn" id="sv-export-settings">Export…</button>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Import settings</span>${help}</div>
                    <div class="settings-description">Read a settings file back in; its values replace yours, others are kept.</div>
                    <div class="settings-more">Applied immediately — no restart. Unsaved edits in this dialog are discarded.</div>
                  </div>
                  <div class="settings-field-control">
                    <button type="button" class="settings-action-btn danger" id="sv-import-settings">Import…</button>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Rebuild session cache</span>${help}</div>
                    <div class="settings-description">Drop and re-scan the session index if sessions look stale.</div>
                    <div class="settings-more">Also use it if sessions look wrong. A full re-scan may take a while.</div>
                  </div>
                  <div class="settings-field-control">
                    <button type="button" class="settings-action-btn danger" id="sv-rebuild-cache">Rebuild session cache…</button>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Log level</span>${help}</div>
                    <div class="settings-description">Detail written to the app log; applies at once, no restart.</div>
                    <div class="settings-more"><b>Normal</b> records status transitions and session lifecycle. <b>Debug</b> adds per-decision detail. <b>Trace</b> also logs every terminal escape sequence — the CLI retitles on each spinner frame, so this writes roughly ten lines per second per busy session. Use Trace only while reproducing a problem.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-log-level">
                      <option value="info" ${logLevelValue === 'info' ? 'selected' : ''}>Normal</option>
                      <option value="debug" ${logLevelValue === 'debug' ? 'selected' : ''}>Debug</option>
                      <option value="silly" ${logLevelValue === 'silly' ? 'selected' : ''}>Trace (very verbose)</option>
                    </select>
                  </div>
                </div>
              </div>
            </section>

            <!-- ===== Switchboard's own tool groups (#970) ===== -->
            <section class="settings-cat" data-cat="app-tools">
              <div class="settings-cat-head"><h2>Switchboard tools</h2><p>Each switch applies to every backend that offers the group. A backend or a project can differ; a change takes effect at the next session start.</p></div>
              <div class="settings-section">${appToolRowsHtml}
              </div>
              <div class="settings-subhead">What the documentation tools index</div>
              <div class="settings-section">${docsToolFields}
              </div>
            </section>

            <!-- ===== Backends (Phase 2, T-2.3/T-2.6) ===== -->
            <section class="settings-cat" data-cat="backends">
              <div class="settings-cat-head"><h2>Backends</h2><p>Which coding agents Switchboard can launch.</p></div>
              <div id="sv-backends-root"></div>
            </section>

            <!-- ===== Terminal ===== -->
            <section class="settings-cat" data-cat="terminal">
              <div class="settings-cat-head"><h2>Terminal</h2><p>Appearance and input for terminal sessions.</p></div>

              <div class="settings-subhead">Appearance</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Theme</span>
                    <div class="settings-description">Color theme for terminal sessions.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-terminal-theme">
                      ${Object.entries(TERMINAL_THEMES).map(([key, t]) =>
                        `<option value="${key}" ${themeValue === key ? 'selected' : ''}>${escapeHtml(t.label)}</option>`
                      ).join('')}
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Font</span>${help}</div>
                    <div class="settings-description">Monospace font for terminals; ${isMacPlatform ? '⌘' : 'Ctrl'} + / − / 0 resizes it live.</div>
                    <div class="settings-more">Proportional fonts break column alignment. The font must be installed; an unknown name falls back silently. Pick <b>Custom</b> to enter your own family below.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-terminal-font-family">
                      ${TERMINAL_FONT_PRESETS.map(f =>
                        `<option value="${escapeHtml(f.value)}" ${terminalFontSelectValue === f.value ? 'selected' : ''}>${escapeHtml(f.label)}</option>`
                      ).join('')}
                      <option value="custom" ${terminalFontSelectValue === 'custom' ? 'selected' : ''}>Custom&hellip;</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Custom font family</span>
                    <div class="settings-description">Used only when <b>Custom</b> is selected above, e.g. <code>'IBM Plex Mono', monospace</code>.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-terminal-font-custom" placeholder="${escapeHtml(DEFAULT_TERMINAL_FONT)}" value="${escapeHtml(terminalFontCustomValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Font size</span>${help}</div>
                    <div class="settings-description">Terminal font size in pixels, 8 to 28.</div>
                    <div class="settings-more">A session without a terminal scales its conversation to match.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-terminal-font-size" min="8" max="28" value="${terminalFontSizeValue}">
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Input &amp; behaviour</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Right-click action</span>${help}</div>
                    <div class="settings-description">Menu, copy/paste (Windows style), copy while selecting, a selection action bar, or the native xterm default.</div>
                    <div class="settings-more"><b>Menu</b>: context menu with file-link actions, copy &amp; paste. <b>Copy or paste</b>: copy the selection, or paste when nothing is selected. <b>Copy on selection</b>: finishing a selection copies it and the right button always pastes (the X11 / PuTTY split). <b>Selection bar + paste</b>: selecting text pops a floating action bar (Copy / Create task); right-click pastes, or opens the menu over a link. <b>Native</b>: xterm default. Takes effect on the next right-click.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-right-click">
                      <option value="menu" ${rightClickValue === 'menu' ? 'selected' : ''}>Menu</option>
                      <option value="copy-paste" ${rightClickValue === 'copy-paste' ? 'selected' : ''}>Copy or paste</option>
                      <option value="copy-on-select" ${rightClickValue === 'copy-on-select' ? 'selected' : ''}>Copy on selection, right-click pastes</option>
                      <option value="action-bar" ${rightClickValue === 'action-bar' ? 'selected' : ''}>Selection bar + paste</option>
                      <option value="default" ${rightClickValue === 'default' ? 'selected' : ''}>Native</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Mouse mode</span>${help}</div>
                    <div class="settings-description">How the mouse works in terminals: Native, Select or Off.</div>
                    <div class="settings-more"><b>Native</b>: xterm default; the program receives clicks, drags and wheel. Select text with Shift+drag. <b>Select</b>: mouse tracking stays on so the wheel scrolls the TUI content natively, but a left-drag forces a local text selection and the program stops seeing left-clicks — links stay clickable; this is the PowerShell/conhost feel. <b>Off</b>: Switchboard strips the mouse-tracking escape sequences, so left-drag always selects but the TUI receives no mouse events (the wheel won't scroll an alt-screen TUI). Open terminals update immediately.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-mouse-reporting">
                      <option value="native" ${mouseModeValue === 'native' ? 'selected' : ''}>Native</option>
                      <option value="select" ${mouseModeValue === 'select' ? 'selected' : ''}>Select (PowerShell-style)</option>
                      <option value="off" ${mouseModeValue === 'off' ? 'selected' : ''}>Off</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Closing a terminal tab</span>${help}</div>
                    <div class="settings-description">Kill the shell, or keep it running to reopen later.</div>
                    <div class="settings-more">Independent of the Claude session close behavior. <b>Kill the shell</b>: end the shell process. <b>Keep running</b>: close the view only; the shell keeps running and can be reopened.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-terminal-close-behavior">
                      <option value="kill" ${terminalCloseValue !== 'keep' ? 'selected' : ''}>Kill the shell</option>
                      <option value="keep" ${terminalCloseValue === 'keep' ? 'selected' : ''}>Keep running</option>
                    </select>
                  </div>
                </div>
              </div>

              <details class="settings-adv">
                <summary>${advChev}Advanced</summary>
                <div class="settings-section">
                  <div class="settings-field">
                    <div class="settings-field-info">
                      <div class="settings-field-header"><span class="settings-label">GPU rendering (WebGL)</span>${help}</div>
                      <div class="settings-description">Render terminals on the GPU for lower CPU load with heavy output.</div>
                      <div class="settings-more">Auto uses WebGL and automatically falls back to the DOM renderer for all terminals once the GPU/driver drops or corrupts a WebGL context. On forces WebGL; Off always uses the DOM renderer. Pick Off if you still see rendering glitches (silent atlas corruption emits no event, so Auto can't catch that case).</div>
                    </div>
                    <div class="settings-field-control">
                      <select class="settings-select" id="sv-gpu-acceleration">
                        <option value="auto" ${gpuAccelValue === 'auto' ? 'selected' : ''}>Auto (WebGL, fall back to DOM)</option>
                        <option value="on" ${gpuAccelValue === 'on' ? 'selected' : ''}>On (force WebGL)</option>
                        <option value="off" ${gpuAccelValue === 'off' ? 'selected' : ''}>Off (DOM renderer)</option>
                      </select>
                    </div>
                  </div>
                </div>
                ${isWinPlatform ? `<div class="settings-section">
                  <div class="settings-field">
                    <div class="settings-field-info">
                      <div class="settings-field-header"><span class="settings-label">Windows ConPTY</span>${help}</div>
                      <div class="settings-description">Pseudo-console backend for terminals. Applies to newly started terminals.</div>
                      <div class="settings-more">Bundled uses the conpty.dll shipped with the app (Windows Terminal codebase) instead of the in-box Windows ConPTY. The system one mis-handles rapid in-place redraws, leaving stale or duplicated rows (e.g. a doubled status line) that only a resize clears. Pick System to fall back to the OS pseudo-console if terminals misbehave.</div>
                    </div>
                    <div class="settings-field-control">
                      <select class="settings-select" id="sv-conpty-backend">
                        <option value="bundled" ${conptyBackendValue === 'bundled' ? 'selected' : ''}>Bundled (recommended)</option>
                        <option value="system" ${conptyBackendValue === 'system' ? 'selected' : ''}>System</option>
                      </select>
                    </div>
                  </div>
                </div>` : ''}
              </details>
            </section>

            <!-- ===== Editor & files (#471) ===== -->
            <section class="settings-cat" data-cat="editor">
              <div class="settings-cat-head"><h2>Editor &amp; files</h2><p>What opens a file, and how the built-in editor behaves.</p></div>

              <div class="settings-subhead">Opening</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">External editor</span>${help}</div>
                    <div class="settings-description">Command or path that opens files externally; empty = your OS default app.</div>
                    <div class="settings-more">Used for Ctrl/Cmd+click on a terminal file link, the right-click menu and the file panel's open-external button. Examples: <code>code</code>, <code>subl</code>, <code>notepad++</code>, or a full path. The file path is passed as the first argument (no shell). Falls back to the OS default when empty or if the command fails.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-external-editor" placeholder="OS default" value="${escapeHtml(externalEditorValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Clicking a file link opens</span>${help}</div>
                    <div class="settings-description">What a plain click on a terminal file link opens; Ctrl/Cmd+click opens the other.</div>
                    <div class="settings-more"><b>Internal panel</b>: the built-in file viewer/editor. <b>External editor</b>: the configured external editor (or your OS default). Either way, holding Ctrl/Cmd while clicking opens the opposite target.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-file-click-target">
                      <option value="internal" ${fileClickTargetValue !== 'external' ? 'selected' : ''}>Internal panel</option>
                      <option value="external" ${fileClickTargetValue === 'external' ? 'selected' : ''}>External editor</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Previewable files open as</span>${help}</div>
                    <div class="settings-description">How Markdown, HTML and similar files first open in the internal editor.</div>
                    <div class="settings-more">The preview toggle in the viewer still overrides this per file. <b>Code</b>: the source editor. <b>Rendered preview</b>: the read-only rendered view. This only sets the initial mode; switching in the viewer is remembered per viewer as before.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-markdown-default-view">
                      <option value="code" ${markdownDefaultViewValue !== 'preview' ? 'selected' : ''}>Code</option>
                      <option value="preview" ${markdownDefaultViewValue === 'preview' ? 'selected' : ''}>Rendered preview</option>
                    </select>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Markdown &amp; formatting</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Source editor</span>${help}</div>
                    <div class="settings-description">Whether the source editor of Markdown and HTML files has the formatting bar.</div>
                    <div class="settings-more">Other files have no bar either way. <b>With formatting bar</b>: the <i>edit</i> mode, two rows of formatting buttons above the editor. <b>Plain editor</b>: the <i>text</i> mode, the same editor without them. Both remain reachable from the viewer; this only sets which one a file opens in.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-editor-toolbar-mode">
                      <option value="toolbar" ${editorToolbarModeValue !== 'plain' ? 'selected' : ''}>With formatting bar</option>
                      <option value="plain" ${editorToolbarModeValue === 'plain' ? 'selected' : ''}>Plain editor</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Where the formatting bar sits</span>${help}</div>
                    <div class="settings-description">Where the formatting bar sits in the source editor.</div>
                    <div class="settings-more">The commands are the same in all three. <b>Under the toolbar</b>: a strip in the layout, wrapping to a second line when the panel is narrow. <b>Floating over the editor</b>: the same strip as a tile in the top-right corner, with the text scrolling beneath it. <b>Beside the selection</b>: nothing until text is selected, then a popup next to it; the block commands — headings, lists, tables — sit behind its <i>more</i> button, since they have no selection to attach to.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-editor-toolbar-placement">
                      <option value="bar" ${editorToolbarPlacementValue !== 'overlay' && editorToolbarPlacementValue !== 'selection' ? 'selected' : ''}>Under the toolbar</option>
                      <option value="overlay" ${editorToolbarPlacementValue === 'overlay' ? 'selected' : ''}>Floating over the editor</option>
                      <option value="selection" ${editorToolbarPlacementValue === 'selection' ? 'selected' : ''}>Beside the selection</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show the formatting bar</span>${help}</div>
                    <div class="settings-description">Whether the bar is always there or waits until the panel is under the pointer.</div>
                    <div class="settings-more"><b>Always</b>: the bar stays put. <b>On hover</b>: it gives its space back to the editor and returns when the pointer enters the panel — or when the editor has keyboard focus, so it stays reachable without a mouse. Has no effect on the selection popup, which is conditional either way.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-editor-toolbar-visibility">
                      <option value="always" ${editorToolbarVisibilityValue !== 'hover' ? 'selected' : ''}>Always</option>
                      <option value="hover" ${editorToolbarVisibilityValue === 'hover' ? 'selected' : ''}>On hover</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">HTML formatting in Markdown</span>${help}</div>
                    <div class="settings-description">Offer underline, text colour, highlight and alignment in Markdown; they write HTML tags.</div>
                    <div class="settings-more">Markdown has no syntax of its own for them, so the buttons write <code>&lt;u&gt;</code>, <code>&lt;span style&gt;</code>, <code>&lt;mark&gt;</code> and <code>&lt;div align&gt;</code>. The preview renders those, but GitHub, Pandoc and static site generators may not. Turn this off to keep a file portable. Colours come from a fixed palette either way. Does not affect HTML files, where tags are the format.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-editor-toolbar-html-tags">
                      <option value="on" ${editorToolbarHtmlTagsValue !== 'off' ? 'selected' : ''}>Offer them</option>
                      <option value="off" ${editorToolbarHtmlTagsValue === 'off' ? 'selected' : ''}>Markdown only</option>
                    </select>
                  </div>
                </div>
              </div>
            </section>

            <!-- ===== Documents (#471) — plans, skills, handoffs: one subject, one place ===== -->
            <section class="settings-cat" data-cat="documents">
              <div class="settings-cat-head"><h2>Documents</h2><p>Plans, skills and handoffs: where each is kept, and what a picker types when you hand one to the CLI in a terminal.</p></div>

              <div class="settings-subhead">Plans</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Plan directories</span>${help}</div>
                    <div class="settings-description">Where a project's plans are read from, comma-separated and relative to the project root.</div>
                    <div class="settings-more">Every directory that exists is listed; nothing is created. The default for every project, overridable in a project's own settings. Switchboard does not produce plans, so this is what lets a directory a project already uses show up beside the one its CLIs write to.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-plan-dir-names" placeholder=".plans, docs/plans" value="${escapeHtml(planDirNamesValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Plans directory</span>${help}</div>
                    <div class="settings-description">Where a project keeps its plan documents, relative to the project root.</div>
                    <div class="settings-more">The default for every project; a project can override it in its own settings, where a button also points its CLIs at it. Switchboard lists what it finds and never writes a plan itself. A dot-directory keeps plans out of the repository by default, which matters because a plan body is written by a tool that knows nothing about what may not be published.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-plan-dir" placeholder=".plans" value="${escapeHtml(planDirValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Plan insert template</span>${help}</div>
                    <div class="settings-description">What the plan picker types into the prompt.</div>
                    <div class="settings-more">The plan itself is never inserted — an agent reads it with its own file tools. Placeholders: <code>{path}</code> the full path, <code>{title}</code> the plan's heading, <code>{filename}</code> the file name. Leave empty for the default.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-plan-insert-template" placeholder="Follow the plan at {path}" value="${escapeHtml(planInsertTemplateValue)}">
                  </div>
                </div>

                <div class="settings-field settings-field-wide">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Plan prompt — asked of this session's agent</span>${help}</div>
                    <div class="settings-description">What the command palette's <b>Write a plan</b> action types into the agent.</div>
                    <div class="settings-more">The agent writes the file itself — the app never writes a plan — so the prompt is what carries the convention. Placeholders: <code>{planDir}</code> the directory relative to the project, <code>{planPath}</code> its full path, <code>{today}</code>, <code>{goal}</code>, <code>{project}</code>. Clear the field to restore the default. A slash command (e.g. <code>/plan</code>) runs that agent's own skill and is told the directory on a line of its own; a backend that needs different wording gets its own prompt on its <b>Backends</b> page.</div>
                  </div>
                  <div class="settings-field-control">
                    <textarea class="settings-input" id="sv-plan-prompt" spellcheck="false" style="width:100%;min-height:180px;font-family:monospace;font-size:12px;line-height:1.5;resize:vertical;box-sizing:border-box;">${escapeHtml(planPromptValue)}</textarea>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Skills</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Skills directory</span>${help}</div>
                    <div class="settings-description">Where the app's own skills live; empty = the <code>skills</code> directory beside the database.</div>
                    <div class="settings-more">They are offered in every session, whatever CLI runs there. A skill is a folder holding <code>SKILL.md</code>, or a single markdown file. A project can point somewhere else in its own settings, where a relative path is read from the project root.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-skills-dir" placeholder="the app's own skills" value="${escapeHtml(skillsDirValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Skill insert template</span>${help}</div>
                    <div class="settings-description">What the skill picker types when the CLI has no skill command of its own.</div>
                    <div class="settings-more">Also used for every skill of the app's own. A CLI that can run a skill gets its own invocation instead. Placeholders: <code>{path}</code> the full path to <code>SKILL.md</code>, <code>{name}</code> the skill's name. Leave empty for the default.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-skill-insert-template" placeholder="Use the skill at {path}" value="${escapeHtml(skillInsertTemplateValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Task insert template</span>${help}</div>
                    <div class="settings-description">What the task picker and the sidebar's task rows type into the prompt.</div>
                    <div class="settings-more">Shift keeps to the bare title. Placeholders: <code>{title}</code> the task's title, <code>{id}</code> its number, <code>{status}</code> <code>open</code> or <code>in_progress</code>, <code>{note}</code> its note (empty when it has none). Leave empty for the default.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-task-insert-template" placeholder="{title} (task #{id})" value="${escapeHtml(taskInsertTemplateValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Picking a skill runs it</span>${help}</div>
                    <div class="settings-description">The skill picker submits the line it types; off leaves it in the prompt.</div>
                    <div class="settings-more">Off puts the cursor after the line so you can add to it first. On by default, and deliberately unlike the variable and plan pickers: those insert material into a sentence you are still writing, while picking a skill is asking for it to run.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-submit-skill-on-pick" ${submitSkillOnPickValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Handoffs</div>
              <details class="settings-adv settings-explainer">
                <summary>${advChev}How a handoff works</summary>
                <div class="settings-explainer-body">A handoff is a packet that summarises the state of the work, written by an agent. You choose who writes it: <b>this session's agent</b> (it summarises what it is holding — it is resumed for one turn if it is not running), or <b>a new session</b> (a fresh agent reads this session's transcript and writes the packet itself). Each has its own prompt below, and each can be overridden per backend on its page under <b>Backends</b>.</div>
              </details>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Handoff directories</span>${help}</div>
                    <div class="settings-description">Where a project's handoff packets are read from, comma-separated and relative to the project root.</div>
                    <div class="settings-more">Every directory that exists is listed; nothing is created. The default for every project, overridable in a project's own settings. The list is what lets a packet a handoff skill wrote into a project show up beside the ones this app saved.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-handoff-dir-names" placeholder=".handoffs, docs/handoffs" value="${escapeHtml(handoffDirNamesValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Save handoffs to</span>${help}</div>
                    <div class="settings-description">The directory a new packet is written to, relative to the project root.</div>
                    <div class="settings-more">Created on the first save. Its own setting rather than the first entry above, so reordering the read list cannot silently move where future packets land. A dot-directory by default, because a packet is full of paths and machine names.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-handoff-dir" placeholder=".handoffs" value="${escapeHtml(handoffDirValue)}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Handoff insert template</span>${help}</div>
                    <div class="settings-description">What the handoff picker types into the prompt.</div>
                    <div class="settings-more">The packet itself is never inserted — an agent reads it with its own file tools. Placeholders: <code>{path}</code> the full path, <code>{title}</code> the packet's heading, <code>{filename}</code> the file name. Leave empty for the default.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-handoff-insert-template" placeholder="Continue from the handoff at {path}" value="${escapeHtml(handoffInsertTemplateValue)}">
                  </div>
                </div>
              </div>
              <div class="settings-section">
                <div class="settings-field settings-field-wide">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Summarise prompt — asked of this session's agent</span>${help}</div>
                    <div class="settings-description">Sent to the agent that ran this session, so it summarises the state it holds.</div>
                    <div class="settings-more">Placeholders: {goal} {project} {sessionId} {metrics}, plus <code>{handoffDir}</code> the save directory relative to the project and <code>{handoffPath}</code> its full path. Clear the field to restore the default. A slash command (e.g. <code>/handoff</code>) runs that agent's own skill, which decides where it writes — such a prompt is sent with the directory on a line of its own, unless it names it already. Each CLI has its own skill, so give a backend its own prompt on its <b>Backends</b> page when it needs a different one.</div>
                  </div>
                  <div class="settings-field-control">
                    <textarea class="settings-input" id="sv-handoff-prompt" spellcheck="false" style="width:100%;min-height:200px;font-family:monospace;font-size:12px;line-height:1.5;resize:vertical;box-sizing:border-box;">${escapeHtml(handoffPromptValue)}</textarea>
                  </div>
                </div>

                <div class="settings-field settings-field-wide">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Read prompt — given to a new session</span>${help}</div>
                    <div class="settings-description">Sent to a fresh agent that reads the old session's transcript and writes the handoff.</div>
                    <div class="settings-more">Nothing is resumed, and the old session spends nothing. <code>{transcript}</code> is the path it can read (a backend whose history lives in a database, like Hermes, has it exported for this). Other placeholders: {goal} {project} {sessionId} {metrics}, plus <code>{handoffDir}</code> and <code>{handoffPath}</code> for the save directory. Clear the field to restore the default.</div>
                  </div>
                  <div class="settings-field-control">
                    <textarea class="settings-input" id="sv-handoff-read-prompt" spellcheck="false" style="width:100%;min-height:180px;font-family:monospace;font-size:12px;line-height:1.5;resize:vertical;box-sizing:border-box;">${escapeHtml(handoffReadPromptValue)}</textarea>
                  </div>
                </div>
              </div>
            </section>

            <!-- ===== Secrets (#471) ===== -->
            <section class="settings-cat" data-cat="secrets">
              <div class="settings-cat-head"><h2>Secrets</h2><p>What becomes of a secret variable's temporary file once it has been used.</p></div>
              <div class="settings-section">
                <div class="settings-section-title">Saved variables</div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Delete secret temp files on session stop</span>${help}</div>
                    <div class="settings-description">When a session ends, remove the temp files created for its inserted secret references.</div>
                    <div class="settings-more">Secret variables inserted via <code>{path}</code>/<code>{ref}</code> write the value to a 0600 temp file the shell or tool reads. Leave on to wipe them as soon as the session stops. App quit and startup always wipe them regardless of this setting.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-secret-ref-cleanup" ${secretRefCleanupValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Secret temp-file sweep (minutes)</span>${help}</div>
                    <div class="settings-description">Also delete secret temp files older than this many minutes; 0 = off.</div>
                    <div class="settings-more">Extra age-based cleanup on top of session-stop/quit. Keep at 0 unless you want short-lived refs — set too low it can delete a ref before a long-running prompt uses it.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" min="0" class="settings-input settings-input-compact" id="sv-secret-ref-sweep" value="${secretRefSweepValue}">
                  </div>
                </div>
              </div>
            </section>


            <!-- ===== Custom launchers (T-3.10) =====
                 Its own category under Terminal, not a section at the bottom of it: as
                 a trailing block of the Terminal page it was routinely missed (#178). -->
            <section class="settings-cat" data-cat="launchers">
              <div class="settings-cat-head"><h2>Custom launchers</h2><p>Saved commands, offered in every project's launch menu.</p></div>
              <div id="sv-launchers-root"></div>
            </section>

            <!-- ===== Layout & Tabs ===== -->
            <section class="settings-cat" data-cat="layout">
              <div class="settings-cat-head"><h2>Layout &amp; tabs</h2><p>How sessions and windows are arranged.</p></div>

              <div class="settings-subhead">Layout</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Display mode</span>${help}</div>
                    <div class="settings-description">Grid overview, a tab bar above the terminal, or split panes.</div>
                    <div class="settings-more"><b>Grid</b>: sidebar + grid overview / single view. <b>Panes</b>: split the terminal area into panes, each with its own tabs — drag a tab onto a pane edge to split, onto its middle to move it there. The pane menu (…) splits and closes panes. A single pane is a plain tab bar, which is what the retired Tabs mode was. Splitting turns the GPU renderer off for every terminal in the window: two visible terminals share one glyph atlas and corrupt each other's text, with no reveal repaint to heal it.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-display-mode">
                      <!-- A stored 'tabs' shows as Panes (#357). The retired mode has no option left, and
                           without this the select would fall through to Grid and rewrite the user's mode on
                           the next Save. Since #374 the fall-through goes the other way — an explicit grid
                           choice is Grid, anything else is Panes — which is the same rule
                           resolveSessionDisplayMode applies. This page does not load grid-layout.js, so
                           the mapping is spelled out here rather than reaching for its resolver; keep the
                           two in step. NO BACKTICKS IN HERE: this comment lives inside a template
                           literal, and one ends it. -->
                      <option value="grid" ${displayModeValue === 'grid' || displayModeValue === 'legacy' ? 'selected' : ''}>Grid</option>
                      <option value="panes" ${displayModeValue !== 'grid' && displayModeValue !== 'legacy' ? 'selected' : ''}>Panes</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Session tools (panes mode)</span>
                    <div class="settings-description">A row of their own under the tabs, or folded into the tab strip.</div>
                    <div class="settings-more"><b>Own bar</b>: session name, id, the tools, the running state and the IDE chip on a line below the tabs — like the session header in the other modes. <b>In the tab strip</b>: the same tools next to the tabs, saving a row per pane; the running state stays on the tab's dot. Either way they act on the pane's active session.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-pane-tools">
                      <option value="bar" ${paneToolsPlacementValue !== 'strip' ? 'selected' : ''}>Own bar</option>
                      <option value="strip" ${paneToolsPlacementValue === 'strip' ? 'selected' : ''}>In the tab strip</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Close a pane when it becomes empty</span>
                    <div class="settings-description">Panes mode: a pane with no tabs left disappears instead of waiting to be filled.</div>
                    <div class="settings-more">Off by default, because a split makes an empty pane <b>on purpose</b> — it is the one you are about to click a session into. With this on, a pane closes as soon as focus moves to another pane while it holds nothing, which is VS Code's <code>closeEmptyGroups</code>. Clicking the sidebar to fill it does not count as leaving.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-pane-close-empty" ${paneCloseEmptyValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Scrollback of a background pane tab</span>
                    <div class="settings-description">Panes mode: how much history a tab keeps while another tab is on screen in its pane.</div>
                    <div class="settings-more"><b>This throws history away, and it does not come back.</b> A 10,000-line buffer costs roughly 3 MB per terminal, so twenty background tabs carry about 60 MB nobody is reading — but xterm trims the moment the limit drops, and the lines it drops are gone even after the tab comes forward again. Off by default for that reason: a background tab here is a session you are coming back to, not a preview. Grid trims its cards because a card <i>is</i> a preview.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-pane-bg-scrollback">
                      <option value="0" ${paneBackgroundScrollbackValue === '0' ? 'selected' : ''}>Keep all of it</option>
                      <option value="5000" ${paneBackgroundScrollbackValue === '5000' ? 'selected' : ''}>5,000 lines</option>
                      <option value="2000" ${paneBackgroundScrollbackValue === '2000' ? 'selected' : ''}>2,000 lines</option>
                      <option value="1000" ${paneBackgroundScrollbackValue === '1000' ? 'selected' : ''}>1,000 lines</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Sidebar on startup</span>
                    <div class="settings-description">Auto keeps recently active projects open and starts the stale ones collapsed; last state reopens exactly what you left.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-collapse-default">
                      <option value="auto" ${collapseDefaultValue === 'auto' ? 'selected' : ''}>Auto (fold stale projects)</option>
                      <option value="expanded" ${collapseDefaultValue === 'expanded' ? 'selected' : ''}>All expanded</option>
                      <option value="collapsed" ${collapseDefaultValue === 'collapsed' ? 'selected' : ''}>All collapsed</option>
                      <option value="remember" ${collapseDefaultValue === 'remember' ? 'selected' : ''}>Last state</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Fold projects idle for (days)</span>${help}</div>
                    <div class="settings-description">Days without activity before Auto starts a project collapsed; 0 = collapse nothing.</div>
                    <div class="settings-more">Used by Auto only.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-collapse-age" min="0" max="365" value="${collapseAgeValue}">
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Tabs</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Closing a tab (×)</span>${help}</div>
                    <div class="settings-description">Close view keeps the session running; stop session ends it.</div>
                    <div class="settings-more"><b>Close view</b>: the session keeps running in the background, reopenable any time. <b>Stop session</b>: ends the process.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-tab-close">
                      <option value="closeView" ${tabCloseValue === 'closeView' ? 'selected' : ''}>Close view</option>
                      <option value="stopSession" ${tabCloseValue === 'stopSession' ? 'selected' : ''}>Stop session</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Middle-click closes a tab</span>
                    <div class="settings-description">Follows the × action above.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-tab-middle-click" ${tabMiddleClickValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Reorder tabs by dragging</span>
                    <div class="settings-description">The order is remembered.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-tab-drag" ${tabDragValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Auto-close tab after a session exits</span>${help}</div>
                    <div class="settings-description">On success only keeps failed sessions open so you can read the error.</div>
                    <div class="settings-more"><b>Never</b>: keep the tab open (re-click to relaunch, or click another tab). <b>On success and error</b>: close after any exit. <b>On success only</b>: keep sessions that exited with an error. A session that failed to start keeps its tab either way.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-tab-autoclose-mode">
                      <option value="never" ${tabAutoCloseModeValue === 'never' ? 'selected' : ''}>Never</option>
                      <option value="onSuccess" ${tabAutoCloseModeValue === 'onSuccess' ? 'selected' : ''}>On success only</option>
                      <option value="always" ${tabAutoCloseModeValue === 'always' ? 'selected' : ''}>On success and error</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Auto-close delay (seconds)</span>${help}</div>
                    <div class="settings-description">Seconds the exit banner shows before the tab closes; 0 = close immediately.</div>
                    <div class="settings-more">Ignored when auto-close is Never.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-tab-autoclose-delay" min="0" max="120" value="${tabAutoCloseDelayValue}">
                  </div>
                </div>
              </div>

              <details class="settings-adv">
                <summary>${advChev}Advanced</summary>
                <div class="settings-section">
                  <div class="settings-field">
                    <div class="settings-field-info">
                      <div class="settings-field-header"><span class="settings-label">Live-render background sessions</span>${help}</div>
                      <div class="settings-description">Parse a background session's output as it arrives, so switching back has no catch-up jump.</div>
                      <div class="settings-more">On: the output of a session that is open but not on top is parsed as it arrives (a few times a second), so switching to it shows the current screen with nothing to catch up. Off: it is held as raw bytes and written in one go when you switch, which jumps the view to the bottom and costs memory while it waits. Neither setting changes what is <i>drawn</i> — a covered terminal is never painted. Applies in tabs and panes mode, where every open terminal stays mounted; a grid card scrolled out of view always buffers, because it is not laid out at all.</div>
                    </div>
                    <div class="settings-field-control">
                      <label class="settings-toggle"><input type="checkbox" id="sv-live-render-background" ${liveRenderBackgroundValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                    </div>
                  </div>
                </div>
              </details>
            </section>

            <!-- ===== Projects & Sidebar ===== -->
            <section class="settings-cat" data-cat="projects">
              <div class="settings-cat-head"><h2>Projects &amp; sidebar</h2><p>Which projects appear and how the session list is trimmed.</p></div>

              <div class="settings-subhead">Issues</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show GitHub or GitLab issues</span>${help}</div>
                    <div class="settings-description">List a project's open issues, read-only, in Tasks &amp; notes.</div>
                    <div class="settings-more">Reads them through the gh or glab CLI and its login when that view opens. A project can differ, and chooses its remote, in its own settings.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-forge-enabled" ${forgeEnabledValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Issue provider</span>${help}</div>
                    <div class="settings-description">Auto decides from the remote's host.</div>
                    <div class="settings-more">A self-hosted host whose name says neither GitHub nor GitLab needs a choice.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-forge-provider">
                      <option value="auto" ${forgeProviderValue === 'auto' ? 'selected' : ''}>Auto</option>
                      <option value="github" ${forgeProviderValue === 'github' ? 'selected' : ''}>GitHub</option>
                      <option value="gitlab" ${forgeProviderValue === 'gitlab' ? 'selected' : ''}>GitLab</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Path to gh</span>${help}</div>
                    <div class="settings-description">Empty looks it up on PATH; this machine only.</div>
                    <div class="settings-more">No project overrides it.</div>
                    <div class="settings-description" id="sv-forge-gh-note"></div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-forge-gh-path" placeholder="gh" value="${escapeHtml(forgeGhPathValue)}" autocomplete="off" spellcheck="false">
                    <button type="button" class="settings-action-btn" id="sv-forge-gh-test">Test</button>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Path to glab</span>${help}</div>
                    <div class="settings-description">Empty looks it up on PATH; this machine only.</div>
                    <div class="settings-more">No project overrides it.</div>
                    <div class="settings-description" id="sv-forge-glab-note"></div>
                  </div>
                  <div class="settings-field-control">
                    <input type="text" class="settings-input" id="sv-forge-glab-path" placeholder="glab" value="${escapeHtml(forgeGlabPathValue)}" autocomplete="off" spellcheck="false">
                    <button type="button" class="settings-action-btn" id="sv-forge-glab-test">Test</button>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Projects</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Project order</span>${help}</div>
                    <div class="settings-description">Order of projects in the sidebar.</div>
                    <div class="settings-more"><b>Manual</b> lets you drag projects into place — a grip handle appears on each project header.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-project-sort">
                      <option value="activity" ${projectSortValue === 'activity' ? 'selected' : ''}>Activity (most recent first)</option>
                      <option value="alpha" ${projectSortValue === 'alpha' ? 'selected' : ''}>Alphabetical</option>
                      <option value="manual" ${projectSortValue === 'manual' ? 'selected' : ''}>Manual (drag to reorder)</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Favorites as a separate list</span>${help}</div>
                    <div class="settings-description">Favorites sit behind the star filter, or are pinned on top when off.</div>
                    <div class="settings-more">On: favorites are not shown in the main list, only via the star filter in the toolbar. Off: favorites are pinned on top with a divider, and the star filter is hidden.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-favorites-own-list" ${favoritesOwnListValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Add projects automatically</span>${help}</div>
                    <div class="settings-description">Projects with sessions appear on their own; off means add them with +.</div>
                    <div class="settings-more">On: every project a session is discovered in appears automatically, from any backend. Off: the current projects stay and new ones no longer appear on their own — add them with the + button (starting a session from Switchboard also adds its project). Switching back on restores full auto-discovery.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-project-auto-add" ${projectAutoAddValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Sidebar</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Pixel session icon</span>${help}</div>
                    <div class="settings-description">Replace the Sessions tab icon with a pixel figure that types while a session is working.</div>
                    <div class="settings-more">Off keeps the current mark. On, the figure stands still while nothing is working and types on a laptop as soon as at least one session is working — every session this window knows counts, not only the ones open in a tab. The typing loop keeps running when the system asks for reduced motion; turn the setting off if that is unwelcome.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-pixel-session-icon" ${pixelSessionIconValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show second line</span>${help}</div>
                    <div class="settings-description">Add a line under each project header with its tags as coloured dots.</div>
                    <div class="settings-more">Shows the branch &amp; change counts there too when those are on. Hover a dot to see its tag. Projects only; a worktree never gets one. A project with nothing to show on the line gets no extra row. With "Show branch &amp; change counts" (Version control) on, a project shows that badge here and drops its git button.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-sidebar-second-line" ${sidebarProjectSecondLineValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Session health</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Recommend a handoff at context fill (%)</span>${help}</div>
                    <div class="settings-description">A session shows "Handoff Recommended" once its last turn used this much of the model's context window.</div>
                    <div class="settings-more">The fill is measured for Claude, Codex and Pi. Hermes and agy record no per-turn context, so their sessions show no health badge at all. Where the CLI's own compaction point is known, the percentage counts toward that point instead of the whole window, so the recommendation comes before the CLI compacts. Long sessions below the threshold can still show "Marathon Risk" or "Growing".</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-context-fill-handoff" min="1" max="100" value="${contextFillHandoffPercentValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show context fill</span>${help}</div>
                    <div class="settings-description">Show how full the context window is in the session row, before the active time.</div>
                    <div class="settings-more">For example "62 % context · 4h active". Only sessions whose backend measures the fill show it.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-show-context-fill" ${showContextFillValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show background tasks</span>${help}</div>
                    <div class="settings-description">Mark a session row with how many shells and agents still run in its background.</div>
                    <div class="settings-more">Shown as "◉ 2". Only sessions whose backend reports it, such as the Claude GUI.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-show-background-tasks" ${showBackgroundTasksValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
              </div>

              <div class="settings-subhead">Version control</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Show version-control status</span>
                    <div class="settings-description">Branch and change counts on project/worktree headers and cards, with a click-through to the changed files.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-vcs-enabled" ${vcsChipEnabledValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field" id="sv-vcs-badge-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show branch &amp; change counts</span>${help}</div>
                    <div class="settings-description">Off shows only the git button; on adds the branch and file-count badge under the header.</div>
                    <div class="settings-more">The git button opens the changes window. With “Show second line” on, a project shows the badge in that line instead, where it replaces the git button.</div>
                    <div class="settings-description" id="sv-vcs-badge-requires"${sidebarProjectSecondLineValue ? ' hidden' : ''}>With “Show second line” on (Projects &amp; sidebar → Sidebar), a project shows the badge in that line.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-vcs-badge" ${vcsShowBadgeValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Version-control poll interval</span>
                    <div class="settings-description">How often live working trees are checked, in seconds (minimum 5).</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-vcs-poll" min="5" max="600" value="${vcsPollSecondsValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Count untracked files</span>
                    <div class="settings-description">Off skips untracked scanning (git <code>-uno</code>) — faster and quieter in large repositories.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-vcs-count-untracked" ${vcsCountUntrackedValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
              </div>

              ${hasSubagentsValue ? `
              <div class="settings-subhead">Subagents</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show subagents</span>${help}</div>
                    <div class="settings-description">Show a session's Task subagents as nested rows in the sidebar.</div>
                    <div class="settings-more">Off hides the subagent caret and its nested rows entirely — the parent session still shows normally.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-show-subagents" ${showSubagentsValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Subagent live status</span>${help}</div>
                    <div class="settings-description">Show a running indicator on a subagent's nested item while it works.</div>
                    <div class="settings-more">Driven by the subagent spawn/complete signals. Completion is detected by a stable-file heuristic, so the indicator can linger a few seconds after a subagent actually finishes.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-subagent-live-status" ${subagentLiveStatusValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Subagent row layout</span>${help}</div>
                    <div class="settings-description">How each subagent row is laid out.</div>
                    <div class="settings-more">The per-type colour is kept in every option. <b>Title first, type demoted</b>: title on its own line, the type small in the meta line (calmest). <b>Three lines</b>: title, then a small type badge, then the stats. <b>Badge only when non-default</b>: a badge only when the type differs from general-purpose.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-subagent-layout">
                      <option value="a" ${subagentLayoutValue === 'a' ? 'selected' : ''}>Title first, type demoted</option>
                      <option value="b" ${subagentLayoutValue === 'b' ? 'selected' : ''}>Three lines</option>
                      <option value="c" ${subagentLayoutValue === 'c' ? 'selected' : ''}>Badge only when non-default</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Hide orphan subagents older than (days)</span>${help}</div>
                    <div class="settings-description">Hide stale entries in the sidebar's "Orphan subagents" group; 0 = never hide.</div>
                    <div class="settings-more">An orphan is a subagent whose parent session no longer exists — its transcript outlives the session that spawned it, and those pile up over months. This only hides rows; nothing is deleted, and lowering the value brings them back. Subagents nested under a visible parent are never affected.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-orphan-subagent-max-age" min="0" max="365" value="${orphanSubagentMaxAgeDaysValue}">
                  </div>
                </div>
              </div>
              ` : ''}

              <div class="settings-subhead">Session list</div>
              <div class="settings-section">
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Max visible sessions</span></div>
                    <div class="settings-description">Sessions shown before the rest collapse behind "+N older"; 0 = no limit.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-visible-count" min="0" max="100" value="${visCountValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Hide sessions older than (days)</span>${help}</div>
                    <div class="settings-description">Older sessions collapse behind "+N older"; 0 = no limit.</div>
                    <div class="settings-more">This applies even when the session count is under its limit.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-max-age" min="0" max="365" value="${maxAgeValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Auto-hide inactive projects after (days)</span>
                    <div class="settings-description">Projects with no session activity for this many days move to Hidden; 0 = off.</div>
                    <div class="settings-more">The project stays available under "Hidden Projects" (with an <b>auto</b> badge) and can be restored anytime. Restoring or re-adding a project restarts its timer.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-auto-hide-days" min="0" max="3650" value="${autoHideDaysValue}">
                  </div>
                </div>
              </div>
            </section>

            <!-- ===== Marketplace (#790, #803): filled by settingsExternalMcp.bindAddons; counted by settings-plugins.js ===== -->
            <section class="settings-cat" data-cat="mcp-addons">
              <div class="settings-cat-head">
                <h2>Marketplace</h2>
                <p>Find external MCP servers.</p>
              </div>
              <div id="sv-mcp-addons"></div>
            </section>
${window.settingsPlugins.sectionsHtml('global')}
${window.settingsInstructions.sectionHtml('global')}
${window.settingsSsh ? window.settingsSsh.sectionHtml('global') : ''}

            <!-- ===== Tags (#138) ===== -->
            <section class="settings-cat" data-cat="tags">
              <div class="settings-cat-head">
                <h2>Tags</h2>
                <p>Project tags and session tags are separate vocabularies — the same name in both is two independent tags.</p>
              </div>
              <div class="settings-subhead">Project tags</div>
              <div class="settings-section" id="sv-tagdefs-project" data-kind="project">
                <div class="settings-tagdef-list"></div>
                <div class="settings-tagdef-add">
                  <input type="text" class="settings-input settings-tagdef-new" placeholder="New project tag…" autocomplete="off">
                  <button type="button" class="settings-tagdef-add-btn">Add</button>
                </div>
                <div class="settings-tagdef-error" hidden></div>
              </div>
              <div class="settings-subhead">Session tags</div>
              <div class="settings-section" id="sv-tagdefs-session" data-kind="session">
                <div class="settings-tagdef-list"></div>
                <div class="settings-tagdef-add">
                  <input type="text" class="settings-input settings-tagdef-new" placeholder="New session tag…" autocomplete="off">
                  <button type="button" class="settings-tagdef-add-btn">Add</button>
                </div>
                <div class="settings-tagdef-error" hidden></div>
              </div>
              <div class="settings-field-info">
                <div class="settings-field-header"><div class="settings-hint">Hidden drops a tag from the filter bar and suggestions; Disabled stops it being assigned.</div>${help}</div>
                <div class="settings-more"><b>Hidden</b> keeps the tag on its assignments but drops it from the filter bar and the suggestions. <b>Disabled</b> stops it being assigned and hides its chips everywhere; the assignments survive, so re-enabling restores them. Changes here apply immediately — Save and Cancel do not affect them.</div>
              </div>
            </section>

            <!-- ===== Usage & Notifications ===== -->
            <section class="settings-cat" data-cat="usage">
              <div class="settings-cat-head"><h2>Usage &amp; notifications</h2><p>Usage-bar colours and when Switchboard alerts you.</p></div>

              <!-- Which backends the status bar shows (#191). One list, because the choice belongs to the
                   BAR — one widget, several segments — not to each backend. A row appears only for a
                   backend that is enabled AND can report a quota: Hermes and Pi have none, so they never
                   get a control that could never show a value. The whole block is omitted when nothing
                   qualifies, rather than explaining its own emptiness. -->
              <div class="settings-section">
                <div class="settings-section-title">Usage</div>
                ${usageBackendRowsHtml}
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Usage colours — short-cycle limits (%)</span>${help}</div>
                    <div class="settings-description"><span class="settings-usage-scale"><i style="background:#3ecf5a"></i><i style="background:#e0a13c"></i><i style="background:#e05a5a"></i></span>Orange and red thresholds for limits that refill within hours, like Claude's 5h window.</div>
                    <div class="settings-more">These are the limits you can run into today. Green below the first value, orange from there, red at or above the second. Defaults 60 / 80.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-usage-5h-warn" min="1" max="99" value="${usage5hWarnValue}" title="Orange from this %">
                    <input type="number" class="settings-input settings-input-compact" id="sv-usage-5h-crit" min="2" max="100" value="${usage5hCritValue}" title="Red at/above this %">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Usage colours — long-cycle limits &amp; quota (%)</span>${help}</div>
                    <div class="settings-description"><span class="settings-usage-scale"><i style="background:#3ecf5a"></i><i style="background:#e0a13c"></i><i style="background:#e05a5a"></i></span>Orange and red thresholds for limits that refill over days, and the credit pool.</div>
                    <div class="settings-more">Same green / orange / red scale as above. Defaults 75 / 90.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-usage-7d-warn" min="1" max="99" value="${usage7dWarnValue}" title="Orange from this %">
                    <input type="number" class="settings-input settings-input-compact" id="sv-usage-7d-crit" min="2" max="100" value="${usage7dCritValue}" title="Red at/above this %">
                  </div>
                </div>

                <!-- The optional second tray icon (#113). It shows ONE backend, because it is one 16-pixel
                     square: either a fixed one, or each of the selected ones in turn. The colours are the
                     ones set above, so the icon and the bar never disagree. -->
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Usage icon in the system tray</span>${help}</div>
                    <div class="settings-description">A second tray icon showing the backend's worst usage window; off by default.</div>
                    <div class="settings-more">On macOS the number sits beside the icon in the menu bar; elsewhere it is drawn into the icon.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-usage-tray" ${usageTrayEnabledValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Which backend the icon shows</span>${help}</div>
                    <div class="settings-description">Only backends shown in the bar above can appear.</div>
                    <div class="settings-more">A fixed choice that is switched off falls back to the first one shown, rather than leaving the tray empty.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-usage-tray-mode">
                      <option value="fixed"${usageTrayModeValue === 'rotate' ? '' : ' selected'}>One backend</option>
                      <option value="rotate"${usageTrayModeValue === 'rotate' ? ' selected' : ''}>Each in turn</option>
                    </select>
                    <select class="settings-select" id="sv-usage-tray-backend">
                      ${usageTrayBackendOptionsHtml}
                    </select>
                    <input type="number" class="settings-input settings-input-compact" id="sv-usage-tray-seconds" min="2" max="600" value="${usageTraySecondsValue}" title="Seconds each backend is shown">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Icon style</span>${help}</div>
                    <div class="settings-description">Ring or badge; pick the one you can read on your screen.</div>
                    <div class="settings-more">The ring spends the pixels on the reading and stays legible at 16 px; the badge spends them on the number. Neither is better.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-usage-tray-style">
                      <option value="ring"${usageTrayStyleValue === 'badge' ? '' : ' selected'}>Ring</option>
                      <option value="badge"${usageTrayStyleValue === 'badge' ? ' selected' : ''}>Badge</option>
                    </select>
                  </div>
                </div>
              </div>

              <div class="settings-section">
                <div class="settings-section-title">Notifications</div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Enable notifications</span>
                    <div class="settings-description">OS notification and taskbar badge when a session needs you and Switchboard is unfocused.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-notify-enabled" ${notifyEnabledValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Notify when a session is ready</span>
                    <div class="settings-description">Also alert when an agent finishes and is ready for review, not only when it needs action.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-notify-ready" ${notifyOnReadyValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Alert sound</span>${help}</div>
                    <div class="settings-description">Play a short chime when a session needs you.</div>
                    <div class="settings-more">Press <code>${escapeHtml(nextAttentionShortcutLabel)}</code> to jump to the next one.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-attention-sound" ${attentionSoundValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
              </div>

              <div class="settings-section">
                <div class="settings-section-title">Inbox</div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Keep the attention inbox pinned</span>
                    <div class="settings-description">Stick the Attention list to the top of the sidebar so it stays visible while you scroll the project list.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-sticky-attention-inbox" ${stickyAttentionInboxValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Show "While you were away"</span>${help}</div>
                    <div class="settings-description">Add one inbox entry listing every session that changed while you were away.</div>
                    <div class="settings-more">The entry appears in the attention inbox when you come back to the machine.</div>
                  </div>
                  <div class="settings-field-control">
                    <label class="settings-toggle"><input type="checkbox" id="sv-away-summary" ${awaySummaryValue ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Count as away after</span>
                    <div class="settings-description">How long with no input anywhere on the machine, in any application, counts as having left it.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-away-idle-minutes" min="1" max="240" value="${awayIdleMinutesValue}">
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <div class="settings-field-header"><span class="settings-label">Idle running sessions in the inbox</span>${help}</div>
                    <div class="settings-description">When a live but idle session (not working, not awaiting you) shows in the attention list.</div>
                    <div class="settings-more"><b>Until opened</b>: stays until you open it. <b>Until opened, or after a few minutes</b>: whichever comes first. <b>For a few minutes (even after opening)</b>: stays the full time set below regardless. <b>Always</b> / <b>Never</b>: unconditional. Sessions that never ran are never shown.</div>
                  </div>
                  <div class="settings-field-control">
                    <select class="settings-select" id="sv-running-inbox-mode">
                      <option value="until-read" ${runningInboxModeValue === 'until-read' ? 'selected' : ''}>Until opened</option>
                      <option value="after-finish" ${runningInboxModeValue === 'after-finish' ? 'selected' : ''}>Until opened, or after a few minutes</option>
                      <option value="timed" ${runningInboxModeValue === 'timed' ? 'selected' : ''}>For a few minutes (even after opening)</option>
                      <option value="always" ${runningInboxModeValue === 'always' ? 'selected' : ''}>Always</option>
                      <option value="never" ${runningInboxModeValue === 'never' ? 'selected' : ''}>Never</option>
                    </select>
                  </div>
                </div>
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">Keep finished sessions for (minutes)</span>
                    <div class="settings-description">How long a finished session stays in the inbox — used only by the timed modes above.</div>
                  </div>
                  <div class="settings-field-control">
                    <input type="number" class="settings-input settings-input-compact" id="sv-running-inbox-minutes" min="1" max="120" value="${runningInboxMinutesValue}">
                  </div>
                </div>
              </div>
            </section>

            <!-- ===== Keyboard Shortcuts ===== -->
            <section class="settings-cat" data-cat="shortcuts">
              <div class="settings-cat-head"><h2>Hotkeys</h2><p>Click a shortcut, then press the new combination.</p></div>
              ${SHORTCUT_GROUPS.map(group => {
                const defs = shortcutDefsByGroup(group.id);
                if (!defs.length) return '';
                return `
              <div class="settings-subhead">${escapeHtml(group.label)}</div>
              <div class="settings-section">
                ${defs.map(def => `
                <div class="settings-field">
                  <div class="settings-field-info">
                    <span class="settings-label">${escapeHtml(def.label)}</span>
                    <div class="settings-description">${escapeHtml(def.description)}</div>
                  </div>
                  <div class="settings-field-control">
                    <button class="settings-shortcut-btn" id="sv-sc-${def.id}" data-sc-id="${def.id}">${escapeHtml(formatBinding(def.id, scIsMac, scShortcuts))}</button>
                  </div>
                </div>`).join('')}
              </div>`;
              }).join('')}
              <div class="settings-field-info">
                <div class="settings-field-header"><div class="settings-hint">A shortcut needs a modifier key, except F1 to F24.</div>${help}</div>
                <div class="settings-more">At least one modifier (${scIsMac ? 'Cmd' : 'Ctrl'}, ${scIsMac ? 'Option' : 'Alt'} or Shift) is required, except for a function key — F1 to F24 stand on their own. Press Esc to cancel, or click a shortcut again to reset it to defaults.</div>
              </div>
            </section>

            <!-- ===== Handoff ===== -->

            <!-- ===== About ===== -->
            <section class="settings-cat" data-cat="about">
              <div class="settings-section">
                <div class="about-app">
                  <div class="about-name">Switchboard</div>
                  <div class="about-version">Version <span id="sv-about-version">…</span> · <code>deadeye</code> · <code id="sv-about-build">…</code></div>
                </div>
              </div>

              <div class="settings-section">
                <div class="settings-section-title">Fork lineage</div>
                <div class="settings-description">Our own variant (codename <code>deadeye</code>); upstream features are adopted one at a time rather than tracking a single fork.</div>
                <ul class="about-list">
                  <li><b>Base</b> — <code>haydng</code></li>
                  <li><b>Feature source</b> — <code>jbr</code> (JeanBaptisteRenard)</li>
                  <li><b>Original upstream</b> — <code>doctly</code></li>
                  <li><b>Common merge-base</b> — <code>b98c2f8</code></li>
                </ul>
                <div class="settings-description">Repository: <code>github.com/deadeye636/switchboard</code></div>
              </div>

              <div class="settings-section">
                <div class="settings-section-title">License &amp; disclaimer</div>
                <div class="settings-description">
                  MIT License. Private downstream fork — <b>not an official product</b> and
                  <b>not affiliated with, endorsed by, or supported by</b> Anthropic, Doctly, or any
                  upstream author.
                </div>
                <div class="settings-description">
                  Provided <b>"as is", with no warranty, no support and no liability</b>. Used
                  <b>entirely at your own risk</b>. Builds are unsigned — prefer building from source.
                </div>
                <div class="settings-description">
                  Built on upstream work (<code>doctly</code> → <code>haydng</code> → <code>jbr</code>),
                  whose authors deserve the credit for the foundation. It has since been substantially
                  rewritten. New here: multi-LLM backends, the tabbed layout, project and session tags,
                  a rebuilt settings surface. Much of the rest — the attention inbox, handoff,
                  scheduling, the grid overview, usage — was extended rather than replaced. See
                  <code>docs/fork-features.md</code>.
                </div>
              </div>

              <div class="settings-section">
                <div class="settings-section-title">Runtime</div>
                <div class="about-runtime">
                  <div class="about-kv"><span>Electron</span><code id="sv-about-electron">…</code></div>
                  <div class="about-kv"><span>Chromium</span><code id="sv-about-chrome">…</code></div>
                  <div class="about-kv"><span>Node</span><code id="sv-about-node">…</code></div>
                  <div class="about-kv"><span>V8</span><code id="sv-about-v8">…</code></div>
                  <div class="about-kv"><span>Platform</span><code id="sv-about-platform">…</code></div>
                </div>
              </div>

              <div class="settings-hint">Thanks to the upstream fork authors (haydng, JeanBaptisteRenard, doctly) whose work this builds on.</div>
            </section>
          </div>
        </div>
      </div>`;
  }

  window.settingsGlobalHtml = settingsGlobalHtml;
})();
