const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Invoke (request-response)
  getPlans: () => ipcRenderer.invoke('get-plans'),
  // A full filePath now (#227): plans can live under any backend's plans dir, not just ~/.claude/plans.
  readPlan: (filePath) => ipcRenderer.invoke('read-plan', filePath),
  savePlan: (filePath, content, baseline) => ipcRenderer.invoke('save-plan', filePath, content, baseline ?? null),
  // #462: the skills this session may be handed — its backend's, plus the app's own.
  getSkills: (projectPath, backendId, sessionId) => ipcRenderer.invoke('get-skills', projectPath, backendId, sessionId),
  // #803: every skill on the machine for one project, one neutral row per file (no backend id).
  getSkillInventory: (projectPath) => ipcRenderer.invoke('get-skill-inventory', projectPath),
  // #803: one skill's detail — what each backend makes of it in this project, as states and sentences.
  getSkillDetail: (id, projectPath) => ipcRenderer.invoke('get-skill-detail', id, projectPath),
  // #803: installed plugins, packages and extensions, and reported apps — one neutral row each.
  getPluginInventory: (projectPath) => ipcRenderer.invoke('get-plugin-inventory', projectPath),
  getAppInventory: (projectPath) => ipcRenderer.invoke('get-app-inventory', projectPath),
  // #803 T9: open a plugin's folder, named by its inventory id; main checks it through the backend's own door.
  openPlugin: (id, projectPath) => ipcRenderer.invoke('open-plugin', id, projectPath),
  // #823: the agents, commands or rules of one project (view = 'agents' | 'commands' | 'rules'), one neutral row per file.
  getResourceInventory: (view, projectPath) => ipcRenderer.invoke('get-resource-inventory', view, projectPath),
  // #823 T2: the doors of those rows, by inventory id (never a path); places are opaque ids from main, as for a skill.
  // `view` is optional: with it main lists only that view, without it all three.
  readResourceItem: (id, projectPath, view) => ipcRenderer.invoke('read-resource-item', id, projectPath, view ?? null),
  saveResourceItem: (id, projectPath, content, baseline, view) => ipcRenderer.invoke('save-resource-item', id, projectPath, content, baseline ?? null, view ?? null),
  deleteResourceItem: (id, projectPath, view) => ipcRenderer.invoke('delete-resource-item', id, projectPath, view ?? null),
  getResourcePlaces: (view, projectPath) => ipcRenderer.invoke('get-resource-places', view, projectPath),
  createResourceItem: (view, placeId, name, projectPath) => ipcRenderer.invoke('create-resource-item', view, placeId, name, projectPath),
  matchResourceContent: (view, projectPath, query) => ipcRenderer.invoke('match-resource-content', view, projectPath, query),
  // #823 T5: the Instructions inventory — `scope` is 'global' or a registered project's path; a file is named by its id.
  getInstructionInventory: (scope) => ipcRenderer.invoke('get-instruction-inventory', scope),
  readInstruction: (id, scope) => ipcRenderer.invoke('read-instruction', id, scope),
  saveInstruction: (id, scope, content, baseline) => ipcRenderer.invoke('save-instruction', id, scope, content, baseline ?? null),
  locateInstruction: (filePath, projectPath) => ipcRenderer.invoke('locate-instruction', filePath, projectPath ?? null),
  getSessionInstructions: (projectPath, backendId) => ipcRenderer.invoke('get-session-instructions', projectPath ?? null, backendId ?? ''),
  matchInstructionContent: (scope, query) => ipcRenderer.invoke('match-instruction-content', scope, query),
  // #964: what the project's agent setup costs and where it is broken (no model). A registered project's path.
  measureProject: (projectPath) => ipcRenderer.invoke('measure-project', projectPath),
  // #973: how many documentation files the documentation tools can search in a listed project. Numbers only.
  getDocsStatus: (projectPath) => ipcRenderer.invoke('get-docs-status', projectPath),
  getSessionDocsStatus: (sessionId) => ipcRenderer.invoke('get-session-docs-status', sessionId),
  checkDocsFolders: (projectPath, list) => ipcRenderer.invoke('check-docs-folders', projectPath, list),
  checkDocsExclude: (list) => ipcRenderer.invoke('check-docs-exclude', list),
  // …and the session that judges it: the last run, a new one, and what becomes of its findings.
  projectCheck: {
    state: (projectPath) => ipcRenderer.invoke('project-check-state', projectPath),
    prepare: (projectPath, choice) => ipcRenderer.invoke('project-check-prepare', projectPath, choice),
    apply: (projectPath, choice) => ipcRenderer.invoke('project-check-apply', projectPath, choice),
    record: (projectPath, ids) => ipcRenderer.invoke('project-check-record', projectPath, ids),
    changes: (projectPath) => ipcRenderer.invoke('project-check-changes', projectPath),
    diff: (projectPath, id) => ipcRenderer.invoke('project-check-diff', projectPath, id),
    take: (projectPath, choice) => ipcRenderer.invoke('project-check-take', projectPath, choice),
    activity: (projectPath, known) => ipcRenderer.invoke('project-check-activity', projectPath, known),
    answer: (projectPath, answer) => ipcRenderer.invoke('project-check-answer', projectPath, answer),
    stop: (projectPath) => ipcRenderer.invoke('project-check-stop', projectPath),
    keep: (projectPath, choice) => ipcRenderer.invoke('project-check-keep', projectPath, choice),
    discard: (projectPath) => ipcRenderer.invoke('project-check-discard', projectPath),
    onChanged: (callback) => { ipcRenderer.on('project-check-changed', (_event, projectPath) => callback(projectPath)); },
  },
  // #823 T10: a project's `.work-files/` on the Instructions page, by id (read-only; Delete is the only write).
  getInstructionWorkFiles: (scope) => ipcRenderer.invoke('get-instruction-work-files', scope),
  readInstructionWorkFile: (id, scope) => ipcRenderer.invoke('read-instruction-work-file', id, scope),
  deleteInstructionWorkFile: (id, scope) => ipcRenderer.invoke('delete-instruction-work-file', id, scope),
  // #803 T5: a skill's text for the editor on its detail page, and its save — named by inventory id, never a path.
  readSkill: (id, projectPath) => ipcRenderer.invoke('read-skill', id, projectPath),
  saveSkill: (id, projectPath, content, baseline) => ipcRenderer.invoke('save-skill', id, projectPath, content, baseline ?? null),
  // #803 T12a: where a new skill may go (opaque place ids from main), and creating one there from its backend's scaffold.
  getSkillPlaces: (projectPath) => ipcRenderer.invoke('get-skill-places', projectPath),
  createSkill: (placeId, name, projectPath) => ipcRenderer.invoke('create-skill', placeId, name, projectPath),
  // #803 E16: delete a CLI's skill by inventory id; main checks the same door Edit uses.
  deleteSkill: (id, projectPath) => ipcRenderer.invoke('delete-skill', id, projectPath),
  getUsage: () => ipcRenderer.invoke('get-usage'),
  // #877: the redesigned Stats page. `getStats(filter, view)` takes the filter (null = the remembered one) and answers
  // { ok, filter (sanitised echo, remembered), view, payload }; `getStatsFacets(filter)` the filter bar's choices, read lazily.
  getStats: (filter, view) => ipcRenderer.invoke('stats-get', filter, view),
  getStatsFacets: (filter) => ipcRenderer.invoke('stats-facets', filter),
  getStatsUsageWindows: (backend) => ipcRenderer.invoke('stats-usage-windows', backend || null),
  // Fold or open the Rhythm block; remembered with the filter, answers no payload.
  setStatsRhythm: (collapsed) => ipcRenderer.invoke('stats-set-rhythm', !!collapsed),
  // Save the page as a file: `format` 'csv' (the table named, one of the four) or 'json' (everything). Main re-runs the query from
  // the filter and view; answers { ok, canceled, error, name }, never a path.
  exportStats: (format, table, filter, view) => ipcRenderer.invoke('stats-export', { format, table, filter, view }),
  // #450: what pointing a project's CLIs at its plans directory would write, and writing it.
  planConventionPreview: (projectPath, options) => ipcRenderer.invoke('plan-convention-preview', projectPath, options),
  planConventionApply: (projectPath, options) => ipcRenderer.invoke('plan-convention-apply', projectPath, options),
  getProjects: (showArchived) => ipcRenderer.invoke('get-projects', showArchived),
  rebuildCache: () => ipcRenderer.invoke('rebuild-cache'),
  indexWorkerStatus: () => ipcRenderer.invoke('index-worker-status'),
  // Multi-LLM backends + user Axis-A profiles (Phase 1 T-1.5, Phase 2 T-2.1).
  backends: {
    list: () => ipcRenderer.invoke('backends-list'),
    canFork: (sessionId) => ipcRenderer.invoke('backend-can-fork', sessionId),
    listModels: (backendId, search) => ipcRenderer.invoke('backend-list-models', backendId, search),
    // #925: the backend's notes about a value typed into a field that declares `notesOnValue` — an array of sentences.
    optionNotes: (backendId, fieldId, value) => ipcRenderer.invoke('backend-option-notes', backendId, fieldId, value),
    listResources: (backendId, projectPath) => ipcRenderer.invoke('backend-list-resources', backendId, projectPath),
    // One level into a listed directory (#440). Main re-derives the listing and checks containment.
    expandResource: (backendId, resourcePath, projectPath) => ipcRenderer.invoke('backend-expand-resource', backendId, resourcePath, projectPath),
    readResource: (backendId, resourcePath, projectPath) => ipcRenderer.invoke('backend-read-resource', backendId, resourcePath, projectPath),
    writeResource: (backendId, resourcePath, content, projectPath, baseline) => ipcRenderer.invoke('backend-write-resource', backendId, resourcePath, content, projectPath ?? null, baseline ?? null),
    createResource: (backendId, options) => ipcRenderer.invoke('backend-create-resource', backendId, options),
    deleteResource: (backendId, resourcePath, projectPath) => ipcRenderer.invoke('backend-delete-resource', backendId, resourcePath, projectPath ?? null),
    openResource: (backendId, resourcePath, projectPath) => ipcRenderer.invoke('backend-open-resource', backendId, resourcePath, projectPath),
    // #632: what a launch of `backendId` would take over from `sourceId` — `{ backendId, sourceId, projectPath, options }`.
    previewSharedResources: (request) => ipcRenderer.invoke('resource-sources-preview', request),
    transcriptPath: (sessionId) => ipcRenderer.invoke('handoff-transcript-path', sessionId),
  },
  // #789 slice D: what a launch could make of a project's external MCP entries (unsaved), as facts — no values.
  checkExternalMcp: (projectPath, entries) => ipcRenderer.invoke('external-mcp-check', { projectPath, entries }),
  // #790, #977: MCP servers from GitHub's registry (else the official one). The term is sent there; results are unreviewed text.
  searchMcpRegistry: (term, cursor) => ipcRenderer.invoke('mcp-registry-search', term, cursor),
  // #977: what uv, pipx and npm hold, or the one named; and one install, update or removal, whose command main builds and types into a terminal tab.
  getInstalledMcpPackages: (only) => ipcRenderer.invoke('mcp-packages-installed', only),
  runMcpPackage: (request) => ipcRenderer.invoke('mcp-package-run', request),
  // The settings window is shown again after it stepped aside for the main one. Returns the way to stop listening.
  onSettingsBack: (cb) => {
    const heard = () => cb();
    ipcRenderer.on('settings-back', heard);
    return () => ipcRenderer.removeListener('settings-back', heard);
  },
  onRunCommandTab: (cb) => ipcRenderer.on('run-command-tab', (_e, tab) => cb(tab)),
  sessionBackends: {
    getAll: () => ipcRenderer.invoke('session-backends-get-all'),
  },
  profiles: {
    list: () => ipcRenderer.invoke('profiles-list'),
    save: (profile, allowSecrets) => ipcRenderer.invoke('profiles-save', { profile, allowSecrets }),
    // Check without writing — the template editor stages, Save Settings commits.
    validate: (profile, allowSecrets) => ipcRenderer.invoke('profiles-validate', { profile, allowSecrets }),
    delete: (id) => ipcRenderer.invoke('profiles-delete', id),
    setDefault: (id) => ipcRenderer.invoke('profiles-set-default', id),
  },
  // Presence-only check for $VAR env refs (never returns values).
  checkEnvRefs: (names) => ipcRenderer.invoke('env-refs-check', names),
  getActiveSessions: () => ipcRenderer.invoke('get-active-sessions'),
  getActiveTerminals: () => ipcRenderer.invoke('get-active-terminals'),
  stopSession: (id) => ipcRenderer.invoke('stop-session', id),
  toggleStar: (id) => ipcRenderer.invoke('toggle-star', id),
  toggleProjectFavorite: (projectPath) => ipcRenderer.invoke('toggle-project-favorite', projectPath),
  bookmarkToggle: (anchor) => ipcRenderer.invoke('bookmark-toggle', anchor),
  bookmarkRemove: (id) => ipcRenderer.invoke('bookmark-remove', id),
  bookmarkList: (sessionId) => ipcRenderer.invoke('bookmark-list', sessionId),
  bookmarkListAdmin: (filter) => ipcRenderer.invoke('bookmark-list-admin', filter),
  bookmarkCountsByProject: () => ipcRenderer.invoke('bookmark-counts-by-project'),
  taskCreate: (payload) => ipcRenderer.invoke('task-create', payload),
  taskList: (filter) => ipcRenderer.invoke('task-list', filter),
  taskUpdate: (payload) => ipcRenderer.invoke('task-update', payload),
  taskRemove: (id) => ipcRenderer.invoke('task-remove', id),
  taskOpenCounts: () => ipcRenderer.invoke('task-open-counts'),
  // The handoff library (#468). A handoff is a FILE in its project now, so everything below is keyed by
  // path rather than by a row id, and `saveHandoff` answers with the path it wrote.
  saveHandoff: (payload) => ipcRenderer.invoke('save-handoff', payload),
  listHandoffs: (projectPath) => ipcRenderer.invoke('list-handoffs', projectPath),
  readHandoff: (filePath) => ipcRenderer.invoke('read-handoff', filePath),
  deleteHandoff: (filePath) => ipcRenderer.invoke('delete-handoff', filePath),
  chooseHandoffDir: (projectPath) => ipcRenderer.invoke('choose-handoff-dir', projectPath),
  // Where this project keeps handoffs and plans, relative AND absolute. The handoff prompt names the
  // directory an agent should write to, which for a slash-command prompt is the only say we have over a
  // skill we did not write.
  projectConventionDirs: (projectPath) => ipcRenderer.invoke('project-convention-dirs', projectPath),
  sessionTagsGet: (sessionId) => ipcRenderer.invoke('session-tags-get', sessionId),
  sessionTagsSet: (sessionId, tags) => ipcRenderer.invoke('session-tags-set', { sessionId, tags }),
  tagsListAll: () => ipcRenderer.invoke('tags-list-all'),
  sessionTagsAll: () => ipcRenderer.invoke('session-tags-all'),
  projectTagsGet: (projectPath) => ipcRenderer.invoke('project-tags-get', projectPath),
  projectTagsSet: (projectPath, tags) => ipcRenderer.invoke('project-tags-set', { projectPath, tags }),
  projectTagsListAll: () => ipcRenderer.invoke('project-tags-list-all'),
  projectTagsAll: () => ipcRenderer.invoke('project-tags-all'),
  // Tag definitions (#138). kind is 'project' | 'session'.
  tagDefsList: (kind) => ipcRenderer.invoke('tag-defs-list', kind),
  tagDefCreate: (kind, name, color) => ipcRenderer.invoke('tag-def-create', kind, name, color),
  tagDefRename: (kind, oldName, newName) => ipcRenderer.invoke('tag-def-rename', kind, oldName, newName),
  tagDefColor: (kind, name, color) => ipcRenderer.invoke('tag-def-color', kind, name, color),
  tagDefFlags: (kind, name, flags) => ipcRenderer.invoke('tag-def-flags', kind, name, flags),
  tagDefDelete: (kind, name) => ipcRenderer.invoke('tag-def-delete', kind, name),
  setLogLevel: (level) => ipcRenderer.invoke('set-log-level', level),
  // Settings pop-out window (Phase 2)
  // Settings always open in a window of their own (#365). `scope` is 'global' or 'project'; a project
  // scope carries the path whose settings to show. `seed` (#790) is `{ addon: <catalog id> }`: the project's
  // MCP servers Add form opens prefilled from that catalog entry; main drops an id the catalog does not know.
  // `seed.cat` (#803) lands on a category of the Plugins group, in either scope; main drops one not on its list.
  openSettingsWindow: (scope, projectPath, seed) => ipcRenderer.send('open-settings-window', scope, projectPath, seed),
  // Closing the window kills every running session. Main cancels the close, asks here — in the app's own
  // dialog, not a Windows system box — and closes again if the answer is yes.
  onConfirmClose: (cb) => ipcRenderer.on('confirm-close', (_e, warning) => cb(warning)),
  confirmCloseResult: (confirmed) => ipcRenderer.send('confirm-close-result', !!confirmed),
  // Cancel/Save in the standalone settings window. It asks main to put the window away
  // rather than calling window.close(): a renderer-initiated close DESTROYS the window
  // outright — the 'close' event never fires, so it cannot be turned into a hide — and
  // the next open would pay the full cold start again (#175).
  hideSettingsWindow: () => ipcRenderer.send('hide-settings-window'),
  // Detached session windows (#2). The PTY never moves; only the window that renders its output does,
  // so `detachSession` is a view operation and never touches the process.
  // `at` (#362) is optional: `{ point: {x, y}, box: {x, y, width, height} }` in this renderer's own
  // coordinates, so the new window opens on the display the tab was dragged to rather than on the
  // main window's. Omitted for a menu or keyboard detach — main then uses the pointer's display.
  detachSession: (sessionId, title, at) => ipcRenderer.invoke('detach-session', sessionId, title, at),
  isSessionDetached: (sessionId) => ipcRenderer.invoke('is-session-detached', sessionId),
  detachedSessionIds: () => ipcRenderer.invoke('detached-session-ids'),
  focusDetachedWindow: (sessionId) => ipcRenderer.invoke('focus-detached-window', sessionId),
  // Reveal a session wherever it lives — main asks its OWNER to show it, so a list that spans windows
  // (the recap overview, #402) can reach a session this window must not mount itself.
  revealSession: (sessionId) => ipcRenderer.invoke('reveal-session', sessionId),
  // Open one of the app's own views in another window (#364). Nothing moves — every window has its
  // own copy of the viewer elements — so the target opens its own and the caller closes its own.
  openViewInWindow: (windowId, kind, ref, file) => ipcRenderer.invoke('open-view-in-window', windowId, kind, ref, file),
  // …or in a window of its own, holding nothing else (#370).
  openViewInNewWindow: (kind, ref, file, at) => ipcRenderer.invoke('open-view-in-new-window', kind, ref, file, at),
  onOpenView: (cb) => ipcRenderer.on('open-view', (_e, kind, ref, file) => cb(kind, ref, file)),
  // A window telling main which of the app's own views it is showing (#364, #370, #371), and the
  // sidebar asking where a picked file should go. `routeViewFile` answers { routed: false } when the
  // view is in this window, and the caller then does exactly what it always did.
  // `layout` (#372) is the reporting window's pane arrangement, and only a detached window sends one:
  // it keeps no layout in localStorage (it shares the key with the main window), so main is the only
  // place its splits can be remembered for the next launch.
  windowViewsChanged: (views, layout) => ipcRenderer.invoke('window-views-changed', views, layout || null),
  routeViewFile: (kind, payload) => ipcRenderer.invoke('route-view-file', kind, payload),
  onOpenViewFile: (cb) => ipcRenderer.on('open-view-file', (_e, kind, payload) => cb(kind, payload)),
  // The same question for a view a sidebar TAB opens, which has no file to route (#381). Answers
  // { focused: false } when the view is in this window or nowhere else, and the caller then opens it
  // locally exactly as before.
  focusViewWindow: (kind) => ipcRenderer.invoke('focus-view-window', kind),
  // Move a session between windows (#316): 'main' or a detached window's id, from `listSessionWindows`.
  // `placement` (#375) is where inside that window it goes — the answer `probeDropPoint` gave.
  moveSessionToWindow: (sessionId, windowId, placement) =>
    ipcRenderer.invoke('move-session-to-window', sessionId, windowId, placement),
  // A drag held over ANOTHER window: ask what a drop there would mean, and have that window show it
  // (#375). The far window never sees the drag, so this is the only way it can answer or highlight.
  probeDropPoint: (point, box) => ipcRenderer.invoke('probe-drop-point', point, box),
  clearRemoteDropHints: () => ipcRenderer.invoke('clear-remote-drop-hints'),
  // …and the other end of the same question, in the window being asked.
  onProbeDropPoint: (cb) => ipcRenderer.on('probe-drop-point', (_e, id, at, bounds) => cb(id, at, bounds)),
  answerProbeDropPoint: (id, placement) => ipcRenderer.send('drop-probe-answer', id, placement),
  onClearDropHint: (cb) => ipcRenderer.on('clear-drop-hint', () => cb()),
  listSessionWindows: (sessionId) => ipcRenderer.invoke('list-session-windows', sessionId),
  // Which Switchboard window sits at this screen point, if any (#360). A tab dragged out of a window
  // has to know whether it landed ON another one — the far window never sees the drag at all.
  windowAtScreenPoint: (point, box) => ipcRenderer.invoke('window-at-screen-point', point, box),
  // What does THIS window hold? Asked by a detached window on boot — its URL names only the session it
  // was opened for, and main is the one that knows the rest (#326, #331).
  sessionsInMyWindow: () => ipcRenderer.invoke('sessions-in-my-window'),
  // Was this window restored from the last run, and with what (#371)? Null for a window that was
  // opened by the user. Asked rather than told: a push has to pick a moment, and the window itself
  // is the only thing that knows when it can act on the answer.
  myWindowRestore: () => ipcRenderer.invoke('my-window-restore'),
  // "I cannot render this one after all" — hands the claim back so main stops routing a session to a
  // window that shows it nowhere (#331).
  releaseSessionClaim: (sessionId) => ipcRenderer.invoke('release-session-claim', sessionId),
  // Main renderer: release your terminal for this session / take it back. Both carry the session id.
  onSessionDetached: (cb) => ipcRenderer.on('session-detached', (_e, sessionId) => cb(sessionId)),
  // `running` comes from main's own session map — the renderer's copy is polled and can be half a
  // minute stale in an idle window, and taking a dead session back would resume its CLI.
  // `placement` (#375) is where in this window the session goes, when it arrived by being dropped on
  // it. Null on every other path, and the renderer then places it the way it always did.
  // `busy` (#395) is whether the agent is working AT THIS MOMENT. A session that is busy and stays busy
  // sends no new edge, so a window taking one mid-turn would otherwise draw it as idle until the turn
  // happened to end.
  onSessionReattached: (cb) => ipcRenderer.on('session-reattached',
    (_e, sessionId, running, placement, busy) => cb(sessionId, running, placement, busy)),
  // A detached session moved onto a new id (fork, accepted plan). Both windows hear it: the detached
  // one re-points itself, the main one keeps its "this lives elsewhere" set honest.
  onDetachedSessionRekeyed: (cb) => ipcRenderer.on('detached-session-rekeyed', (_e, fromId, toId) => cb(fromId, toId)),
  onSessionDetachRekeyed: (cb) => ipcRenderer.on('session-detach-rekeyed', (_e, fromId, toId) => cb(fromId, toId)),
  notifySettingsChanged: () => ipcRenderer.send('settings-changed'),
  // #823 T7: a deep link to an already open settings window ({ cat, item }) — the window navigates itself.
  onSettingsGoto: (cb) => ipcRenderer.on('settings-goto', (_e, goto) => cb(goto)),
  onSettingsChanged: (cb) => ipcRenderer.on('settings-changed', () => cb()),
  // #816: a project's forge issues, and whether the saved CLI path answers. #830: `query` is { state, assignee,
  // author, label, sort }, `options.force` skips main's short cache. #1004: `options.after` is the `next` of the page before
  // and answers that one later page.
  forgeIssuesList: (projectPath, query, options) => ipcRenderer.invoke('forge-issues-list', projectPath, query, options),
  // The project's last good list, whichever session read it, or null. Starts no CLI (#992). With `shown`, the
  // { readAt, source } of the list on screen, only a newer one, or { moved: true } when the remote or provider changed.
  forgeIssuesKept: (projectPath, query, shown) => ipcRenderer.invoke('forge-issues-kept', projectPath, query, shown),
  // An open, visible issues list follows (#882): `tier` is 'focused' or 'visible', and calling again changes it. Main reads
  // on a timer for the fastest follower and sends `forge-issues-updated` { projectPath, query }; the window asks the list
  // again. `onForgeIssuesUpdated` returns its unsubscribe.
  forgeIssuesFollow: (followerId, projectPath, query, tier) => ipcRenderer.invoke('forge-issues-follow', followerId, projectPath, query, tier),
  forgeIssuesUnfollow: (followerId) => ipcRenderer.send('forge-issues-unfollow', followerId),
  onForgeIssuesUpdated: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('forge-issues-updated', listener);
    return () => ipcRenderer.removeListener('forge-issues-updated', listener);
  },
  forgeIssueRead: (projectPath, number) => ipcRenderer.invoke('forge-issue-read', projectPath, number),
  forgeCliCheck: (providerId) => ipcRenderer.invoke('forge-cli-check', providerId),
  // #815: the languages the spell check would use for the field's text, and what a right click in a text field was.
  spellCheckLanguages: (stored) => ipcRenderer.invoke('spell-check-languages', stored),
  onEditableContextMenu: (cb) => ipcRenderer.on('editable-context-menu', (_e, marked) => cb(marked)),
  // #839: the text field menu (cut, copy, paste, select all) for the latest right click with no marked word.
  showEditableMenu: () => ipcRenderer.invoke('editable-edit-menu'),
  // The welcome tour (#146), asked for from Settings → Maintenance and drawn in the main window. The relay
  // is main's, not a direct window-to-window send: the settings window is a separate BrowserWindow and
  // only main can hide it, raise the main one, and address that window alone.
  showWelcomeTour: () => ipcRenderer.send('show-welcome-tour'),
  onShowWelcomeTour: (cb) => ipcRenderer.on('show-welcome-tour', () => cb()),
  renameSession: (id, name) => ipcRenderer.invoke('rename-session', id, name),
  archiveSession: (id, archived) => ipcRenderer.invoke('archive-session', id, archived),
  openTerminal: (id, projectPath, isNew, sessionOptions) => ipcRenderer.invoke('open-terminal', id, projectPath, isNew, sessionOptions),
  // #760: the options a resume of this session would carry from its backend (the model it last ran on), for the
  // Resume-with-config dialog. Asked once when the dialog opens; null when the backend cannot say.
  getResumeLaunchPreview: (id, projectPath, backendId, sentOptions) => ipcRenderer.invoke('resume-launch-preview', id, projectPath, backendId, sentOptions),
  search: (type, query, titleOnly) => ipcRenderer.invoke('search', type, query, titleOnly),
  searchPlace: (sessionId, query, turn) => ipcRenderer.invoke('search-place', sessionId, query, turn),
  readSessionJsonl: (sessionId) => ipcRenderer.invoke('read-session-jsonl', sessionId),
  readSubagentJsonl: (parentSessionId, agentId) => ipcRenderer.invoke('read-subagent-jsonl', parentSessionId, agentId),
  listSubagents: (parentSessionId) => ipcRenderer.invoke('list-subagents', parentSessionId),
  startSubagentWatch: (parentSessionId, agentId) => ipcRenderer.invoke('start-subagent-watch', parentSessionId, agentId),
  stopSubagentWatch: (watchId) => ipcRenderer.invoke('stop-subagent-watch', watchId),
  pauseSessionOutput: (sessionId) => ipcRenderer.invoke('pause-session-output', sessionId),
  resumeSessionOutput: (sessionId) => ipcRenderer.invoke('resume-session-output', sessionId),

  // Settings
  getSetting: (key) => ipcRenderer.invoke('get-setting', key),
  setSetting: (key, value) => ipcRenderer.invoke('set-setting', key, value),
  mergeSetting: (key, partial) => ipcRenderer.invoke('merge-setting', key, partial),
  // Cross-project MCP access (#918, spec 51): a project's grants, set one source at a time, and the picker's project list.
  // The built-in browser (#952, spec 52): the pane's place and what lies over it, its controls, and the address lists.
  browserList: () => ipcRenderer.invoke('browser-list'),
  browserPicture: (sessionId) => ipcRenderer.invoke('browser-picture', sessionId),
  browserControl: (sessionId, action, url) => ipcRenderer.invoke('browser-control', sessionId, action, url),
  browserPlace: (sessionId, rect) => ipcRenderer.send('browser-place', sessionId, rect),
  browserPaneOpen: (sessionId, open) => ipcRenderer.send('browser-pane-open', sessionId, open),
  browserCover: (sessionId, covered) => ipcRenderer.send('browser-cover', sessionId, covered),
  // SSH hosts for agents (#954, spec 53): the settings pages' doors.
  sshHostsGet: (args) => ipcRenderer.invoke('ssh-hosts-get', args),
  sshHostSave: (host) => ipcRenderer.invoke('ssh-host-save', host),
  sshHostRemove: (id) => ipcRenderer.invoke('ssh-host-remove', id),
  sshHostAllow: (args) => ipcRenderer.invoke('ssh-host-allow', args),
  sshHostTest: (host) => ipcRenderer.invoke('ssh-host-test', host),
  sshAgentKeys: () => ipcRenderer.invoke('ssh-agent-keys'),
  sshConfigNames: () => ipcRenderer.invoke('ssh-config-names'),
  sshProgramSet: (args) => ipcRenderer.invoke('ssh-program-set', args),
  sshFolderAdd: (args) => ipcRenderer.invoke('ssh-folder-add', args),
  sshFolderRemove: (args) => ipcRenderer.invoke('ssh-folder-remove', args),
  onSshHostsChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('ssh-hosts-changed', handler);
    return () => ipcRenderer.removeListener('ssh-hosts-changed', handler);
  },
  browserAccessGet: (args) => ipcRenderer.invoke('browser-access-get', args),
  browserAccessSet: (args) => ipcRenderer.invoke('browser-access-set', args),
  onBrowserChanged: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('browser-changed', handler);
    return () => ipcRenderer.removeListener('browser-changed', handler);
  },
  onBrowserAccessChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('browser-access-changed', handler);
    return () => ipcRenderer.removeListener('browser-access-changed', handler);
  },
  mcpAccessGet: (args) => ipcRenderer.invoke('mcp-access-get', args),
  mcpAccessSet: (args) => ipcRenderer.invoke('mcp-access-set', args),
  mcpAccessProjects: (args) => ipcRenderer.invoke('mcp-access-projects', args),
  deleteSetting: (key) => ipcRenderer.invoke('delete-setting', key),
  exportSettings: () => ipcRenderer.invoke('export-settings'),
  importSettings: () => ipcRenderer.invoke('import-settings'),
  getEffectiveSettings: (projectPath) => ipcRenderer.invoke('get-effective-settings', projectPath),
  getShellProfiles: () => ipcRenderer.invoke('get-shell-profiles'),
  listSavedVariables: (projectPath) => ipcRenderer.invoke('list-saved-variables', projectPath),
  listAllSavedVariables: () => ipcRenderer.invoke('list-all-saved-variables'),
  getSavedVariable: (id) => ipcRenderer.invoke('get-saved-variable', id),
  saveSavedVariable: (variable) => ipcRenderer.invoke('save-saved-variable', variable),
  deleteSavedVariable: (id) => ipcRenderer.invoke('delete-saved-variable', id),
  // The manual order (#676): every id in the order the manager shows. Stale ids are ignored by the store.
  reorderSavedVariables: (ids) => ipcRenderer.invoke('reorder-saved-variables', ids),
  savedVariableReferences: (name) => ipcRenderer.invoke('saved-variable-references', name),
  // The set moved in ANOTHER window (#382). Never sent to the window that made the change — it has the
  // answer in its own reply, and reloading there would race its own update.
  onSavedVariablesChanged: (cb) => ipcRenderer.on('variables-changed', () => cb()),
  // Presence (#386). Every window reports focus and input; main is the only place that can tell
  // whether the USER was away, because each renderer only knows about itself. `send`, not `invoke`:
  // this is the hot path and nothing waits for an answer. `onPresenceReturned` carries the absence
  // that just ended — `{ awaySince, awayMs }` — which is what the away recap lists events from.
  reportPresenceActivity: () => ipcRenderer.send('presence-activity'),
  // A long task in this window (#707): `{ ms, work, hidden }`, logged by main. `send`, nothing waits.
  reportRendererStall: (report) => ipcRenderer.send('renderer-stall', report),
  onPresenceReturned: (cb) => ipcRenderer.on('presence-returned', (_e, absence) => cb(absence)),
  // The same absence, asked for rather than heard (#422). A window that reloads missed the
  // announcement, and the recap it was building was in that renderer alone; this is how it gets it
  // back. `discardAbsence` is the other half — the user threw the recap away, so a reload must not
  // resurrect it. It carries the absence it means, so a newer one that arrived meanwhile survives.
  getPendingAbsence: () => ipcRenderer.invoke('presence:pending-absence'),
  discardAbsence: (awaySince) => ipcRenderer.invoke('presence:discard-absence', awaySince),
  // The session timeline (#396). Main holds it, so it survives a reload and a session moving between
  // windows; a renderer reads a session's history ONCE and is then kept current by `onTimelineAppended`.
  // Events arrive with `at` in epoch ms, newest first from the read.
  getSessionTimeline: (sessionId) => ipcRenderer.invoke('timeline:for-session', sessionId),
  onTimelineAppended: (cb) => ipcRenderer.on('timeline-appended', (_e, event) => cb(event)),
  // Everything since a point in time, across every session — the recap overview's one read (#402).
  // Answers `{ events, truncated }`; `truncated` means the record had more than the reader is allowed.
  getTimelineSince: (sinceMs) => ipcRenderer.invoke('timeline:since', sinceMs),
  // The Flow tab (#826, spec 46). A session id in, never a path. `getSessionFlow` answers a snapshot (a failure is a snapshot with `complete: false` and a limitation) or `null` for a backend that has no flow; `getSessionFlowStatus` answers `unchanged | grew | rewritten | unknown`.
  getSessionFlow: (sessionId) => ipcRenderer.invoke('get-session-flow', sessionId),
  cancelSessionFlow: (sessionId) => ipcRenderer.invoke('cancel-session-flow', sessionId),
  getSessionFlowStatus: (sessionId) => ipcRenderer.invoke('get-session-flow-status', sessionId),
  // What a session changed since the last review (#870, spec 47). A session id in, never a path; a diff is asked by the
  // id of a row (`f:…` / `c:…`) from a recent answer. `opts` is `{ range, view, pickFrom, pickTo, fresh }`.
  sessionChangesSummary: (sessionId) => ipcRenderer.invoke('session-changes-summary', sessionId),
  sessionChanges: (sessionId, opts) => ipcRenderer.invoke('session-changes-state', sessionId, opts),
  sessionChangesDetails: (sessionId, opts) => ipcRenderer.invoke('session-changes-details', sessionId, opts),
  sessionChangesDiff: (sessionId, targetId) => ipcRenderer.invoke('session-changes-diff', sessionId, targetId),
  // The contained absolute path of a file row (by its id), for Open: `{ ok, path }`; a stale or foreign id is refused.
  sessionChangesOpen: (sessionId, targetId) => ipcRenderer.invoke('session-changes-open', sessionId, targetId),
  // The Details window: `at` is `{ id }` (a row), `{ pick: true }` or `{}`. A window already open for the session is focused and
  // told through `onSessionChangesDetailsAt` (returns its unsubscribe). A large diff opens side by side by row id; the two
  // sides come from `sessionChangesVersions` (`{ ok, old, new }` or a `note`).
  sessionChangesOpenDetails: (sessionId, at) => ipcRenderer.invoke('session-changes-open-details', sessionId, at),
  // #804 T8 (spec 41): remove the worktree a task session worked in, named by the session; `{ force }` after the user
  // confirmed losing uncommitted changes. -> { ok, removed, branch } | { ok: false, dirty?, error }
  taskRemoveWorktree: (sessionId, opts) => ipcRenderer.invoke('task-remove-worktree', sessionId, opts),
  sessionChangesOpenDiffWindow: (sessionId, targetId) => ipcRenderer.invoke('session-changes-open-diff-window', sessionId, targetId),
  sessionChangesVersions: (sessionId, targetId) => ipcRenderer.invoke('session-changes-versions', sessionId, targetId),
  onSessionChangesDetailsAt: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('session-changes-details-at', listener);
    return () => ipcRenderer.removeListener('session-changes-details-at', listener);
  },
  sessionChangesClear: (sessionId, opts) => ipcRenderer.invoke('session-changes-clear', sessionId, opts),
  // V4: without `value` it reads the kept range and view; with one it keeps it (`null` = back to the default).
  sessionChangesView: (sessionId, value) => (value === undefined
    ? ipcRenderer.invoke('session-changes-view-get', sessionId)
    : ipcRenderer.invoke('session-changes-view-set', sessionId, value)),
  // The Changes group follows while it is open and shown (spec 47 section 4). Main answers a status move of the session's
  // checkout and a scan write with `session-changes-updated` { sessionId }; the group then asks `sessionChanges` again.
  // Main also follows the session's folder with the poller while it is followed: the group never calls `vcsFollow` for it.
  // `onSessionChangesUpdated` returns its unsubscribe.
  // `follow` answers `{ ok }` (a session main does not know is refused, so the group must not record it as followed).
  sessionChangesFollow: (sessionId) => ipcRenderer.invoke('session-changes-follow', sessionId),
  sessionChangesUnfollow: (sessionId) => ipcRenderer.send('session-changes-unfollow', sessionId),
  onSessionChangesUpdated: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('session-changes-updated', listener);
    return () => ipcRenderer.removeListener('session-changes-updated', listener);
  },
  // Export of the Flow (T17): a session id and a format in, `{ ok, canceled, error, name }` out (the file's base name, never a path). `opts.backendLabel` is the name the sidebar badge shows, handed over by the view.
  exportSessionFlow: (sessionId, format, opts) => ipcRenderer.invoke('flow-export', { sessionId, format, backendLabel: opts && opts.backendLabel }),
  // For the one class of fact main cannot see: something that happened in the UI. Main still writes it,
  // and refuses any kind a window has no business claiming.
  //
  // `detailIsSubject` says the detail NAMES what the event is about (a path) rather than describing it (a
  // reason), which is what stops two files touched in the same beat from collapsing into one (#423).
  noteTimelineEvent: (sessionId, kind, label, detail, detailIsSubject = false) =>
    ipcRenderer.invoke('timeline:note', sessionId, kind, label, detail, detailIsSubject === true),
  resolveVariableInsert: (id, sessionId, opts) => ipcRenderer.invoke('resolve-variable-insert', id, sessionId, opts),

  browseFolder: () => ipcRenderer.invoke('browse-folder'),
  addProject: (projectPath) => ipcRenderer.invoke('add-project', projectPath),
  // Hide: on the list, unseen. Remove: off the list, cached rows purged, tombstoned (#167).
  hideProject: (projectPath) => ipcRenderer.invoke('hide-project', projectPath),
  removeProject: (projectPath) => ipcRenderer.invoke('remove-project', projectPath),
  setProjectAutoAdd: (enabled) => ipcRenderer.invoke('set-project-auto-add', enabled),
  getHiddenProjects: () => ipcRenderer.invoke('get-hidden-projects'),
  unhideProject: (projectPath) => ipcRenderer.invoke('unhide-project', projectPath),
  remapProject: (oldPath, newPath) => ipcRenderer.invoke('remap-project', oldPath, newPath),
  getProjectsAdmin: () => ipcRenderer.invoke('get-projects-admin'),
  // Projects that have sessions and are not on the list — indexed, searchable, painted nowhere (#183).
  getUnlistedProjects: () => ipcRenderer.invoke('get-unlisted-projects'),
  // Trust is per BACKEND (#171): Claude keeps it in ~/.claude.json, Codex in its own config.toml, and
  // Pi/Hermes have no such gate at all. The backend that owns the answer writes it.
  setProjectTrust: (projectPath, backendId, trusted) =>
    ipcRenderer.invoke('set-project-trust', projectPath, backendId, trusted),
  // Deleting a project's history is per BACKEND (#171): a project's Codex and Pi transcripts used to
  // survive a "delete sessions" untouched, because only Claude's store was cleared.
  deleteProjectSessions: (projectPath, backendIds) =>
    ipcRenderer.invoke('delete-project-sessions', projectPath, backendIds),
  // Which backends this project has sessions from, and which of them can be cleared at all (Hermes'
  // store is read-only to us). The Remove dialog is built from this.
  projectDeletableBackends: (projectPath) => ipcRenderer.invoke('project-deletable-backends', projectPath),
  removeProjectConfig: (projectPath, backendId) => ipcRenderer.invoke('remove-project-config', projectPath, backendId),
  // The projects and worktrees whose directory is gone, and cleaning them up in one act (#679).
  missingProjects: () => ipcRenderer.invoke('missing-projects'),
  cleanupMissingProjects: (entries) => ipcRenderer.invoke('cleanup-missing-projects', entries),
  getZoomLevel: () => ipcRenderer.invoke('get-zoom-level'),
  nudgeZoom: (delta) => ipcRenderer.invoke('nudge-zoom', delta),
  onZoomChanged: (cb) => ipcRenderer.on('zoom-changed', (_e, level) => cb(level)),
  deleteWorktree: (worktreePath) => ipcRenderer.invoke('delete-worktree', worktreePath),
  worktreeStatus: (worktreePath) => ipcRenderer.invoke('worktree-status', worktreePath),
  // VCS chip (#277): the renderer reports which repo cwds are on screen; main pushes status back.
  vcsWatch: (cwds) => ipcRenderer.send('vcs-watch', cwds),
  vcsStatus: (cwd) => ipcRenderer.invoke('vcs-status', cwd),
  // The session sidebar's Repository group (#821): repository, branch and worktree of one cwd.
  vcsDescribe: (cwd, opts) => ipcRenderer.invoke('vcs-describe', cwd, opts),
  // The directories this window's open Repository groups follow (#858): polled even with the chip off. The whole list.
  vcsFollow: (cwds) => ipcRenderer.send('vcs-follow', cwds),
  vcsRefresh: (cwd) => ipcRenderer.invoke('vcs-refresh', cwd),
  // Returns the function that ends the subscription: the session sidebar's Repository group follows the poller only
  // while it is open (#858).
  onVcsStatusChanged: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('vcs-status-changed', listener);
    return () => ipcRenderer.removeListener('vcs-status-changed', listener);
  },
  openChangesWindow: (cwd, label) => ipcRenderer.send('open-changes-window', { cwd, label }),
  vcsReveal: (req) => ipcRenderer.invoke('vcs-reveal', req),
  vcsDiff: (req) => ipcRenderer.invoke('vcs-diff', req),
  vcsFileVersions: (req) => ipcRenderer.invoke('vcs-file-versions', req),
  openDiffWindow: (req) => ipcRenderer.send('open-diff-window', req),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openPath: (filePath) => ipcRenderer.invoke('open-path', filePath),
  openInEditor: (filePath) => ipcRenderer.invoke('open-in-editor', filePath),
  openExternalTerminal: (cwdPath) => ipcRenderer.invoke('open-external-terminal', cwdPath),
  // Tier-3 custom launcher, runMode:'external' (T-3.10): launch-and-forget in an OS window.
  // The 'in-app' mode needs no binding of its own — it rides on openTerminal's sessionOptions.
  runCustomLauncher: (launcher, projectPath) => ipcRenderer.invoke('run-custom-launcher', { launcher, projectPath }),
  // A project's .vscode/tasks.json as plain rows (#616) — read-only; the renderer never sees the format.
  getVscodeTasks: (projectPath) => ipcRenderer.invoke('get-vscode-tasks', projectPath),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard-write-text', text),
  readClipboard: () => ipcRenderer.invoke('read-clipboard'),
  saveClipboardImage: () => ipcRenderer.invoke('save-clipboard-image'),
  // An image that has no on-disk path: bytes the renderer already holds (a dropped or pasted
  // bitmap, a decoded data: URL), or the URL of an image dragged out of a web page (#307).
  saveImageBuffer: (bytes, ext) => ipcRenderer.invoke('save-image-buffer', bytes, ext),
  saveImageUrl: (url) => ipcRenderer.invoke('save-image-url', url),

  // Send (fire-and-forget)
  sendInput: (id, data) => ipcRenderer.send('terminal-input', id, data),
  resizeTerminal: (id, cols, rows, settle) => ipcRenderer.send('terminal-resize', id, cols, rows, settle),
  redrawTerminal: (id) => ipcRenderer.send('terminal-redraw', id),
  closeTerminal: (id) => ipcRenderer.send('close-terminal', id),

  // A session driven over a runtime protocol instead of a terminal (#568) — what the conversation view asks
  // of `src/app/agent-rpc.js`. `attach` answers the conversation so far; the other three act on the session.
  agent: {
    attach: (id) => ipcRenderer.invoke('agent-attach', id),
    send: (id, payload) => ipcRenderer.invoke('agent-send', id, payload),
    draft: (id, hasDraft) => ipcRenderer.invoke('agent-draft', id, hasDraft),
    idleMaintenanceState: (id) => ipcRenderer.invoke('idle-maintenance-state', id),
    idleMaintenanceRuntimeWarm: () => ipcRenderer.invoke('idle-maintenance-runtime-warm'),
    idleMaintenanceSet: (id, patch) => ipcRenderer.invoke('idle-maintenance-set', id, patch),
    // The status bar's switch (#989): `{ paused, inUse }`, for every session at once.
    idlePauseState: () => ipcRenderer.invoke('idle-maintenance-pause-state'),
    setIdlePaused: (paused) => ipcRenderer.invoke('idle-maintenance-pause', paused),
    onIdlePauseChanged: (cb) => ipcRenderer.on('idle-maintenance-pause-changed', (_e, state) => cb(state)),
    abort: (id) => ipcRenderer.invoke('agent-abort', id),
    stopShellLine: (id, lineId) => ipcRenderer.invoke('agent-stop-shell-line', id, lineId),
    // A prompt held while a turn runs (#702): 'withdraw' takes it back (its text and images), 'send' sends it next.
    // 'withdraw' also takes a steer that is not delivered yet (#995), by the id `send` answered as `steer`.
    held: (id, action, heldId) => ipcRenderer.invoke('agent-held', id, action, heldId),
    answer: (id, requestId, answer) => ipcRenderer.invoke('agent-answer', id, requestId, answer),
    // The input's autocomplete (#643): what a `/` completes to, one command's arguments, and an `@` path.
    commands: (id) => ipcRenderer.invoke('agent-commands', id),
    arguments: (id, command) => ipcRenderer.invoke('agent-arguments', id, command),
    paths: (id, prefix) => ipcRenderer.invoke('agent-paths', id, prefix),
    // `/tree` (#646): move the session to another point of its branch tree; the outcome arrives as ops.
    navigate: (id, target, options) => ipcRenderer.invoke('agent-navigate', id, target, options),
    // Background tasks (#691): stop one, and read the end of one's output. A task is named, never a path.
    stopTask: (id, taskId) => ipcRenderer.invoke('agent-stop-task', id, taskId),
    taskOutput: (id, taskId) => ipcRenderer.invoke('agent-task-output', id, taskId),
    cycleMode: (id) => ipcRenderer.invoke('agent-cycle-mode', id),
    // Files back to before a prompt (#924, spec 55): the list, the restore of the list confirmed, and its undo.
    restorePreview: (id, point) => ipcRenderer.invoke('file-restore-preview', id, point),
    restoreFiles: (id, point, token) => ipcRenderer.invoke('file-restore-run', id, point, token),
    restoreUndo: (id, restoreId, token) => ipcRenderer.invoke('file-restore-undo', id, restoreId, token),
    restorePending: (id) => ipcRenderer.invoke('file-restore-pending', id),
    // The model of the running session (#865): what it offers, and the switch to one of those.
    models: (id) => ipcRenderer.invoke('agent-models', id),
    setModel: (id, value) => ipcRenderer.invoke('agent-set-model', id, value),
    setTuning: (id, patch) => ipcRenderer.invoke('agent-set-tuning', id, patch),
    // The session's MCP servers (#728): the list again, and one action on one server, named in the backend's words.
    servers: (id) => ipcRenderer.invoke('agent-servers', id),
    serverAction: (id, name, action, extra) => ipcRenderer.invoke('agent-server-action', id, name, action, extra),
    reloadMcp: (id) => ipcRenderer.invoke('agent-reload-mcp', id),
  },

  // Open a document an agent read (#755): main opens only a path this session's backend reported. `how` is
  // 'default' | 'tab' | 'click' | 'folder' (#837); `invert` is Ctrl/Cmd for 'click'. The answer says what the renderer finishes.
  openDocument: (sessionId, filePath, how, invert) => ipcRenderer.invoke('document-open', sessionId, filePath, how, invert),
  // The text of a Markdown or HTML document the session read, for the card's viewer (#764) — same checks.
  readDocument: (sessionId, filePath) => ipcRenderer.invoke('document-read', sessionId, filePath),

  // The CPU and memory of these sessions' process trees (#834), one shared sample: { ok, supported, sessions }.
  processUsage: (sessionIds) => ipcRenderer.invoke('process-usage', sessionIds),

  // Native notifications, dock/taskbar badge, tray (Spec 01)
  notify: (payload) => ipcRenderer.send('notify', payload),
  notifyClear: (payload) => ipcRenderer.send('notify-clear', payload),
  setBadge: (count) => ipcRenderer.send('set-badge', count),
  setTraySummary: (text) => ipcRenderer.send('set-tray-summary', text),
  onFocusSession: (cb) => ipcRenderer.on('focus-session', (_e, id) => cb(id)),
  onFocusNextAttention: (cb) => ipcRenderer.on('focus-next-attention', () => cb()),
  // The optional usage tray icon (#113). The renderer draws it — it is the only side that has a canvas,
  // and the only one that knows which backend the user asked for — and pushes the finished PNG here. A
  // payload with no image takes the icon down, which is how switching the setting off reaches the OS.
  updateUsageTray: (payload) => ipcRenderer.send('usage-tray-update', payload),
  onOpenStats: (cb) => ipcRenderer.on('open-stats', () => cb()),
  onRefreshUsage: (cb) => ipcRenderer.on('refresh-usage', () => cb()),

  // Listeners (main → renderer)
  onTerminalData: (callback) => {
    ipcRenderer.on('terminal-data', (_event, sessionId, data) => callback(sessionId, data));
  },
  // #568: what a runtime-driven session said, as the app's own ops — routed like `terminal-data`.
  onAgentEvent: (callback) => {
    ipcRenderer.on('agent-event', (_event, sessionId, op) => callback(sessionId, op));
  },
  // #691: how many shells and agents a runtime-driven session runs in the background, for the sidebar —
  // always to the main window, where the sidebar is.
  onAgentBackground: (callback) => {
    ipcRenderer.on('agent-background', (_event, sessionId, counts) => callback(sessionId, counts));
  },
  onSessionDetected: (callback) => {
    ipcRenderer.on('session-detected', (_event, tempId, realId) => callback(tempId, realId));
  },
  onProcessExited: (callback) => {
    ipcRenderer.on('process-exited', (_event, sessionId, exitCode, how) => callback(sessionId, exitCode, how));
  },
  onTerminalNotification: (callback) => {
    ipcRenderer.on('terminal-notification', (_event, sessionId, message) => callback(sessionId, message));
  },
  // Sessions a process OUTSIDE Switchboard is running (#172). The list is polled by main; a window asks
  // once when it opens and is kept current by the broadcast. Entries carry
  // `{ sessionId, kind, pid, name, state, backendId, canStop }` — `kind` is 'background' or 'interactive',
  // and `canStop` says the backend can name a process that may be ended to free the session (#607).
  getLiveOwners: () => ipcRenderer.invoke('live-owners:get'),
  onLiveOwners: (callback) => {
    ipcRenderer.on('live-owners', (_event, owners) => callback(owners || []));
  },
  // End the process holding a session, so it can be resumed (#607). A session id, never a pid: which
  // process that is comes from main's own list and the backend's descriptor, so a window cannot name one.
  // Answers `{ ok: true, alreadyGone, pid }` or `{ ok: false, error }` — a pid that had already exited is
  // a success, because it is the state the caller asked for.
  stopLiveOwner: (sessionId) => ipcRenderer.invoke('live-owners:stop', sessionId),
  // Take back the view the user chose for a session (#670), so it opens the automatic way again. A session
  // id only. Answers `{ ok: true, cleared }` or `{ ok: false, error }`; main pushes `projects-changed`.
  resetSessionView: (sessionId) => ipcRenderer.invoke('session-view:reset', sessionId),
  // The same set `getActiveSessions` returns as bare ids, with enough on each to draw a row for it (#461):
  // `{ sessionId, projectPath, backendId, isPlainTerminal, startedAt }`. A session whose backend never
  // recorded it is in no index, so this is the only place a window can learn what it is.
  getLiveSessions: () => ipcRenderer.invoke('live-sessions:get'),
  // Live sessions their backend has never recorded, so no working/idle state can be shown for them
  // (#151, #460). Same shape of contract as the owners above — asked for once on open, kept current by
  // the broadcast, and the broadcast is always the WHOLE list. Entries are `{ sessionId, message }`.
  getStoreRecordNotices: () => ipcRenderer.invoke('store-record-notice:get'),
  onStoreRecordNotices: (callback) => {
    ipcRenderer.on('store-record-notice', (_event, list) => callback(list || []));
  },
  // A resume that DID start and died because the session was held elsewhere — the net under the guard
  // that can only refuse from a warm cache. Carries the same entry plus the sentence to show.
  onResumeConflict: (callback) => {
    ipcRenderer.on('resume-conflict', (_event, payload) => callback(payload));
  },
  onCliBusyState: (callback) => {
    ipcRenderer.on('cli-busy-state', (_event, sessionId, busy, exact) => callback(sessionId, busy, exact));
  },
  // The same facts, addressed to the window that RENDERS a session rather than to the main one (#395),
  // and RECORD-ONLY by contract: its handler writes this window's timeline and its own status, and
  // nothing else. The attention inbox, the badge, the tray and the chime stay singular, in main. This
  // channel is never sent to the main window — it hears everything on the channels above.
  onTimelineSignal: (callback) => {
    ipcRenderer.on('timeline-signal', (_event, sessionId, signal) => callback(sessionId, signal));
  },
  // A statement about the session itself, not from the CLI's output — today: "this backend has no record
  // of this session, so there is no busy/idle to show" (#151). NOT an attention signal: nothing is
  // waiting for the user, so it must not go through onTerminalNotification, which would light the row up.
  onSessionNotice: (callback) => {
    ipcRenderer.on('session-notice', (_event, sessionId, message) => callback(sessionId, message));
  },
  onAttentionSignal: (callback) => {
    ipcRenderer.on('attention-signal', (_event, signal) => callback(signal));
  },
  configureAttentionHook: (enabled) => ipcRenderer.invoke('configure-attention-hook', enabled),
  onSessionForked: (callback) => {
    ipcRenderer.on('session-forked', (_event, oldId, newId, origin) => callback(oldId, newId, origin));
  },
  onSubagentSpawned: (cb) => ipcRenderer.on('subagent-spawned', (_e, payload) => cb(payload)),
  onSubagentCompleted: (cb) => ipcRenderer.on('subagent-completed', (_e, payload) => cb(payload)),
  onSubagentWatchEvent: (cb) => ipcRenderer.on('subagent-watch-event', (_e, payload) => cb(payload)),
  // A grant of the cross-project access was written (#918); returns the unsubscribe, so a panel that is rebuilt lets go.
  onMcpAccessChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('mcp-access-changed', handler);
    return () => ipcRenderer.removeListener('mcp-access-changed', handler);
  },
  // The cross-project access question, drawn by the renderer (#918, spec 51 O4): the ask, its cancel, and the answer (the
  // index of the pressed button). The two listeners return the unsubscribe.
  onProjectAccessAsk: (callback) => {
    const handler = (_event, ask) => callback(ask);
    ipcRenderer.on('project-access-ask', handler);
    return () => ipcRenderer.removeListener('project-access-ask', handler);
  },
  onProjectAccessAskCancel: (callback) => {
    const handler = (_event, id) => callback(id);
    ipcRenderer.on('project-access-ask-cancel', handler);
    return () => ipcRenderer.removeListener('project-access-ask-cancel', handler);
  },
  answerProjectAccessAsk: (id, response) => ipcRenderer.invoke('project-access-answer', id, response),
  onProjectsChanged: (callback) => {
    ipcRenderer.on('projects-changed', () => callback());
  },
  // A dev run whose code changed on disk waits for its working sessions before it restarts (#975).
  onDevRestartHeld: (callback) => ipcRenderer.on('dev-restart-held', () => callback()),
  devRestartNow: () => ipcRenderer.invoke('dev-restart-now'),
  onStatusUpdate: (callback) => {
    ipcRenderer.on('status-update', (_event, text, type) => callback(text, type));
  },

  // File drag-and-drop
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // Platform
  platform: process.platform,
  isPackaged: !process.defaultApp,
  // ConPTY build-number hint for xterm's windowsPty option so it tracks ConPTY's
  // reflow/wrapping correctly (fixes cursor jumps + stale cell fragments in
  // multi-line TUI redraws). 0 on non-Windows. Takes the terminal's projectPath so
  // main can resolve the project → global conptyBackend cascade (#268). Synchronous
  // because the renderer needs it before it constructs the xterm Terminal; the
  // sandboxed preload's os.release() is a polyfill, so the real build comes from main.
  windowsBuildNumber: (projectPath) => {
    try { return ipcRenderer.sendSync('get-windows-build', projectPath || null) || 0; } catch { return 0; }
  },

  // App version
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  getAboutInfo: () => ipcRenderer.invoke('get-about-info'),

  // MCP bridge (main → renderer)
  onMcpOpenDiff: (callback) => {
    ipcRenderer.on('mcp-open-diff', (_event, sessionId, diffId, data) => callback(sessionId, diffId, data));
  },
  onMcpOpenFile: (callback) => {
    ipcRenderer.on('mcp-open-file', (_event, sessionId, data) => callback(sessionId, data));
  },
  onMcpCloseAllDiffs: (callback) => {
    ipcRenderer.on('mcp-close-all-diffs', (_event, sessionId) => callback(sessionId));
  },
  onMcpDiffExpired: (callback) => {
    ipcRenderer.on('mcp-diff-expired', (_event, sessionId, diffId) => callback(sessionId, diffId));
  },
  onMcpCloseTab: (callback) => {
    ipcRenderer.on('mcp-close-tab', (_event, sessionId, diffId) => callback(sessionId, diffId));
  },

  // MCP bridge (renderer → main)
  mcpDiffResponse: (sessionId, diffId, action, editedContent) => {
    ipcRenderer.send('mcp-diff-response', sessionId, diffId, action, editedContent);
  },
  readFileForPanel: (filePath) => ipcRenderer.invoke('read-file-for-panel', filePath),
  readFileDataUrl: (filePath) => ipcRenderer.invoke('read-file-dataurl', filePath),
  // #281 — the viewer pins a file it cannot write to the read-only preview.
  isFileReadOnly: (filePath) => ipcRenderer.invoke('is-file-read-only', filePath),
  saveFileForPanel: (filePath, content, baseline) => ipcRenderer.invoke('save-file-for-panel', filePath, content, baseline ?? null),
  watchFile: (filePath) => ipcRenderer.invoke('watch-file', filePath),
  unwatchFile: (filePath) => ipcRenderer.invoke('unwatch-file', filePath),
  onFileChanged: (callback) => {
    const listener = (_event, filePath) => callback(filePath);
    ipcRenderer.on('file-changed', listener);
    // Return an unsubscribe so callers can remove the listener on teardown
    // (issue #75) — otherwise repeated instantiation leaks listeners.
    return () => ipcRenderer.removeListener('file-changed', listener);
  },
  // A plans directory gained, lost or renamed a file (#452). The open document had its own watch already;
  // this is the LIST, which used to refresh only when the tab was switched.
  onPlansChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('plans-changed', listener);
    return () => ipcRenderer.removeListener('plans-changed', listener);
  },
});
