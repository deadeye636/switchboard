// views/browser-pane.js — a session's built-in browser, shown in a pane (#952, spec 52).
//
// The page itself is a native view main lays over `.browser-pane-page`; this file owns what is around it: the bar (back,
// forward, reload, address, End), WHERE the view goes, and WHAT LIES OVER IT. The view covers every HTML element, so while a menu,
// a dialog, a drag or anything else is over that rect, a picture of the page takes its place and the view is hidden. Nothing
// has to register: the document is asked what is on top (`elementFromPoint` on a grid, plus the boxes of the body's own layers, which
// may be smaller than the grid).
//
// One browser per session, so the tab's `ref` is the session id. `panes-view.js` asks this file for a tab's element, label
// and session (`window.browserPane`), the way it asks file-panel.js for a preview. Closing the tab does not end the browser.
//
// A tab does not travel with its session; main remembers that the pane was open (`paneOpen`) and the window that draws the
// session next opens it again (`offer`, called while its toolbar is built).
//
// Free globals read at call time: openSessions, sessionMap, activeSessionId, cleanDisplayName (app.js), window.panesView,
// window.showControlToast, window.api.
(function () {
  'use strict';
  const GRID = 40; // px between the points asked; a layer smaller than that is found by its box
  const CHECK_MS = 100; // at most this often while the document changes
  const IDLE_MS = 500; // and this often without a change: a pure move of the pane tells nobody

  const states = new Map(); // sessionId -> main's last word: { active, url, title, loading, canGoBack, canGoForward, paneOpen }
  const panes = new Map(); // sessionId -> { host, page, address, … }

  const api = () => window.api;
  const ICON = {
    back: '<path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>',
    forward: '<path d="M5 12h14"/><path d="M12 5l7 7-7 7"/>',
    reload: '<path d="M21 12a9 9 0 1 1-3-6.7"/><polyline points="21 3 21 9 15 9"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  };
  const svg = (name, size = 13) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;

  const isActive = (sessionId) => !!(states.get(sessionId) && states.get(sessionId).active);
  const isOpen = (sessionId) => panes.has(sessionId);

  // ----- what lies over the page -----

  function onScreen(p) {
    if (!p.host.isConnected || p.host.classList.contains('pane-hosted-hidden')) return null;
    if (getComputedStyle(p.page).visibility === 'hidden') return null; // another pane is zoomed
    const r = p.page.getBoundingClientRect();
    return r.width > 1 && r.height > 1 ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
  }

  function isCovered(p, r) {
    if (p.dragging || document.body.classList.contains('pane-sashing')) return true;
    const right = r.x + r.width;
    const bottom = r.y + r.height;
    for (let y = r.y + 2; y < bottom; y += GRID) {
      for (let x = r.x + 2; x < right; x += GRID) {
        const top = document.elementFromPoint(x, y);
        if (top && top !== p.page && !p.page.contains(top)) return true;
      }
    }
    for (const el of document.body.children) {
      if (el.contains(p.page)) continue;
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || box.right <= r.x || box.x >= right || box.bottom <= r.y || box.y >= bottom) continue;
      const style = getComputedStyle(el);
      if ((style.position === 'fixed' || style.position === 'absolute') && style.visibility !== 'hidden' && style.opacity !== '0' && (el.childElementCount || el.textContent)
        && !(style.pointerEvents === 'none' && !el.childElementCount)) return true;
    }
    return false;
  }

  async function setCovered(p, covered) {
    if (p.covered === covered) return;
    p.covered = covered;
    if (!covered) {
      api().browserCover(p.sessionId, false);
      setTimeout(() => { if (!p.covered) p.page.style.backgroundImage = ''; }, 80); // the view is back before the picture goes
      return;
    }
    let url = null;
    try { url = await api().browserPicture(p.sessionId); } catch { /* an empty pane is still better than a hidden menu */ }
    if (!p.covered) return;
    if (url) {
      const image = new Image();
      image.src = url;
      try { await image.decode(); } catch { /* drawn late, then */ }
      if (!p.covered) return;
      p.page.style.backgroundImage = `url("${url}")`;
    }
    api().browserCover(p.sessionId, true);
  }

  function check(p) {
    p.checked = performance.now();
    const rect = onScreen(p);
    const key = rect ? `${rect.x},${rect.y},${rect.width},${rect.height},${window.devicePixelRatio}` : '';
    if (key !== p.sent) { p.sent = key; api().browserPlace(p.sessionId, rect); }
    if (rect) setCovered(p, isCovered(p, rect));
  }

  let due = 0;
  function schedule() {
    if (due || !panes.size) return;
    const last = Math.max(...[...panes.values()].map((p) => p.checked));
    due = setTimeout(() => {
      due = 0;
      requestAnimationFrame(() => { for (const p of panes.values()) check(p); });
    }, Math.max(0, CHECK_MS - (performance.now() - last)));
  }

  let observer = null;
  let idle = 0;
  const dragging = (on) => () => { for (const p of panes.values()) p.dragging = on; schedule(); };
  const dragOn = dragging(true);
  const dragOff = dragging(false);
  function watch(on) {
    if (on === !!observer) return;
    const events = [['dragstart', dragOn], ['dragend', dragOff], ['drop', dragOff]];
    if (on) {
      observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
      idle = setInterval(schedule, IDLE_MS);
      window.addEventListener('resize', schedule);
      for (const [name, fn] of events) document.addEventListener(name, fn, true);
    } else {
      observer.disconnect();
      observer = null;
      clearInterval(idle);
      window.removeEventListener('resize', schedule);
      for (const [name, fn] of events) document.removeEventListener(name, fn, true);
    }
  }

  // ----- the pane -----

  function build(sessionId) {
    const host = document.createElement('div');
    host.className = 'browser-pane';
    host.innerHTML = `
      <div class="browser-pane-bar">
        <button type="button" class="session-tabs-ctrl pane-tool-btn" data-act="back" title="Back" aria-label="Back">${svg('back')}</button>
        <button type="button" class="session-tabs-ctrl pane-tool-btn" data-act="forward" title="Forward" aria-label="Forward">${svg('forward')}</button>
        <button type="button" class="session-tabs-ctrl pane-tool-btn" data-act="reload" title="Reload" aria-label="Reload">${svg('reload')}</button>
        <input type="text" class="browser-pane-address" aria-label="Address" spellcheck="false" autocomplete="off">
        <button type="button" class="session-tabs-ctrl pane-tool-btn browser-pane-end" data-act="end" title="End this browser. Closing the tab keeps it running.">End browser</button>
      </div>
      <div class="browser-pane-page"></div>`;
    const p = { sessionId, host, page: host.querySelector('.browser-pane-page'), address: host.querySelector('.browser-pane-address'), covered: false, dragging: false, sent: null, checked: 0 };
    const say = (r) => { if (r && !r.ok && r.error) window.showControlToast?.({ message: r.error, timeoutMs: 4000 }); };
    host.querySelector('.browser-pane-bar').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (b) api().browserControl(p.sessionId, b.dataset.act).then(say, () => {});
    });
    p.address.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { const url = p.address.value.trim(); if (url) { p.address.blur(); api().browserControl(p.sessionId, 'open', url).then(say, () => {}); } }
      else if (e.key === 'Escape') { e.stopPropagation(); p.address.value = (states.get(p.sessionId) || {}).url || ''; p.address.blur(); }
    });
    return p;
  }

  function draw(p) {
    const s = states.get(p.sessionId) || {};
    if (document.activeElement !== p.address) p.address.value = s.url || '';
    p.host.querySelector('[data-act="back"]').disabled = !s.canGoBack;
    p.host.querySelector('[data-act="forward"]').disabled = !s.canGoForward;
    p.host.classList.toggle('browser-pane-loading', !!s.loading);
  }

  function open(sessionId) {
    if (!isActive(sessionId)) return false;
    if (!window.panesView || !window.panesView.active()) {
      window.showControlToast?.({ message: 'The browser is shown in panes mode only. Switch the layout to panes to see it.', timeoutMs: 4000 });
      return false;
    }
    if (!panes.has(sessionId)) { panes.set(sessionId, build(sessionId)); draw(panes.get(sessionId)); }
    api().browserPaneOpen(sessionId, true);
    window.panesView.openViewTab('browser', { ref: sessionId, nearSessionId: sessionId });
    watch(true);
    markButtons(sessionId);
    schedule();
    return true;
  }

  /** The tab is gone. `keep`: only this window lets go of it (the session moves), so main keeps the wish to show it. */
  function drop(sessionId, { keep = false } = {}) {
    const p = panes.get(sessionId);
    if (!p) return;
    panes.delete(sessionId);
    api().browserPlace(sessionId, null);
    if (!keep) {
      if (states.has(sessionId)) states.get(sessionId).paneOpen = false; // before the redraw below asks
      api().browserPaneOpen(sessionId, false);
    }
    p.host.remove();
    if (!panes.size) watch(false);
    markButtons(sessionId);
  }

  function closeTab(sessionId, opts) {
    drop(sessionId, opts);
    window.panesView?.closeViewTab?.('browser', { ref: sessionId, cameFrom: sessionId });
  }

  const toggle = (sessionId) => (isOpen(sessionId) ? closeTab(sessionId) : open(sessionId));

  // ----- the buttons -----

  function markButtons(sessionId) {
    for (const b of document.querySelectorAll(`[data-browser-session="${CSS.escape(sessionId)}"]`)) {
      b.hidden = !isActive(sessionId);
      b.classList.toggle('active', isOpen(sessionId));
    }
  }

  /** The header button of the single view follows the session it shows. */
  function headerChanged(sessionId) {
    const b = document.getElementById('terminal-browser-btn');
    if (!b) return;
    if (sessionId) b.dataset.browserSession = sessionId; else delete b.dataset.browserSession;
    b.hidden = !sessionId || !isActive(sessionId);
    b.classList.toggle('active', !!sessionId && isOpen(sessionId));
  }

  /** While a pane draws its session's tools: a browser that was open where the session came from opens here too. */
  function offer(sessionId) {
    const s = states.get(sessionId);
    if (!s || !s.active || !s.paneOpen || isOpen(sessionId)) return;
    if (typeof openSessions === 'undefined' || !openSessions.has(sessionId)) return;
    setTimeout(() => { if (!isOpen(sessionId) && (states.get(sessionId) || {}).paneOpen && openSessions.has(sessionId)) open(sessionId); }, 0);
  }

  function changed(state) {
    if (!state || !state.sessionId) return;
    if (state.active) states.set(state.sessionId, state); else states.delete(state.sessionId);
    if (!state.active && isOpen(state.sessionId)) closeTab(state.sessionId);
    const p = panes.get(state.sessionId);
    if (p) { draw(p); window.panesView?.refreshChrome?.(); }
    markButtons(state.sessionId);
    if (state.active) offer(state.sessionId);
  }

  function rekey(oldId, newId) {
    if (states.has(oldId)) { states.set(newId, { ...states.get(oldId), sessionId: newId }); states.delete(oldId); }
    const p = panes.get(oldId);
    if (p) {
      panes.delete(oldId);
      p.sessionId = newId;
      p.sent = null;
      panes.set(newId, p);
      window.panesView?.rekeyViewRef?.('browser', oldId, newId);
    }
    for (const b of document.querySelectorAll(`[data-browser-session="${CSS.escape(oldId)}"]`)) b.dataset.browserSession = newId;
    markButtons(newId);
  }

  window.browserPane = {
    // What panes-view.js asks of the owner of a tab.
    hostFor: (ref) => (panes.has(ref) ? panes.get(ref).host : null),
    labelFor: (ref) => { const s = states.get(ref); return s && s.title ? s.title.slice(0, 60) : 'Browser'; },
    sessionFor: (ref) => ref,
    closeInstance: (ref) => drop(ref),
    /** Panes mode ends: the browsers run on, their panes go. */
    collapse: () => { for (const id of [...panes.keys()]) drop(id); },
    open, toggle, isOpen, isActive, offer, rekey, headerChanged, icon: svg,
    release: (sessionId) => { if (isOpen(sessionId)) closeTab(sessionId, { keep: true }); },
    check: () => { for (const p of panes.values()) check(p); },
  };

  if (window.api && typeof window.api.onBrowserChanged === 'function') {
    window.api.onBrowserChanged(changed);
    window.api.browserList().then((list) => { for (const s of list || []) changed(s); }, () => {});
  }
})();
