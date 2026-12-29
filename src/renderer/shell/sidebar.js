// --- Sidebar rendering ---
// Depends on globals: sidebarContent, openSessions, activeSessionId, activePtyIds,
// launchPending, sessionMap, lastActivityTime, sortedOrder, searchMatchIds,
// searchMatchProjectPaths, showStarredOnly, showRunningOnly, showTodayOnly,
// visibleSessionCount, sessionMaxAgeDays, attentionSessions, responseReadySessions,
// sessionBusyState, cachedProjects, cachedAllProjects, gridCards, gridViewActive,
// sidebarProjectSecondLine, projectTagDisplayMap (app.js)
// Depends on: cleanDisplayName, formatDate, escapeHtml (utils.js), ICONS (icons.js),
// showSession (terminal-manager.js), confirmAndStopSession, pollActiveSessions,
// showNewSessionPopover, openSettingsViewer, showResumeSessionDialog,
// showJsonlViewer, showTimelineViewer, forkSession, openSession, loadProjects (app.js/dialogs.js)

// --- Sessions a process OUTSIDE Switchboard is running (#172) ------------------------------------
//
// Main polls the CLIs that can answer and broadcasts the list; this window holds the latest one and the
// row builder reads it while rendering. Held here rather than in app.js because the sidebar is what
// draws it, and it is a cache of someone else's fact — nothing in this window may add to it.
let liveOwnersBySession = new Map();

/**
 * Same answer as last time? A 45 s timer must not rebuild the sidebar for a list that has not moved.
 *
 * IT COMPARES WHAT THE ROW READS, and every field the row grows has to be added here. `canStop` (#607)
 * is the one that proves why: it flips on its own when the process behind an entry exits, while the
 * session, the kind and the pid all stay exactly as they were — so a comparison of the other three
 * reports "unchanged" and the tooltip goes on offering to stop a process that is gone.
 */
function sameLiveOwners(a, b) {
  if (a.size !== b.size) return false;
  for (const [id, entry] of a) {
    const other = b.get(id);
    if (!other || other.kind !== entry.kind || other.pid !== entry.pid) return false;
    if (!!other.canStop !== !!entry.canStop) return false;
  }
  return true;
}

function setLiveOwners(owners) {
  const next = new Map();
  for (const owner of owners || []) {
    if (owner && owner.sessionId) next.set(owner.sessionId, owner);
  }
  if (sameLiveOwners(liveOwnersBySession, next)) return;
  liveOwnersBySession = next;
  if (typeof refreshSidebar === 'function') refreshSidebar();
}

/** Who is running this session outside this app, or null. Read by the row builder and by nothing else. */
function liveOwnerFor(sessionId) {
  return liveOwnersBySession.get(sessionId) || null;
}

function slugId(slug) {
  return 'slug-' + slug.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function folderId(projectPath) {
  return 'project-' + projectPath.replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Is this project's "N older" fold open right now? Asked while the NEW sidebar is being built, so it
// reads the live DOM — the same place the toggle writes and preserveSidebarState carries across the
// morph, rather than a second copy of the fold state that could drift from it (#516).
function olderListIsShowing(fId) {
  const live = document.getElementById('older-list-' + fId);
  return !!live && live.style.display !== 'none';
}

// A session with a tab open, closed tabs excluded — the same test session navigation and the grid use
// when they read their order off the sidebar's rows.
function isOpenSession(sessionId) {
  const entry = openSessions.get(sessionId);
  return !!entry && !entry.closed;
}

// The one runtime snapshot builder lives in app.js (window.sessionRuntimeState, #260). This name is
// what the sidebar row + tabs call; keep it as a thin delegate so those callers are untouched.
function getSessionRuntimeState() {
  return window.sessionRuntimeState();
}

// The user's own name for the project if there is one, the two trailing path segments otherwise (#435) —
// the sidebar's own project headers pick their label through the same helper a few hundred lines below.
function getSessionProjectLabel(session) {
  if (!session.projectPath) return 'Other';
  const tail = session.projectPath.split('/').filter(Boolean).slice(-2).join('/');
  const custom = (typeof window.projectDisplayNameForSession === 'function')
    ? window.projectDisplayNameForSession(session) : '';
  return projectDisplayLabel(custom, tail);
}

function getAllRenderableSessions(projects) {
  const sessionsById = new Map();
  for (const project of projects) {
    for (const session of project.sessions || []) {
      sessionsById.set(session.sessionId, session);
    }
  }
  return [...sessionsById.values()];
}

function shortSessionLabel(session) {
  return cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId;
}

// The spring-cleaning dialog moved to shell/spring-cleaning.js (#218) — app.js opens it from the
// toolbar; nothing in this file ever called it.

/**
 * A row plus its discard × (#402).
 *
 * The × is a SIBLING of the row button, not a child: nesting one button inside another is invalid, and
 * the browser resolves it by moving the inner one out of the row entirely.
 */
function wrapInboxEntry(rowButton, dismissAttr, dismissTitle) {
  const entry = document.createElement('div');
  entry.className = 'attention-inbox-entry';
  entry.appendChild(rowButton);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'attention-inbox-dismiss';
  dismiss.setAttribute(dismissAttr, '');
  dismiss.title = dismissTitle;
  dismiss.setAttribute('aria-label', dismissTitle);
  dismiss.innerHTML = '&times;';
  entry.appendChild(dismiss);
  return entry;
}

function buildAttentionInbox(projects) {
  const items = getAttentionInboxItems(getAllRenderableSessions(projects), getSessionRuntimeState());
  // The recap of an absence is one entry among the rest (#402) — the inbox is already the one place that
  // answers "something wants you", and the recap was the only attention-shaped thing not using it.
  const recap = typeof awayRecapInboxEntry === 'function' ? awayRecapInboxEntry() : null;
  if (items.length === 0 && !recap) return null;

  const section = document.createElement('section');
  section.className = 'attention-inbox';
  section.setAttribute('aria-label', 'Sessions needing attention');

  const header = document.createElement('div');
  header.className = 'attention-inbox-header';
  header.innerHTML = `
    <span>Attention</span>
    <div class="attention-inbox-header-actions">
      ${/* The count is of SESSIONS waiting — with only a recap in the list, "0" is a true number and a
            confusing one, so it and the button that would focus nothing are left out together. */ ''}
      ${items.length ? `<span>${items.length}</span>
      <button type="button" class="attention-inbox-next-btn" title="Focus next session needing attention">Focus next</button>` : ''}
    </div>
  `;
  section.appendChild(header);

  const list = document.createElement('div');
  list.className = 'attention-inbox-list';

  if (recap) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'attention-inbox-item attention-recap-item status-needs-attention';
    const sessions = `${recap.sessionCount} session${recap.sessionCount === 1 ? '' : 's'} changed`;
    const meta = recap.waitingCount ? `${sessions} · ${recap.waitingCount} waiting on you` : sessions;
    button.innerHTML = `
      <span class="attention-inbox-status">Away</span>
      <span class="attention-inbox-title">While you were away</span>
      <span class="attention-inbox-meta">${escapeHtml(meta)}${recap.sinceText ? ' · ' + escapeHtml(recap.sinceText) : ''}</span>
    `;
    list.appendChild(wrapInboxEntry(button, 'data-recap-dismiss', 'Discard this recap'));
  }

  for (const { session, status } of items.slice(0, 8)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `attention-inbox-item ${status.className}`;
    button.dataset.sessionId = session.sessionId;

    const displayName = cleanDisplayName(session.name || session.aiTitle || session.summary) || session.sessionId;
    const modified = lastActivityTime.get(session.sessionId) || new Date(session.modified);
    const timeStr = formatDate(modified);
    button.innerHTML = `
      <span class="attention-inbox-status">${escapeHtml(status.label)}</span>
      <span class="attention-inbox-title">${escapeHtml(displayName)}</span>
      <span class="attention-inbox-meta">${escapeHtml(getSessionProjectLabel(session))} · ${escapeHtml(timeStr)}</span>
    `;
    // Dismissing settles the session without claiming it was read — see `dismissAttentionItem`.
    list.appendChild(wrapInboxEntry(button, 'data-inbox-dismiss', 'Dismiss without opening'));
  }

  if (items.length > 8) {
    const more = document.createElement('div');
    more.className = 'attention-inbox-more';
    more.textContent = `+ ${items.length - 8} more in project list`;
    list.appendChild(more);
  }

  section.appendChild(list);
  return section;
}

function buildSlugGroup(slug, sessions) {
  const group = document.createElement('div');
  const id = slugId(slug);
  const expanded = getExpandedSlugs().has(id);
  group.className = expanded ? 'slug-group' : 'slug-group collapsed';
  group.id = id;

  const mostRecent = sessions.reduce((a, b) => {
    const aTime = lastActivityTime.get(a.sessionId) || new Date(a.modified);
    const bTime = lastActivityTime.get(b.sessionId) || new Date(b.modified);
    return bTime > aTime ? b : a;
  });
  const displayName = cleanDisplayName(mostRecent.name || mostRecent.aiTitle || mostRecent.summary || slug);
  const mostRecentTime = lastActivityTime.get(mostRecent.sessionId) || new Date(mostRecent.modified);
  const timeStr = formatDate(mostRecentTime);

  const header = document.createElement('div');
  header.className = 'slug-group-header';

  const row = document.createElement('div');
  row.className = 'slug-group-row';

  const expand = document.createElement('span');
  expand.className = 'slug-group-expand';
  expand.innerHTML = '<span class="arrow">&#9654;</span>';

  const info = document.createElement('div');
  info.className = 'slug-group-info';

  const nameEl = document.createElement('div');
  nameEl.className = 'slug-group-name';
  nameEl.textContent = displayName;

  const hasRunning = sessions.some(s => activePtyIds.has(s.sessionId));

  const meta = document.createElement('div');
  meta.className = 'slug-group-meta';
  meta.innerHTML = `<span class="slug-group-dot${hasRunning ? ' running' : ''}"></span><span class="slug-group-count">${sessions.length} sessions</span> ${escapeHtml(timeStr)}`;

  const archiveSlugBtn = document.createElement('button');
  archiveSlugBtn.className = 'slug-group-archive-btn';
  archiveSlugBtn.title = 'Archive all sessions in group';
  archiveSlugBtn.innerHTML = ICONS.archive(14);

  info.appendChild(nameEl);
  info.appendChild(meta);
  row.appendChild(expand);
  row.appendChild(info);
  row.appendChild(archiveSlugBtn);
  header.appendChild(row);
  ariaButton(header, `Toggle ${displayName}`); // click/keyboard delegated in sidebar-events.js (#218 opt6)

  const sessionsContainer = document.createElement('div');
  sessionsContainer.className = 'slug-group-sessions';

  const promoted = [];
  const rest = [];
  for (const session of sessions) {
    if (activePtyIds.has(session.sessionId)) {
      promoted.push(session);
    } else {
      rest.push(session);
    }
  }

  if (promoted.length > 0) {
    group.classList.add('has-promoted');
    for (const session of promoted) {
      sessionsContainer.appendChild(buildSessionItem(session));
    }
    if (rest.length > 0) {
      const moreBtn = document.createElement('div');
      moreBtn.className = 'slug-group-more';
      moreBtn.id = 'sgm-' + id;
      moreBtn.textContent = `+ ${rest.length} more`;
      ariaButton(moreBtn, moreBtn.textContent); // click/keyboard delegated (#218 opt6)

      const olderDiv = document.createElement('div');
      olderDiv.className = 'slug-group-older';
      olderDiv.id = 'sgo-' + id;
      for (const session of rest) {
        olderDiv.appendChild(buildSessionItem(session));
      }

      sessionsContainer.appendChild(moreBtn);
      sessionsContainer.appendChild(olderDiv);
    }
  } else {
    for (const session of sessions) {
      sessionsContainer.appendChild(buildSessionItem(session));
    }
  }

  group.appendChild(header);
  group.appendChild(sessionsContainer);
  return group;
}

// Apply the active sidebar filters (pinned / running / today) to a session list.
function filterSidebarSessions(sessions) {
  let filtered = sessions;
  // Hide archived sessions unless the archive toggle is on (search deliberately
  // ignores the archive filter). The backend already drops archived sessions from
  // the default project list, but open/pending sessions can be re-injected into the
  // cache client-side (e.g. a just-created "New session" that was then archived),
  // which would otherwise leave them lingering greyed-out in the sidebar/folders.
  if (!showArchived && (typeof searchMatchIds === 'undefined' || searchMatchIds === null)) {
    filtered = filtered.filter(s => !s.archived);
  }
  if (showStarredOnly) filtered = filtered.filter(s => s.starred);
  if (showRunningOnly) filtered = filtered.filter(s => activePtyIds.has(s.sessionId));
  if (showTodayOnly) {
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    filtered = filtered.filter(s => {
      if (!s.modified) return false;
      const d = new Date(s.modified);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` === todayStr;
    });
  }
  return filtered;
}

// Running/pinned priority then recency — the canonical sidebar session order.
function sortSidebarSessions(sessions) {
  return [...sessions].sort((a, b) => {
    const aRunning = activePtyIds.has(a.sessionId) || launchPending(a.sessionId);
    const bRunning = activePtyIds.has(b.sessionId) || launchPending(b.sessionId);
    const aPri = (a.starred && aRunning ? 3 : aRunning ? 2 : a.starred ? 1 : 0);
    const bPri = (b.starred && bRunning ? 3 : bRunning ? 2 : b.starred ? 1 : 0);
    if (aPri !== bPri) return bPri - aPri;
    return new Date(b.modified) - new Date(a.modified);
  });
}

// Process a project's sessions: filter, sort, slug-group, order, and truncate.
// Returns { filtered, visible, older, reviewIndex, sortOrderEntry } or null if project should be skipped.
function processProjectSessions(project, resort) {
    let filtered = filterSidebarSessions(project.sessions);
    // Subagents are rendered nested under their parent (or in the orphan
    // section) by buildSessionsList — keep them out of the flat top-level list.
    // While searching, keep them so a subagent match still surfaces as a hit.
    if (typeof searchMatchIds === 'undefined' || searchMatchIds === null) {
      filtered = filtered.filter(s => !s.parentSessionId);
      // #193 (Model A): an idle lineage ancestor folds under its descendant's thread expander instead of
      // showing as its own row. While searching, keep everything so a match still surfaces.
      if (typeof foldedAncestorIds === 'function') {
        const folded = foldedAncestorIds(filtered);
        if (folded.size) filtered = filtered.filter(s => !folded.has(s.sessionId));
      }
    }
    const anyFilterActive = showStarredOnly || showRunningOnly || showTodayOnly || searchMatchIds !== null;

    filtered = sortSidebarSessions(filtered);

    // Skip a project that has nothing to show. Counted over the top-level sessions
    // only, or a project whose payload is all subagent rows disappears entirely
    // (#173) — see projectHasNothingToRender.
    if (typeof projectHasNothingToRender === 'function' && projectHasNothingToRender({
      filteredCount: filtered.length,
      topLevelCount: project.sessions.filter(s => !s.parentSessionId).length,
      anyFilterActive,
      projectMatchedOnly: !!project._projectMatchedOnly,
    })) return null;

    // Slug grouping
    const slugMap = new Map();
    const ungrouped = [];
    for (const session of filtered) {
      if (session.slug) {
        if (!slugMap.has(session.slug)) slugMap.set(session.slug, []);
        slugMap.get(session.slug).push(session);
      } else {
        ungrouped.push(session);
      }
    }
    // An item is described here and BUILT later (#516). The split into visible/older happens below, and
    // most of a real sidebar lands in `older` — 65 of 74 rows in the measured instance — where it used to
    // be built and then hidden with `display: none`. Everything the sort and the split need is known
    // without a DOM node: the id morphdom keys on, the ids the row would carry, and the times.
    const allItems = [];
    for (const session of ungrouped) {
      const isRunning = activePtyIds.has(session.sessionId) || launchPending(session.sessionId);
      allItems.push({
        sortTime: new Date(session.modified).getTime(),
        pinned: !!session.starred,
        running: isRunning,
        id: 'si-' + session.sessionId,
        topLevelId: session.sessionId,
        sessionIds: [session.sessionId],
        build: () => buildSessionItem(session),
      });
    }
    for (const [slug, sessions] of slugMap) {
      const mostRecentTime = Math.max(...sessions.map(s => new Date(s.modified).getTime()));
      const hasRunning = sessions.some(s => activePtyIds.has(s.sessionId) || launchPending(s.sessionId));
      const hasPinned = sessions.some(s => s.starred);
      const single = sessions.length === 1;
      allItems.push({
        sortTime: mostRecentTime,
        pinned: hasPinned,
        running: hasRunning,
        // A slug GROUP carries the group's id and no session id of its own — the same as the element it
        // builds, which has no `data-session-id` for the subagent nesting or the older-archive to read.
        id: single ? 'si-' + sessions[0].sessionId : slugId(slug),
        topLevelId: single ? sessions[0].sessionId : null,
        sessionIds: sessions.map(s => s.sessionId),
        build: single ? () => buildSessionItem(sessions[0]) : () => buildSlugGroup(slug, sessions),
      });
    }

    // A review row nests under the session that asked for it (spec 39) — not while searching, like subagents. Done
    // before the sort and the split, because a running review makes its caller's item running.
    let reviewIndex = new Map();
    if ((typeof searchMatchIds === 'undefined' || searchMatchIds === null) && typeof nestReviews === 'function') {
      const nesting = nestReviews(allItems, new Map(filtered.map(s => [s.sessionId, s])),
        (id) => activePtyIds.has(id) || launchPending(id));
      allItems.splice(0, allItems.length, ...nesting.items);
      reviewIndex = nesting.index;
    }

    // Sort render items
    const prevEntry = sortedOrder.find(e => e.projectPath === project.projectPath);
    if (resort || !prevEntry) {
      allItems.sort((a, b) => {
        const aPri = (a.pinned && a.running ? 3 : a.running ? 2 : a.pinned ? 1 : 0);
        const bPri = (b.pinned && b.running ? 3 : b.running ? 2 : b.pinned ? 1 : 0);
        if (aPri !== bPri) return bPri - aPri;
        return b.sortTime - a.sortTime;
      });
    } else {
      const orderIndex = new Map(prevEntry.itemIds.map((id, i) => [id, i]));
      allItems.sort((a, b) => {
        const aPos = orderIndex.get(a.id);
        const bPos = orderIndex.get(b.id);
        if (aPos !== undefined && bPos !== undefined) return aPos - bPos;
        if (aPos === undefined && bPos !== undefined) return -1;
        if (aPos !== undefined && bPos === undefined) return 1;
        return b.sortTime - a.sortTime;
      });
    }

    // Truncate
    let visible = [];
    let older = [];
    if (searchMatchIds !== null || showStarredOnly || showRunningOnly || showTodayOnly) {
      visible = allItems;
    } else {
      let count = 0;
      // 0 = no limit for either dimension (#144).
      const unlimitedAge = sessionMaxAgeDays === 0;
      const ageCutoff = Date.now() - sessionMaxAgeDays * 86400000;
      for (const item of allItems) {
        const withinCount = visibleSessionCount === 0 || count < visibleSessionCount;
        const withinAge = unlimitedAge || item.sortTime >= ageCutoff;
        if (item.running || item.pinned || (withinCount && withinAge)) {
          visible.push(item);
          count++;
        } else {
          older.push(item);
        }
      }
    }

    if (typeof shouldRenderProjectGroup === 'function' && !shouldRenderProjectGroup({
      filteredCount: filtered.length,
      visibleCount: visible.length,
      olderCount: older.length,
      projectMatchedOnly: !!project._projectMatchedOnly,
      // Genuinely empty project (no sessions after backend filtering, nothing
      // truncated) with no active filter → keep it as an empty placeholder row.
      emptyPlaceholder: filtered.length === 0 && older.length === 0 && !anyFilterActive,
    })) {
      return null;
    }

    return {
      filtered, visible, older, reviewIndex,
      sortOrderEntry: { projectPath: project.projectPath, itemIds: allItems.map(item => item.id) },
    };
}

// The subagent tree (the caret, the nested rows, their expanded-state and colours, and the live badge
// hook window._updateSubagentLive) moved to shell/sidebar-subagents.js (#218).

// Build the sessions list DOM (shared between projects and worktrees).
// subagentIndex/projectPath are optional — when provided (and not searching),
// subagents render nested under their parent + an "Orphan subagents" section.
// knownSessionIds carries the project's full, unfiltered id set so the orphan section can tell a
// parent that is GONE from one that is merely filtered away (#247).
function buildSessionsList(fId, visible, older, subagentIndex, projectPath, knownSessionIds, reviewIndex) {
  const nestSubagents = subagentIndex && (typeof searchMatchIds === 'undefined' || searchMatchIds === null);
  const sessionsList = document.createElement('div');
  sessionsList.className = 'project-sessions';
  sessionsList.id = 'sessions-' + fId;
  for (const item of visible) {
    const element = item.build();
    sessionsList.appendChild(element);
    if (nestSubagents && item.topLevelId) appendSubagentChildren(element, item.topLevelId, subagentIndex);
    if (reviewIndex && item.topLevelId) appendReviewChildren(element, item.topLevelId, reviewIndex, nestSubagents ? subagentIndex : null);
  }
  if (older.length > 0) {
    // Same ▶/▼ caret as the subagent tree and the lineage thread (#193) — three expanders in one
    // list should not be three shapes. The count is stamped here and never recounted from the DOM:
    // appendSubagentChildren drops carets and containers into this very list as siblings, so
    // `children.length` is sessions + carets + containers (#249).
    const moreBtn = document.createElement('div');
    moreBtn.className = 'sidebar-children-caret sessions-more-toggle';
    moreBtn.id = 'older-' + fId;
    moreBtn.dataset.olderCount = String(older.length);
    // The label is its own span: the toggle rewrites it on every click, and an innerHTML rewrite of the
    // whole row would take the archive button with it.
    moreBtn.innerHTML = `<span class="caret-arrow">&#9654;</span> <span class="sessions-more-label">${older.length} older</span>`;
    moreBtn.setAttribute('aria-expanded', 'false');
    ariaButton(moreBtn, `${older.length} older sessions`); // click/keyboard delegated in sidebar-events.js (#218 opt6)
    // Archive the whole folded-away group without unfolding it first. Hidden until the row is hovered,
    // like the slug group's archive button — the toggle is the loud element in this row, not this.
    const archiveOlderBtn = document.createElement('button');
    archiveOlderBtn.className = 'sessions-more-archive-btn';
    archiveOlderBtn.title = 'Archive all older sessions';
    archiveOlderBtn.innerHTML = ICONS.archive(14);
    moreBtn.appendChild(archiveOlderBtn);
    const olderList = document.createElement('div');
    olderList.className = 'sessions-older';
    olderList.id = 'older-list-' + fId;
    olderList.style.display = 'none';
    // Folded away and nobody is reading it → build nothing (#516). Two things make it readable while
    // folded, and both keep the old behaviour exactly:
    //   - the user opened it, in which case the live list is already showing and preserveSidebarState
    //     re-opens the rebuilt one;
    //   - it holds a session that is OPEN. Session navigation and the grid derive their order from the
    //     sidebar's rows, folded ones included, so a missing row would silently reorder both.
    const holdsOpenSession = older.some(item => item.sessionIds.some(isOpenSession));
    if (olderListIsShowing(fId) || holdsOpenSession) {
      for (const item of older) {
        const element = item.build();
        olderList.appendChild(element);
        if (nestSubagents && item.topLevelId) appendSubagentChildren(element, item.topLevelId, subagentIndex);
        if (reviewIndex && item.topLevelId) appendReviewChildren(element, item.topLevelId, reviewIndex, nestSubagents ? subagentIndex : null);
      }
    } else {
      // The rows the fold would have held, for the one caller that reads them without opening it: the
      // group's own archive button. It archives what the sidebar folded away, and must not disagree
      // with it — so this is the same set, and only the entries that WOULD have been direct rows
      // (a slug group is not one, and was never archived from here either).
      olderList.dataset.deferred = '1';
      olderList.dataset.deferredSessionIds = older.map(item => item.topLevelId).filter(Boolean).join(' ');
    }
    sessionsList.appendChild(moreBtn);
    sessionsList.appendChild(olderList);
  }

  // Orphan subagents: children whose parent has no top-level session shown here.
  // Gated on showSubagentsOn (#231) too — the nested path (appendSubagentChildren) is not the only one
  // that renders subagent rows, so hiding subagents must cover the orphan group as well.
  if (nestSubagents && (typeof showSubagentsOn !== 'function' || showSubagentsOn())) {
    const topLevelIds = new Set([...visible, ...older].map(i => i.topLevelId).filter(Boolean));
    // Who belongs here and who is too old for it lives in sidebar-state.js (#247/#248) — the same
    // place the other "does this even render" decisions do, and the only one of them that is tested.
    const shown = orphanSubagents({
      subagentIndex,
      renderedParentIds: topLevelIds,
      knownSessionIds,
      maxAgeDays: typeof orphanSubagentMaxAgeDays === 'function' ? orphanSubagentMaxAgeDays() : 0,
      now: Date.now(),
    });
    if (shown.length > 0) {
      const orphanStateKey = 'orphanExpanded:' + (projectPath || fId);
      const expanded = localStorage.getItem(orphanStateKey) === '1';
      const orphanGroup = document.createElement('div');
      orphanGroup.className = 'sidebar-orphan-subagents' + (expanded ? '' : ' collapsed');
      const orphanLabel = document.createElement('div');
      orphanLabel.className = 'sidebar-orphan-label';
      orphanLabel.innerHTML = `<span class="orphan-caret">&#9656;</span> Orphan subagents <span class="orphan-count">${shown.length}</span>`;
      orphanLabel.addEventListener('click', () => {
        const isCollapsed = orphanGroup.classList.toggle('collapsed');
        localStorage.setItem(orphanStateKey, isCollapsed ? '0' : '1');
      });
      orphanGroup.appendChild(orphanLabel);
      for (const orphan of shown) orphanGroup.appendChild(buildSubagentItem(orphan));
      sessionsList.appendChild(orphanGroup);
    }
  }
  return sessionsList;
}

// The project second line (#741): a row under a MAIN project's header, never a worktree's. It carries the
// project's tags as coloured dots, each naming its tag on hover and nothing more — the filter bar is
// where a tag is clicked — and, at its end, the VCS branch/counts badge when that is on (#742; the header
// then drops its git button, see `headerLayout` in sidebar-vcs.js). Returns null when the setting is off
// or the line would be empty, so a project with nothing to show gets no blank row. It sits between the
// header and the sessions list, and folds with the header through `.project-header.collapsed ~ *` (#744).
function buildProjectSecondLine(projectPath) {
  if (typeof sidebarProjectSecondLine === 'undefined' || !sidebarProjectSecondLine) return null;
  const line = document.createElement('div');
  line.className = 'project-second-line';
  const tags = (typeof projectTagDisplayMap !== 'undefined' && projectTagDisplayMap.get(projectPath)) || [];
  if (tags.length) {
    const pickColor = (window.bookmarksTags && typeof window.bookmarksTags.pickColor === 'function')
      ? window.bookmarksTags.pickColor
      : () => '#61afef';
    const dots = document.createElement('span');
    dots.className = 'project-tag-dots';
    for (const { tag, color } of tags) {
      const dot = document.createElement('span');
      dot.className = 'session-tag-dot project-tag-dot';
      dot.style.background = color || pickColor(tag);
      dot.title = tag;
      dots.appendChild(dot);
    }
    line.appendChild(dots);
  }
  const pill = window.vcsView && typeof window.vcsView.secondLinePill === 'function'
    ? window.vcsView.secondLinePill(projectPath)
    : null;
  if (pill) line.appendChild(pill);
  return line.childNodes.length ? line : null;
}

// Build the project groups (with nested worktrees) into `container`, recording
// each project's item order into `newSortedOrder`.
function appendProjectGroups(container, projects, resort, newSortedOrder, { sortable = false } = {}) {
  // The pairing pattern is `shared/worktree-path.js` (#582): all three layouts, either separator. It used
  // to be a forward-slash-only literal here, so on Windows — where the projectPath is the backslash cwd
  // out of the transcript — nothing ever matched and no worktree was ever nested.
  const worktreeMap = new Map(); // parentPath → [worktreeProject, ...]
  const worktreeNames = new Map(); // worktree projectPath → its own name
  const worktreeSet = new Set();
  // #17: divider between the favorites block and the rest (favorites pinned on
  // top, not in the favorites-only filter).
  const showFavDivider = sortable
    && !(typeof favoritesOwnList !== 'undefined' && favoritesOwnList)
    && !(typeof showFavoritedProjectsOnly !== 'undefined' && showFavoritedProjectsOnly);
  let sawFavorite = false;
  let dividerDone = false;
  // The parent comes from `nestUnder` on the row (#596) — NOT `worktreeOf`, which is a different field on
  // a different payload (`unlistedProjects`, #583) and answers a different question. The renderer used to
  // derive it here and look
  // it up with `===`, which misses the same directory spelled two ways — and misses it silently, because
  // a worktree is skipped as a top-level group whether or not a parent was found. Main answers it now,
  // against the canonical path; the NAME is still asked here, which is a question about the spelling and
  // belongs where the spelling is.
  //
  // `worktreeLabelOf`, not `parseWorktreePath().name` (#586): a worktree of a worktree nests under the
  // top-most project, beside its own parent, so its name is what says where the checkout sits —
  // `agent-a / hotfix-1`. A one-level worktree gets exactly its own name, as before.
  for (const project of projects) {
    const label = worktreeLabelOf(project.projectPath);
    if (!label) continue;
    worktreeNames.set(project.projectPath, label);
    worktreeSet.add(project.projectPath);
    const parent = project.nestUnder;
    if (!parent) continue;   // parent not in this payload — hidden, or not listed. Same as before.
    if (!worktreeMap.has(parent)) worktreeMap.set(parent, []);
    worktreeMap.get(parent).push(project);
  }

  for (const project of projects) {
    // Skip worktree projects — they'll be rendered nested under their parent
    if (worktreeSet.has(project.projectPath)) continue;

    // Project-favorites filter: when active, only render favorited projects.
    if (typeof showFavoritedProjectsOnly !== 'undefined' && showFavoritedProjectsOnly && !project.favorited) continue;

    const result = processProjectSessions(project, resort);
    if (!result) continue;
    const { filtered, visible, older, subagentIndex, sortOrderEntry } = result;
    newSortedOrder.push(sortOrderEntry);
    const fId = folderId(project.projectPath);

    // Build DOM
    const group = document.createElement('div');
    group.className = 'project-group' + (project.missing ? ' missing' : '');
    group.id = fId;
    group.dataset.projectPath = project.projectPath;
    // Which side of the favorites divider the group is on — the manual-sort drag offers no drop across it (#772).
    if (project.favorited) group.dataset.favorited = '1';

    const header = document.createElement('div');
    header.className = 'project-header';
    header.id = 'ph-' + fId;
    const shortName = project.projectPath.split('/').filter(Boolean).slice(-2).join('/');
    const display = projectDisplayLabel(project.displayName, shortName);
    header.title = project.projectPath;
    const missingIcon = project.missing ? '<span class="project-missing-icon" role="button" tabindex="0" title="Unavailable — click to re-check (e.g. after mounting the drive)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span> ' : '';
    header.innerHTML = `<span class="arrow">&#9660;</span> ${missingIcon}<span class="project-name">${escapeHtml(display)}</span>`;
    ariaButton(header, `Toggle ${shortName} sessions`); // click/keyboard delegated in sidebar-events.js (#218 opt6)
    if (sortable) {
      const dragHandle = document.createElement('span');
      dragHandle.className = 'project-drag-handle';
      dragHandle.textContent = '⡀'; // ⠀-style grip (⠿)
      dragHandle.innerHTML = '<svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor"><circle cx="3.5" cy="3" r="1.3"/><circle cx="8.5" cy="3" r="1.3"/><circle cx="3.5" cy="7" r="1.3"/><circle cx="8.5" cy="7" r="1.3"/><circle cx="3.5" cy="11" r="1.3"/><circle cx="8.5" cy="11" r="1.3"/></svg>';
      dragHandle.title = 'Reorder (manual sort)';
      header.insertBefore(dragHandle, header.firstChild);
    }

    const tasksBtn = document.createElement('button');
    tasksBtn.className = 'project-tasks-btn';
    tasksBtn.title = 'Tasks & notes';
    tasksBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>';
    if (window.tasksView && typeof window.tasksView.projectTaskCount === 'function'
        && window.tasksView.projectTaskCount(project.projectPath) > 0) {
      tasksBtn.classList.add('has-tasks');
      tasksBtn.title = 'Tasks & notes — open tasks';
    }
    header.appendChild(tasksBtn);

    const bookmarksBtn = document.createElement('button');
    bookmarksBtn.className = 'project-bookmarks-btn';
    bookmarksBtn.title = 'Bookmarks';
    bookmarksBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
    if (window.bookmarksView && typeof window.bookmarksView.projectBookmarkCount === 'function'
        && window.bookmarksView.projectBookmarkCount(project.projectPath) > 0) {
      bookmarksBtn.classList.add('has-bookmarks');
      bookmarksBtn.title = 'Bookmarks — this project has bookmarks';
    }
    header.appendChild(bookmarksBtn);

    const favoriteBtn = document.createElement('button');
    favoriteBtn.className = 'project-favorite-btn' + (project.favorited ? ' favorited' : '');
    favoriteBtn.title = project.favorited ? 'Remove project from favorites' : 'Mark project as favorite';
    favoriteBtn.innerHTML = project.favorited
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
    // The favourite button goes BEFORE the project name, on the left — not into the button row
    // on the right, which is where every other project control lives.
    header.insertBefore(favoriteBtn, header.querySelector('.project-name'));

    // Project check, settings, the path of a missing project and archive all (shell/project-menu.js, #964).
    const moreBtn = document.createElement('button');
    moreBtn.className = 'project-more-btn';
    moreBtn.id = 'pm-' + fId; // keyed, so a changes button that comes or goes beside it never takes its node
    moreBtn.title = 'More';
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    setIcon(moreBtn, ICONS.more(16));
    header.appendChild(moreBtn);

    const newBtn = document.createElement('button');
    newBtn.className = 'project-new-btn';
    newBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
    newBtn.title = 'New session';
    header.appendChild(newBtn);

    const sessionsList = buildSessionsList(fId, visible, older, buildSubagentIndex(project.sessions), project.projectPath, buildKnownSessionIds(project.sessions), result.reviewIndex);

    // Whether this project starts folded — explicit toggle, missing path, search-matched-only, and the
    // age heuristic that now only runs in `auto` mode (#278). The decision itself is in sidebar-state.js
    // so both this site and the worktree one below cannot drift apart.
    if (typeof projectStartCollapsed === 'function' && projectStartCollapsed({
      explicit: getProjectCollapseState()[project.projectPath],
      missing: project.missing,
      projectMatchedOnly: project._projectMatchedOnly,
      filtersActive: searchMatchIds !== null || showStarredOnly || showRunningOnly,
      mostRecent: filtered[0]?.modified,
      mode: sidebarCollapseDefault,
      ageDays: sidebarCollapseAgeDays,
      now: Date.now(),
    })) {
      header.classList.add('collapsed');
    }

    group.appendChild(header);
    const secondLine = buildProjectSecondLine(project.projectPath);
    if (secondLine) group.appendChild(secondLine);
    group.appendChild(sessionsList);
    if (window.vcsView) window.vcsView.decorateHeader(header, group, sessionsList, project.projectPath, { mainProject: true });

    // The worktrees go into a fold of their own (#598). Appended straight into the session list they
    // landed AFTER the "N older" toggle: a sub-unit of the project read as part of that fold, and
    // expanding the fold pushed it down by however many sessions it had been hiding. The fold also
    // carries the count, which no surface answered before — an agent-driven checkout can hold many.
    const childWorktrees = worktreeMap.get(project.projectPath) || [];
    const wtList = document.createElement('div');
    wtList.className = 'worktree-fold-list';
    wtList.id = 'worktree-fold-list-' + fId;
    // A worktree with a running session is rendered BESIDE the fold, never inside it — the same split
    // `processProjectSessions` makes for sessions, where `item.running || item.pinned` goes into
    // `visible` and can never land in the "N older" bucket. Holding the fold open instead would have
    // been a rule a click could beat: the collapsed state is carried across every render, so one click
    // would have hidden a running worktree until its session ended.
    const wtRunning = document.createDocumentFragment();
    let wtNewest = null;
    for (const wt of childWorktrees) {
      const wtResult = processProjectSessions(wt, resort);
      if (!wtResult) continue;
      newSortedOrder.push(wtResult.sortOrderEntry);
      // Running items are never in `older`, so `visible` is the whole answer — and under an active
      // filter it is the unsplit set, which is the same answer.
      const wtIsRunning = wtResult.visible.some(item => item.running);
      // The fold's default reads the newest of what it will actually HOLD; a running worktree is not in it.
      const wtRecent = wtIsRunning ? null : wtResult.filtered[0]?.modified;
      if (wtRecent && (!wtNewest || new Date(wtRecent) > new Date(wtNewest))) wtNewest = wtRecent;

      // The name was parsed on the pass that built the map — every entry in it matched, so the split is
      // only the belt-and-braces fallback it always was. Both separators, since the path may be either.
      const wtName = worktreeNames.get(wt.projectPath) || wt.projectPath.split(/[\\/]/).filter(Boolean).pop();
      const wtFId = folderId(wt.projectPath);

      const wtGroup = document.createElement('div');
      // A worktree whose checkout is gone looks it (#679): the same dimming and marker a missing project gets,
      // no new-session button, and Delete becomes the clean-up of its history rather than a `git worktree
      // remove` against a directory that is not there.
      wtGroup.className = 'worktree-group' + (wt.missing ? ' missing' : '');
      wtGroup.id = wtFId;
      wtGroup.dataset.projectPath = wt.projectPath; // lets the delegated listener resolve the worktree (#218 opt6)

      const wtHeader = document.createElement('div');
      wtHeader.className = 'worktree-header';
      wtHeader.id = 'ph-' + wtFId;
      wtHeader.innerHTML = `<span class="worktree-branch-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8c0-2.76-2.46-5-5.5-5S2 5.24 2 8h2l1-1 1 1h4"/><path d="M13 7.14A5.82 5.82 0 0 1 16.5 6c3.04 0 5.5 2.24 5.5 5h-3l-1-1-1 1h-3"/><path d="M5.89 9.71c-2.15 2.15-2.3 5.47-.35 7.43l4.24-4.25.7-.7.71-.71 2.12-2.12c-1.95-1.96-5.27-1.8-7.42.35"/><path d="M11 15.5c.5 2.5-.17 4.5-1 6.5h4c2-5.5-.5-12-1-14"/></svg></span> ${wt.missing ? '<span class="project-missing-icon" role="button" tabindex="0" title="The checkout no longer exists — click to re-check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span> ' : ''}<span class="worktree-name">${escapeHtml(wtName)}</span>`;
      ariaButton(wtHeader, `Toggle ${wtName} worktree sessions`); // click/keyboard delegated (#218 opt6)

      const wtHideBtn = document.createElement('button');
      wtHideBtn.className = 'worktree-hide-btn';
      wtHideBtn.title = 'Hide worktree';
      wtHideBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
      wtHeader.appendChild(wtHideBtn);

      const wtDeleteBtn = document.createElement('button');
      wtDeleteBtn.className = 'worktree-delete-btn';
      wtDeleteBtn.title = wt.missing ? 'Its checkout is gone — clean up its history and config entry' : 'Delete worktree from disk';
      wtDeleteBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
      wtHeader.appendChild(wtDeleteBtn);

      const wtNewBtn = document.createElement('button');
      wtNewBtn.className = 'project-new-btn worktree-new-btn';
      wtNewBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><line x1="6" y1="2" x2="6" y2="10"/><line x1="2" y1="6" x2="10" y2="6"/></svg>';
      wtNewBtn.title = 'New session in worktree';
      if (!wt.missing) wtHeader.appendChild(wtNewBtn);

      const wtSessionsList = buildSessionsList(wtFId, wtResult.visible, wtResult.older, buildSubagentIndex(wt.sessions), wt.projectPath, buildKnownSessionIds(wt.sessions), wtResult.reviewIndex);
      wtSessionsList.className = 'worktree-sessions';

      // Auto-collapse worktree if stale — same decision as the project header above, and the same mode
      // gate (#278). A worktree keeps no explicit per-path state; its collapse survives a render through
      // morphdom, not through the store.
      if (typeof projectStartCollapsed === 'function' && projectStartCollapsed({
        filtersActive: searchMatchIds !== null || showStarredOnly || showRunningOnly,
        mostRecent: wtResult.filtered[0]?.modified,
        mode: sidebarCollapseDefault,
        ageDays: sidebarCollapseAgeDays,
        now: Date.now(),
      })) {
        wtHeader.classList.add('collapsed');
      }

      wtGroup.appendChild(wtHeader);
      wtGroup.appendChild(wtSessionsList);
      if (window.vcsView) window.vcsView.decorateHeader(wtHeader, wtGroup, wtSessionsList, wt.projectPath);
      (wtIsRunning ? wtRunning : wtList).appendChild(wtGroup);
    }

    // Where both halves go. Direct children only: `appendSubagentChildren` drops carets of its own into
    // this list and a querySelector would find one of those first. The orphan-subagents group is in the
    // list too and is appended last whether or not there is an older fold, so it is named here as well —
    // otherwise the worktrees landed before it in one shape and after it in the other.
    const wtBefore = Array.from(sessionsList.children).find(
      c => c.classList.contains('sessions-more-toggle') || c.classList.contains('sidebar-orphan-subagents'),
    ) || null;
    if (wtRunning.childNodes.length) sessionsList.insertBefore(wtRunning, wtBefore);

    if (wtList.children.length) {
      // It starts OPEN and collapses by the same staleness rule the worktree headers already use.
      // Nothing running is in here, so this decides about quiet worktrees only.
      const wtCollapsed = typeof projectStartCollapsed === 'function' && projectStartCollapsed({
        filtersActive: searchMatchIds !== null || showStarredOnly || showRunningOnly,
        mostRecent: wtNewest,
        mode: sidebarCollapseDefault,
        ageDays: sidebarCollapseAgeDays,
        now: Date.now(),
      });
      const wtCount = wtList.children.length;
      const wtLabel = `${wtCount} ${wtCount === 1 ? 'worktree' : 'worktrees'}`;
      const wtToggle = document.createElement('div');
      wtToggle.className = 'sidebar-children-caret worktree-fold-toggle' + (wtCollapsed ? '' : ' expanded');
      wtToggle.id = 'worktree-fold-' + fId;
      wtToggle.innerHTML = `<span class="caret-arrow">&#9654;</span> <span class="worktree-fold-label">${wtLabel}</span>`;
      wtToggle.setAttribute('aria-expanded', wtCollapsed ? 'false' : 'true');
      ariaButton(wtToggle, wtLabel);   // click/keyboard delegated in sidebar-events.js
      wtList.style.display = wtCollapsed ? 'none' : '';
      // BEFORE the "N older" toggle, so the fold of the project's own sessions stays last — and inside
      // `.project-sessions`, because it is part of the project's session list. A collapsed header hides
      // every sibling after it (`.project-header.collapsed ~ *`, #744), so a row placed between the
      // header and that list collapses with it too.
      sessionsList.insertBefore(wtToggle, wtBefore);
      sessionsList.insertBefore(wtList, wtBefore);
    }

    if (showFavDivider) {
      if (project.favorited) {
        sawFavorite = true;
      } else if (sawFavorite && !dividerDone) {
        const divider = document.createElement('div');
        divider.className = 'project-favorites-divider';
        divider.textContent = 'More projects';
        container.appendChild(divider);
        dividerDone = true;
      }
    }
    container.appendChild(group);
  }
}

// Does a dialog have the keyboard (#966)? `aria-modal` is what every dialog of this renderer carries (`test/dialog-modal-markup.test.js`).
// One on the page itself counts wherever the focus is: a click on its text puts the focus on <body>. One inside a view (the document
// viewer, or a popover, which is a dialog without being modal) counts only while it has the focus, or an open one in another tab would
// keep the terminal from getting it back.
function dialogHasKeyboard(focused) {
  return !!(focused && focused.closest && focused.closest('[role="dialog"], [aria-modal="true"]'))
    || !!document.querySelector('body > [aria-modal="true"], body > * > [aria-modal="true"]');
}

// Shared morphdom commit: re-apply active state, diff into the live sidebar
// (preserving collapse/expand state), persist sort order, rebind, restore focus.
function finalizeSidebar(newSidebar, projects, newSortedOrder) {
  // Re-apply active state — to EVERY row of that session, not the first one in document order: a lineage
  // ancestor renders a second row for the same session, and the copy can precede the real one (#289).
  if (activeSessionId) {
    for (const item of sessionRowEls(activeSessionId, newSidebar)) item.classList.add('active');
  }

  const glideAfter = typeof beginProjectGlide === 'function' ? beginProjectGlide(newSidebar) : null;
  morphdom(sidebarContent, newSidebar, {
    childrenOnly: true,
    // Every clause that used to sit here inline is `preserveSidebarState` in sidebar-state.js (#229) —
    // an anonymous callback inside the render could only be checked by driving the app, which is how the
    // one regression in it got as far as it did.
    onBeforeElUpdated: (fromEl, toEl) => (typeof preserveSidebarState === 'function'
      ? preserveSidebarState(fromEl, toEl)
      : true),
    getNodeKey(node) {
      return node.id || undefined;
    }
  });

  if (glideAfter) glideAfter();

  // Save the full sorted order (project order + item order) as source of truth
  sortedOrder = newSortedOrder;

  rebindSidebarEvents(projects);

  // Restore terminal focus after morphdom DOM updates, but not if the user is
  // interacting with an input/textarea (search box, rename input, etc.) or a dialog is open
  const ae = document.activeElement;
  const isUserTyping = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
  // Don't steal focus from a control the user tabbed to inside the sidebar
  // (buttons, headers via makeButtonLike) — re-focusing the terminal on every
  // status-tick re-render breaks keyboard navigation / a11y (issue #78).
  // Nor from an open menu (#964): it hangs on <body>, and its keys would go to the CLI, an Escape to a running turn.
  const sidebarFocused = ae && ae.closest && ae.closest('#sidebar, [role="menu"]');
  if (activeSessionId && openSessions.has(activeSessionId) && !isUserTyping && !sidebarFocused && !dialogHasKeyboard(ae)) {
    const focusEntry = openSessions.get(activeSessionId);
    if (focusEntry.terminal) focusEntry.terminal.focus();
  }
}

// Caller id -> the task rows it started, across every list of the payload (spec 41 E24), rebuilt on each render before any
// row is built; `buildSessionItem` reads it for the caller's "N tasks" chip and the reveal reads it on a click.
let sidebarTaskChildIndex = new Map();

function renderProjects(projects, resort, keepProjectOrder = false) {
  // A breadcrumb for a renderer stall report (shell/stall-report.js, #707).
  window.noteRendererWork?.('sidebar-render');
  sidebarTaskChildIndex = typeof taskChildIndexOf === 'function' ? taskChildIndexOf(projects) : new Map();
  // #277: gather the on-screen repo cwds during this render so main polls exactly what's visible.
  if (window.vcsView) window.vcsView.beginCollect();
  const newSidebar = document.createElement('div');
  const attentionInbox = buildAttentionInbox(projects);
  if (attentionInbox) newSidebar.appendChild(attentionInbox);

  // Sort project groups using sortedOrder as source of truth
  if (!resort && sortedOrder.length > 0) {
    const orderIndex = new Map(sortedOrder.map((e, i) => [e.projectPath, i]));
    projects = [...projects].sort((a, b) => {
      const aPos = orderIndex.get(a.projectPath);
      const bPos = orderIndex.get(b.projectPath);
      if (aPos !== undefined && bPos !== undefined) return aPos - bPos;
      if (aPos === undefined && bPos !== undefined) return -1;
      if (aPos !== undefined && bPos === undefined) return 1;
      return 0;
    });
  }
  // projects are now in the correct order (data order for resort, preserved order otherwise)

  // #17: apply the chosen project sort (favorites pin + activity/alpha/manual).
  if (typeof sortProjects === 'function') {
    projects = sortProjects(projects, { favoritesOwnList, projectSortMode, projectOrder });
    if (typeof applyProjectOrderHold === 'function') projects = applyProjectOrderHold(projects, resort && !keepProjectOrder);
  }
  sidebarContent.classList.toggle('sort-manual', typeof projectSortMode !== 'undefined' && projectSortMode === 'manual');

  const newSortedOrder = [];
  appendProjectGroups(newSidebar, projects, resort, newSortedOrder, { sortable: true });
  finalizeSidebar(newSidebar, projects, newSortedOrder);
  if (window.vcsView) window.vcsView.endCollect();
}

// --- In-place status patching (#80) ---
// Busy/idle/attention edges fire refreshSessionStatusViews for every session's
// activity; rebuilding the whole sidebar (buildSessionItem for every session +
// morphdom + rebind) per edge is constant load with many sessions. Patch the
// status-driven bits of the already-rendered DOM instead. Structural changes
// (sessions added/removed, renames, sort, filters) still use refreshSidebar().
// Returns false when a full rebuild is required (caller falls back).
const SESSION_STATUS_CLASSES = ['status-needs-attention', 'status-response-ready',
  'status-busy', 'status-running', 'status-exited', 'status-idle'];

function patchSidebarStatuses() {
  if (!sidebarContent || !sidebarContent.querySelector('.session-item')) return false;
  // The running filter changes list membership on status edges — needs a rebuild.
  if (showRunningOnly) return false;
  const runtime = getSessionRuntimeState();
  // The attention inbox isn't patched here (only session-item chips are). If its
  // membership or an entry's status changed on this status edge (a finished turn that asks a question a moment
  // later goes from Ready to Needs You while it stays in the box, #936), bail to the full refreshSidebar so the
  // inbox is rebuilt AND re-wired — otherwise items linger after being opened or
  // never appear in the timed modes (#92).
  if (typeof getAttentionInboxItems === 'function' && typeof cachedProjects !== 'undefined') {
    const want = getAttentionInboxItems(getAllRenderableSessions(cachedProjects), runtime)
      .slice(0, 8).map(i => `${i.session.sessionId} ${i.status.className}`).join(',');
    const have = Array.from(sidebarContent.querySelectorAll('.attention-inbox-item[data-session-id]'))
      .map(el => `${el.dataset.sessionId} ${SESSION_STATUS_CLASSES.find(c => el.classList.contains(c)) || ''}`).join(',');
    if (want !== have) return false;
  }
  for (const item of sidebarContent.querySelectorAll('.session-item[data-session-id]')) {
    const sid = item.dataset.sessionId;
    // These item-level classes still drive the row TEXT effects (the busy shimmer, the ready/attention
    // name colouring). The DOT no longer reads them — it carries status.className now (#254).
    item.classList.toggle('has-running-pty', activePtyIds.has(sid));
    item.classList.toggle('needs-attention', attentionSessions.has(sid));
    item.classList.toggle('response-ready', responseReadySessions.has(sid));
    item.classList.toggle('cli-busy', !!sessionBusyState.get(sid));
    // Subagent-activity overlay (#112): parent keeps its status, dot goes two-color.
    item.classList.toggle('subagent-active', subagentActiveSessions.has(sid));
    const dot = item.querySelector('.session-status-dot');
    if (item.dataset.subagent) continue; // subagent rows carry no status chip
    const session = sessionMap.get(sid);
    if (!session) {
      // The session dropped out of the map between renders. Clear its status rather than leaving the
      // last one asserted — a row still glowing needs-attention for a session nobody can look up (#258).
      item.classList.remove(...SESSION_STATUS_CLASSES);
      if (dot) dot.classList.remove(...SESSION_STATUS_CLASSES);
      continue;
    }
    const status = getSessionStatus(session, runtime);
    if (dot && !dot.classList.contains(status.className)) {
      dot.classList.remove(...SESSION_STATUS_CLASSES);
      dot.classList.add(status.className);
    }
    // Patched here as well as built in the row (#460): this path is what runs on a status edge, and a
    // rebuild is skipped whenever it succeeds — so a session that pairs with its record late would keep
    // a muted dot and a sentence that is no longer true.
    if (dot) {
      const noRecord = typeof noStoreRecordFor === 'function' ? noStoreRecordFor(sid) : null;
      dot.classList.toggle('status-unpaired', !!noRecord);
      if (noRecord) dot.title = noRecord;
      else dot.removeAttribute('title');
    }
    if (!item.classList.contains(status.className)) {
      item.classList.remove(...SESSION_STATUS_CLASSES);
      item.classList.add(status.className);
      const chip = item.querySelector('.session-status-chip');
      if (chip) {
        chip.className = `session-detail-pill session-status-chip ${status.className}`;
        chip.textContent = status.label;
      }
    }
  }
  for (const group of sidebarContent.querySelectorAll('.slug-group')) {
    const dot = group.querySelector('.slug-group-dot');
    // Copies excluded (#289): a running ancestor lives in whatever group its OWN row is in, and the copy
    // in this group's lineage thread would otherwise light up a group that has nothing running in it.
    if (dot) dot.classList.toggle('running',
      !!group.querySelector('.session-item.has-running-pty:not([data-ancestor-copy])'));
  }
  return true;
}

// The click wiring (rebindSidebarEvents), the drag scaffold it uses and the worktree-delete dialog
// moved to shell/sidebar-events.js (#218). finalizeSidebar calls it after every morphdom patch.
//
// The session row itself (buildSessionItem), its inline rename and positionPopover moved to
// shell/sidebar-session-row.js (#218). buildSessionsList above calls it.
