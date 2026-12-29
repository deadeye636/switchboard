// --- The session-lifecycle IPC listeners (#218, #228) ---
//
// The renderer's half of the main->renderer session protocol: terminal data, the MCP open-diff/open-file
// bridge, session detection and forking, process exit, terminal/session notices, structured attention
// signals, and the CLI busy-state spinner. Eleven window.api.on* listeners that translate a main event
// into renderer state. Came out of app.js.
//
// THE COUPLING IS ONE-WAY, and that is why this is a clean cut despite its size: the listeners CONSUME
// app.js — they read its state and call its functions — but app.js never calls back into this file (the
// listeners are reached only by main, over IPC). So unlike search-bar.js / native-notifications.js /
// sidebar-filters.js, there is nothing in app.js to guard: no app.js call site depends on a name declared
// here. It writes no app.js `let` either — it mutates the session Maps/Sets in place and calls functions.
//
// A PLAIN CLASSIC SCRIPT that LOADS AFTER app.js, and after the other after-app.js shell modules, because
// its handlers call into several of them at event time: attention-engine.js (setActivity, applyAttention,
// recordAttentionSignal — loaded before app.js) and away-overview-view.js (recordFileTouched — loaded
// after). All of those are
// call-time, inside the handler bodies, so load order only has to guarantee they exist by the first event,
// which "after app.js, events fire after boot" does. Registered before app.js the handlers would run into
// app.js state still in its TDZ; registered after, the state is bound.
//
// What it reaches into app.js at call time (read, or mutate a Map/Set in place; it rebinds no let):
//   openSessions, sessionMap, pendingSessions, launchExitedSessions, userStoppedSessions, activePtyIds
//   (session tables — `activePtyIds` since #514: the exit handler retracts the id main has just
//   reported dead, in the set every status surface reads, rather than waiting on the next poll),
//   activeSessionId, cachedAllProjects, cachedProjects, gridViewActive, sessionTimelineStore,
//   refreshSidebar, setActiveSession, trackActivity, dropTimeline, and the terminal-header DOM
//   handles (placeholder, terminalHeader, terminalHeaderName/PtyTitle, gridViewerCount) and
//   `refreshSessionHeaderChrome` for the facts that live in the name's tooltip (#358).
//   Cross-module: setActivity / applyAttention (shell/attention-engine.js), recordFileTouched
//   (shell/away-overview-view.js), classifyAttentionSignal (shared/attention-source.js),
//   rekeySavedOpenSessions (shell/session-restore.js, #669), rekeySessionSidebar (session/session-sidebar.js, #817).

// --- IPC listeners from main process ---

window.api.onTerminalData((sessionId, data) => {
  const entry = openSessions.get(sessionId);
  if (entry) {
    // PTY flow control: count received bytes; terminal-manager pauses the PTY
    // when too much output is in flight and resumes once xterm caught up (#81).
    if (typeof flowTrackReceived === 'function') flowTrackReceived(sessionId, data.length);
    let buf = terminalWriteBuffers.get(sessionId);
    if (!buf) {
      buf = { chunks: [], rafId: 0, timerId: 0, firstAt: 0 };
      terminalWriteBuffers.set(sessionId, buf);
    }
    buf.chunks.push(data);

    // DEC-2026 synchronized output is handled natively by xterm 6 (it defers painting
    // while ?2026h is active and flushes atomically on ?2026l). No app-level sync
    // buffering needed: the old syncDepth guard was redundant and mis-counted mixed
    // ?2026h/l markers landing in one coalesced IPC chunk, sticking syncDepth > 0 and
    // holding data until a 500 ms timeout — which left the prompt/status blank (#85).
    // Just coalesce the writes; xterm keeps redraws atomic. The coalescing waits for the stream to
    // settle rather than firing on the next frame, so a redraw the PTY split across several reads is
    // written whole. A completed frame that visibly parks the cursor at column 1 is held until its
    // separate correction arrives or a bounded timeout expires — see terminal-manager.js (#513).
    scheduleFlush(sessionId, buf);
  }
  // Update last activity time (noise-filtered)
  trackActivity(sessionId, data);
});

// Track files the agent touches so the "while you were away" recap can list
// them. These are additive listeners alongside file-panel.js's own handlers.
window.api.onMcpOpenDiff((sessionId, _diffId, data) => {
  recordFileTouched(sessionId, data && data.oldFilePath, 'diff');
});
window.api.onMcpOpenFile((sessionId, data) => {
  recordFileTouched(sessionId, data && data.filePath, 'open');
});

// Re-show the recap when the OS window regains focus for the active session.
window.addEventListener('focus', () => {
  if (!gridViewActive && activeSessionId && openSessions.has(activeSessionId)) {
    handleSessionViewed(activeSessionId);
  }
});

window.api.onSessionDetected((tempId, realId) => {
  const entry = openSessions.get(tempId);
  if (!entry) return;

  entry.session.sessionId = realId;
  if (activeSessionId === tempId) setActiveSession(realId);

  // Re-key in openSessions
  openSessions.delete(tempId);
  openSessions.set(realId, entry);
  // The history moved in the RECORD when main re-keyed it (#396); this window drops its copy so the
  // next read fetches the moved one rather than trusting a locally patched duplicate.
  dropTimeline(sessionTimelineStore, tempId);
  dropTimeline(sessionTimelineStore, realId);

  // The header shows the id in the name's tooltip since #358, so a new id is a tooltip refresh rather
  // than a write into a span of its own.
  terminalHeaderName.textContent = 'New session';
  window.refreshSessionHeaderChrome?.();

  // Refresh sidebar to show the new session, then select it
  loadProjects().then(() => {
    const rows = sessionRowEls(realId);
    if (rows.length) {
      document.querySelectorAll('.session-item.active').forEach(el => el.classList.remove('active'));
      for (const item of rows) item.classList.add('active');
    }
  });
  pollActiveSessions();
});

// The status this window keeps per session, moved with a re-key (#650): busy, attention and its reason,
// ready, subagent activity, the last output and the turn stamps. Left on the retired id, the row under the
// new one read idle and unflagged until the next edge, and the old entries could never be cleared because
// nothing names that id again. Status maps are filled by events whether or not this window holds the
// session, so this runs even where the rest of the re-key finds nothing to move.
//
// Where the new id already carries a value — a session this window saw before, resumed in place — the two
// are merged by kind: a timestamp keeps the later one, and a state keeps what the new id already says,
// since an edge under the new id is the newer report.
function rekeyStatusState(oldId, newId) {
  const stamps = [lastActivityTime, finishedAt];
  if (typeof turnStartedAt !== 'undefined') stamps.push(turnStartedAt);
  const later = (a, b) => (+a >= +b ? a : b);
  for (const map of [sessionBusyState, attentionReason, ...stamps]) {
    if (!map.has(oldId)) continue;
    if (!map.has(newId)) map.set(newId, map.get(oldId));
    else if (stamps.includes(map)) map.set(newId, later(map.get(newId), map.get(oldId)));
    map.delete(oldId);
  }
  for (const set of [attentionSessions, responseReadySessions, subagentActiveSessions]) {
    if (set.delete(oldId)) set.add(newId);
  }
}

// Move every piece of renderer state a session is keyed by onto its new id.
//
// Split out of the `session-forked` handler because that event reaches the MAIN window only — by
// design, since the sidebar and the badges live there (see `.claude/rules/main-process-windows.md`). A
// detached window learns about the move through `detached-session-rekeyed` instead, and used to do
// nothing with it beyond its own title: its `openSessions` and `sessionMap` stayed on the id the CLI
// had retired, so terminal output arriving under the new id found no entry and went nowhere (#348).
// One function, called by both, so the two windows cannot answer the same event differently.
//
// A MOUNTED TERMINAL IS NOT THE CONDITION (#514). `openSessions` holds the terminals this window has
// on screen; `sessionMap`, `pendingSessions`, `launchExitedSessions` and the pane tabs are keyed by the
// session id whether or not one is mounted. Refusing the whole re-key on a missing entry stranded all of
// those on an id the CLI had retired — and for a backend that adopts its own session id
// (`src/watch/adopt.js`: Codex, Pi, agy) main drops the launch id from `activeSessions` in the same
// breath, so no later `process-exited` can ever name that id again. The row then kept a Running this
// window had no way to retract: `getSessionStatus`'s last branch reads `pendingSessions` MINUS
// `launchExitedSessions`, and the exit marker was landing under the id main knows while the pending
// entry sat under the id it had retired. That branch is what the sidebar row, the tab strip dot and the
// grid card all read — the three surfaces #514's acceptance names — while the pane's placeholder asks
// `sessionIsLive` (`activePtyIds`) alone and therefore said, correctly, that nothing was running.
//
// So the entry gates only the half that IS about a mounted terminal. Returns false when this window
// holds nothing at all under the old id — the ordinary case for whichever window it is not in.
window.rekeySessionState = function (oldId, newId) {
  if (!oldId || !newId || oldId === newId) return false;
  rekeyStatusState(oldId, newId);
  // …and the saved restore set (#669), before the early return below: the blob can name a session this
  // window holds nothing for (it was saved at the last unload), and the rename is idempotent.
  if (typeof rekeySavedOpenSessions === 'function') rekeySavedOpenSessions(oldId, newId);
  if (typeof rekeySessionSidebar === 'function') rekeySessionSidebar(oldId, newId);
  const entry = openSessions.get(oldId);
  const pendingEntry = pendingSessions.get(oldId);
  // A re-key changes the identity of the mounted surface, not what the user is doing in it. In a
  // pipe-driven conversation `/clear` can move the session while the composer owns the caret; the
  // active-session and pane/file-panel updates below may move that caret as a side effect. Remember
  // that THIS view owned it and hand it back after every keyed surface has followed the new id.
  const refocusConversation = !!(entry && entry.conversation && entry.element
    && typeof entry.element.contains === 'function' && entry.element.contains(document.activeElement));
  // The control itself, not just "this view": a card's field, the log or an open document viewer gets the caret
  // back, not the composer that `conversation.focus()` would pick.
  const focusedBefore = refocusConversation ? document.activeElement : null;
  // The one record, wherever this window is holding it. It is the same object in all three maps by
  // construction — launchNewSession builds it once and puts that object into `sessionMap`, the pending
  // entry and the terminal entry (app.js) — so moving its id moves it for the sidebar row, the pending
  // row and the mounted terminal together.
  const session = (entry && entry.session) || sessionMap.get(oldId)
    || (pendingEntry && pendingEntry.session) || null;
  if (!entry && !pendingEntry && !session) return false;

  if (session) session.sessionId = newId;
  if (activeSessionId === oldId) setActiveSession(newId);

  if (entry) {
    openSessions.delete(oldId);
    openSessions.set(newId, entry);
  }
  // Same as above: the record already moved, so this window forgets both ids and re-reads on demand.
  dropTimeline(sessionTimelineStore, oldId);
  dropTimeline(sessionTimelineStore, newId);

  // Re-key file panel state for the new session ID
  if (typeof rekeyFilePanelState === 'function') rekeyFilePanelState(oldId, newId);
  window.browserPane?.rekey(oldId, newId); // #952

  // …and the staged prompts (#614). They are keyed by session id like everything else here, and a queue
  // left on the retired id is unreachable in both directions: no row prints its count, and no status edge
  // can ever name it again, so it would sit there for the life of the window.
  if (typeof rekeyStagedPrompts === 'function') rekeyStagedPrompts(oldId, newId);

  // …and the count of what runs in the background (#691, app.js). A long-lived shell may not change its count
  // again for the rest of the session, so a count left on the retired id would take the row's "◉ n" with it.
  if (typeof backgroundTaskCounts !== 'undefined' && backgroundTaskCounts.has(oldId)) {
    backgroundTaskCounts.set(newId, backgroundTaskCounts.get(oldId));
    backgroundTaskCounts.delete(oldId);
  }

  // …and the terminal's attention caption (#615). Same shape again: the container moves to the new id with
  // the entry above, so a caption left keyed on the retired one can never be reached by the keystroke that
  // is supposed to take it down — it would sit on that terminal for the life of the window.
  if (typeof rekeyTerminalAttentionNotice === 'function') rekeyTerminalAttentionNotice(oldId, newId);

  // …and the pane that renders it (#346). A pane tab's id is derived from the session id, so
  // without this the layout keeps naming the retired one: the pane shows its empty state and the
  // running session is re-adopted into whatever pane is active. Tabs mode needs nothing — its strip
  // is rendered straight from openSessions, which was re-keyed above.
  if (window.panesView) window.panesView.rekeySession(oldId, newId);

  // Re-key pending session to newId so sidebar item persists until DB has real data
  pendingSessions.delete(oldId);
  launchExitedSessions.delete(oldId); // the old id is retired; its marker must not outlive it
  if (pendingEntry) {
    // Re-key only: the pending shape is { session, projectPath, folder } with no
    // own sessionId field (the Map key carries it); session.sessionId was
    // already updated above (issue #75 — removed a dead write to a phantom field).
    pendingSessions.set(newId, pendingEntry);
  }
  sessionMap.delete(oldId);
  if (session) sessionMap.set(newId, session);
  if (refocusConversation) {
    const giveBack = () => {
      if (focusedBefore && focusedBefore.isConnected && entry.element.contains(focusedBefore)) {
        focusedBefore.focus({ preventScroll: true });
      } else {
        entry.conversation.focus();
      }
    };
    // First undo synchronous panel/chrome work performed by this re-key — only if it moved the caret.
    if (document.activeElement !== focusedBefore) giveBack();
    let superseded = false;
    const noteNewFocus = (event) => {
      if (!entry.element.contains(event.target)) superseded = true;
    };
    document.addEventListener('focusin', noteNewFocus, true);
    // panesView.rekeySession queues its rebuild above. That rebuild parks and re-adopts the container,
    // which makes Chromium drop a textarea's focus to body. Queue behind it, and only take the caret
    // back when the re-key left it nowhere (or it is still inside this same conversation). Remember
    // a later focus explicitly, because the pane rebuild can detach that other control and make body
    // active too; a caller that deliberately moved on after this function returned still wins.
    queueMicrotask(() => {
      document.removeEventListener('focusin', noteNewFocus, true);
      if (superseded || entry.closed || !entry.element.isConnected) return;
      const active = document.activeElement;
      if (active === focusedBefore) return;
      if (active === document.body || active == null || entry.element.contains(active)) giveBack();
    });
  }
  return true;
};

// Which sessions the CLI has named ITSELF, for the life of this window (#640). A store file appearing
// re-keys a session too, and that says nothing about whether the CLI can take a prompt yet — so the seed
// path asks this set rather than comparing ids, which cannot tell the two routes apart.
const announcedSessions = new Set();
window.sessionWasAnnounced = (sessionId) => announcedSessions.has(sessionId);

window.api.onSessionForked((oldId, newId, origin) => {
  // Recorded before the re-key can be refused: whether THIS window holds the session has no bearing on
  // whether the CLI announced it, and the window that launched it is the one waiting to seed.
  if (origin === 'announced') { announcedSessions.add(newId); announcedSessions.delete(oldId); }
  if (!window.rekeySessionState(oldId, newId)) return;

  // A fork moves the header onto the new id, which now lives in the name's tooltip (#358).
  window.refreshSessionHeaderChrome?.();

  loadProjects().then(() => {
    const rows = sessionRowEls(newId);
    if (rows.length) {
      document.querySelectorAll('.session-item.active').forEach(el => el.classList.remove('active'));
      for (const item of rows) item.classList.add('active');
      // The header name comes from the canonical row — every copy carries the same title, but reading the
      // one row that is definitely this session's own keeps the two in step (#289).
      const summary = (canonicalSessionRow(newId) || rows[0]).querySelector('.session-summary');
      if (summary) terminalHeaderName.textContent = summary.textContent;
    }
  });
  pollActiveSessions();
});

// Clear the main terminal area to the idle placeholder (no active session).
// Exposed for the panes close fallback: when the closed tab was the active one and
// no other remains, there is nothing left to switch to.
window.clearActiveTerminalView = function () {
  setActiveSession(null);
  terminalHeader.style.display = 'none';
  placeholder.style.display = '';
};

// The net under the spawn guard (#172): the resume DID start and died because something else is running
// the session. Main asked the CLI after the fact, so this arrives a moment after the exit banner — the
// same dialog the pre-spawn refusal opens, because to the user it is the same situation.
window.api.onResumeConflict((payload) => {
  if (payload && typeof window.showResumeConflict === 'function') window.showResumeConflict(payload);
});

// Sessions a process OUTSIDE Switchboard is running (#172). One list for the whole window; the sidebar
// reads it while rendering a row, so it is stored rather than pushed into the DOM from here.
window.api.onLiveOwners((owners) => {
  if (typeof setLiveOwners === 'function') setLiveOwners(owners);
});
// …and the list as it stands right now, because a window that opens (or reloads) between two ticks would
// otherwise show every row unmarked for up to a poll interval. It is the snapshot main already holds —
// asking cannot spawn a CLI.
if (window.api.getLiveOwners) {
  window.api.getLiveOwners()
    .then((owners) => { if (typeof setLiveOwners === 'function') setLiveOwners(owners); })
    .catch(() => { /* an older main process without the poller */ });
}

// Live sessions their backend has no record of, so no working/idle can be shown for them (#151, #460).
// Same two halves as the owners above, and for the same reason: main says it once, but the condition
// lasts as long as the session, so a window that opens or reloads has to be able to ASK. Without the
// second half the explanation would be gone for good after a reload — which is the shelf-life bug this
// issue is about, one layer down.
window.api.onStoreRecordNotices?.((list) => {
  if (typeof setStoreRecordNotices === 'function') setStoreRecordNotices(list);
});
if (window.api.getStoreRecordNotices) {
  window.api.getStoreRecordNotices()
    .then((list) => { if (typeof setStoreRecordNotices === 'function') setStoreRecordNotices(list); })
    .catch(() => { /* an older main process that does not publish it */ });
}

window.api.onProcessExited((sessionId, exitCode, how) => {
  const entry = openSessions.get(sessionId);
  const session = sessionMap.get(sessionId);
  const userStopped = userStoppedSessions.has(sessionId);
  userStoppedSessions.delete(sessionId);
  // This session had a process and no longer does (#290). The pending entry below is deliberately kept
  // for the relaunch, so this marker is what stops it from still reading as "starting" — see
  // launchPending() in app.js. Cleared again by the next poll that sees a live PTY under this id.
  launchExitedSessions.add(sessionId);
  // …and the set every surface actually asks "is it running" (#514). `activePtyIds` was written by the
  // POLL alone, so the pushed fact and the polled one answered the same question at two different
  // times: the sidebar row, the tab dot, the grid card and the pane placeholder all read this set, and
  // whichever of them repainted before the poll's answer came back kept a Running that main had already
  // retracted. This is not a second reading — it is main's answer landing in the one place the readings
  // come from, which is what `confirmAndStopSession` (app.js) already does for a user stop. The poll
  // still owns the set: it replaces it wholesale on the next tick, so a relaunch heals here too.
  activePtyIds.delete(sessionId);
  // …and anything staged for it goes with it (#614). A relaunch resumes into a different turn — often a
  // different conversation — so a prompt the user staged minutes ago must not be typed into it. Discarded
  // here rather than on the repaint, for the same reason the terminal branch below clears its flags here:
  // this is the lifecycle event, and the exit is a fact by the time it arrives.
  if (typeof discardStagedPromptsOnExit === 'function') discardStagedPromptsOnExit(sessionId);
  // …and the terminal's attention caption (#615), for every session rather than only the plain-terminal
  // branch below. A FLAG outliving a pty is deliberate — #259 keeps the row's state so a user can still
  // see what a session ended in the middle of — but a SENTENCE is a claim about now: "this session is
  // asking you something" over a dead pty is false, and there is nothing left to type an answer into. A
  // CLI session keeps its terminal mounted with the exit banner on purpose, so nothing else on the way
  // would take the caption down; it would sit over the banner until the user re-launched.
  if (typeof clearTerminalAttentionNotice === 'function') clearTerminalAttentionNotice(sessionId);
  // …and the "Needs You" flag, when the USER stopped the session (#898). #259 keeps the flag of a session that crashed
  // or ended while nobody was looking; a Stop is the user acting on this very session, and the question it was asking
  // died with its process. The same when the APP ended it (#943, `how.endedByApp`: a task cancelled, timed out or left by
  // its caller): nobody can answer that question any more. Only the flag and its reason: an unread reply and the finish
  // stamp are about what the session said, not about what it asked, and stay until the user opens it.
  if ((userStopped || (how && how.endedByApp)) && attentionSessions.delete(sessionId)) {
    attentionReason.delete(sessionId);
    for (const item of sessionRowEls(sessionId)) item.classList.remove('needs-attention');
    refreshSessionStatusViews();
  }
  // A view switch (#670, `switchSessionView` in dialogs.js) stopped this process to open the session again in
  // the other view, in the same tab or pane. It takes the exit from here: no banner, no "session ended", and
  // none of the tab closing a stop brings below. The closed entry is replaced by the reopen.
  if (typeof takeViewSwitchExit === 'function' && takeViewSwitchExit(sessionId)) {
    if (entry) entry.closed = true;
    pollActiveSessions();
    return;
  }
  if (entry) {
    entry.closed = true;
    // 'exited' is recorded by the PTY's own exit handler in main (#396) — it knows the code and it knows
    // the id the session ended under, which is not always the id this window opened it with.
    // Write a visible exit banner so the user can see when the process ended
    // and read any error output it printed (claude / devbox / shell stderr).
    // Without this, a fast-failing pre-launch command would tear down the
    // terminal before the user could read the error. Skip it for a deliberate
    // stop/archive — the "re-click to relaunch" hint is misleading there.
    if (entry.conversation) {
      // A session without a terminal (#568) says it ended in its own view, and the view stops showing it
      // as working — there is no banner to write and no PTY behind it any more.
      entry.conversation.markExited(userStopped ? 0 : exitCode);
    } else if (!userStopped) {
      try {
        const colour = exitCode === 0 ? '\x1b[2m' : '\x1b[33m';
        entry.terminal.write(
          `\r\n${colour}── session exited (code ${exitCode}) — re-click this session in the sidebar to relaunch, or click another to dismiss ──\x1b[0m\r\n`
        );
      } catch {}
    }
  }

  // Plain terminal sessions are ephemeral — destroy immediately and remove from
  // the sidebar. Claude sessions stay mounted (see below) so the user can read
  // the exit reason.
  if (session?.type === 'terminal') {
    if (entry) destroySession(sessionId);
    if (gridViewActive) {
      gridViewerCount.textContent = gridCards.size + ' session' + (gridCards.size !== 1 ? 's' : '');
    } else if (activeSessionId === sessionId) {
      setActiveSession(null);
      terminalHeader.style.display = 'none';
      placeholder.style.display = '';
    }
    pendingSessions.delete(sessionId);
    launchExitedSessions.delete(sessionId); // the row is gone entirely; nothing left to mark
    // A plain terminal is gone for good — it leaves the sidebar and sessionMap here, so this is the
    // lifecycle point that drops its attention state. The repaint no longer does (#259): a session that
    // stays mounted (Claude) keeps its flags until opened, but one that is fully removed can never be
    // opened to clear them, so they are cleared here instead.
    attentionSessions.delete(sessionId);
    attentionReason.delete(sessionId);
    responseReadySessions.delete(sessionId);
    sessionBusyState.delete(sessionId);
    finishedAt.delete(sessionId);
    if (typeof turnStartedAt !== 'undefined') turnStartedAt.delete(sessionId);
    for (const projList of [cachedProjects, cachedAllProjects]) {
      for (const proj of projList) {
        proj.sessions = proj.sessions.filter(s => s.sessionId !== sessionId);
      }
    }
    sessionMap.delete(sessionId);
    refreshSidebar();
    pollActiveSessions();
    return;
  }

  // Claude sessions: keep the terminal mounted with the exit banner visible so
  // the user can read what happened. Cleanup is deferred — openSession destroys
  // the closed entry when the user re-clicks the session (existing behavior).
  // If the session was pending (no .jsonl was written), leave the sidebar
  // entry in place too so the user has somewhere to relaunch from; it'll be
  // tidied up by the regular pending-reconciliation pass once it's clear no
  // real session file is coming.

  // A deliberately stopped session leaves the grid with its process (#130). One
  // that died on its own keeps its card, so the exit banner stays readable and the
  // session can be relaunched from it. destroySession drops the card and fixes the
  // header count; showGridView reflows the survivors into the freed slot.
  if (gridViewActive && userStopped) {
    destroySession(sessionId);
    showGridView();
  }

  if (gridViewActive) {
    gridViewerCount.textContent = gridCards.size + ' session' + (gridCards.size !== 1 ? 's' : '');
  }

  if (userStopped) {
    // Deliberate stop/archive: close the tab now (no timed auto-close, no banner).
    // closeTabNow shows what the active pane holds next; a no-op in grid, where the
    // stop/archive handlers manage the view themselves.
    if (typeof window.closeTabNow === 'function') window.closeTabNow(sessionId);
  } else if (typeof window.scheduleTabAutoClose === 'function') {
    // Panes mode: optionally auto-close the tab after the exit (setting-driven; the
    // scheduler no-ops in grid mode and honours the mode/delay from settings).
    window.scheduleTabAutoClose(sessionId, exitCode, !!(how && how.startFailed));
  }

  pollActiveSessions();
});

// --- Terminal notifications (iTerm2 OSC 9 — "needs attention") ---
// The OSC-9 regex now lives in public/attention-source.js (one source of truth,
// shared with the hook path). classifyAttentionSignal returns needs-attention for
// the four CLI notification types and ready for "waiting for your input".
window.api.onTerminalNotification((sessionId, message) => {
  applyAttention(sessionId, classifyAttentionSignal({ source: 'osc9', payload: message }));

  // Show in header if active
  if (sessionId === activeSessionId && terminalHeaderPtyTitle) {
    terminalHeaderPtyTitle.textContent = message;
    terminalHeaderPtyTitle.style.display = '';
  }
});

// --- Session notices (#151) ---
// Something the app knows about the session that the session itself cannot say — today: its backend has
// no record of it, so no busy/idle state can be shown. Deliberately a toast and NOT an attention signal:
// nothing is waiting for the user, and lighting the row up would be a lie of a different kind.
window.api.onSessionNotice((sessionId, message) => {
  if (!message || typeof showControlToast !== 'function') return;
  const session = sessionMap.get(sessionId);
  const name = session ? (session.name || session.aiTitle || session.summary || '') : '';
  showControlToast({ message: name ? `${name}: ${message}` : message, timeoutMs: 8000 });
});

// --- Structured attention signals from Claude Code hooks (spec 05) ---
// main.js already normalized the raw hook JSON via attention-source.js; trust it.
window.api.onAttentionSignal((signal) => {
  if (!signal || !signal.sessionId) return;
  applyAttention(signal.sessionId, {
    kind: signal.kind,
    reason: signal.reason,
    source: signal.source || 'hook',
    agentId: signal.agentId || null,
    agentType: signal.agentType || null,
  });
});

// --- CLI busy state (OSC 0 title spinner detection, store state, or exact backend lifecycle edge) ---
window.api.onCliBusyState((sessionId, busy, exact) => {
  if (exact) setExactActivity(sessionId, busy);
  else setActivity(sessionId, busy);
});

// --- The same facts, for a window that RENDERS a session without owning the inbox (#395) ---
//
// Only a window of its own ever receives this: main hears everything on the channels above and records
// there, so routing this one to it as well would double-record. The handler is record-only BY CONTRACT
// — that is what keeps the attention inbox singular, rather than a rule someone has to remember.
window.api.onTimelineSignal?.((sessionId, signal) => {
  recordAttentionSignal(sessionId, signal);
});
