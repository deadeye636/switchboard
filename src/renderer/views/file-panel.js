/**
 * file-panel.js — Renderer-side file/diff side panel for Switchboard.
 *
 * Manages a collapsible panel to the right of the terminal that shows
 * files and diffs received from the MCP bridge.
 *
 * For files: delegates to a ViewerPanel instance (shared component).
 * For diffs: uses its own MergeView rendering with accept/reject.
 *
 * Globals expected: window.api, window.ViewerPanel,
 *   window.createMergeViewer, window.createUnifiedMergeViewer,
 *   window.createViewerToolbar, openSessions (from app.js),
 *   sessionMap (app.js) and cleanDisplayName (utils.js) for a shared file's tab label — both optional
 */

// ── Per-Session State ───────────────────────────────────────────────

const filePanelState = new Map();

// ── DOM References ──────────────────────────────────────────────────

let filePanelEl = null;
let filePanelResizeHandle = null;
let terminalSplitEl = null;
let currentPanelSessionId = null;

// Every preview and every diff that is open, keyed by the session it belongs to and what it shows (#311, #619).
//
//   key = `<kind>:<ref>`   ref = the SESSION plus what is shown: the file path for a preview, the diff id for a diff
//
// A NATURAL key on purpose: the MCP bridge re-sends the same file on every session switch, so a counter
// would pile up duplicates nobody asked for. Re-opening the same thing lands on the tab that has it.
//
// The session is part of it (#619). Keyed on the path alone, one file was one entry for the whole app: a
// second session opening it re-targeted the first session's entry and `upsertPanelTab` overwrote
// `sessionId` with the newcomer, so `filePanelSessionFor` answered with the last opener and closing the
// preview landed in a session the user had not been in. Two sessions showing one file also shared the
// single tab that id gave them. Within ONE session the key is still natural, which is where the argument
// above was made; across sessions it now separates. It costs an editor instance per session showing the
// same file, and two of them can diverge — a stale writer is refused by the baseline compare in
// `src/app/safe-write.js` rather than overwriting.
//
// One model in every display mode, and the mode decides only one thing: outside panes mode the side panel
// shows one thing at a time, so opening a preview closes that session's previous one — which is what tabs
// and grid have always promised. In panes mode nothing closes; each entry is a tab of its own.
//
// entry = { key, kind, ref, sessionId, tab, instance }
//   `tab`      the state — label, filePath, diffId, contents, `resolved`, `editorView`
//   `instance` the DOM, from createPanelInstance. `instance.root` IS the element a pane hosts.
const panelTabs = new Map();
const tabKey = (kind, ref) => kind + ':' + String(ref);
// The ref an instanced view is addressed by, everywhere outside this line: the session, then the thing
// shown. NUL because neither a path nor a diff id can contain one, so the two halves cannot be confused
// for each other. panes-view puts this straight into its tab id and hands it back through
// `filePanelHostFor` / `filePanelTabLabel` / `filePanelSessionFor` / `filePanelCloseInstance` — it never
// takes it apart, so the shape stays this file's business.
const instancedRef = (sessionId, ref) => String(sessionId) + '\u0000' + String(ref);
// …and the thing back out of it, for the one caller that has to rebuild a ref onto another session.
const refThingOf = (ref) => String(ref).slice(String(ref).indexOf('\u0000') + 1);
const panesActive = () => !!(window.panesView && window.panesView.active());
// Set while a close is travelling through the pane tree, so panes-view calling back here does not start
// the same teardown a second time.
let closingThroughPanes = false;

const PANEL_WIDTH_KEY = 'filePanelWidth';
const DEFAULT_PANEL_WIDTH = parseInt(localStorage.getItem(PANEL_WIDTH_KEY), 10) || 450;
const MIN_PANEL_WIDTH = 280;

const DIFF_MODE_KEY = 'filePanelDiffMode';
let diffMode = localStorage.getItem(DIFF_MODE_KEY) || 'side-by-side';

// ── A panel instance ────────────────────────────────────────────────
//
// One preview or one diff, rendered into a container of its own (#311). Everything in here used to be a
// module-level singleton addressed by element id — `#file-panel-viewer`, `#file-panel-diff`,
// `#file-panel-body`, `#file-panel-actions`, `#diff-title`, `#diff-path`. An id is unique, so there could
// only ever be one, which IS the reported symptom: opening a second preview moved the first.
//
// The ids are classes now (`fp-viewer`, `fp-diff`, `fp-body`, `fp-actions`), and every part is reached
// through this closure instead of the document. The two title spans lost their ids entirely — nothing
// styled them; `.viewer-toolbar-title` / `-path` did.
//
// What it does NOT own: the panel element, the resize handle, the width, which session is on screen. Those
// belong to the side-panel LAYOUT, of which there is one in tabs and grid mode, and none in panes mode.
//
// `tab` is state and stays outside — it carries `editorView`, `resolved` and the content, and it outlives
// a re-render (a diff-mode toggle rebuilds the view from the same tab). The instance is the DOM.
function createPanelInstance(parent, hooks = {}) {
  const root = document.createElement('div');
  root.className = 'fp-content';

  const viewerContainer = document.createElement('div');
  viewerContainer.className = 'fp-viewer';
  viewerContainer.style.display = 'none';
  root.appendChild(viewerContainer);

  let openedTab = null;
  const viewerPanel = new ViewerPanel(viewerContainer, {
    language: 'auto',
    onSave: (filePath, content, baseline) => window.api.saveFileForPanel(filePath, content, baseline),
    onClose: () => hooks.onClose?.(),
    // Open the current file in the external editor, then close the panel (#69).
    onExternalOpen: (filePath) => { window.api.openInEditor(filePath); hooks.onClose?.(); },
  });

  // A read-only instruction file (#823) offers one way on: the file's page in Settings. Shown per tab.
  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'fp-toolbar-btn';
  editBtn.textContent = 'Edit';
  editBtn.title = 'Edit this file in Settings';
  editBtn.style.display = 'none';
  const viewerControls = viewerPanel.toolbar && viewerPanel.toolbar.el.querySelector('.viewer-toolbar-controls');
  if (viewerControls) viewerControls.insertBefore(editBtn, viewerControls.firstChild);
  editBtn.addEventListener('click', () => hooks.onEditInSettings?.());

  const diffContainer = document.createElement('div');
  diffContainer.className = 'fp-diff';
  diffContainer.style.display = 'none';
  root.appendChild(diffContainer);

  const toolbar = document.createElement('div');
  toolbar.className = 'viewer-toolbar';
  const info = document.createElement('div');
  info.className = 'viewer-toolbar-info';
  info.innerHTML = '<span class="viewer-toolbar-title"></span><span class="viewer-toolbar-path"></span>';
  toolbar.appendChild(info);
  const titleEl = info.querySelector('.viewer-toolbar-title');
  const pathEl = info.querySelector('.viewer-toolbar-path');

  const controls = document.createElement('div');
  controls.className = 'viewer-toolbar-controls';

  // Paging between the reviews of ONE session (#398). Several at once is a real case — the bridge
  // dispatches tool calls without awaiting the previous one — and they share this one surface now, so
  // without a counter a second one waiting would be invisible. Hidden entirely when there is one, which
  // is the common case: nothing to page through, nothing to explain.
  const pager = document.createElement('div');
  pager.className = 'fp-review-pager';
  pager.style.display = 'none';
  const prevBtn = document.createElement('button');
  prevBtn.className = 'fp-toolbar-btn fp-icon-btn';
  prevBtn.textContent = '‹';
  prevBtn.title = 'Previous review';
  prevBtn.addEventListener('click', () => hooks.onPageReview?.(-1));
  const pagerCount = document.createElement('span');
  pagerCount.className = 'fp-review-count';
  const nextBtn = document.createElement('button');
  nextBtn.className = 'fp-toolbar-btn fp-icon-btn';
  nextBtn.textContent = '›';
  nextBtn.title = 'Next review';
  nextBtn.addEventListener('click', () => hooks.onPageReview?.(1));
  pager.append(prevBtn, pagerCount, nextBtn);
  controls.appendChild(pager);

  const toggleBtn = document.createElement('button');
  toggleBtn.className = 'fp-toolbar-btn';
  toggleBtn.addEventListener('click', () => hooks.onToggleDiffMode?.());
  controls.appendChild(toggleBtn);

  const saveBtn = document.createElement('button');
  saveBtn.className = 'fp-toolbar-btn fp-save-btn fp-icon-btn';
  saveBtn.title = 'Save changes';
  saveBtn.innerHTML = '<svg stroke="currentColor" fill="currentColor" stroke-width="0" viewBox="0 0 448 512" width="14" height="14" xmlns="http://www.w3.org/2000/svg"><path d="M433.941 129.941l-83.882-83.882A48 48 0 0 0 316.118 32H48C21.49 32 0 53.49 0 80v352c0 26.51 21.49 48 48 48h352c26.51 0 48-21.49 48-48V163.882a48 48 0 0 0-14.059-33.941zM272 80v80H144V80h128zm122 352H54a6 6 0 0 1-6-6V86a6 6 0 0 1 6-6h42v104c0 13.255 10.745 24 24 24h176c13.255 0 24-10.745 24-24V83.882l78.243 78.243a6 6 0 0 1 1.757 4.243V426a6 6 0 0 1-6 6zM224 232c-48.523 0-88 39.477-88 88s39.477 88 88 88 88-39.477 88-88-39.477-88-88-88zm0 128c-22.056 0-40-17.944-40-40s17.944-40 40-40 40 17.944 40 40-17.944 40-40 40z"></path></svg>';
  saveBtn.addEventListener('click', () => hooks.onDiffSave?.());
  controls.appendChild(saveBtn);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'fp-toolbar-btn fp-close-btn fp-icon-btn';
  closeBtn.innerHTML = '<svg stroke="currentColor" fill="currentColor" stroke-width="0" viewBox="0 0 512 512" width="14" height="14" xmlns="http://www.w3.org/2000/svg"><path d="M400 145.49 366.51 112 256 222.51 145.49 112 112 145.49 222.51 256 112 366.51 145.49 400 256 289.49 366.51 400 400 366.51 289.49 256 400 145.49z"></path></svg>';
  closeBtn.title = 'Close panel';
  closeBtn.addEventListener('click', () => hooks.onClose?.());
  controls.appendChild(closeBtn);

  toolbar.appendChild(controls);
  diffContainer.appendChild(toolbar);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'fp-body';
  diffContainer.appendChild(bodyEl);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'fp-actions';
  actionsEl.style.display = 'none';
  // There from the start and filled later, which is what makes a screen reader say it.
  const actionsNote = document.createElement('span');
  actionsNote.className = 'fp-actions-note';
  actionsNote.setAttribute('role', 'status');
  actionsEl.appendChild(actionsNote);
  diffContainer.appendChild(actionsEl);

  if (parent) parent.appendChild(root);

  function applyDiffModeLabel(mode) {
    toggleBtn.textContent = mode === 'inline' ? 'Side-by-Side' : 'Inline';
    toggleBtn.title = mode === 'inline' ? 'Switch to side-by-side diff' : 'Switch to inline diff';
  }
  applyDiffModeLabel(diffMode);

  function showNothing() {
    viewerContainer.style.display = 'none';
    diffContainer.style.display = 'none';
  }

  // Accept / Reject while the review can be answered, the same two switched off once it has expired, nothing after an answer.
  function showDiffActions(sessionId, tab) {
    // Switched off under the user's focus, the buttons hand it to the toolbar instead of dropping it.
    const hadFocus = !!tab.expired && actionsEl.contains(document.activeElement);
    for (const btn of actionsEl.querySelectorAll('button')) btn.remove();
    actionsNote.textContent = tab.expired ? 'This review has expired. Your answer no longer reaches the agent.' : '';
    actionsEl.classList.toggle('expired', !!tab.expired);
    if (tab.resolved && !tab.expired) { actionsEl.style.display = 'none'; return; }
    actionsEl.style.display = 'flex';
    for (const [action, label] of [['accept', 'Accept'], ['reject', 'Reject']]) {
      const btn = document.createElement('button');
      btn.className = `file-panel-${action}-btn`;
      btn.textContent = label;
      btn.disabled = !!tab.expired;
      btn.addEventListener('click', () => hooks.onDiffAction?.(sessionId, tab, action));
      actionsEl.appendChild(btn);
    }
    if (hadFocus) closeBtn.focus();
  }

  function renderDiff(sessionId, tab) {
    bodyEl.innerHTML = '';
    titleEl.textContent = tab.label;
    pathEl.textContent = tab.filePath || '';

    // Accept/reject is rendered synchronously so the UI appears immediately; the diff viewer itself is
    // deferred until the bundle loads.
    showDiffActions(sessionId, tab);

    window.loadCodeMirrorBundle().then(() => {
      if (tab.resolved && !tab.expired) return; // accepted/rejected before the bundle loaded
      if (!tab.editorView) {
        const build = diffMode === 'inline' ? window.createUnifiedMergeViewer : window.createMergeViewer;
        tab.editorView = build(bodyEl, tab.oldContent, tab.newContent, tab.filePath);
        tab._diffMode = diffMode === 'inline' ? 'inline' : 'side-by-side';
        tab.editorView.dom.addEventListener('click', () => tab.editorView.dom.focus());
      } else {
        bodyEl.appendChild(tab.editorView.dom);
      }
    }).catch((err) => {
      console.error('[file-panel] Failed to load codemirror-bundle:', err);
    });
  }

  return {
    root,
    render(sessionId, tab) {
      if (!tab) { showNothing(); return; }
      if (tab.type === 'file') {
        diffContainer.style.display = 'none';
        viewerContainer.style.display = 'flex';
        // Only OPEN a file that is not already open (#458). Outside panes mode this runs on every
        // switch back to the session — `switchPanel` → `showPanel` → here — and `open()` is a full
        // re-open: it writes `tab.content` (the file as it was FIRST read) back into the editor. So a
        // glance at another session threw away whatever had been typed since, along with the caret.
        // Measured in the running app: an edit made without saving was gone after one switch away and
        // back. What is safe to repeat is the reveal, not the open.
        editBtn.style.display = tab.editInSettings ? '' : 'none';
        // The tab OBJECT decides too: a reopen of the same path replaces it (new mode, new content) and tore the
        // viewer down on the way, while a plain re-render keeps the same object and so keeps the edits (#458).
        if (viewerPanel.filePath !== tab.filePath || openedTab !== tab) { openedTab = tab; viewerPanel.open(tab.label, tab.filePath, tab.content, { ...(tab.readOnly ? { readOnly: true } : {}), ...(tab.virtual ? { virtual: true } : {}) }); }
      } else {
        viewerContainer.style.display = 'none';
        diffContainer.style.display = 'flex';
        renderDiff(sessionId, tab);
      }
    },
    showNothing,
    /**
     * Say where this review sits among the session's open ones (#398).
     *
     * Hidden for the ordinary case of exactly one — a pager with nothing to page through is noise. With
     * more, the count is the part that matters: it is the only thing that says a second review is
     * waiting, which a tab used to say by existing.
     */
    setPager(index, total) {
      if (!total || total < 2) { pager.style.display = 'none'; return; }
      pager.style.display = '';
      pagerCount.textContent = `${index + 1} of ${total}`;
      pagerCount.title = `${total} reviews open in this session`;
    },
    hideDiffActions() { actionsEl.style.display = 'none'; },
    showDiffActions,
    applyDiffModeLabel,
    // A tab's editor view lives in this body, so its search / goto-line bars are cached on it. Dropping
    // the tab without forgetting them leaves the next diff reusing a bar attached to a destroyed view.
    forgetEditorBars() { delete bodyEl._cmSearchBar; delete bodyEl._cmGotoLine; },
    // The tab is going away for good, so this is dispose(), not destroy(): the
    // instance is never reopened, and its format bar holds document listeners
    // that the between-files reset deliberately keeps (#281).
    destroyViewer() { viewerPanel.dispose(); },
  };
}

// ── Initialization ──────────────────────────────────────────────────

function initFilePanel() {
  const terminalArea = document.getElementById('terminal-area');
  const terminalsEl = document.getElementById('terminals');
  if (!terminalArea || !terminalsEl) return;

  // Create the split container
  terminalSplitEl = document.createElement('div');
  terminalSplitEl.id = 'terminal-split';

  terminalArea.removeChild(terminalsEl);
  terminalSplitEl.appendChild(terminalsEl);

  // Create resize handle
  filePanelResizeHandle = document.createElement('div');
  filePanelResizeHandle.id = 'file-panel-resize-handle';
  terminalSplitEl.appendChild(filePanelResizeHandle);

  // The side-panel shell. It holds no content of its own any more (#311): whichever entry is on screen
  // parks its instance root in here, and in panes mode the roots live in panes instead.
  filePanelEl = document.createElement('div');
  filePanelEl.id = 'file-panel';

  terminalSplitEl.appendChild(filePanelEl);
  terminalArea.appendChild(terminalSplitEl);

  wireIpcListeners();
  setupPanelResizeHandle();
  addMcpToggle();
}

// ── Handlers ────────────────────────────────────────────────────────

// The panel's own close button, for the entry that owns it. Outside panes mode this is also what the
// side panel's × means, because there is only ever one entry on screen there.
function handleClose(entry) {
  const target = entry || shownEntryFor(currentPanelSessionId);
  if (target) { closePanelTab(target.key); return; }
  if (currentPanelSessionId) getSessionState(currentPanelSessionId).panelVisible = false;
  hidePanel();
}

async function handleDiffSave(entry) {
  const tab = entry && entry.tab;
  if (!tab || tab.type !== 'diff' || !tab.editorView || !tab.filePath) return;

  let content;
  if (tab._diffMode === 'inline') {
    content = tab.editorView.state.doc.toString();
  } else if (tab.editorView.b) {
    content = tab.editorView.b.state.doc.toString();
  }
  if (content == null) return;

  // The baseline is what the file held when this diff arrived (#441). A review can sit on screen for a
  // long time, and writing the merged result over a file something else has changed since is the case
  // the whole baseline exists for — a diff save is not a lesser save.
  const result = await window.api.saveFileForPanel(tab.filePath, content, tab.oldContent ?? null);
  if (result.ok) {
    const btn = entry.instance.root.querySelector('.fp-save-btn');
    if (btn) flashButtonText(btn, 'Saved!');
    return;
  }
  if (result.conflict && typeof showControlMessage === 'function') {
    showControlMessage({
      title: 'Not saved',
      message: 'The file changed since this diff was made. Close it and ask for the change again, so you '
        + 'are merging against what is there now.',
      tone: 'warning',
    });
  }
}

// Side-by-side or inline is a SETTING, so it applies to every diff on screen — the label and the rebuild
// are per instance, the choice is not.
function handleDiffModeToggle() {
  diffMode = diffMode === 'inline' ? 'side-by-side' : 'inline';
  localStorage.setItem(DIFF_MODE_KEY, diffMode);
  for (const entry of panelTabs.values()) {
    entry.instance.applyDiffModeLabel(diffMode);
    if (entry.tab.type !== 'diff') continue;
    if (entry.tab.editorView) { entry.tab.editorView.destroy(); entry.tab.editorView = null; }
    entry.instance.forgetEditorBars();
    entry.instance.render(entry.sessionId, entry.tab);
  }
}

// ── IPC Wiring ──────────────────────────────────────────────────────

function wireIpcListeners() {
  window.api.onMcpOpenDiff((sessionId, diffId, data) => {
    openDiffTab(sessionId, diffId, data);
  });

  window.api.onMcpOpenFile((sessionId, data) => {
    openFileTab(sessionId, data);
  });

  window.api.onMcpCloseAllDiffs((sessionId) => {
    closeAllDiffs(sessionId);
  });

  window.api.onMcpDiffExpired((sessionId, diffId) => {
    expireDiff(sessionId, diffId);
  });

  window.api.onMcpCloseTab((sessionId, diffId) => {
    closeDiffByDiffId(sessionId, diffId);
  });
}

// ── Session State Helpers ───────────────────────────────────────────

function getSessionState(sessionId) {
  if (!filePanelState.has(sessionId)) {
    filePanelState.set(sessionId, {
      currentTab: null,   // what the side panel shows for this session — the entry it opened last
      shownKey: null,     // …and that entry's key in `panelTabs` (#311)
      panelVisible: false,
      panelWidth: DEFAULT_PANEL_WIDTH,
      mcpActive: false,
    });
  }
  return filePanelState.get(sessionId);
}

function setSessionMcpActive(sessionId, active) {
  const state = getSessionState(sessionId);
  const changed = state.mcpActive !== active;
  state.mcpActive = active;
  if (currentPanelSessionId === sessionId) updateMcpIndicator();
  // The sidebar row carries the badge since #321, so it has to hear about this too —
  // it is the only place the state shows in panes mode. Only on a real change: this
  // runs on every session open, and a rebuild per open would be a waste.
  if (changed && typeof refreshSidebar === 'function') refreshSidebar();
}

function getSessionFilePanelSummary(sessionId) {
  const tab = filePanelState.get(sessionId)?.currentTab;
  if (!tab) return null;
  return {
    type: tab.type,
    label: tab.label || basename(tab.filePath || ''),
  };
}

function rekeyFilePanelState(oldId, newId) {
  const state = filePanelState.get(oldId);
  if (state) {
    filePanelState.delete(oldId);
    filePanelState.set(newId, state);
  }
  // The entries have to follow too (#311). They carry the session id themselves, because that is what
  // answers the bridge — so a `/clear` left every open preview and diff tagged with a session that no
  // longer exists: `close_tab` from the CLI arrives under the NEW id and matched nothing, and closing an
  // entry looked up a state bucket that had already moved.
  //
  // Since #619 the id is in the KEY as well, so this is a rename rather than a field assignment: the
  // map entry moves, `shownKey` follows it, and the pane tab — whose id is derived from the ref —
  // is renamed in place. Without that last step a `/clear` under an open preview leaves the tree naming
  // a ref nothing answers to, which is `rekeySession`'s problem one view over: the pane finds no host
  // behind its own active tab.
  for (const entry of [...panelTabs.values()]) {
    if (entry.sessionId !== oldId) continue;
    const oldKey = entry.key;
    const oldRef = entry.ref;
    const newRef = instancedRef(newId, refThingOf(oldRef));
    const newKey = tabKey(entry.kind, newRef);
    for (const st of filePanelState.values()) if (st.shownKey === oldKey) st.shownKey = newKey;
    entry.sessionId = newId;
    const clash = panelTabs.get(newKey);
    if (clash) {
      // The new id already shows this — a re-key onto an id that has entries of its own in this window,
      // the case `rekeySession` guards for its tab too. (Not the bridge: `applyRekey` moves its entry and
      // announces the fork in the same tick, so a file re-sent under the new id arrives after this.)
      // Keep the entry that is there, the way `rekeyViewRef` keeps its tab: moving this one onto the key
      // would overwrite that entry and leave its instance with nobody to destroy it. The tree side is
      // `rekeyViewRef`'s, hence the close does not go through panes. A colliding unresolved diff is
      // rejected on the way out like any destroyed one — diff ids are random, so that stays theoretical.
      const moved = filePanelState.get(newId);
      if (moved && moved.shownKey === newKey) moved.currentTab = clash.tab;
      closingThroughPanes = true;
      try { closePanelTab(oldKey, { keepPanel: true }); } finally { closingThroughPanes = false; }
    } else {
      entry.ref = newRef;
      entry.key = newKey;
      panelTabs.delete(oldKey);
      panelTabs.set(newKey, entry);
    }
    window.panesView?.rekeyViewRef?.(entry.kind, oldRef, newRef);
  }
}

/**
 * Leaving panes mode collapses to one entry per session (#311).
 *
 * The side panel shows one thing at a time, so the others have nowhere to go — and a pane rebuild has
 * already taken their DOM. Left in the registry they would be unreachable AND unanswered, which is the
 * hang this whole change exists to prevent: closing them answers the diffs, exactly as displacing one in
 * the side panel does.
 */
window.filePanelCollapseToOne = () => {
  const keep = new Set();
  for (const state of filePanelState.values()) if (state.shownKey) keep.add(state.shownKey);
  for (const key of [...panelTabs.keys()]) {
    if (!keep.has(key) && !isStandingReview(panelTabs.get(key))) closePanelTab(key, { keepPanel: true });
  }
};

// ── Tab Operations ──────────────────────────────────────────────────

/** An undecided review that outlives the call that opened it (#912): only the user's own act answers it. */
function isStandingReview(entry) {
  return entry.kind === 'diff' && !!entry.tab.outlivesCall && !entry.tab.resolved;
}

/** Every entry belonging to a session, oldest first. */
function entriesOf(sessionId) {
  return [...panelTabs.values()].filter((e) => e.sessionId === sessionId);
}

/** What the side panel shows for a session: the one it opened last. */
function shownEntryFor(sessionId) {
  const state = sessionId ? filePanelState.get(sessionId) : null;
  const key = state && state.shownKey;
  return (key && panelTabs.get(key)) || null;
}

/**
 * Create the entry for a preview or a diff, or re-target the one that already shows it.
 *
 * Re-targeting rather than replacing is the whole point of the natural key: the same file arriving again
 * keeps its instance, its place in the layout and the pane the user dropped it into.
 *
 * `what` is the file path or the diff id; the ref the rest of the app addresses this entry by is that
 * plus the SESSION (#619), so re-targeting happens within a session and never across two.
 */
function upsertPanelTab(sessionId, kind, what, tab) {
  const ref = instancedRef(sessionId, what);
  const key = tabKey(kind, ref);
  const existing = panelTabs.get(key);
  if (existing) {
    destroyTabContent(existing);
    existing.tab = tab;
    return existing;
  }
  // Outside panes mode the side panel shows one thing at a time. Closing the previous entry here is what
  // keeps tabs and grid behaving exactly as before — and it answers the unresolved diff on the way out,
  // instead of leaving a CLI waiting for a call nothing can reach any more.
  // A review whose agent goes on without the answer (#912) stays: the user has not decided it, and it can be paged to.
  if (!panesActive()) for (const e of entriesOf(sessionId)) if (!isStandingReview(e)) closePanelTab(e.key, { keepPanel: true });

  const entry = { key, kind, ref, sessionId, tab, instance: null };
  entry.instance = createPanelInstance(null, {
    onClose: () => handleClose(entry),
    onDiffSave: () => handleDiffSave(entry),
    onToggleDiffMode: handleDiffModeToggle,
    onDiffAction: (_sid, _tab, action) => handleDiffAction(entry, action),
    onPageReview: (direction) => pageReview(entry, direction),
    onEditInSettings: () => editInSettings(entry),
  });
  panelTabs.set(key, entry);
  return entry;
}

/** The element a pane hosts for this tab (#311). Panes-view asks; it never builds one. */
window.filePanelHostFor = (kind, ref) => {
  const entry = panelTabs.get(tabKey(kind, ref));
  return (entry && entry.instance.root) || null;
};

/**
 * The review a session is showing right now, for the pane that renders that session (#398).
 *
 * A review does not get a tab of its own any more. It belongs to one session, it is read while the
 * terminal underneath it is used to answer it — the accept/reject buttons are the CLI's, not ours — so
 * a tab promising a separate surface delivered the same session with an attachment, and the session
 * ended up occupying two tabs, one a subset of the other.
 *
 * Several reviews of one session are a real case: the bridge dispatches tool calls without awaiting the
 * previous one, so a CLI can have two open at once. They share this one surface and are paged through,
 * which is why the shown one is a property of the SESSION rather than of a tab.
 */
window.filePanelReviewHostFor = (sessionId) => {
  const shown = shownEntryFor(sessionId);
  if (shown && shown.kind === 'diff') return shown.instance.root || null;
  // A preview opened afterwards takes `shownKey` — it has a tab of its own and does not displace the
  // review. Falling back to the newest open review keeps it on screen: a review that is invisible is
  // still blocking its CLI, which is the one state this surface must never be in.
  const reviews = reviewsOf(sessionId);
  const fallback = reviews[reviews.length - 1];
  return (fallback && fallback.instance.root) || null;
};

/** Every open review of a session, oldest first — what the pager pages through. */
function reviewsOf(sessionId) {
  return entriesOf(sessionId).filter((e) => e.kind === 'diff');
}

/**
 * The session's tab is going — answer every review it still holds (#398).
 *
 * A review has no tab of its own any more, so nothing else is left to reach it: once its session's tab
 * is gone it is invisible AND unanswered, and its CLI waits out the full ten-minute timeout. That is the
 * same shape as a window dying with a review in it (#393), one level down — the surface a review lives
 * on can disappear without the review being decided, and whoever removes the surface has to answer.
 *
 * Rejecting is the honest answer: the user closed the tab instead of deciding.
 */
window.filePanelCloseSessionReviews = (sessionId) => {
  for (const entry of reviewsOf(sessionId)) closePanelTab(entry.key, { keepPanel: true });
};

/**
 * Move to the review before or after this one, within its own session (#398).
 *
 * Paging answers NOTHING: it changes which review is on screen and nothing else. The one paged away
 * from stays open and still blocks its CLI, which is the whole reason the counter has to be visible.
 * It wraps, because with two reviews "next" and "previous" should both reach the other one.
 */
function pageReview(entry, direction) {
  const reviews = reviewsOf(entry.sessionId);
  if (reviews.length < 2) return;
  const at = reviews.findIndex((e) => e.key === entry.key);
  const next = reviews[(at + direction + reviews.length) % reviews.length];
  if (!next || next.key === entry.key) return;

  const state = getSessionState(entry.sessionId);
  state.shownKey = next.key;
  state.currentTab = next.tab;
  if (panesActive()) window.panesView?.render?.();
  else if (currentPanelSessionId === entry.sessionId) showPanel(state);
  next.instance.render(entry.sessionId, next.tab);
  updateReviewPager(entry.sessionId);
}

/** Keep every review of a session honest about where it sits in the queue. */
function updateReviewPager(sessionId) {
  const reviews = reviewsOf(sessionId);
  reviews.forEach((e, i) => e.instance.setPager?.(i, reviews.length));
}

/**
 * Which session this preview or diff was opened FROM (#388).
 *
 * A file panel is always reached from a session — a terminal's file link, its context menu, or the
 * MCP bridge — so that session is what closing it should go back to. The pane tree cannot know: its
 * close rule picks the neighbouring tab by position, which is right for a terminal tab and lands
 * somewhere unrelated for a file.
 *
 * Answers null when nothing holds that ref, and the caller then does what it always did.
 */
window.filePanelSessionFor = (kind, ref) => {
  const entry = panelTabs.get(tabKey(kind, ref));
  return (entry && entry.sessionId) || null;
};

/**
 * What a pane tab for this entry is called — the file or the diff it shows.
 *
 * Two sessions showing one file get one instance each (#619), so their tabs carried the same label and the
 * tab alone did not say whose it was (#626). The session's name is added once another session shows the
 * same file, the way #349 qualifies two same-named session tabs — only a duplicate pays the width. The pane
 * tree rebuilds every tab on an open or a close, so the first tab gains and loses the suffix with the second.
 */
window.filePanelTabLabel = (kind, ref) => {
  const entry = panelTabs.get(tabKey(kind, ref));
  const label = (entry && entry.tab.label) || null;
  if (!label || !entry.tab.filePath) return label;
  const others = [];
  for (const other of panelTabs.values()) {
    if (other !== entry && other.kind === entry.kind && other.sessionId !== entry.sessionId
      && other.tab.filePath === entry.tab.filePath) others.push(other);
  }
  if (!others.length) return label;
  let owner = sessionLabelOf(entry.sessionId);
  // Two sessions with one name (a fork, a shared summary) would still read alike: add the id's start.
  if (others.some((o) => sessionLabelOf(o.sessionId) === owner)) owner += ` (${String(entry.sessionId).slice(0, 8)})`;
  return `${label} — ${owner}`;
};

/** The name a session goes by in a tab, as panes-view spells it for a session tab. */
function sessionLabelOf(sessionId) {
  const session = (typeof sessionMap !== 'undefined' && sessionMap.get(sessionId))
    || (typeof openSessions !== 'undefined' && (openSessions.get(sessionId) || {}).session) || null;
  const name = (typeof cleanDisplayName === 'function' && session)
    ? cleanDisplayName(session.name || session.aiTitle || session.summary) : '';
  return name || String(sessionId || '').slice(0, 8);
}

/** Closing the pane tab closes the view — panes-view routes here (#311). */
window.filePanelCloseInstance = (kind, ref) => {
  closingThroughPanes = true;
  try { closePanelTab(tabKey(kind, ref)); } finally { closingThroughPanes = false; }
};

/**
 * Take everything that is open into the pane tree. Called when panes mode turns on with the side panel
 * already showing something: left alone it stays a fixed strip squeezing the tree, with no tab (#310).
 */
window.filePanelReopenInPanes = () => {
  for (const entry of panelTabs.values()) {
    // A review never takes a tab (#398), not even on the way in. Claiming one here was the same defect
    // reached from the other side: open a review in tabs mode, switch to panes, and the session had two
    // tabs again — its own and one holding a copy of itself with the diff on top.
    if (entry.kind === 'diff') continue;
    window.panesView?.openViewTab(entry.kind, { ref: entry.ref, nearSessionId: entry.sessionId });
  }
  // The reviews come back with the tree instead, placed against their sessions' tabs.
  window.panesView?.render?.();
};

/** Tear down what an entry RENDERS, leaving the entry itself in place (a re-target, a mode toggle). */
function destroyTabContent(entry) {
  const tab = entry.tab;
  if (!tab) return;
  if (tab.type === 'diff' && tab.editorView) {
    tab.editorView.destroy();
    tab.editorView = null;
    entry.instance.forgetEditorBars();
  }
  if (tab.type === 'file') entry.instance.destroyViewer();
}

/**
 * Close one entry for good.
 *
 * An unanswered diff is REJECTED on the way out, per entry: a pane holding three diff tabs rejects those
 * three and nothing else. Without it the CLI's `tools/call` hangs until the bridge's ten-minute timeout.
 */
function closePanelTab(key, { keepPanel = false, answer = true } = {}) {
  const entry = panelTabs.get(key);
  if (!entry) return;
  const tab = entry.tab;
  if (answer && tab && tab.type === 'diff' && !tab.resolved) {
    tab.resolved = true;
    window.api.mcpDiffResponse(entry.sessionId, tab.diffId, 'reject', null);
  }
  destroyTabContent(entry);
  entry.instance.root.remove();
  panelTabs.delete(key);

  // The pane tab goes with it — unless the pane tree is what asked for this close.
  //
  // `cameFrom` is passed EXPLICITLY because this route deletes the entry above before it gets here
  // (#421). The pane tree's own answer to "which session was this opened from" is a lookup in
  // `panelTabs`, and by now there is nothing left to look up — so closing a preview with the viewer's
  // own × fell back to the neighbour-by-position rule and landed on the pane's last session, while
  // closing the same preview by its TAB returned correctly. Two routes, one of which had the answer.
  if (panesActive() && !closingThroughPanes && window.panesView?.hasViewTab?.(entry.kind, entry.ref)) {
    window.panesView.closeViewTab(entry.kind, { ref: entry.ref, cameFrom: entry.sessionId });
  }

  const state = filePanelState.get(entry.sessionId);
  if (state && state.shownKey === key) {
    const next = entriesOf(entry.sessionId).pop();
    state.shownKey = next ? next.key : null;
    state.currentTab = next ? next.tab : null;
    state.panelVisible = !!next;
    // In panes mode a review has no tab to fall back to (#398), so answering the visible one has to
    // put the next one on screen here — otherwise the surface goes blank while a review is still open
    // and still blocking its CLI, which is the failure the counter exists to make impossible.
    if (panesActive()) {
      window.panesView?.render?.();
      if (next) next.instance.render(entry.sessionId, next.tab);
    } else if (!keepPanel && currentPanelSessionId === entry.sessionId) {
      if (next) { showPanel(state); renderPanel(entry.sessionId); }
      else hidePanel();
    }
  } else if (panesActive() && entry.kind === 'diff') {
    // A review that was NOT the shown entry still had its host in a pane — `filePanelReviewHostFor`
    // falls back to the newest open review when a preview took `shownKey`, precisely so a review is
    // never invisible. Removing that host above is therefore a change to the pane, and without this
    // the pane keeps a rect with the review gone and nothing put back: since #403 the launch
    // placeholder is skipped while a review is open, so "nothing" is what would be drawn.
    window.panesView?.render?.();
  }
  updateReviewPager(entry.sessionId);
}

function openDiffTab(sessionId, diffId, data) {
  const state = getSessionState(sessionId);
  const entry = upsertPanelTab(sessionId, 'diff', diffId, {
    type: 'diff',
    label: data.tabName || basename(data.oldFilePath),
    filePath: data.oldFilePath,
    diffId,
    oldContent: data.oldContent,
    newContent: data.newContent,
    outlivesCall: !!data.outlivesCall,
    resolved: false,
    editorView: null,
  });
  revealEntry(state, sessionId, entry);
}

function openFileTab(sessionId, data) {
  const state = getSessionState(sessionId);
  const entry = upsertPanelTab(sessionId, 'preview', data.filePath, {
    type: 'file',
    label: basename(data.filePath),
    filePath: data.filePath,
    content: data.content,
    readOnly: !!data.readOnly,
    editInSettings: data.editInSettings || null,
    virtual: !!data.virtual,
  });
  revealEntry(state, sessionId, entry);
}

/** Make this entry the one on screen: a pane tab in panes mode, the side panel's content otherwise. */
function revealEntry(state, sessionId, entry) {
  state.shownKey = entry.key;
  state.currentTab = entry.tab;
  state.panelVisible = true;
  if (panesActive()) {
    // The shell still has to enter its panes state: `.open` is how a later mode switch learns something
    // is showing, and the width and the resize handle belong to a side panel that does not exist here.
    showPanel(state);
    // A REVIEW rides along with its session's tab (#398) — it is read and answered together with the
    // terminal underneath it, so it is not a surface of its own. Everything else still gets a tab: a
    // preview is for looking at, and several files side by side is the point of one.
    if (entry.kind === 'diff') {
      window.panesView.render?.();
    } else {
      window.panesView.openViewTab(entry.kind, { ref: entry.ref, nearSessionId: sessionId });
    }
    entry.instance.render(sessionId, entry.tab);
    updateReviewPager(sessionId);
    window.panesView.refreshChrome?.();
    return;
  }
  if (currentPanelSessionId === sessionId) {
    showPanel(state);
    renderPanel(sessionId);
  }
  updateReviewPager(sessionId);
}

// The Edit button of a read-only instruction file (#823, spec 44): which listed file this path is, asked of main, and
// then that file's page in Settings. No answer, no navigation: a path the inventory does not list has nowhere to go.
async function editInSettings(entry) {
  const hint = entry.tab && entry.tab.editInSettings;
  if (!hint || !entry.tab.filePath) return;
  const found = await window.api.locateInstruction(entry.tab.filePath, hint.projectPath || null);
  if (!found) {
    window.showControlToast?.({ message: 'This file is not listed in Settings.', timeoutMs: 3000 });
    return;
  }
  window.api.openSettingsWindow(found.scope === 'project' ? 'project' : 'global', found.projectPath || null, { cat: 'instructions', item: found.id });
}

async function openFileInPanel(sessionId, filePath, options = {}) {
  // Images and PDFs are binary — read them as a data URL instead of UTF-8 text (#49, #465). Reading a
  // PDF as text is what put its bytes in the editor, with a Save button over them.
  const binaryKind = typeof previewKindForExt === 'function' ? previewKindForExt(extOf(filePath)) : 'text';
  if (binaryKind === 'image' || binaryKind === 'pdf') {
    const res = await window.api.readFileDataUrl(filePath);
    if (!res || !res.ok) {
      window.showControlToast?.({
        message: (res && res.error) || `Cannot preview this ${binaryKind}`, timeoutMs: 3000,
      });
      return;
    }
    openFileTab(sessionId, { filePath, content: res.dataUrl, readOnly: !!options.readOnly, editInSettings: options.editInSettings });
    return;
  }
  const result = await window.api.readFileForPanel(filePath);
  if (!result || !result.ok) {
    // Said, as the binary branch above says it — a refused network path (#780) used to open nothing silently.
    window.showControlToast?.({ message: (result && result.error) || 'Cannot open this file', timeoutMs: 3000 });
    return;
  }
  openFileTab(sessionId, { filePath, content: result.content, readOnly: !!options.readOnly, editInSettings: options.editInSettings });
}

// A text with no file behind it, shown read-only in the preview (#874: an issue). `name` is the tab's label and decides
// the preview kind by its extension (`.md` is drawn as Markdown); nothing is watched, saved or opened outside.
function openTextInPanel(sessionId, { name, content }) {
  if (!name) return;
  openFileTab(sessionId, { filePath: name, content: String(content || ''), readOnly: true, virtual: true });
}

function closeAllDiffs(sessionId) {
  // The CLI asked for this, so its calls are already settled — closing must not answer them.
  for (const entry of entriesOf(sessionId)) {
    if (entry.tab.type === 'diff') closePanelTab(entry.key, { answer: false });
  }
}

/**
 * The review ran out of time (#912): the bridge has answered for it, so a click here would reach nobody. It stays on screen,
 * because the user may be reading it, with its buttons off and the reason beside them.
 */
function expireDiff(sessionId, diffId) {
  // The diff id alone finds it too: a window whose session moved away and was re-keyed there holds it under the old id.
  const entry = panelTabs.get(tabKey('diff', instancedRef(sessionId, diffId)))
    || [...panelTabs.values()].find((e) => e.kind === 'diff' && e.tab.diffId === diffId);
  if (!entry || entry.tab.resolved) return;
  entry.tab.resolved = true;
  entry.tab.expired = true;
  entry.instance.showDiffActions(entry.sessionId, entry.tab);
}

function closeDiffByDiffId(sessionId, diffId) {
  const entry = panelTabs.get(tabKey('diff', instancedRef(sessionId, diffId)));
  if (!entry || entry.sessionId !== sessionId) return;
  closePanelTab(entry.key, { answer: false });
}

// ── Panel Show/Hide ─────────────────────────────────────────────────

// --- Where the side panel was scrolled to, across a session switch (#458) -----------------------
//
// The panes-mode half of this lives in `views/panes-view.js`; this is the same problem one layout
// over. `hidePanel` takes the entry's root out of the DOM with `replaceChildren`, and an element out
// of the DOM has no scroll offset to keep — so the panel came back at the top. Two small functions
// rather than one shared module: each side reaches its own elements, and the shared part would be
// three lines of `el.scrollTop`.
const panelScroll = new WeakMap();   // instance root → the offsets it had when it was last on screen

/** Read the offsets, just before the root leaves the DOM. */
function capturePanelScroll(root) {
  if (!root) return;
  const scrollers = [];
  for (const el of root.querySelectorAll('*')) {
    if (el.scrollTop || el.scrollLeft) scrollers.push({ el, top: el.scrollTop, left: el.scrollLeft });
  }
  if (scrollers.length) panelScroll.set(root, scrollers);
  else panelScroll.delete(root);
}

/** Put them back, once the root is in the DOM again. */
function restorePanelScroll(root) {
  const scrollers = root && panelScroll.get(root);
  if (!scrollers) return;
  for (const { el, top, left } of scrollers) {
    if (!el.isConnected) continue;
    el.scrollTop = top;
    el.scrollLeft = left;
  }
  // CodeMirror renders a window of the document around where it believes it is scrolled to, and
  // moving its scroller from outside does not change that belief — without this the panel comes back
  // showing empty space above the lines it had already drawn.
  for (const dom of root.querySelectorAll('.cm-editor')) {
    const view = (window.CMEditorView && window.CMEditorView.findFromDOM)
      ? window.CMEditorView.findFromDOM(dom)
      : null;
    try { if (view) view.requestMeasure(); } catch { /* disposed with its tab */ }
  }
}

function showPanel(state) {
  if (!filePanelEl) return;
  filePanelEl.classList.add('open');
  // Panes mode (#310, #311): the panel is not a fixed strip beside the terminal area, and since #311 it
  // is not one element either — each entry's instance root is a tab in the pane that produced it. Width
  // and the split handle belong to the side-panel layout, which does not exist here.
  if (panesActive()) {
    filePanelEl.style.width = '';
    filePanelResizeHandle.style.display = 'none';
    return;
  }
  // Outside panes mode the shell holds whichever entry is on screen. `replaceChildren` rather than append:
  // the previous entry's root must not be left behind stacked underneath it.
  const entry = shownEntryFor(currentPanelSessionId);
  if (entry) filePanelEl.replaceChildren(entry.instance.root);
  filePanelEl.style.width = (state.panelWidth || DEFAULT_PANEL_WIDTH) + 'px';
  filePanelResizeHandle.style.display = 'block';
  refitActiveTerminal();
  // After the width and the re-fit, so the position is applied against the box it will be read in.
  if (entry) restorePanelScroll(entry.instance.root);
}

function hidePanel() {
  if (!filePanelEl) return;
  filePanelEl.classList.remove('open');
  if (panesActive()) {
    // Drop the side-panel width too: left behind, it becomes an empty strip of the old width the moment
    // the mode changes back.
    filePanelEl.style.width = '';
    return;
  }
  // Before `replaceChildren` takes it out of the DOM. Read from the element that is ACTUALLY in the
  // panel, not from `shownEntryFor(currentPanelSessionId)`: `switchPanel` sets that id to the session
  // being switched TO before it calls here, so asking it would capture the wrong entry — and capture
  // it detached, reporting zeros over the position being kept.
  capturePanelScroll(filePanelEl.firstElementChild);
  filePanelEl.replaceChildren();
  filePanelEl.style.width = '0';
  filePanelResizeHandle.style.display = 'none';
  refitActiveTerminal();
}

// Closing the panel's pane tab (#310) has to close the PANEL, not just take the
// tab out of the layout: its state decides whether the panel comes back, so a
// tab-only close is undone by the next session switch.
window.closeFilePanel = () => handleClose();

// Re-apply the side-panel geometry after panes mode handed the element back —
// showPanel skipped width and the resize handle while it was a pane tab.
window.filePanelRelayout = () => { if (currentPanelSessionId) switchPanel(currentPanelSessionId); };

function switchPanel(sessionId) {
  currentPanelSessionId = sessionId;
  updateMcpIndicator();

  if (!sessionId) {
    hidePanel();
    return;
  }

  const state = getSessionState(sessionId);

  if (state.panelVisible && shownEntryFor(sessionId)) {
    showPanel(state);
    renderPanel(sessionId);
  } else {
    hidePanel();
  }
}

function updateMcpIndicator() {
  if (!mcpIndicatorEl) return;
  if (!currentPanelSessionId) {
    mcpIndicatorEl.style.display = 'none';
    return;
  }
  const state = filePanelState.get(currentPanelSessionId);
  mcpIndicatorEl.style.display = (state && state.mcpActive) ? '' : 'none';
  // Panes mode carries the chip per pane instead of once in the header (#309), so
  // it needs the flag, not this element. Rebuilding the strips picks it up.
  if (window.panesView && window.panesView.active()) window.panesView.refreshChrome();
}

// Is IDE emulation active for this session? The chip's state, exposed as data so
// panes mode can render one chip per pane (#309) instead of reading the DOM.
window.isMcpActiveForSession = (sessionId) => {
  const state = filePanelState.get(sessionId);
  return !!(state && state.mcpActive);
};

// ── Panel Rendering ─────────────────────────────────────────────────

function renderPanel(sessionId) {
  if (!filePanelEl || currentPanelSessionId !== sessionId) return;
  const entry = shownEntryFor(sessionId);
  if (entry) entry.instance.render(sessionId, entry.tab);
}

// ── Diff Actions ────────────────────────────────────────────────────

function handleDiffAction(entry, action) {
  const tab = entry && entry.tab;
  if (!tab || tab.resolved) return;
  tab.resolved = true;

  if (action === 'accept') {
    let editedContent = null;
    if (tab.editorView) {
      if (tab._diffMode === 'inline') {
        editedContent = tab.editorView.state.doc.toString();
      } else if (tab.editorView.b) {
        editedContent = tab.editorView.b.state.doc.toString();
      }
    }

    if (editedContent && editedContent !== tab.newContent) {
      window.api.mcpDiffResponse(entry.sessionId, tab.diffId, 'accept-edited', editedContent);
    } else {
      window.api.mcpDiffResponse(entry.sessionId, tab.diffId, 'accept', null);
    }
  } else {
    window.api.mcpDiffResponse(entry.sessionId, tab.diffId, 'reject', null);
  }

  entry.instance.hideDiffActions();

  // An answered review is a settled question, so it gives the surface back (#398). It used to stay put
  // until the CLI took it down, which was tolerable while it was a tab of its own — one click to
  // dismiss. Riding with its session it holds half of the terminal instead, and the CLI does not always
  // send a `close_tab`. Answering with `answer: false` is the point: the decision has just been sent,
  // and closing must not send a second one. A later `close_tab` for it finds nothing and does nothing.
  closePanelTab(entry.key, { answer: false });
}

// ── IDE Emulation Indicator ─────────────────────────────────────────

let mcpIndicatorEl = null;

function addMcpToggle() {
  const controls = document.getElementById('terminal-header-controls');
  if (!controls) return;

  mcpIndicatorEl = document.createElement('span');
  mcpIndicatorEl.className = 'mcp-toggle enabled';
  mcpIndicatorEl.title = 'IDE Emulation is active. Go to Global Settings to disable.';
  mcpIndicatorEl.textContent = 'IDE Emulation';
  mcpIndicatorEl.style.display = 'none';

  const stopBtn = document.getElementById('terminal-stop-btn');
  if (stopBtn) {
    controls.insertBefore(mcpIndicatorEl, stopBtn);
  } else {
    controls.appendChild(mcpIndicatorEl);
  }
}

// ── Resize Handle ───────────────────────────────────────────────────

function setupPanelResizeHandle() {
  if (!filePanelResizeHandle) return;

  let startX = 0;
  let startWidth = 0;

  function onMouseDown(e) {
    e.preventDefault();
    startX = e.clientX;
    startWidth = filePanelEl.offsetWidth;
    filePanelResizeHandle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }

  function onMouseMove(e) {
    const delta = startX - e.clientX;
    const newWidth = Math.max(MIN_PANEL_WIDTH, startWidth + delta);
    filePanelEl.style.width = newWidth + 'px';
  }

  function onMouseUp() {
    filePanelResizeHandle.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);

    const w = filePanelEl.offsetWidth;
    localStorage.setItem(PANEL_WIDTH_KEY, w);
    if (currentPanelSessionId) {
      const state = getSessionState(currentPanelSessionId);
      state.panelWidth = w;
    }

    refitActiveTerminal();
  }

  filePanelResizeHandle.addEventListener('mousedown', onMouseDown);
}

// ── Terminal Refit ──────────────────────────────────────────────────

function refitActiveTerminal() {
  requestAnimationFrame(() => {
    if (typeof openSessions !== 'undefined' && currentPanelSessionId) {
      const entry = openSessions.get(currentPanelSessionId);
      if (entry && entry.fitAddon) {
        // A width drag changes the column count, which re-wraps the buffer under whatever was
        // selected — so the selection goes with it (#459). This path does its own fit rather than
        // going through safeFit, so it has to make the call itself.
        const colsBefore = entry.terminal?.cols;
        try { entry.fitAddon.fit(); } catch {}
        clearSelectionAfterReflow(entry.terminal, colsBefore);
      }
    }
  });
}

// ── Utility ─────────────────────────────────────────────────────────

// The panel's own fallback around the shared answer (lib/utils.js) — the second copy of that split
// lived here until #564 needed a third.
function basename(filePath) {
  return pathBasename(filePath) || 'untitled';
}
