// --- One session row in the sidebar, and the two editors that mutate it in place (#218) ---
//
// `buildSessionItem` is the row: the status dot, the name, the backend badge, the health chip, the meta
// line, and every action button on it. `startRename` is the inline title edit; `positionPopover` places
// a popover against a row and wires its click-away.
//
// Came out of sidebar.js, where the row builder sat 1700 lines below the render path that calls it.
//
// `positionPopover` is here for a reason worth writing down rather than tidying away: sidebar.js never
// called it. Its ONLY caller is bookmarks/bookmarks-tags.js, which loads after this file and reads the
// name as a bare identifier. It ended up in sidebar.js because that is where the first popover was, and
// it stayed a "sidebar function" that the sidebar does not use. It travels with the row for now because
// the row is what it positions against; if a third caller appears, it belongs in lib/.
//
// A classic <script>, like the file it came from: nothing runs at parse time, so tag order only has to
// put it before its callers' first CLICK — which is any position on the page. It sits next to sidebar.js
// because that is where a reader will look for it.
//
// What it reaches back into sidebar.js for: `getSessionRuntimeState`, and nothing else. Everything else
// it needs comes from app.js's maps (activePtyIds, attentionSessions, responseReadySessions,
// sessionBusyState, subagentActiveSessions, lastActivityTime) and its `backgroundTaskCountFor` (#691), the UMD helpers (getSessionStatus, backgroundTaskWords,
// getSessionHealth, getQuietDetailParts, contextFillNote, getWorktreeLabel, ariaButton), `ICONS`, the backend
// registry, and `sessionViewOf` / `sessionIsDormant` from dialogs/dialogs.js (#670, the view of an
// owner/driver pair; both rest on `viewPairFor`, which the Resume dialog asks too) — all at call time, from a render. (The row's click/keyboard activation is delegated to a
// single listener on sidebarContent in sidebar-events.js — #218 opt6 — so this only sets the ARIA state.)
//
// (This list said shortSessionLabel/getSessionProjectLabel/folderId until a verifier checked: none of
// the three is in this file. In a renderer whose only import graph IS these headers, a wrong one is not
// untidy, it is misinformation — the next reader has nothing else to go on.)

// The two views of an owner/driver pair (#670): a terminal, and a conversation (the GUI). One drawing each, at
// the row symbol's size and at the action buttons' size, so the symbol and the switch button read as one family.
const VIEW_ICON_TERMINAL_PATHS = '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M4 6l2.2 2L4 10M7.5 10.5h4"/>';
const VIEW_ICON_GUI_PATHS = '<path d="M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H2.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"/><path d="M4.5 6.5h7M4.5 8.5h4.5"/>';
const viewIconSvg = (size, paths) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const VIEW_ICON_TERMINAL = viewIconSvg(12, VIEW_ICON_TERMINAL_PATHS);
const VIEW_ICON_GUI = viewIconSvg(12, VIEW_ICON_GUI_PATHS);
const VIEW_ICON_TERMINAL_14 = viewIconSvg(14, VIEW_ICON_TERMINAL_PATHS);
const VIEW_ICON_GUI_14 = viewIconSvg(14, VIEW_ICON_GUI_PATHS);

// The line under a session the search found (#960): the excerpt of its best hit, which opens the transcript there
// (`openSearchHit` in shell/search-bar.js, delegated), or why there is nothing to open. Null without a search. Reads
// app.js's `searchMatchHits` and `searchHitParts` / `searchHitLabel` from lib/search-hit.js.
function buildSearchHitLine(sessionId) {
  const search = typeof searchMatchHits === 'undefined' ? null : searchMatchHits;
  const hit = search && search.hits.get(sessionId);
  if (!hit) return null;
  const { label, opens } = searchHitLabel(hit);
  const line = document.createElement(opens ? 'button' : 'div');
  line.className = 'session-search-hit';
  const text = document.createElement('span');
  text.className = 'session-search-hit-text';
  const head = document.createElement('span');
  head.className = 'session-search-hit-label';
  head.textContent = label;
  text.appendChild(head);
  if (hit.matchIn !== 'title') {
    // Text nodes only: what a transcript says never becomes markup.
    const { before, match, after } = searchHitParts(hit.snippet, search.query);
    text.append(' ', before);
    if (match) {
      const mark = document.createElement('mark');
      mark.textContent = match;
      text.appendChild(mark);
    }
    text.append(after);
  }
  line.appendChild(text);
  if (opens) {
    line.type = 'button';
    line.title = 'Open the transcript here';
    line.setAttribute('aria-label', `Open the transcript here: ${text.textContent}`);
  }
  return line;
}

// opts.noLineageThread — do NOT append this row's own folded-ancestors thread. Set when a row is itself
// being rendered AS an ancestor inside another head's thread, so the flat chain does not recurse (#193).
// opts.ancestorCopy — this row is one of possibly SEVERAL views of the same session (lineage is a tree, so
// a shared ancestor renders under every head that walks through it). It therefore gets no `si-` id: a
// duplicate id is not a cosmetic problem, it is what morphdom keys its node matching on (#288). It is
// marked `data-ancestor-copy` instead, so a lookup by session id can tell the copies from the canonical
// row — `sessionRowEls` / `canonicalSessionRow` in app.js (#289).
function buildSessionItem(session, opts = {}) {
  const item = document.createElement('div');
  item.className = 'session-item';
  if (opts.ancestorCopy) item.dataset.ancestorCopy = '1';
  else item.id = 'si-' + session.sessionId;
  if (session.type === 'terminal') item.classList.add('is-terminal');
  if (session.archived) item.classList.add('archived-item');
  if (activePtyIds.has(session.sessionId)) item.classList.add('has-running-pty');
  if (attentionSessions.has(session.sessionId)) item.classList.add('needs-attention');
  if (responseReadySessions.has(session.sessionId)) item.classList.add('response-ready');
  if (sessionBusyState.get(session.sessionId)) item.classList.add('cli-busy');
  // Subagent-activity overlay (#112): two-color dot while a subagent works here.
  if (subagentActiveSessions.has(session.sessionId)) item.classList.add('subagent-active');
  item.dataset.sessionId = session.sessionId;
  // Draggable onto a pane (#373). An ATTRIBUTE rather than a listener, because morphdom rebuilds
  // these rows on every render and a per-row listener would be lost with the node it was bound to —
  // the `dragstart` is delegated on `sidebarContent` beside the click, for the same reason (#218 opt6).
  item.draggable = true;

  const modified = lastActivityTime.get(session.sessionId) || new Date(session.modified);
  const timeStr = formatDate(modified);
  const displayName = cleanDisplayName(session.name || session.aiTitle || session.summary);
  const status = getSessionStatus(session, getSessionRuntimeState());
  const health = getSessionHealth(session, typeof sessionHealthOptions === 'function' ? sessionHealthOptions() : undefined);
  item.classList.add(status.className);
  item.classList.add(health.className);

  const row = document.createElement('div');
  row.className = 'session-row';

  // Pin
  const pin = document.createElement('span');
  pin.className = 'session-pin' + (session.starred ? ' pinned' : '');
  pin.title = session.starred ? 'Unpin session' : 'Pin session';
  pin.setAttribute('aria-label', pin.title);
  ariaButton(pin, pin.title); // role/tabindex; the click comes from the delegated sidebar listener (#218 opt6)
  setIcon(pin, session.starred
    ? '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1-.707.707c-.28-.28-.576-.49-.888-.656L10.073 9.333l-.07 3.181a.5.5 0 0 1-.853.354l-3.535-3.536-4.243 4.243a.5.5 0 1 1-.707-.707l4.243-4.243L1.372 5.11a.5.5 0 0 1 .354-.854l3.18-.07L8.37 .722A3.37 3.37 0 0 1 9.12.074a.5.5 0 0 1 .708.002l-.707.707z"/></svg>'
    : '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M9.828.722a.5.5 0 0 1 .354.146l4.95 4.95a.5.5 0 0 1-.707.707c-.28-.28-.576-.49-.888-.656L10.073 9.333l-.07 3.181a.5.5 0 0 1-.853.354l-3.535-3.536-4.243 4.243a.5.5 0 1 1-.707-.707l4.243-4.243L1.372 5.11a.5.5 0 0 1 .354-.854l3.18-.07L8.37 .722A3.37 3.37 0 0 1 9.12.074a.5.5 0 0 1 .708.002l-.707.707z"/></svg>');

  // Status dot — driven by the same helper the chip is, so the two never disagree (#254). It used to be
  // toggled by activePtyIds directly and coloured by CSS cascading over item-level classes, a second
  // computation that could contradict the chip. Now it carries status.className and the CSS keys on that.
  const dot = document.createElement('span');
  // `status-dot` is the shared marker every view's dot carries (#269): the spinner/ripple/glow motion
  // is defined once against `.status-dot.status-*` and the sidebar, grid and tab dots all get it.
  dot.className = 'session-status-dot status-dot ' + status.className;
  // The backend has no record of this session, so working/idle can never be shown for it (#460). A
  // muted dot and a sentence on hover — findable, but not a signal: nothing is waiting for the user.
  const noRecord = typeof noStoreRecordFor === 'function' ? noStoreRecordFor(session.sessionId) : null;
  if (noRecord) {
    dot.classList.add('status-unpaired');
    dot.title = noRecord;
  }

  const indicators = document.createElement('div');
  indicators.className = 'session-indicators';
  indicators.appendChild(pin);
  indicators.appendChild(dot);

  // Provider badge (T-3.4). Deliberately OFF for a single-backend user: badging every row when they all
  // came from the same CLI would be pure noise. It appears in "mixed mode" — ≥2 backends are in play
  // (computeShowAllBadges) — and on any individual row that is not the default, so a session can never be
  // mistaken for one of the default backend's. That second half needs a KNOWN default; see below.
  //
  // A session of an owner/driver pair (#670 E3, E21a) says two things: WHICH CLI it belongs to and WHERE it
  // opens. The badge keeps the first and names the pair's OWNER ("C", not "Cn"), because the driver is not
  // another CLI but another view of the same one; the view is a terminal or conversation glyph right after
  // it. Replacing the badge with the glyph (the first cut of E13) made a Claude row and a Pi row look the
  // same. Both halves come from one field — the effective opener the core stamped on the row — through
  // `sessionViewOf` in dialogs.js, which the switch button below and the command palette read too. With no
  // pair, or one half not launchable (E8), it answers null and the row keeps its badge exactly as before.
  const view = (session.type !== 'terminal' && typeof sessionViewOf === 'function') ? sessionViewOf(session) : null;
  if (session.type !== 'terminal' && window.sessionBackendId) {
    const backendId = sessionBadgeBackendId(session, view);
    // The badge means "this row is NOT the one you would assume". That claim needs a default to compare
    // against, and `_defaultBackendId` is '' until the registry answers — and stays '' when nothing is
    // launchable at all (#225). With no default there is no assumption to correct, so the claim is not
    // made and `_showAllBadges` decides alone (it has its own registry-less fallback: what the sessions
    // themselves say). Writing `|| 'claude'` here, as this did, asserted the assumption instead of
    // checking it — on an install where Claude is switched off, every row was measured against a backend
    // the user does not run.
    const knownDefault = window._defaultBackendId;
    const isNonDefault = !!knownDefault && backendId !== knownDefault;
    if (window._showAllBadges || isNonDefault) {
      const descriptor = window.getBackend ? window.getBackend(backendId) : null;
      const badge = document.createElement('span');
      badge.className = 'session-backend-badge backend-' + backendId;
      badge.textContent = (descriptor && descriptor.monogram)
        || (window.backendMonogram ? window.backendMonogram(backendId) : backendId.slice(0, 2));
      badge.title = descriptor ? descriptor.label : backendId;
      if (window.backendIconColour) badge.style.background = window.backendIconColour(descriptor?.icon || backendId);
      indicators.appendChild(badge);
    }
  }
  if (view) {
    const symbol = document.createElement('span');
    symbol.className = 'session-view-symbol ' + (view.inGui ? 'view-gui' : 'view-terminal');
    symbol.title = view.inGui ? 'Opens in the GUI' : 'Opens in the terminal';
    symbol.setAttribute('aria-label', symbol.title);
    setIcon(symbol, view.inGui ? VIEW_ICON_GUI : VIEW_ICON_TERMINAL);
    indicators.appendChild(symbol);
  }

  // Info block
  const info = document.createElement('div');
  info.className = 'session-info';

  const summaryEl = document.createElement('div');
  summaryEl.className = 'session-summary';
  summaryEl.textContent = displayName;

  const detailEl = document.createElement('div');
  detailEl.className = 'session-card-details';

  const statusChip = document.createElement('span');
  statusChip.className = `session-detail-pill session-status-chip ${status.className}`;
  statusChip.textContent = status.label;
  detailEl.appendChild(statusChip);
  // What still runs in the background (#691), next to the state it qualifies: a session whose turn has ended
  // but whose shell still runs would otherwise read as simply Idle. A symbol and the count, nothing more;
  // switchable in the settings (`showBackgroundTasks`, default on), and only for a session that reports it.
  const background = typeof backgroundTaskCountFor === 'function' ? backgroundTaskCountFor(session.sessionId) : null;
  if (background && background.total > 0) {
    const bgChip = document.createElement('span');
    bgChip.className = 'session-detail-pill session-bg-chip';
    bgChip.textContent = `◉ ${background.total}`;
    const words = backgroundTaskWords(background);
    // A foreground agent is counted too (#768), so "background" would be too narrow.
    bgChip.title = `Running beside the conversation: ${words.join(', ')}`;
    detailEl.appendChild(bgChip);
  }
  // IDE emulation, next to the state it qualifies (#321). It sat in every pane's bar, where four
  // panes drew four identical marks; here it appears once per session, in the row that already
  // carries the session's other badges.
  // Something OUTSIDE Switchboard is running this session (#172). Worth a mark of its own because the
  // two rows are otherwise identical: the CLI writes the same auto-title into a background agent's
  // transcript and into the interactive session working on the same topic, so "which of these two can I
  // open?" has no visible answer without it. It is also the reason a resume here will be refused.
  const liveOwner = typeof liveOwnerFor === 'function' ? liveOwnerFor(session.sessionId) : null;
  if (liveOwner) {
    const chip = document.createElement('span');
    chip.className = 'session-detail-pill session-elsewhere-chip';
    chip.textContent = liveOwner.kind === 'background' ? 'Agent' : 'Elsewhere';
    // The pid on EITHER kind (#606), and the tooltip no longer says the session cannot be resumed
    // here (#607). Both halves were wrong for the same reason: a background agent was believed to
    // have no pid worth naming and no way out but a fork. It can carry one, and where it does the
    // conflict dialog offers to stop it — so this said no to something the app now does.
    const ownerPid = liveOwner.pid ? ` (pid ${liveOwner.pid})` : '';
    const where = liveOwner.kind === 'background'
      ? `Running as a background agent${ownerPid}`
      : `Running in another terminal${ownerPid}`;
    chip.title = liveOwner.canStop
      ? `${where}. Opening it here asks whether to fork a copy, resume anyway, or stop that process.`
      : `${where}. Opening it here asks whether to fork a copy or resume anyway.`;
    detailEl.appendChild(chip);
  }
  // Provenance for a session that was imported into its backend's store rather than written there
  // (#552). Worth a mark because the app may hold the SAME work twice — once from the tool that wrote
  // it, once from the store somebody imported it into — and two identical rows under two backends read
  // as a bug until one of them says where it came from. Deliberately the plain `.session-detail-pill`
  // and nothing else: it is a hint on a row, not a state, so it must not compete with the chips beside
  // it that say what a session is DOING. The label comes off the row (the backend produced it), so
  // nothing here knows how any backend spells its import sources.
  if (session.importedFrom) {
    const importedChip = document.createElement('span');
    importedChip.className = 'session-detail-pill';
    importedChip.textContent = 'Imported';
    importedChip.title = `Imported from ${session.importedFrom}. The original may also be listed under `
      + 'its own backend.';
    detailEl.appendChild(importedChip);
  }
  // A session another session's agent started for a read-only review (spec 39). The same plain pill as
  // "Imported": a hint about where the row came from, not a state.
  if (session.spawnKind === 'review') {
    const reviewChip = document.createElement('span');
    reviewChip.className = 'session-detail-pill session-review-chip';
    reviewChip.textContent = 'Review';
    reviewChip.title = 'Started by another session\'s agent for a read-only review.';
    detailEl.appendChild(reviewChip);
  }
  // A task another session's agent handed over (spec 41): the same plain pill, its own word. It works in a worktree of
  // its own, so the row also offers that worktree's changes and its removal (below).
  if (session.spawnKind === 'task') {
    const taskChip = document.createElement('span');
    taskChip.className = 'session-detail-pill session-review-chip session-spawn-task-chip';
    taskChip.textContent = 'Task';
    // The row stays in its worktree's block (E24), so it names the session that started it.
    const caller = session.spawnedBy && typeof sessionMap !== 'undefined' ? sessionMap.get(session.spawnedBy) : null;
    const callerName = caller ? (caller.name || caller.summary || '').trim() : '';
    taskChip.title = 'Started by ' + (callerName ? `“${callerName}”` : 'another session\'s agent')
      + ' for a task in a worktree of its own. Nothing is merged into the project.';
    detailEl.appendChild(taskChip);
  }
  // The caller's way to its tasks (spec 41 E24): their rows live in their worktrees' blocks, so the caller row counts them
  // and a click reveals the newest one there. The same plain pill, made clickable; nothing is moved or drawn twice.
  const startedTasks = typeof sidebarTaskChildIndex !== 'undefined' && sidebarTaskChildIndex.get(session.sessionId);
  if (startedTasks && startedTasks.length) {
    const tasksChip = document.createElement('span');
    tasksChip.className = 'session-detail-pill session-tasks-link-chip';
    tasksChip.textContent = startedTasks.length === 1 ? '1 task' : `${startedTasks.length} tasks`;
    // Reachable from the keyboard: Enter and Space are delegated like every other control on the row.
    if (typeof ariaButton === 'function') ariaButton(tasksChip, 'Show the newest task this session started');
    // Named by their worktrees, the name each block shows: a task's first prompt is the runner's preamble, not a title.
    const label = (t) => (typeof worktreeLabelOf === 'function' && worktreeLabelOf(t.projectPath)) || t.name || t.sessionId;
    tasksChip.title = 'Tasks this session started, each in a worktree of its own: '
      + startedTasks.map(label).join(', ') + '. Click to show the newest.';
    detailEl.appendChild(tasksChip);
  }
  if (typeof window.isMcpActiveForSession === 'function' && window.isMcpActiveForSession(session.sessionId)) {
    const ideChip = document.createElement('span');
    ideChip.className = 'session-detail-pill session-ide-chip';
    ideChip.textContent = 'IDE';
    ideChip.title = 'IDE Emulation is active. Go to Global Settings to disable.';
    detailEl.appendChild(ideChip);
  }
  if (health.state !== 'healthy') {
    const healthChip = document.createElement('button');
    healthChip.type = 'button';
    healthChip.className = `session-detail-pill session-health-chip ${health.className}`;
    healthChip.textContent = health.label;
    healthChip.title = 'Create handoff';
    healthChip.setAttribute('aria-label', `Create handoff for ${displayName}`);
    detailEl.appendChild(healthChip);
  }
  // Open-task badge — count of open/in-progress tasks anchored to this session.
  const openTaskCount = (window.tasksView && typeof window.tasksView.openTaskCount === 'function')
    ? window.tasksView.openTaskCount(session.sessionId) : 0;
  if (openTaskCount > 0) {
    const taskChip = document.createElement('button');
    taskChip.type = 'button';
    taskChip.className = 'session-detail-pill session-task-chip';
    taskChip.textContent = `${openTaskCount} ${openTaskCount === 1 ? 'Task' : 'Tasks'}`;
    taskChip.title = 'Open tasks for this session';
    taskChip.setAttribute('aria-label', `${openTaskCount} open tasks for ${displayName || session.sessionId}`);
    taskChip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof openTasksView === 'function') {
        openTasksView({ sessionId: session.sessionId }, 'Session · ' + (displayName || session.sessionId));
      }
    });
    detailEl.appendChild(taskChip);
  }

  // Staged prompts (#614) — what is waiting to be typed into this session, and the way to throw it away.
  // The same chip shape as the tasks badge above, because it answers the same kind of question: something
  // is attached to this session and has not happened yet. The count is all a row has space for, so the
  // click opens the review dialog, where the text is readable and the discard is a button.
  //
  // It also has a WAITING state, and that is not decoration. A staged prompt is held while the user has
  // something unsent in the session's own prompt line, and one of the things that dirties that line is an
  // arrow key — which the wheel produces over a full-screen TUI (`shell/prompt-queue.js` argues why the
  // arrows stay on that side). Held and silent, the chip is a count that never goes down for a reason
  // nothing on screen states; held and SAID, it names the two keys that release it.
  const stagedCount = typeof stagedPromptCountFor === 'function' ? stagedPromptCountFor(session.sessionId) : 0;
  if (stagedCount > 0) {
    const stagedHeld = typeof stagedPromptHeldByLine === 'function' && stagedPromptHeldByLine(session.sessionId);
    const stagedChip = document.createElement('button');
    stagedChip.type = 'button';
    // The waiting state is a MODIFIER on the chip's own class, never a class of its own: a bare
    // `<button>` inherits no styling at all (CLAUDE.md reflex 8), and a second full rule would be a
    // second place for the pill's shape to drift.
    stagedChip.className = 'session-detail-pill session-staged-chip'
      + (stagedHeld ? ' session-staged-chip-waiting' : '');
    stagedChip.textContent = stagedHeld ? `${stagedCount} Staged · held` : `${stagedCount} Staged`;
    stagedChip.title = stagedHeld
      ? `${stagedCount === 1 ? 'A prompt is' : `${stagedCount} prompts are`} staged and held: this session's`
        + ' own prompt line has something unsent in it. It goes in once you submit that line. Click to'
        + ' read or discard what is staged.'
      : stagedCount === 1
        ? 'A prompt is staged for this session — delivered when it is ready. Click to read or discard it.'
        : `${stagedCount} prompts are staged for this session. Click to read or discard them.`;
    stagedChip.setAttribute('aria-label',
      `${stagedCount} staged ${stagedCount === 1 ? 'prompt' : 'prompts'}${stagedHeld ? ', held by an unsent prompt line,' : ''}`
      + ` for ${displayName || session.sessionId}`);
    stagedChip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof reviewStagedPrompts === 'function') reviewStagedPrompts(session.sessionId);
    });
    detailEl.appendChild(stagedChip);
  }

  const showContextFill = typeof contextFillShown === 'function' ? contextFillShown() : true;
  const quietParts = getQuietDetailParts({
    timeLabel: timeStr,
    session,
    // The metrics ride along with a badge, and with a measured context fill that is shown (#620, E10a): the
    // fill text is one of those metrics, and a session at 40 % has no badge to bring it. With the fill text
    // switched off the row is back to "metrics with a badge". A backend that cannot measure the fill shows
    // neither — no numbers, no hint.
    includeMetrics: health.state !== 'healthy' || (showContextFill && !!session.contextFill),
    showContextFill,
  });
  const worktreeLabel = getWorktreeLabel(session);
  if (worktreeLabel) quietParts.push(worktreeLabel);
  if (typeof getSessionFilePanelSummary === 'function') {
    const fileSummary = getSessionFilePanelSummary(session.sessionId);
    if (fileSummary?.label) {
      quietParts.push(`${fileSummary.type === 'diff' ? 'Diff' : 'File'} ${fileSummary.label}`);
    }
  }
  if (quietParts.length > 0) {
    const quietLine = document.createElement('div');
    quietLine.className = 'session-quiet-details';
    quietLine.textContent = quietParts.join(' · ');
    // A fill from before a compaction explains itself on hover (#698); the text already says it is one.
    const fillNote = showContextFill && typeof contextFillNote === 'function' ? contextFillNote(session) : '';
    if (fillNote) quietLine.title = fillNote;
    detailEl.appendChild(quietLine);
  }


  if (session.type === 'terminal') {
    const badge = document.createElement('span');
    badge.className = 'terminal-badge';
    setIcon(badge, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>');
    summaryEl.prepend(badge);
  }
  info.appendChild(summaryEl);
  if (detailEl.children.length > 0) info.appendChild(detailEl);
  // Not on a copy inside another session's thread: while searching, the session has a row of its own.
  const hitLine = opts.ancestorCopy ? null : buildSearchHitLine(session.sessionId);
  if (hitLine) info.appendChild(hitLine);

  // Action buttons container
  const actions = document.createElement('div');
  actions.className = 'session-actions';

  const stopBtn = document.createElement('button');
  stopBtn.className = 'session-stop-btn';
  stopBtn.title = 'Stop session';
  setIcon(stopBtn, '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>');

  const archiveBtn = document.createElement('button');
  archiveBtn.className = 'session-archive-btn';
  archiveBtn.title = session.archived ? 'Unarchive' : 'Archive';
  setIcon(archiveBtn, ICONS.archive(16));

  const forkBtn = document.createElement('button');
  forkBtn.className = 'session-fork-btn';
  forkBtn.title = 'Fork session';
  setIcon(forkBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M8 3h-5v5"/><path d="M21 3l-7.536 7.536a5 5 0 0 0-1.464 3.534v6.93"/><path d="M3 3l7.536 7.536a5 5 0 0 1 1.464 3.534v.93"/></svg>');

  const jsonlBtn = document.createElement('button');
  jsonlBtn.className = 'session-jsonl-btn';
  jsonlBtn.title = 'View messages';
  setIcon(jsonlBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z"/><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1"/></svg>');

  const copyIdBtn = document.createElement('button');
  copyIdBtn.className = 'session-copy-id-btn';
  copyIdBtn.title = 'Copy session ID';
  setIcon(copyIdBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>');

  const tagsBtn = document.createElement('button');
  tagsBtn.className = 'session-tags-btn';
  tagsBtn.title = 'Edit tags';
  setIcon(tagsBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.2" fill="currentColor" stroke="none"/></svg>');

  const timelineBtn = document.createElement('button');
  timelineBtn.className = 'session-timeline-btn';
  timelineBtn.title = 'View timeline';
  setIcon(timelineBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6v6l4 2"/><circle cx="12" cy="12" r="9"/></svg>');

  const launchConfigBtn = document.createElement('button');
  launchConfigBtn.className = 'session-launch-config-btn';
  launchConfigBtn.title = 'Resume with config';
  setIcon(launchConfigBtn, ICONS.launchConfig(14));

  const handoffBtn = document.createElement('button');
  handoffBtn.className = 'session-handoff-btn';
  handoffBtn.title = 'Create handoff';
  setIcon(handoffBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/><path d="M5 3h14a2 2 0 0 1 2 2v14l-4-3H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/></svg>');

  // Detached (#2): this session renders in a window of its own, so the row cannot open it — a click
  // raises that window instead. The button is the way to take it back (#315); without it the only way
  // was to find the window and close it.
  if (typeof window.isSessionDetached === 'function' && window.isSessionDetached(session.sessionId)) {
    item.classList.add('is-detached');
    const reattachBtn = document.createElement('button');
    reattachBtn.className = 'session-reattach-btn';
    reattachBtn.title = 'Bring back to this window';
    // Offered whether or not the session still has a process (#332). It used to be disabled without
    // one, because main refused that move — and a session whose process ended stays marked detached
    // until its window closes (spec 17 §5), so the row's only remaining exit was to go and close that
    // window, which took every live session in it along. The move works now and starts nothing: the
    // main window shows it as a dormant tab in panes mode, and lists it in the sidebar either way.
    setIcon(reattachBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14l-4-4 4-4"/><path d="M5 10h9a5 5 0 0 1 5 5v4"/></svg>');
    actions.appendChild(reattachBtn);
  }

  actions.appendChild(stopBtn);
  actions.appendChild(copyIdBtn);
  // Tags hang on the sessionId, which a terminal row has too — so this sits with the other
  // labelling actions, above the guard, not with the ones that open a transcript.
  actions.appendChild(tagsBtn);
  if (session.type !== 'terminal') {
    // Always offered. It used to appear only once the session was judged unhealthy, which meant you
    // discovered the feature the day the app started nagging you — and could not reach it at the moment
    // it is worth most: deliberately handing over at a clean breakpoint, before a session gets expensive.
    // The RECOMMENDATION still shows, as emphasis on the button (and in the health chip beside it); the
    // button's existence was never the signal.
    if (health.state !== 'healthy') handoffBtn.classList.add('recommended');
    handoffBtn.title = health.state !== 'healthy'
      ? `Create handoff — ${health.label}`
      : 'Create handoff';
    actions.appendChild(handoffBtn);

    // Only offer Fork where the backend can actually do it. Offering it anyway does NOT degrade into
    // "nothing happens" — it launches a fresh, empty session that has no relation to the one the user
    // forked, which is worse than not offering it at all.
    // `getBackend` and `sessionBackendId` live in the same file, so the second guard only fires if the
    // registry is missing — and then `getBackend` is gone too and this is already null. Naming Claude
    // there decided Fork's visibility from a backend the session may not be (#225).
    const sessionBackend = typeof getBackend === 'function'
      ? getBackend(typeof sessionBackendId === 'function' ? sessionBackendId(session) : '')
      : null;
    // A profile runs the claude binary, so it forks like Claude. An unknown backend (a row from a
    // backend that is no longer registered) is assumed not to fork.
    const canFork = sessionBackend
      ? (sessionBackend.isProfile ? true : sessionBackend.supportsFork === true)
      : false;
    // A withheld Fork says why (#446). It used to be silently absent, which reads as a missing feature
    // rather than one this backend does not have — and the user had no way to find out which.
    //
    // The button itself, not a marker of its own: it inherits `.session-fork-btn`, including the rule
    // that hides it on a terminal row. The reason comes off the descriptor (`capabilities.fork`, #439),
    // so the renderer holds no sentence about any one backend.
    //
    // `aria-disabled`, NOT the `disabled` attribute, and that is the whole point of the control. The
    // explanation is a HOVER affordance — the row's CSS tooltip (`[data-tooltip]::after`, filled from
    // `title` by syncTitleToTooltip) — and a disabled control is a dead surface for hover-driven UI:
    // it takes no pointer events, so a button that only speaks when hovered would stay silent. It
    // therefore stays a live control and its click is refused instead, by the delegated handler in
    // sidebar-events.js matching `:not([aria-disabled="true"])`.
    //
    // An unknown backend still gets NOTHING. Without a descriptor there is no name and no reason, and a
    // sentence about a backend that is no longer registered would be invented rather than read.
    if (!canFork && sessionBackend) {
      const answer = (sessionBackend.capabilities && sessionBackend.capabilities.fork) || null;
      const note = answer && answer.note ? ` — ${answer.note}` : '';
      const label = sessionBackend.label || 'This backend';
      forkBtn.setAttribute('aria-disabled', 'true');
      forkBtn.classList.add('session-fork-off');
      forkBtn.title = `${label} cannot fork a session${note}`;
      forkBtn.setAttribute('aria-label', forkBtn.title);
    }
    if (canFork || sessionBackend) actions.appendChild(forkBtn);
    actions.appendChild(timelineBtn);
    actions.appendChild(jsonlBtn);
    // "Resume with config" sits next to the other session-starting actions; Archive is the odd one out
    // (it removes the row), so it goes last, away from the buttons that launch something.
    actions.appendChild(launchConfigBtn);
    // Open in the other view (#670): a dormant session opens there, a running one is stopped and opened there
    // in the same tab (`switchSessionView` in dialogs.js, which refuses a busy one and asks first). Its icon is
    // the view it switches TO. Built for every pair row that is not detached, whether or not it has a process:
    // the row is not rebuilt when a session starts or exits, and the click decides from the state it finds.
    if (view && !(typeof window.isSessionDetached === 'function' && window.isSessionDetached(session.sessionId))) {
      const viewSwitchBtn = document.createElement('button');
      viewSwitchBtn.className = 'session-view-switch-btn';
      viewSwitchBtn.title = view.inGui ? 'Open in terminal' : 'Open in GUI';
      viewSwitchBtn.setAttribute('aria-label', viewSwitchBtn.title);
      setIcon(viewSwitchBtn, view.inGui ? VIEW_ICON_TERMINAL_14 : VIEW_ICON_GUI_14);
      actions.appendChild(viewSwitchBtn);
    }
    // A task's worktree (spec 41 T8): what it changed, in the session's Changes window, and the removal of the checkout.
    // The branch always stays. Main refuses a session that does not work in a worktree the app made.
    if (session.spawnKind === 'task') {
      const changesBtn = document.createElement('button');
      changesBtn.className = 'session-task-changes-btn';
      changesBtn.title = 'Open the task\'s changes';
      changesBtn.setAttribute('aria-label', changesBtn.title);
      setIcon(changesBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M5 8h4"/><path d="M7 6v4"/><path d="M15 16h4"/></svg>');
      actions.appendChild(changesBtn);
      const removeWtBtn = document.createElement('button');
      removeWtBtn.className = 'session-task-remove-wt-btn';
      removeWtBtn.title = 'Remove the task\'s worktree (the branch stays)';
      removeWtBtn.setAttribute('aria-label', removeWtBtn.title);
      setIcon(removeWtBtn, '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/></svg>');
      actions.appendChild(removeWtBtn);
    }
    actions.appendChild(archiveBtn);
  }

  row.appendChild(indicators);
  row.appendChild(info);
  row.appendChild(actions);
  item.appendChild(row);

  // The collapsed thread of idle ancestors this session folded (#193 — Model A: they fold under the head,
  // not as separate rows). Suppressed when this row is itself an ancestor inside another thread (no recursion).
  if (!opts.noLineageThread && typeof buildLineageThread === 'function') {
    const thread = buildLineageThread(session);
    if (thread) item.appendChild(thread);
  }

  // Tag chips (renders synchronously from the bookmarks-tags cache).
  window._decorateSessionItem?.(item, session);

  // Button semantics for the row (#218 opt6): the click/keyboard activation comes from the delegated
  // listener on sidebarContent, so only the ARIA state is set here, at build time, where morphdom keeps
  // it. A row under a missing project is neutralised by the slim rebind pass (it must not open).
  ariaButton(item, 'Open ' + (displayName || session.sessionId));

  return item;
}

function positionPopover(popover, anchorEl) {
  document.body.appendChild(popover);
  const rect = anchorEl.getBoundingClientRect();
  const popoverHeight = popover.offsetHeight;
  if (rect.bottom + 4 + popoverHeight > window.innerHeight) {
    popover.style.top = (rect.top - popoverHeight - 4) + 'px';
  } else {
    popover.style.top = (rect.bottom + 4) + 'px';
  }
  popover.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - popover.offsetWidth - 8)) + 'px';

  function onClickOutside(e) {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.remove();
      document.removeEventListener('mousedown', onClickOutside);
    }
  }
  setTimeout(() => document.addEventListener('mousedown', onClickOutside), 0);
}

function startRename(summaryEl, session) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-rename-input';
  // The CLEANED form, which is what the row shows (line 54) and what the header and the pane bar edit
  // (#358). It used to prefill the raw value, so opening the rename changed the text in front of the
  // user — and the comparison in `resolveRenameTarget` then never matched, so confirming without
  // editing anything stored the cleaned string as a MANUAL name and switched the automatic title off.
  const display = (value) => (typeof cleanDisplayName === 'function' ? cleanDisplayName(value) : value) || '';
  // `summaryRaw` before `summary` (#229): not the borrowed label — an edited prefill is STORED as this
  // session's manual name.
  input.value = display(session.name || session.aiTitle || session.summaryRaw || session.summary);

  summaryEl.replaceWith(input);
  input.focus();
  input.select();

  const save = async () => {
    // The SAME source as the prefill, or #358 comes back for a borrowed row (#229): the box would show
    // `/clear` while the comparison used `↳ Parent`, so confirming without editing anything stored
    // `/clear` as a manual name and switched the automatic title off for good.
    const fallback = display(session.aiTitle || session.summaryRaw || session.summary);
    // The answer is the name it has now: without one of its own the session takes the CLI's title again (#961).
    const { name: nameToSave } = await window.api.renameSession(session.sessionId, resolveRenameTarget(input.value, fallback));
    session.name = nameToSave;

    const newSummary = document.createElement('div');
    newSummary.className = 'session-summary';
    // What the row SHOWS is the label again, which for a borrowed row is the name it borrows — not the
    // `/clear` the comparison above needed. Painting `fallback` here would leave the row reading `/clear`
    // until the next render, i.e. undoing the borrow for anyone who opened the rename box and changed
    // their mind.
    newSummary.textContent = nameToSave || display(session.aiTitle || session.summary);
    // No per-node dblclick — the delegated listener on sidebarContent re-triggers rename (#218 opt6).
    input.replaceWith(newSummary);
  };

  input.addEventListener('blur', save);
  // Stop key events from bubbling to sidebarContent's delegated keyboard handler (the row is a
  // role="button" ancestor) / global shortcuts — otherwise Space (which activates a button-like element
  // on keyUP) ends the rename instead of inserting a space (issue #94).
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') {
      input.removeEventListener('blur', save);
      const restored = document.createElement('div');
      restored.className = 'session-summary';
      restored.textContent = session.name || session.aiTitle || session.summary;
      // No per-node dblclick — the delegated listener re-triggers rename (#218 opt6).
      input.replaceWith(restored);
    }
  });
  input.addEventListener('keyup', (e) => e.stopPropagation());
}
