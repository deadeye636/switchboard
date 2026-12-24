// --- Sidebar events: one delegated listener for every click on a row, a header or a chip (#218) ---
//
// The sidebar re-renders through `morphdom(sidebarContent, …)` (finalizeSidebar), which patches the tree
// IN PLACE — old nodes' handlers go with them. The previous version answered that by re-binding every
// handler on every render: one `.onclick =` per row, per button, per header, ~30 kinds across N sessions,
// each pass. This version binds ONCE. `sidebarContent` is the morphdom ROOT — it is never replaced, only
// its children are diffed — so a listener on it survives every patch. `rebindSidebarEvents` no longer
// wires handlers; it records the current project list and runs the few per-render DOM decorations that are
// state, not events (the missing-project "can't open" marker, the title→aria sync, the active-slug
// auto-expand). The button SEMANTICS (role/tabindex/aria-label) moved into the builders (sidebar.js,
// sidebar-session-row.js) via `ariaButton`, where morphdom keeps them; the ACTIVATION is delegated here.
//
// HOW A CLICK IS ROUTED — `dispatchSidebarActivation` walks `e.target.closest(...)` most-specific first and
// returns on the first match, so an action button is handled before the row-open it sits inside; the old
// per-handler `stopPropagation()` (which kept a button click off the row's own handler) is preserved on the
// branches that had it, now as one call at the container so nothing above sidebarContent sees it either.
// Context is resolved from the DOM, not a closure: the session from `.session-item[data-session-id]` via
// sessionMap, the project (or worktree) from the nearest `.worktree-group`/`.project-group`'s
// `data-project-path` looked up in the render's project list (`sidebarProjects`). The worktree group is the
// INNER container, so it wins for a worktree button — which is why `.project-new-btn` inside a worktree
// header resolves to the worktree without a separate branch.
//
// KEYBOARD — a real <button> already synthesizes a click on Enter/Space, so the delegated click covers it;
// the keyboard listener only activates the button-like DIVs/SPANs (`role="button"`, not a <button>), and
// runs them through the same dispatch via `handleKeyboardActivation` (Enter on keydown, Space on keyup).
//
// A classic <script>, like the file it came from: nothing runs at parse time. It reaches back into
// sidebar.js (getAllRenderableSessions, getSessionRuntimeState, folderId, refreshSidebar's callers), into
// sidebar-lineage.js (lineageThreadChain, for the archive scope), into app.js's session maps and caches,
// into lib/project-sort.js (sortProjects, moveInProjectOrder) and app.js's sort state (projectOrder,
// projectSortMode, favoritesOwnList) for the manual project drag, out to the dialogs — all at click time.
//
// It WRITES fields on objects other files own (`session.archived`, `session.starred`, `session.name` on
// app.js's sessionMap rows; `p.favorited` on cachedProjects). Those are field writes on shared objects,
// not rebindings of another file's `let`, so they cross a file boundary without caring about it. The one
// that DOES rebind — `sortedOrder = newSortedOrder` — stayed in sidebar.js with finalizeSidebar.

// The render's project list, kept for click-time context resolution. Set by rebindSidebarEvents on every
// render; read by the delegated handlers, which run later, on a click.
let sidebarProjects = [];
// The delegated listeners are attached to sidebarContent exactly once (it outlives every morphdom patch).
let sidebarEventsDelegated = false;

function rebindSidebarEvents(projects) {
  sidebarProjects = projects;
  ensureSidebarDelegation();

  // Sessions under a missing project can't be started — the path no longer exists. This is DOM state
  // (a class + a title), not an event, so it is applied per render; the open dispatch reads it too.
  // A worktree whose checkout is gone the same way (#679): its sessions cannot start where they ran either.
  // The row still opens its transcript read-only (#902), so it keeps the role and the keyboard reach the builder gave it.
  sidebarContent.querySelectorAll('.project-group.missing .session-item, .worktree-group.missing .session-item').forEach(item => {
    item.classList.add('disabled');
    item.title = item.closest('.worktree-group.missing')
      ? 'The worktree checkout no longer exists — click to read the transcript; its Delete button cleans it up'
      : 'Project path no longer exists — click to read the transcript; use "Change path" to fix';
    // What the row does now, for a screen reader: the builder's "Open …" would promise a resume.
    const name = item.querySelector(':scope > .session-row .session-summary');
    item.setAttribute('aria-label', `Read the transcript of ${(name && name.textContent.trim()) || 'this session'}`);
  });

  syncTitleToAriaLabel(sidebarContent);
  syncTitleToTooltip(sidebarContent);
  observeRowVisibility();

  // Auto-expand a slug group that holds the active session, so the selection is never hidden in a
  // collapsed group after a re-render.
  if (activeSessionId) {
    // The CANONICAL row (#289): a lineage copy sits under someone else's head, in a group the session does
    // not live in — expanding that one leaves the selection just as hidden as before.
    const activeItem = canonicalSessionRow(activeSessionId, sidebarContent);
    const collapsedGroup = activeItem?.closest('.slug-group.collapsed');
    if (collapsedGroup) {
      collapsedGroup.classList.remove('collapsed');
      saveExpandedSlugs();
    }
  }
}

// Which rows are on screen (#519). A busy row's spinner and shimmer each cost a style recalculation per
// frame, and a row scrolled out of the sidebar pays exactly the same as one the user is looking at —
// measured at six sevenths of the renderer's whole style-recalculation time. The CSS pauses them; this
// says which rows. `rootMargin` keeps a screenful of slack either side, so scrolling reveals a row that
// is already running rather than one that starts as it appears.
let rowVisibilityObserver = null;

function observeRowVisibility() {
  if (!sidebarContent || typeof IntersectionObserver !== 'function') return;
  if (!rowVisibilityObserver) {
    rowVisibilityObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) entry.target.classList.toggle('offscreen', !entry.isIntersecting);
    }, { root: sidebarContent, rootMargin: '300px 0px' });
  }
  // morphdom keeps the nodes it can and builds the rest, and a row behind a fold is not built at all
  // (#516) — so the set to watch is whatever is in the tree right now, every render.
  rowVisibilityObserver.disconnect();
  for (const row of sidebarContent.querySelectorAll('.session-item')) rowVisibilityObserver.observe(row);
}

// Attach the delegated listeners once. sidebarContent is the morphdom root, so these outlive every patch.
function ensureSidebarDelegation() {
  if (sidebarEventsDelegated || !sidebarContent) return;
  sidebarEventsDelegated = true;
  // A minimised or fully covered window animates on, unseen, at full cost (#519). `visibilitychange` is
  // the right signal and focus is not: a window can sit unfocused beside the one being typed in, in
  // plain view, and a paused spinner there would read as a session that stopped working.
  const syncWindowVisibility = () => document.body.classList.toggle('window-hidden', document.hidden);
  document.addEventListener('visibilitychange', syncWindowVisibility);
  syncWindowVisibility();
  sidebarContent.addEventListener('click', dispatchSidebarActivation);
  sidebarContent.addEventListener('dblclick', handleSidebarDblclick);
  sidebarContent.addEventListener('keydown', handleSidebarKeyboard);
  sidebarContent.addEventListener('keyup', handleSidebarKeyboard);
  sidebarContent.addEventListener('pointerdown', handleSidebarPointerdown);
  sidebarContent.addEventListener('dragstart', handleSessionDragStart);
  sidebarContent.addEventListener('dragend', handleSessionDragEnd);
  // `drag` fires on the source for the whole gesture, including over ANOTHER window, where no
  // `dragover` of ours ever runs. It is what lets the far window say where this would land (#375).
  sidebarContent.addEventListener('drag', (e) => {
    if (window.__sessionDragId) window.panesView?.probeRemote?.(e);
  });
}

/**
 * A session dragged out of the sidebar, to be dropped on a pane (#373).
 *
 * Delegated like every other row gesture: morphdom rebuilds the rows, so a listener bound to one is
 * bound to a node that will not be there. Only the payload is set here — where it may land, and what
 * landing means, belongs to the pane tree that receives it.
 *
 * The MIME is custom and there is deliberately NO `text/plain` beside it: any drop that reaches a
 * terminal inserts a text payload, so a plain-text copy would type the session id at the CLI prompt
 * the first time a drag missed a pane.
 */
// Whether a session row sits under a missing project or a missing worktree (#679, #902): its folder is gone, so it
// can be read and never started. Takes the row element, or a session, whose own row or its parent's (a subagent's
// rows are often not built) answers.
function sessionUnderMissingFolder(target) {
  const MISSING = '.project-group.missing, .worktree-group.missing';
  if (!target) return false;
  if (typeof target.closest === 'function') return !!target.closest(MISSING);
  if (typeof canonicalSessionRow !== 'function' || typeof sidebarContent === 'undefined' || !sidebarContent) return false;
  const row = canonicalSessionRow(target.sessionId, sidebarContent)
    || (target.parentSessionId ? canonicalSessionRow(target.parentSessionId, sidebarContent) : null);
  return !!(row && row.closest(MISSING));
}

function handleSessionDragStart(e) {
  const item = e.target && e.target.closest ? e.target.closest('.session-item[data-session-id]') : null;
  if (!item) return;
  // A row whose folder is gone is not dropped on a pane (#902): the pane's Launch would resume it where nothing is.
  if (sessionUnderMissingFolder(item)) { e.preventDefault(); return; }
  // Renaming in place puts a text input in this row, and a draggable ancestor makes selecting inside
  // it a drag. The rename wins — it is the gesture already in progress.
  if (item.querySelector('.session-rename-input')) { e.preventDefault(); return; }
  // Panes mode is the only place a session can be dropped ON something. Elsewhere the drag would
  // follow the pointer with nothing able to accept it, which reads as a broken gesture rather than as
  // one that does not exist here.
  if (!window.panesView || !window.panesView.active()) { e.preventDefault(); return; }
  const sessionId = item.dataset.sessionId;
  if (!sessionId) { e.preventDefault(); return; }
  window.__sessionDragId = sessionId;
  item.classList.add('dragging');
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData(SESSION_DRAG_MIME, sessionId); } catch { /* type refused */ }
  }
}

function handleSessionDragEnd(e) {
  const sessionId = window.__sessionDragId;
  window.__sessionDragId = null;
  const item = e.target && e.target.closest ? e.target.closest('.session-item') : null;
  if (item) item.classList.remove('dragging');
  // A drop that landed nowhere leaves the pane feedback standing, because the pane never saw a drop.
  if (window.panesView && typeof window.panesView.clearDropFeedback === 'function') {
    window.panesView.clearDropFeedback();
  }
  window.panesView?.dropRemoteHints?.();
  // Landed on ANOTHER window (#375). Only the source knows that: the far window saw no drag, and no
  // drop handler of ours ran anywhere. `dropEffect === 'none'` plus a pointer outside our box is the
  // same reading the tab tear-off uses, and the placement is the answer that window already gave.
  if (sessionId) finishRemoteSessionDrag(sessionId, e);
}

async function finishRemoteSessionDrag(sessionId, e) {
  if (!e || !e.dataTransfer || e.dataTransfer.dropEffect !== 'none') return;
  if (typeof window.api?.windowAtScreenPoint !== 'function') return;
  const point = { x: e.screenX, y: e.screenY };
  const box = {
    x: Number(window.screenX) || 0,
    y: Number(window.screenY) || 0,
    width: Number(window.outerWidth) || 0,
    height: Number(window.outerHeight) || 0,
  };
  if (!box.width || !box.height) return;
  const outside = point.x < box.x || point.x > box.x + box.width
    || point.y < box.y || point.y > box.y + box.height;
  if (!outside) return;
  let windowId = null;
  try { windowId = await window.api.windowAtScreenPoint(point, box); } catch { return; }
  // No window of ours under the pointer: the desktop, or another application. A session dragged out
  // of the sidebar has nothing to tear off — it is not open anywhere — so this simply does nothing.
  if (!windowId) return;
  const placement = window.panesView?.remoteAimFor?.(windowId) || null;
  if (typeof window.moveSessionToWindow === 'function') {
    window.moveSessionToWindow(sessionId, windowId, placement);
  }
}

// Resolve the project (or worktree) object an element sits in. The worktree group is nested inside its
// parent project-group, so it is the more specific match and wins — that is what lets a worktree's
// `.project-new-btn` resolve to the worktree without a dedicated branch.
function sidebarProjectForEl(el) {
  const wtGroup = el.closest('.worktree-group');
  const path = wtGroup ? wtGroup.dataset.projectPath : el.closest('.project-group')?.dataset.projectPath;
  if (!path) return null;
  return sidebarProjects.find(p => p.projectPath === path) || null;
}

function sidebarShortName(projectPath) {
  return projectPath.split('/').filter(Boolean).slice(-2).join('/');
}

// The single click router. Most-specific selector first; returns on the first match.
function dispatchSidebarActivation(e) {
  const t = e.target;

  // --- VCS chip (#277): glyph button (in a header) or branch/counts pill (a header SIBLING) ---
  // Handled first and by data attribute, not header ancestry — the pill has no header ancestor, so a
  // header-scoped delegate could never catch it. Both elements carry the cwd.
  const vcsEl = t.closest('.vcs-open');
  if (vcsEl) {
    e.stopPropagation();
    const cwd = vcsEl.dataset.vcsCwd;
    if (cwd && window.api && window.api.openChangesWindow) window.api.openChangesWindow(cwd, vcsEl.dataset.vcsLabel || '');
    return;
  }

  // --- Attention inbox ---
  if (t.closest('.attention-inbox-next-btn')) {
    e.stopPropagation();
    const next = getNextAttentionInboxItem(getAllRenderableSessions(sidebarProjects), getSessionRuntimeState(), activeSessionId);
    focusAttentionItem(next);
    return;
  }
  // The discard × on a row (#402). Checked before the rows themselves: it is their SIBLING, so it would
  // otherwise fall through to the generic handlers below and open what the user asked to be rid of.
  if (t.closest('[data-recap-dismiss]')) {
    e.stopPropagation();
    if (typeof dismissAwayRecap === 'function') dismissAwayRecap();
    return;
  }
  const inboxDismiss = t.closest('[data-inbox-dismiss]');
  if (inboxDismiss) {
    e.stopPropagation();
    const row = inboxDismiss.parentElement?.querySelector('.attention-inbox-item');
    if (row && typeof dismissAttentionItem === 'function') dismissAttentionItem(row.dataset.sessionId);
    return;
  }
  // The recap entry carries no session — it opens the overview of the whole absence.
  if (t.closest('.attention-recap-item')) {
    e.stopPropagation();
    if (typeof openAwayOverview === 'function') openAwayOverview();
    return;
  }
  const inboxItem = t.closest('.attention-inbox-item');
  if (inboxItem) {
    const session = sessionMap.get(inboxItem.dataset.sessionId);
    if (session) focusAttentionItem({ session });
    return;
  }

  // --- Session rows and their action buttons (before the row-open) ---
  const sessionEl = t.closest('.session-item');
  if (sessionEl) {
    const session = sessionMap.get(sessionEl.dataset.sessionId);
    if (!session) return;

    // Lineage thread (#193): the "N earlier" toggle folds/unfolds the ancestors. It sits inside the item,
    // so it is checked before the row-open.
    const lineageToggle = t.closest('.session-lineage-toggle');
    if (lineageToggle) {
      e.stopPropagation();
      const list = lineageToggle.nextElementSibling;
      if (list && list.classList.contains('session-lineage-ancestors')) {
        const showing = list.style.display !== 'none';
        list.style.display = showing ? 'none' : '';
        // The ▶/▼ rotation comes from the shared `.expanded` class, like the subagent caret.
        lineageToggle.classList.toggle('expanded', !showing);
        lineageToggle.setAttribute('aria-expanded', showing ? 'false' : 'true');
        // Remembered by the chain's ROOT (#229) — the head id changes on a `/clear`, which is the one
        // event after which the thread must still be open. The builder re-applies it.
        setLineageExpanded(lineageToggle.dataset.lineageRoot, !showing);
      }
      return;
    }

    // The excerpt of a search hit opens the transcript at its turn (#960), also where the folder is gone: it only reads.
    if (t.closest('button.session-search-hit')) { e.stopPropagation(); openSearchHit(session); return; }

    // A row under a missing project starts nothing — the path is gone. A worktree whose checkout is gone the same
    // way (#679): it sits inside a PRESENT project's group, so the project's class alone let its rows through to
    // `openSession` in a directory that does not exist. What the session SAID can still be read (#902, owner's
    // decision for every such row): the transcript, the timeline and the id; a click on the row opens the
    // transcript. Resume, fork and every other action stay refused. The lineage toggle above only folds, so it is
    // answered first: the older sessions of a chain are rows to read as well.
    if (sessionUnderMissingFolder(sessionEl)) {
      e.stopPropagation();
      if (t.closest('.session-timeline-btn')) { showTimelineViewer(session); return; }
      if (t.closest('.session-copy-id-btn')) { copySessionId(session); return; }
      // The thread's own gutter belongs to the head row and opens nothing, as on any other row.
      const gutter = t.closest('.session-lineage-thread');
      const refused = t.closest('.session-actions, .session-pin, .session-health-chip, .session-tasks-link-chip')
        || (gutter && sessionEl.contains(gutter) && !t.closest('.session-lineage-thread .session-item'));
      if (refused && !t.closest('.session-jsonl-btn')) return;
      if (session.parentSessionId && typeof showSubagentTranscript === 'function') showSubagentTranscript(session);
      else showJsonlViewer(session);
      return;
    }
    // Ancestor rows are now full `.session-item`s inside the thread — their actions and open route through
    // the normal delegated handling below, no special case (#193).

    if (t.closest('.session-pin')) { e.stopPropagation(); toggleSessionPin(session); return; }
    if (t.closest('.session-reattach-btn')) { e.stopPropagation(); window.reattachSession?.(session.sessionId); return; }
    if (t.closest('.session-stop-btn')) { e.stopPropagation(); confirmAndStopSession(session.sessionId); return; }
    if (t.closest('.session-launch-config-btn')) { e.stopPropagation(); showResumeSessionDialog(session); return; }
    // Open a session in the other view of its pair (#670): a dormant one opens there, a running one is stopped
    // and opened there. `switchSessionView` (dialogs.js) decides from the state it finds and asks first.
    if (t.closest('.session-view-switch-btn')) { e.stopPropagation(); switchSessionView(session); return; }
    if (t.closest('.session-handoff-btn') || t.closest('.session-health-chip')) { e.stopPropagation(); showHandoffPrompt(session); return; }
    // A backend that cannot fork now gets the button anyway, dimmed and saying so, instead of nothing at
    // all (#446). It is marked `aria-disabled` rather than `disabled` — a disabled control gets no hover
    // styling in Chromium and would never show the tooltip that carries the explanation — so it still
    // dispatches clicks, and THIS line is what refuses them. Without it a withheld Fork would launch a
    // fresh empty session unrelated to the one under the pointer.
    if (t.closest('.session-fork-btn:not([aria-disabled="true"])')) { e.stopPropagation(); forkSessionFromRow(session); return; }
    if (t.closest('.session-jsonl-btn')) { e.stopPropagation(); showJsonlViewer(session); return; }
    if (t.closest('.session-copy-id-btn')) { e.stopPropagation(); copySessionId(session); return; }
    if (t.closest('.session-tags-btn')) { e.stopPropagation(); window.bookmarksTags?.openTagPicker(session, t.closest('.session-tags-btn')); return; }
    if (t.closest('.session-timeline-btn')) { e.stopPropagation(); showTimelineViewer(session); return; }
    if (t.closest('.session-archive-btn')) { e.stopPropagation(); archiveSessionFromRow(session); return; }
    if (t.closest('.session-task-changes-btn')) { e.stopPropagation(); window.api.sessionChangesOpenDetails(session.sessionId); return; }
    if (t.closest('.session-tasks-link-chip')) { e.stopPropagation(); revealStartedTask(session); return; }
    if (t.closest('.session-task-remove-wt-btn')) { e.stopPropagation(); removeTaskWorktree(session); return; }

    // Row open (least specific). Clicks in the actions area / pin / health-chip never open the row.
    // (Rows of a missing project or a missing worktree already returned above.)
    if (t.closest('.session-actions, .session-pin, .session-health-chip')) return;
    // The lineage thread is BOTH chrome and rows (#288): its toggle and its indent gutter belong to the
    // head and must not open anything, while an ancestor row inside it is a real session row that must
    // open like its top-level twin. Blanket-guarding `.session-lineage-thread` killed the second case —
    // every ancestor row's action buttons worked and only the open was dead. So ask WHERE the thread sits
    // relative to the row this click resolved to: inside it → the click is on this row's own thread chrome,
    // swallow it; outside it → `sessionEl` IS the nested ancestor row, let it through.
    const lineageThread = t.closest('.session-lineage-thread');
    if (lineageThread && sessionEl.contains(lineageThread)) return;
    // Subagents are ephemeral child runs — open the read-only subagent transcript, not a PTY resume.
    // The branch keys on the SESSION FIELD, never on the row's markup, and that is load-bearing (#234):
    // during a search the sidebar flattens subagents into ordinary top-level rows (nestSubagents === false
    // in sidebar.js), so they carry none of the `.sidebar-subagent` nesting. A class check would look right
    // and would try to resume every subagent as a terminal session in the search view alone.
    // test/sidebar-subagent-routing.test.js pins both shapes.
    if (session.parentSessionId) { if (typeof showSubagentTranscript === 'function') showSubagentTranscript(session); return; }
    openSession(session);
    return;
  }

  // --- Worktree headers ---
  const wtHeader = t.closest('.worktree-header');
  if (wtHeader) {
    const wtProject = sidebarProjectForEl(wtHeader);
    if (!wtProject) return;
    if (t.closest('.worktree-new-btn')) { e.stopPropagation(); showNewSessionPopover(wtProject, t.closest('.worktree-new-btn')); return; }
    if (t.closest('.worktree-hide-btn')) { e.stopPropagation(); hideWorktree(wtProject); return; }
    if (t.closest('.worktree-delete-btn')) { e.stopPropagation(); deleteWorktree(wtProject); return; }
    if (t.closest('.project-missing-icon')) { e.stopPropagation(); loadProjects(); return; }   // #679 re-check
    wtHeader.classList.toggle('collapsed');
    return;
  }

  // --- Slug groups ---
  const slugHeader = t.closest('.slug-group-header');
  if (slugHeader) {
    if (t.closest('.slug-group-archive-btn')) { e.stopPropagation(); archiveSlugGroup(slugHeader); return; }
    slugHeader.parentElement.classList.toggle('collapsed');
    saveExpandedSlugs();
    return;
  }
  const slugMore = t.closest('.slug-group-more');
  if (slugMore) {
    const group = slugMore.closest('.slug-group');
    if (group) { group.classList.remove('collapsed'); saveExpandedSlugs(); }
    return;
  }

  // --- the worktrees fold (#598) ---
  const wtFoldToggle = t.closest('.worktree-fold-toggle');
  if (wtFoldToggle) {
    const list = wtFoldToggle.nextElementSibling;
    if (!list || !list.classList.contains('worktree-fold-list')) return;
    const wtShowing = list.style.display !== 'none';
    list.style.display = wtShowing ? 'none' : '';
    wtFoldToggle.classList.toggle('expanded', !wtShowing);
    wtFoldToggle.setAttribute('aria-expanded', wtShowing ? 'false' : 'true');
    return;
  }

  // --- "+ N older" toggle ---
  const olderToggle = t.closest('.sessions-more-toggle');
  if (olderToggle) {
    // The archive button sits INSIDE the toggle, so it is answered before the fold — otherwise every
    // archive click also opened the group it was about to empty.
    if (t.closest('.sessions-more-archive-btn')) { e.stopPropagation(); archiveOlderGroup(olderToggle); return; }
    const olderList = olderToggle.nextElementSibling;
    if (!olderList || !olderList.classList.contains('sessions-older')) return;
    // The count comes from the dataset, not from the DOM: this list also holds the subagent carets
    // and containers as siblings, so recounting it inflated the number on every collapse (#249).
    const count = olderToggle.dataset.olderCount || olderList.children.length;
    const showing = olderList.style.display !== 'none';
    olderList.style.display = showing ? 'none' : '';
    olderToggle.classList.toggle('expanded', !showing);
    olderToggle.setAttribute('aria-expanded', showing ? 'false' : 'true');
    // Only the label is rewritten — rewriting the row's innerHTML would drop the archive button.
    const olderLabel = olderToggle.querySelector('.sessions-more-label');
    if (olderLabel) olderLabel.textContent = `${count} older`;
    // The rows of a fold nobody had opened are not built (#516). The fold now says it is open, which is
    // what the next render reads, so one full render fills it — the state machine above is unchanged
    // and still the only thing that decides what is showing.
    if (!showing && olderList.dataset.deferred === '1') refreshSidebar();
    return;
  }

  // --- Project headers (checked last: everything above is nested inside a project-group) ---
  const projectHeader = t.closest('.project-header');
  if (projectHeader) {
    const project = sidebarProjectForEl(projectHeader);
    if (!project) return;
    if (t.closest('.project-new-btn')) { e.stopPropagation(); showNewSessionPopover(project, t.closest('.project-new-btn')); return; }
    if (t.closest('.project-tasks-btn')) {
      e.stopPropagation();
      if (typeof openTasksView === 'function') {
        openTasksView({ projectPath: project.projectPath }, 'Project · ' + projectDisplayLabel(project.displayName, sidebarShortName(project.projectPath)));
      }
      return;
    }
    if (t.closest('.project-bookmarks-btn')) {
      e.stopPropagation();
      if (typeof openBookmarksView === 'function') {
        openBookmarksView({ projectPath: project.projectPath }, 'Project · ' + projectDisplayLabel(project.displayName, sidebarShortName(project.projectPath)));
      }
      return;
    }
    // A window of its own since #365 — the overlay this used to open is gone, and this window no
    // longer carries the panel at all.
    if (t.closest('.project-settings-btn')) { e.stopPropagation(); window.api.openSettingsWindow('project', project.projectPath); return; }
    if (t.closest('.project-favorite-btn')) { e.stopPropagation(); toggleProjectFavorite(project); return; }
    if (t.closest('.project-missing-icon')) { e.stopPropagation(); loadProjects(); return; }
    if (t.closest('.project-remap-btn')) { e.stopPropagation(); remapProject(project); return; }
    if (t.closest('.project-archive-btn')) { e.stopPropagation(); archiveProjectGroup(project); return; }
    // Header toggle (collapse/expand), persisted.
    projectHeader.classList.toggle('collapsed');
    setProjectCollapsed(project.projectPath, projectHeader.classList.contains('collapsed'));
    return;
  }
}

// A double-click on a session name starts the inline rename. Delegated, so the rename input's replacement
// summary is caught here too — sidebar-session-row.js no longer binds dblclick per node.
function handleSidebarDblclick(e) {
  const summaryEl = e.target.closest('.session-summary');
  if (!summaryEl) return;
  const item = summaryEl.closest('.session-item');
  const session = item && sessionMap.get(item.dataset.sessionId);
  if (session) { e.stopPropagation(); startRename(summaryEl, session); }
}

// Keyboard activation for the button-like DIVs/SPANs (role="button"). A real <button> already fires a
// click on Enter/Space, so the click delegation covers it — skip it here to avoid a double activation.
function handleSidebarKeyboard(e) {
  // A real <button> already emits a synthetic click on Enter/Space (the click delegation handles it), so
  // resolve to the nearest button-like ancestor and skip it when it is a native button — only the
  // role="button" DIV/SPANs need explicit keyboard activation.
  const activatable = e.target.closest('button, [role="button"]');
  if (!activatable || activatable.tagName === 'BUTTON') return;
  handleKeyboardActivation(e, () => dispatchSidebarActivation(e));
}

// The manual project-reorder drag begins on the grip handle (pointerdown, threshold-gated in
// startProjectDrag/startPointerDrag).
function handleSidebarPointerdown(e) {
  const handle = e.target.closest('.project-drag-handle');
  if (!handle) return;
  const header = handle.closest('.project-header');
  const project = sidebarProjectForEl(handle);
  if (project && header) { e.stopPropagation(); startProjectDrag(project, header, e); }
}

// --- Action flows (the bodies of the old per-node handlers, unchanged; context now passed in) ---

async function toggleProjectFavorite(project) {
  const { favorited } = await window.api.toggleProjectFavorite(project.projectPath);
  const fav = !!favorited;
  // Update the flag in both cached lists so either view re-sorts correctly, then a light re-render —
  // not a full loadProjects() (2× getProjects IPC), matching the session-pin path (issue #78).
  // The two lists can spell one directory's group differently (#671), so each is asked for ITS group.
  const lists = [cachedProjects, cachedAllProjects];
  for (const list of lists) {
    const p = list && findProjectGroup(list, project.projectPath, lists);
    if (p) p.favorited = fav;
  }
  refreshSidebar({ resort: true, keepProjectOrder: true });
}

async function remapProject(project) {
  const newPath = await window.api.browseFolder();
  if (!newPath) return;
  const shortName = sidebarShortName(project.projectPath);
  const confirmed = await showControlDialog({
    title: 'Change Project Path',
    message: 'Switchboard will associate this project group with the selected folder.',
    confirmLabel: 'Change Path',
    tone: 'warning',
    details: { Project: shortName, From: project.projectPath, To: newPath },
  });
  if (!confirmed) return;
  const result = await window.api.remapProject(project.projectPath, newPath);
  if (result.error) {
    await showControlMessage({ title: 'Remap Failed', message: result.error, confirmLabel: 'OK', tone: 'danger' });
  } else {
    loadProjects();
  }
}

// --- Bulk archive (the project group and the slug group share all of it) ---
//
// Archiving is a tidy-up for what is DONE, so it covers the stopped sessions and leaves the live ones
// running (#251) — taking down work in progress is a separate decision, made with the checkbox. Both
// entry points used to stop everything unconditionally; the confirm below is the single place that
// decides the scope, so the next bulk-archive caller cannot reintroduce the old behaviour by copying
// a sibling.
//
// EVERY NUMBER IN THE DIALOG COUNTS SESSIONS THE WAY THE USER DOES — the rows the sidebar shows.
// A subagent is not something you archive on its own; it belongs to its parent and goes where the
// parent goes, so it is never counted and never named. The dialog has exactly two numbers, and they
// are the two the decision is about: how many idle sessions this archives, and how many running ones
// it would have to stop.
//
// This replaced a version that reported the raw row count (95) beside the subagent share (85) and the
// running one (1) — three overlapping numbers for the same 95 rows, none of which matched the sidebar.
// Naming the subagents only papered over the real defect, which was counting rows instead of sessions.
//
// Returns the sessions to archive, or null when the user backed out or the scope came to nothing.
function sessionsWithSubagents(roots, sessions) {
  const ids = new Set(roots.map(s => s.sessionId));
  // A subagent tree is shallow, but walk it to a fixed point rather than assuming one level.
  for (let pass = 0; pass < 25; pass++) {
    const before = ids.size;
    for (const s of sessions) {
      if (s.parentSessionId && ids.has(s.parentSessionId)) ids.add(s.sessionId);
    }
    if (ids.size === before) break;
  }
  return ids;
}

async function confirmArchiveScope(title, scopeDetails, sessions) {
  const running = sessions.filter(s => activePtyIds.has(s.sessionId));
  // Leaving a session running while archiving the subagents underneath it would gut the live session's
  // own tree. Whatever hangs off a running session is protected with it.
  const live = sessionsWithSubagents(running, sessions);
  const idle = sessions.filter(s => !live.has(s.sessionId));
  const topLevel = list => list.filter(s => !s.parentSessionId);
  const idleCount = topLevel(idle).length;
  const runningCount = topLevel(running).length;
  const countLabel = n => `Archive ${n} Session${n === 1 ? '' : 's'}`;
  const options = {
    title,
    message: 'Archived sessions are hidden from the default sidebar view. A session takes its subagents with it. Running sessions are left alone unless you include them.',
    confirmLabel: countLabel(idleCount),
    confirmDisabled: idleCount === 0,
    tone: 'warning',
    details: {
      ...scopeDetails,
      Sessions: idleCount,
      Running: runningCount,
    },
  };
  // The checkbox only exists when there is something for it to include, so the dialog's result shape
  // follows it: an object with it, the bare boolean without.
  if (running.length > 0) {
    options.checkbox = {
      label: `Also stop and archive ${runningCount} running session${runningCount === 1 ? '' : 's'}`,
      checked: false,
    };
    const scopeSize = withRunning => idleCount + (withRunning ? runningCount : 0);
    options.confirmLabel = withRunning => countLabel(scopeSize(withRunning));
    // Everything running and the box unchecked → the button says "Archive 0 Sessions" AND cannot be
    // pressed. A confirm that silently does nothing is worse than no confirm at all.
    options.confirmDisabled = withRunning => scopeSize(withRunning) === 0;
  }
  const result = await showControlDialog(options);
  const confirmed = running.length > 0 ? result.confirmed : result;
  const includeRunning = running.length > 0 ? result.checked : false;
  if (!confirmed) return null;
  const targets = includeRunning ? sessions : idle;
  return topLevel(targets).length > 0 ? targets : null;
}

// Stop-then-archive the confirmed set, and offer an undo that restores exactly it.
async function applyBulkArchive(targets, scopeName) {
  const archivedIds = targets.map(s => s.sessionId);
  // The toast counts what the button counted — sessions, not rows. Undo still restores every row.
  const shown = targets.filter(s => !s.parentSessionId).length;
  for (const s of targets) {
    if (activePtyIds.has(s.sessionId)) {
      window._markUserStopped?.(s.sessionId);
      await window.api.stopSession(s.sessionId);
    }
    await window.api.archiveSession(s.sessionId, 1);
    s.archived = 1;
  }
  pollActiveSessions();
  loadProjects();
  showControlToast({
    message: `Archived ${shown} session${shown === 1 ? '' : 's'} from ${scopeName}.`,
    actionLabel: 'Undo',
    onAction: async () => {
      for (const id of archivedIds) {
        await window.api.archiveSession(id, 0);
        const session = sessionMap.get(id);
        if (session) session.archived = 0;
      }
      loadProjects();
    },
  });
}

async function archiveProjectGroup(project) {
  const sessions = project.sessions.filter(s => !s.archived);
  if (sessions.length === 0) return;
  const shortName = sidebarShortName(project.projectPath);
  const targets = await confirmArchiveScope('Archive Project Sessions', { Project: shortName }, sessions);
  if (targets) await applyBulkArchive(targets, shortName);
}

// Show the newest task a session started (spec 41 E24): its row is in its worktree's block, which may sit in the closed
// "N worktrees" fold or be collapsed itself, in a project that may be collapsed too (#901). Each is opened the way its own
// toggle opens it, then the row is scrolled
// to and marked for a moment. Nothing is moved and no session is opened: a click on the row does that.
function revealStartedTask(session, attempt = 0) {
  const tasks = typeof sidebarTaskChildIndex !== 'undefined' ? sidebarTaskChildIndex.get(session.sessionId) : null;
  const task = tasks && tasks[0];
  if (!task) return;
  const row = canonicalSessionRow(task.sessionId, sidebarContent);
  // Not built: the row is in its worktree block's "N older" fold, whose rows are built only once it is open (#516). The
  // fold is opened through its own toggle, which renders it, and the reveal looks again, a bounded number of times.
  const older = (el) => el && el.querySelector(':scope > .worktree-sessions > .sessions-more-toggle');
  if (!row || row.closest('.sessions-older[style*="display: none"]')) {
    const group = [...sidebarContent.querySelectorAll('.worktree-group')].find((g) => g.dataset.projectPath === task.projectPath);
    const toggle = older(group);
    if (toggle && !toggle.classList.contains('expanded')) toggle.click();
    if (attempt < 10) setTimeout(() => revealStartedTask(session, attempt + 1), 100);
    return;
  }
  for (let el = row.parentElement; el && el !== sidebarContent; el = el.parentElement) {
    if (el.classList.contains('worktree-group')) {
      const header = el.querySelector(':scope > .worktree-header');
      if (header) header.classList.remove('collapsed');
    }
    // A collapsed project hides everything after its header (`.project-header.collapsed ~ *`, #744), the task's worktree
    // block included (#901). Opened the way its own toggle opens it, which persists the state.
    if (el.classList.contains('project-group')) {
      const header = el.querySelector(':scope > .project-header');
      if (header && header.classList.contains('collapsed')) {
        header.classList.remove('collapsed');
        if (el.dataset.projectPath && typeof setProjectCollapsed === 'function') setProjectCollapsed(el.dataset.projectPath, false);
      }
    }
    if (el.classList.contains('worktree-fold-list') && el.style.display === 'none') {
      el.style.display = '';
      const toggle = el.previousElementSibling;
      if (toggle && toggle.classList.contains('worktree-fold-toggle')) {
        toggle.classList.add('expanded');
        toggle.setAttribute('aria-expanded', 'true');
      }
    }
  }
  row.scrollIntoView({ block: 'center' });
  row.classList.add('task-revealed');
  setTimeout(() => row.classList.remove('task-revealed'), 1600);
}

// A task's worktree (spec 41 T8). Main finds the worktree from the session, refuses one that is not the app's or still has
// a session running in it, and answers `dirty` for uncommitted changes, which the user is asked about a second time.
async function removeTaskWorktree(session) {
  const confirmed = await showControlDialog({
    title: 'Remove Task Worktree',
    message: 'This deletes the folder the task worked in. Its branch stays, with every commit the task made.',
    confirmLabel: 'Remove Worktree',
    tone: 'warning',
    details: { Folder: session.projectPath || '' },
  });
  if (!confirmed) return;
  let result = await window.api.taskRemoveWorktree(session.sessionId, {});
  if (result && result.dirty) {
    const force = await showControlDialog({
      title: 'Uncommitted Changes',
      message: 'The worktree has changes the task did not commit. Removing it loses them.',
      confirmLabel: 'Remove Anyway',
      tone: 'danger',
    });
    if (!force) return;
    result = await window.api.taskRemoveWorktree(session.sessionId, { force: true });
  }
  if (!result || result.ok !== true) {
    await showControlMessage({ title: 'Remove Worktree Failed', message: (result && result.error) || 'The worktree could not be removed.', confirmLabel: 'OK', tone: 'danger' });
    return;
  }
  loadProjects();
}

async function hideWorktree(wtProject) {
  // Through the shared helper, not a split on one separator: the path here is the resolved cwd out of a
  // transcript, which on Windows is spelled with backslashes — so `split('/')` handed the dialog the
  // whole path as the worktree's "name".
  // `worktreeLabelOf` (#586), so the dialog names the checkout the way the row the user clicked does —
  // for a worktree of a worktree that is `agent-a / hotfix-1`, and the bare last segment would name two
  // different checkouts identically.
  const label = typeof worktreeLabelOf === 'function' ? worktreeLabelOf(wtProject.projectPath) : null;
  const name = label || wtProject.projectPath.split(/[\\/]/).filter(Boolean).pop();
  const confirmed = await showControlDialog({
    title: 'Hide Worktree',
    message: 'This removes the worktree from Switchboard. Session files are not deleted.',
    confirmLabel: 'Hide Worktree',
    tone: 'warning',
    details: { Worktree: name, Path: wtProject.projectPath },
  });
  if (!confirmed) return;
  // The dialog says "Hide", so it hides (#167). It used to call removeProject — which, back when hiding
  // and removing were the same act, was the only thing it could do.
  // The answer is read. It was thrown away, and `hideProject` refuses a path that is not on the list —
  // which every worktree is — so the dialog was a confirmation followed by nothing at all, with no way
  // for the user to tell. A worktree may carry the flag now; anything else that comes back says so.
  const result = await window.api.hideProject(wtProject.projectPath);
  if (result && result.error) {
    await showControlMessage({ title: 'Hide Worktree Failed', message: result.error, confirmLabel: 'OK', tone: 'danger' });
    return;
  }
  loadProjects();
}

async function deleteWorktree(wtProject) {
  // A worktree the app made for a task (spec 41) is removed through the task's own door: it refuses while a session runs
  // there, asks before losing uncommitted changes, drops the owner marker and takes back the trust the start granted.
  const taskRow = (wtProject.sessions || []).find((s) => s && s.spawnKind === 'task');
  if (taskRow && !wtProject.missing) { removeTaskWorktree(taskRow); return; }
  // A checkout that is already gone has nothing for git to remove (#679). What keeps its row is its history
  // and its config entry, so the button opens the Projects manager's clean-up for this one entry instead.
  if (wtProject.missing && typeof window.cleanupMissingEntry === 'function') {
    await window.cleanupMissingEntry(wtProject.projectPath);
    loadProjects();
    return;
  }
  // Through the shared helper for the same two reasons the hide dialog above is: `split('/')` handed a
  // Windows path to the dialog whole, and the last segment alone cannot tell two nested checkouts apart.
  const label = typeof worktreeLabelOf === 'function' ? worktreeLabelOf(wtProject.projectPath) : null;
  const name = label || wtProject.projectPath.split(/[\\/]/).filter(Boolean).pop();
  const confirmed = await showDeleteWorktreeDialog(name, wtProject.projectPath);
  if (!confirmed) return;
  const result = await window.api.deleteWorktree(wtProject.projectPath);
  if (result && result.ok) {
    loadProjects();
  } else {
    const msg = (result && result.error) ? result.error : 'Unknown error';
    showControlMessage({ title: 'Delete worktree failed', message: msg, tone: 'danger' });
  }
}

async function archiveSlugGroup(slugHeader) {
  const group = slugHeader.parentElement;
  const sessionItems = group.querySelectorAll('.session-item');
  const archiveTargets = [];
  for (const item of sessionItems) {
    const sid = item.dataset.sessionId;
    const session = sessionMap.get(sid);
    if (!session || session.archived) continue;
    archiveTargets.push(session);
  }
  if (archiveTargets.length === 0) return;
  const name = slugHeader.querySelector('.slug-group-name')?.textContent || 'session group';
  const targets = await confirmArchiveScope('Archive Session Group', { Group: name }, archiveTargets);
  if (targets) await applyBulkArchive(targets, name);
}

// The "N older" group's own archive: everything the sidebar folded away, in one act. The rows are read
// from the list beside the toggle rather than recomputed — sidebar.js decided what counts as older
// (count limit, age cutoff, running and pinned exempt), and this must not disagree with what is shown.
async function archiveOlderGroup(olderToggle) {
  const olderList = olderToggle.nextElementSibling;
  if (!olderList || !olderList.classList.contains('sessions-older')) return;
  // DIRECT CHILDREN ONLY. The lineage thread nests ancestor rows as full `.session-item`s inside a row
  // (#193), and those ancestors are sessions this group never folded away — a plain `.session-item`
  // sweep archived 22 sessions where the toggle said 20. Subagents are not rows here either: they sit
  // in their own container beside the rows, and come back below with their parent.
  // A fold nobody opened holds no rows (#516) — the sidebar stamped the ids those rows would have had
  // instead. Same set, same decision, still the sidebar's: this reads what it wrote, not its own idea
  // of what counts as older.
  const rowIds = olderList.dataset.deferred === '1'
    ? String(olderList.dataset.deferredSessionIds || '').split(' ').filter(Boolean)
    : [...olderList.querySelectorAll(':scope > .session-item')].map(item => item.dataset.sessionId);
  const roots = [];
  for (const sessionId of rowIds) {
    const session = sessionMap.get(sessionId);
    if (!session || session.archived) continue;
    roots.push(session);
  }
  if (roots.length === 0) return;
  const project = sidebarProjectForEl(olderToggle);
  const name = project ? sidebarShortName(project.projectPath) : 'this project';
  const pool = project ? project.sessions.filter(s => !s.archived) : roots;
  const withChildren = sessionsWithSubagents(roots, pool);
  const archiveTargets = pool.filter(s => withChildren.has(s.sessionId));
  const targets = await confirmArchiveScope('Archive Older Sessions', { Project: name, Group: 'Older' }, archiveTargets);
  if (targets) await applyBulkArchive(targets, `older in ${name}`);
}

async function toggleSessionPin(session) {
  const { starred } = await window.api.toggleStar(session.sessionId);
  session.starred = starred;
  refreshSidebar({ resort: true, keepProjectOrder: true });
}

async function copySessionId(session) {
  await window.api.writeClipboard(session.sessionId);
  showControlToast({ message: 'Session ID copied.' });
}

function forkSessionFromRow(session) {
  // Find the project for this session.
  const project = [...cachedAllProjects, ...cachedProjects].find(p =>
    p.sessions.some(s => s.sessionId === session.sessionId)
  );
  if (project) forkSession(session, project);
}

// --- Archiving one row: the thread it heads is the scope question (#499) ---
//
// A lineage head folds its idle ancestors under the "N earlier" toggle (#193), and the sidebar decides
// what is folded AFTER dropping the archived rows (filterSidebarSessions, then foldedAncestorIds). So
// archiving the head alone does not clear the thread — it promotes the ancestor into the head's place,
// and a thread of N sessions costs N clicks. The scope is asked once, with the two answers there are:
// this row, or the whole thread.
//
// Subagents are not part of that question: they follow their parent through the cache's derived filter
// (#129), so nothing here has to collect them.
//
// Returns the sessions to archive, or null when the user backed out.
async function confirmLineageArchiveScope(session, chain) {
  const scope = [session, ...chain];
  const running = scope.filter(s => activePtyIds.has(s.sessionId)).length;
  const choice = await showControlDialog({
    title: 'Archive Session',
    message: running
      ? 'Archived sessions are hidden from the default sidebar view. "All" also takes the earlier sessions folded under this one. Running sessions in the scope are stopped first.'
      : 'Archived sessions are hidden from the default sidebar view. "All" also takes the earlier sessions folded under this one.',
    confirmLabel: 'All',
    secondaryLabel: 'Single',
    // The confirm here is the WIDEST answer, so the dialog opens on the narrow one (#501): the click
    // that got here was on one row's archive button, and Enter should not turn that into the thread.
    initialFocus: 'secondary',
    tone: running ? 'danger' : 'warning',
    details: {
      Session: cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId,
      Project: session.projectPath ? sidebarShortName(session.projectPath) : '',
      Earlier: chain.length,
      // A zero here is not a row: formatControlDialogDetails drops an empty value, so the dialog has a
      // Running line only when there is something to stop.
      Running: running || '',
    },
  });
  if (!choice) return null;
  return choice === 'secondary' ? [session] : scope;
}

// Stop what is running, archive the set, and offer an undo that restores exactly it.
async function applySessionArchive(targets) {
  let stopped = false;
  for (const s of targets) {
    if (activePtyIds.has(s.sessionId)) {
      window._markUserStopped?.(s.sessionId);
      await window.api.stopSession(s.sessionId);
      stopped = true;
    }
    await window.api.archiveSession(s.sessionId, 1);
    s.archived = 1;
  }
  if (stopped) pollActiveSessions();
  loadProjects();
  showControlToast({
    message: targets.length === 1
      ? 'Session archived.'
      : `Archived ${targets.length} sessions in this thread.`,
    actionLabel: 'Undo',
    onAction: async () => {
      for (const s of targets) {
        await window.api.archiveSession(s.sessionId, 0);
        s.archived = 0;
      }
      loadProjects();
    },
  });
}

async function archiveSessionFromRow(session) {
  // Un-archiving stays a single-session act: bringing one row back says nothing about the rest of a
  // thread, and the toast's Undo already restores exactly the set an archive covered.
  if (session.archived) {
    await window.api.archiveSession(session.sessionId, 0);
    session.archived = 0;
    loadProjects();
    return;
  }

  // The scope is what the "N earlier" toggle shows, so it asks the toggle's own question (#502):
  // `lineageThreadChain` is the chain cut where the sidebar stops folding. Deriving it here a second time
  // is how the dialog came to count a thread the toggle counted differently.
  const chain = typeof lineageThreadChain === 'function' ? lineageThreadChain(session) : [];

  let targets = [session];
  if (chain.length > 0) {
    targets = await confirmLineageArchiveScope(session, chain);
    if (!targets) return;
  } else if (activePtyIds.has(session.sessionId)) {
    const confirmed = await showControlDialog({
      title: 'Archive Running Session',
      message: 'Archiving this running session will stop its process first.',
      confirmLabel: 'Stop And Archive',
      tone: 'danger',
      details: {
        Session: cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId,
        Project: session.projectPath ? sidebarShortName(session.projectPath) : '',
      },
    });
    if (!confirmed) return;
  }
  await applySessionArchive(targets);
}

// Generic pointer-drag scaffold behind the manual project reorder (#79): threshold-gated begin, cursor ghost, elementFromPoint
// drop-target tracking with a highlight class, listener cleanup. Variant
// behavior comes from opts:
//   dragEl                  — element that gets .dragging while a drag is live
//   ghostLabel              — text for the cursor ghost
//   findDropTarget(el,x,y)  — hit-test the element under the pointer; return
//                             { el, cls } to highlight or null
//   onDrop(targetEl, targetCls, ev) — called after a real drag ended (targetEl
//                             may be null when released outside any target;
//                             targetCls is the highlight class it carried,
//                             already removed by cleanup at this point)
//   scrollEl (optional)     — scrolled while the pointer is held near its top or
//                             bottom edge, so a target outside the visible part
//                             can be reached (#772); the target is re-hit-tested
//                             after every step, because the content moved under
//                             a pointer that did not
const DRAG_SCROLL_EDGE_PX = 36;
const DRAG_SCROLL_MAX_STEP_PX = 18;

function startPointerDrag(e, opts) {
  const startX = e.clientX, startY = e.clientY;
  let dragging = false, ghost = null, dropEl = null, dropCls = null;
  let lastX = startX, lastY = startY, scrollRaf = 0;

  const clearDropTarget = () => {
    if (dropEl) { dropEl.classList.remove(dropCls); dropEl = null; dropCls = null; }
  };
  const beginDrag = () => {
    dragging = true;
    document.body.classList.add('sidebar-session-dragging');
    opts.dragEl.classList.add('dragging');
    ghost = document.createElement('div');
    ghost.className = 'sidebar-drag-ghost';
    ghost.textContent = opts.ghostLabel;
    document.body.appendChild(ghost);
  };
  const moveGhost = (x, y) => {
    if (ghost) {
      ghost.style.left = (x + 12) + 'px';
      ghost.style.top = (y + 12) + 'px';
    }
  };
  const updateDropTarget = (x, y) => {
    const hit = opts.findDropTarget(document.elementFromPoint(x, y), x, y);
    if (hit && hit.el === dropEl && hit.cls === dropCls) return;
    clearDropTarget();
    if (hit) { dropEl = hit.el; dropCls = hit.cls; dropEl.classList.add(dropCls); }
  };
  // How far to scroll this frame: zero away from the edges, growing towards the edge itself.
  const scrollStep = () => {
    const r = opts.scrollEl.getBoundingClientRect();
    if (lastX < r.left || lastX > r.right) return 0;
    if (lastY < r.top + DRAG_SCROLL_EDGE_PX) {
      return -Math.ceil(DRAG_SCROLL_MAX_STEP_PX * Math.min(1, (r.top + DRAG_SCROLL_EDGE_PX - lastY) / DRAG_SCROLL_EDGE_PX));
    }
    if (lastY > r.bottom - DRAG_SCROLL_EDGE_PX) {
      return Math.ceil(DRAG_SCROLL_MAX_STEP_PX * Math.min(1, (lastY - (r.bottom - DRAG_SCROLL_EDGE_PX)) / DRAG_SCROLL_EDGE_PX));
    }
    return 0;
  };
  const autoScroll = () => {
    scrollRaf = 0;
    if (!dragging || !opts.scrollEl) return;
    const step = scrollStep();
    if (!step) return;
    const before = opts.scrollEl.scrollTop;
    opts.scrollEl.scrollTop = before + step;
    if (opts.scrollEl.scrollTop === before) return;   // at the end already
    updateDropTarget(lastX, lastY);
    scrollRaf = requestAnimationFrame(autoScroll);
  };
  const onMove = (ev) => {
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      beginDrag();
    }
    lastX = ev.clientX; lastY = ev.clientY;
    moveGhost(ev.clientX, ev.clientY);
    updateDropTarget(ev.clientX, ev.clientY);
    if (opts.scrollEl && !scrollRaf) scrollRaf = requestAnimationFrame(autoScroll);
  };
  const cleanup = () => {
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', cleanup);
    document.body.classList.remove('sidebar-session-dragging');
    opts.dragEl.classList.remove('dragging');
    if (ghost) { ghost.remove(); ghost = null; }
    clearDropTarget();
  };
  const onUp = (ev) => {
    const didDrag = dragging;
    const target = dropEl;
    const targetCls = dropCls;
    cleanup();
    if (didDrag) opts.onDrop(target, targetCls, ev);
  };

  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
  // A drag the system took away (no pointerup will follow) drops nothing and leaves no ghost behind.
  document.addEventListener('pointercancel', cleanup);
}

// Where a dragged project lands, from the pointer's height alone (#772). The groups are measured by their
// HEADERS: an expanded project is mostly its session list, and splitting the whole group at half its height
// made "after a long project" a drag deep into its sessions. The pointer goes before the first header whose
// middle is below it, or after the last group — so a gap between groups, the space above the first and the
// space below the last all have an answer, instead of the element under the pointer having to be a group.
// `candidates` are the possible neighbours in DOM order, the dragged group itself left out.
function pickProjectDropTarget(candidates, y) {
  if (!candidates.length) return null;
  for (const g of candidates) {
    const h = (g.querySelector(':scope > .project-header') || g).getBoundingClientRect();
    if (y < h.top + h.height / 2) return { el: g, cls: 'drop-target-before' };
  }
  return { el: candidates[candidates.length - 1], cls: 'drop-target-after' };
}

// #17: manual reorder of project headers (drag from the grip handle). Only active
// in manual sort mode. On drop, persists the new full project order and re-renders;
// the favorites/rest partitioning is re-applied by sortProjects on the next render.
function startProjectDrag(project, header, e) {
  if (e.button !== 0) return;
  if (typeof projectSortMode === 'undefined' || projectSortMode !== 'manual') return;
  const group = header.closest('.project-group');
  if (!group) return;
  const container = group.parentElement;
  if (!container) return;

  // Favorites are pinned above their divider unless they have a list of their own (project-sort.js), so a
  // drop on the other side would snap back on the next render: only the dragged group's own side is offered.
  const pinned = !(typeof favoritesOwnList !== 'undefined' && favoritesOwnList);
  const favorite = group.dataset.favorited === '1';

  startPointerDrag(e, {
    dragEl: group,
    ghostLabel: header.querySelector('.project-name')?.textContent || 'Project',
    scrollEl: container,
    findDropTarget: (_el, x, y) => {
      const bounds = container.getBoundingClientRect();
      // Left the list — sideways, or well past its top or bottom (the tabs, the search box): releasing cancels.
      if (x < bounds.left || x > bounds.right) return null;
      if (y < bounds.top - DRAG_SCROLL_EDGE_PX || y > bounds.bottom + DRAG_SCROLL_EDGE_PX) return null;
      const candidates = Array.from(container.children).filter(g =>
        g.classList.contains('project-group') && g !== group
        && (!pinned || (g.dataset.favorited === '1') === favorite));
      return pickProjectDropTarget(candidates, y);
    },
    onDrop: (target, targetCls) => {
      if (!target) return;
      // The highlight class encodes the drop half (recomputed on every move).
      const after = targetCls === 'drop-target-after';
      if (after) target.after(group); else target.before(group);
      // Move only the dragged project inside the FULL saved order (#773), not the rendered groups: a filter
      // or a search leaves projects unrendered, and they keep their place.
      const known = [...(cachedAllProjects || []), ...(cachedProjects || [])];
      const knownPaths = sortProjects(known, { favoritesOwnList, projectSortMode: 'manual', projectOrder })
        .map(p => p.projectPath);
      const order = moveInProjectOrder(projectOrder, knownPaths,
        group.dataset.projectPath, target.dataset.projectPath, after);
      if (typeof window._persistProjectOrder === 'function') window._persistProjectOrder(order);
      if (typeof refreshSidebar === 'function') refreshSidebar({ resort: true });
    },
  });
}

// --- Delete worktree confirmation dialog ---
// Returns a Promise<boolean> — true if the user confirmed deletion.
async function showDeleteWorktreeDialog(name, worktreePath) {
  // Fetch worktree status (dirty files) while the dialog is shown
  const statusPromise = window.api.worktreeStatus(worktreePath);

  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'new-session-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'new-session-dialog delete-worktree-dialog';

    dialog.innerHTML = `
      <h3>Delete worktree "${escapeHtml(name)}"?</h3>
      <div class="delete-worktree-warning">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;margin-top:1px"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        <span>Any uncommitted changes in this worktree will be permanently lost.</span>
      </div>
      <div class="delete-worktree-status" id="dwt-status">
        <span class="dwt-loading">Checking worktree status…</span>
      </div>
      <div class="new-session-actions">
        <button class="new-session-cancel-btn" id="dwt-cancel">Cancel</button>
        <button class="delete-worktree-confirm-btn" id="dwt-confirm">Delete anyway</button>
      </div>
    `;

    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const statusEl = dialog.querySelector('#dwt-status');

    // Populate status once the IPC resolves
    statusPromise.then((status) => {
      if (!overlay.isConnected) return; // dialog already closed
      if (!status || !status.ok) {
        // The handler words its own failures now (#624), so the sentence is shown as it comes rather than
        // introduced a second time — "Unable to read worktree status: git could not read this worktree" said
        // one thing twice. A refusal with no message at all still needs the introduction.
        const errMsg = (status && status.error) ? escapeHtml(status.error) : '';
        statusEl.innerHTML = `<span class="dwt-error">${errMsg || 'Unable to read worktree status.'}</span>`;
        return;
      }
      if (status.total === 0) {
        statusEl.innerHTML = `<span class="dwt-clean">Worktree is clean — no uncommitted changes.</span>`;
        return;
      }
      const shown = status.dirty.slice(0, 10);
      const overflow = status.total - shown.length;
      const lines = shown.map(l => escapeHtml(l)).join('\n');
      const extra = overflow > 0 ? `\n+ ${overflow} more…` : '';
      statusEl.innerHTML = `<div class="dwt-dirty-label">${status.total} uncommitted file${status.total !== 1 ? 's' : ''}:</div><pre class="dwt-dirty-list">${lines}${extra}</pre>`;
    }).catch((err) => {
      if (!overlay.isConnected) return;
      statusEl.innerHTML = `<span class="dwt-error">Unable to read worktree status: ${escapeHtml(String(err))}</span>`;
    });

    function close(confirmed) {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      resolve(confirmed);
    }

    dialog.querySelector('#dwt-cancel').onclick = () => close(false);
    dialog.querySelector('#dwt-confirm').onclick = () => close(true);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });

    function onKey(e) {
      if (e.key === 'Escape') close(false);
    }
    document.addEventListener('keydown', onKey);
  });
}
