'use strict';
// The built-in browser's pages (#952, spec 52): one per session, made on the first `browserOpen`, ended with the session.
//
// Electron arrives through ctx (`electron: { WebContentsView, BaseWindow, BrowserWindow, session }`). What the page is asked
// to do is `browser-page.js`; which addresses are free is `browser-access.js`; the question is `consent.js`.
//
// WHERE A PAGE IS. It has to lie in a window to be clicked and photographed (measured, scripts/measure-browser-view.js). While no
// pane shows it, that is a hidden `BaseWindow` of this module: not a `BrowserWindow`, so no broadcast and no window count sees
// it. It still keeps the app from quitting, so it goes with the last page and `endAll` runs when the main window closes.
//
// THE GUARD is one hook, `onBeforeRequest` for main-frame requests: it sees every way a page gets a new address (a link, a
// redirect, a script, a form, the agent) and can hold the request while the user is asked. On a no the navigation is STOPPED
// before the request is cancelled, which leaves the old page on screen; cancelling alone leaves an empty one. Only the newest
// navigation is stopped: a no to an older one must not end what was started since. Requests that are no navigation pass (E5), except
// to a blocked address, and from the empty page: that one is nobody's site, so whatever it loads the agent put there.
//
// ctx: electron, access, consent, windows() -> the app's windows, record(sessionId, label, entry), hash(projectOwner), log.
// Names no backend, db-free.

const { browserAddress } = require('../shared/browser-address');
const { settingsOwnerPath } = require('../shared/worktree-path');
const { createPage, PageError } = require('./browser-page');

const PARKED = { width: 1280, height: 800 };
const MAX_PAGES = 12;
const LOAD_MS = 20000; // for a server to answer
const ARRIVED_MS = 8000; // for the rest of a page that is there: one that never finishes loading is open all the same
const MAX_STRIKES = 5; // refused questions a page may raise by itself before it is refused unasked
const TITLE = 'Built-in browser';

const NO_PAGE = 'No page is open. Use browserOpen first.';
const ENDED = 'The browser was ended.';
const GONE = 'The page crashed and was closed. Use browserOpen to start again.';

/** What the model is told about an address that did not open. */
function refusalText(answer, entry) {
  if (answer === 'refused') return 'Only http and https addresses can be opened.';
  if (answer === 'blocked') return `${entry} is on the user's list of blocked addresses.`;
  if (answer === 'deny' || answer === 'denied-earlier') return `The user did not allow ${entry} for this session. Do not ask for it again.`;
  if (answer === 'no-answer') return `The user did not answer whether ${entry} may be opened. Nothing was opened.`;
  if (answer === 'too-many') return `${entry} was not opened: the page asked for too many addresses the user did not allow.`;
  if (answer === 'no-window') return `No window is open in which the user could be asked about ${entry}. Nothing was opened.`;
  return `${entry} was not opened.`;
}

// The answer as the session's record shows it. Only what the user was really asked is recorded.
const RECORDED = { once: 'allowed once', always: 'always allowed', deny: 'denied', 'no-answer': 'not answered' };

function createBrowserService(ctx) {
  const { WebContentsView, BaseWindow, BrowserWindow, session } = ctx.electron;
  const log = ctx.log || { info() {}, warn() {}, debug() {} };
  const pages = new Map(); // tag -> page record
  const byContents = new Map(); // webContents id -> page record
  const guarded = new WeakSet(); // profiles that carry the hooks
  let host = null;

  const push = (p) => {
    const state = stateOf(p);
    for (const w of ctx.windows()) { try { if (!w.isDestroyed()) w.webContents.send('browser-changed', state); } catch { /* a closing window */ } }
  };

  function stateOf(p) {
    const wc = p.view && !p.view.webContents.isDestroyed() ? p.view.webContents : null;
    const history = wc && wc.navigationHistory;
    return {
      sessionId: p.sessionId(), active: !!wc, url: wc ? wc.getURL() : '', title: wc ? wc.getTitle() : '', loading: !!(wc && wc.isLoading()),
      paneOpen: p.paneOpen, canGoBack: !!(history && history.canGoBack()), canGoForward: !!(history && history.canGoForward()),
    };
  }

  // ----- where the page is -----

  function park(p) {
    if (p.pane) { p.pane.release(); p.pane = null; }
    if (!p.view || p.view.webContents.isDestroyed()) return;
    if (!host || host.isDestroyed()) host = new BaseWindow({ show: false, ...PARKED, title: TITLE });
    host.contentView.addChildView(p.view);
    p.view.setBounds({ x: 0, y: 0, ...PARKED });
    p.covered = false;
    p.view.setVisible(true);
  }

  function dropHost() {
    if (host && !host.isDestroyed() && [...pages.values()].every((p) => !p.view)) { host.destroy(); host = null; }
  }

  /** The pane's place in its window, in CSS pixels of that window's page; null = the pane is not on screen. */
  function place(sender, sessionId, rect) {
    const p = bySession(sessionId);
    if (!p || !p.view) return;
    const win = BrowserWindow.fromWebContents(sender);
    if (!rect || !win || win.isDestroyed()) {
      // Only the window that shows it may put it away: a late word from the window it just left must not.
      if (p.pane && p.pane.sender === sender) park(p);
      return;
    }
    if (!p.pane || p.pane.sender !== sender) {
      if (p.pane) p.pane.release();
      const leave = () => { if (p.pane && p.pane.sender === sender) park(p); };
      const reload = (d) => { if (d && d.isMainFrame !== false && !d.isSameDocument) leave(); };
      win.on('closed', leave);
      sender.on('did-start-navigation', reload);
      p.pane = { sender, release: () => { try { win.removeListener('closed', leave); sender.removeListener('did-start-navigation', reload); } catch { /* gone */ } } };
      win.contentView.addChildView(p.view);
      p.covered = false; // a new pane says itself what lies over it
      p.view.setVisible(true);
    }
    const z = sender.getZoomFactor() || 1;
    const x = Math.round(rect.x * z);
    const y = Math.round(rect.y * z);
    p.view.setBounds({ x, y, width: Math.max(1, Math.round((rect.x + rect.width) * z) - x), height: Math.max(1, Math.round((rect.y + rect.height) * z) - y) });
  }

  /** Something lies over the pane (or no longer does). The page runs on; the pane shows the picture it asked for before. */
  function cover(sender, sessionId, covered) {
    const p = bySession(sessionId);
    if (!p || !p.view || !p.pane || p.pane.sender !== sender) return;
    p.covered = covered === true;
    p.view.setVisible(!p.covered);
    // A menu or dialog that opened over the page needs the keyboard the page may have.
    if (p.covered && p.view.webContents.isFocused()) sender.focus();
  }

  async function capture(p) {
    // The first capture of a view can fail while it gets its surface (measured once), so it is tried again.
    for (let i = 0; i < 4; i++) {
      try {
        const image = await Promise.race([p.view.webContents.capturePage(), new Promise((r) => { setTimeout(r, 4000, null); })]);
        if (image && !image.isEmpty()) return image;
      } catch { /* tried again */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  }

  async function picture(sessionId) {
    const p = bySession(sessionId);
    if (!p || !p.view) return null;
    const image = await capture(p);
    return image ? `data:image/jpeg;base64,${image.toJPEG(85).toString('base64')}` : null;
  }

  // ----- which address may open -----

  /** -> { ok, answer }. Asks when it has to; every caller of one address at one time shares the question. */
  async function decide(p, address) {
    const now = () => ctx.access.verdict(address, p.projectPath);
    const first = now();
    if (first === 'local' || first === 'allowed') return { ok: true, answer: first };
    if (first !== 'ask') return { ok: false, answer: first };
    const { entry } = address;
    const always = (scope, label, projectPath) => ({ scope, label, write: () => ctx.access.set({ projectPath, list: 'allow', entry }) });
    const asked = await p.consent.ask({
      subject: entry, title: TITLE,
      message: `Let this session's agent open ${entry}?`,
      detail: 'What the page says goes to the agent. The page can contact other addresses itself.',
      always: [always('project', 'Always allow in this project', p.projectPath), always('global', 'Always allow everywhere', null)],
      recheck: () => now() === 'allowed',
    });
    if (RECORDED[asked.answer]) {
      const word = asked.answer === 'always' ? `${RECORDED.always} (${asked.scope === 'global' ? 'all projects' : 'this project'})` : RECORDED[asked.answer];
      if (!asked.seen) { asked.seen = true; ctx.record(p.sessionId(), `Browser asked: ${word}`, entry); }
    }
    return asked;
  }

  function guard(profile, projectPath) {
    if (guarded.has(profile)) return;
    guarded.add(profile);
    profile.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, done) => {
      const p = byContents.get(d.webContentsId);
      if (d.resourceType !== 'mainFrame') {
        const web = /^(https?|wss?):/i.test(d.url);
        // Asked as "is it a site", not as "is it about:blank": a script can turn that into `about:blank#x` without any request.
        const nobodys = p && p.view && !p.view.webContents.isDestroyed() && !/^https?:/i.test(p.view.webContents.getURL());
        // A request of a worker names no page; the profile's project still has its block list.
        done({ cancel: !!(web && (nobodys || ctx.access.verdict(browserAddress(d.url.replace(/^ws/i, 'http')), projectPath) === 'blocked')) });
        return;
      }
      if (!p) { done({ cancel: true }); return; }
      const address = browserAddress(d.url);
      p.navigation = d.id;
      const { call } = p; // which tool call was running when the page set out
      const byPage = !p.opening;
      const question = byPage && p.strikes >= MAX_STRIKES && ctx.access.verdict(address, p.projectPath) === 'ask'
        ? Promise.resolve({ ok: false, answer: 'too-many' }) : decide(p, address);
      const job = question.catch((err) => { log.warn(`[browser] the guard failed: ${err && err.name}`); return { ok: false, answer: 'refused' }; }).then((r) => {
        if (!r.ok) {
          if (byPage && !['refused', 'blocked', 'denied-earlier'].includes(r.answer)) p.strikes += 1;
          if (p.call === call) p.refused = refusalText(r.answer, address.entry);
          const wc = p.view && p.view.webContents;
          if (wc && !wc.isDestroyed() && p.navigation === d.id) wc.stop();
        }
        done({ cancel: !r.ok });
      });
      const waiting = { job, call };
      p.deciding = waiting;
      job.then(() => { if (p.deciding === waiting) p.deciding = null; });
    });
    // E12: each of these would need a question of its own.
    profile.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
    profile.setPermissionCheckHandler(() => false);
    profile.on('will-download', (e) => e.preventDefault());
  }

  // ----- the page's life -----

  async function make(p) {
    if ([...pages.values()].filter((x) => x.view).length >= MAX_PAGES) throw new PageError('Too many browsers are open in the app. Ask the user to end one.');
    const partition = `persist:browser-${ctx.hash(settingsOwnerPath(p.projectPath))}`;
    guard(session.fromPartition(partition), p.projectPath);
    const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, backgroundThrottling: false } });
    const wc = view.webContents;
    p.view = view;
    p.covered = false;
    byContents.set(wc.id, p);
    const id = wc.id;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-start-loading', 'did-stop-loading']) wc.on(event, () => { if (p.view === view) push(p); });
    wc.once('render-process-gone', () => { if (p.view === view) { p.crashed = true; end(p); } });
    wc.once('destroyed', () => byContents.delete(id));
    park(p);
    wc.on('will-prevent-unload', (e) => e.preventDefault()); // a page cannot keep itself open
    // A view answers no protocol command before its first load (measured: every call hangs), so it gets an empty page first.
    const still = () => { if (p.view !== view) throw new PageError(ENDED); }; // it can be ended while it is made
    await wc.loadURL('about:blank').catch(() => {});
    still();
    wc.debugger.attach('1.3');
    const page = createPage({
      send: (method, params) => wc.debugger.sendCommand(method, params),
      onEvent: (fn) => wc.debugger.on('message', (_e, method, params) => fn(method, params)),
      isLoading: () => !wc.isDestroyed() && wc.isLoading(),
      at: () => (wc.isDestroyed() ? { url: '', title: '' } : { url: wc.getURL(), title: wc.getTitle() }),
      capture: async () => {
        const image = await capture(p);
        if (!image) return null;
        const { width, height } = image.getSize();
        return { data: image.toPNG().toString('base64'), width, height };
      },
    });
    await page.start();
    still();
    p.page = page;
  }

  function end(p) {
    const { view } = p;
    p.page = null;
    if (!view) return;
    if (p.pane) { p.pane.release(); p.pane = null; }
    p.view = null;
    p.paneOpen = false;
    try { if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false }); } catch { /* gone */ }
    push(p);
    dropHost();
  }

  const bySession = (sessionId) => [...pages.values()].find((p) => p.sessionId() === sessionId) || null;

  /**
   * One session's browser, handed to its tool registration. `sessionId` and `getWindow` are getters: a session can get a new id
   * and move to another window. Every method answers `{ ok, … }` or throws a `PageError` whose sentence is for the model.
   */
  function forSession({ tag, projectPath, sessionId, getWindow }) {
    const p = { tag, projectPath, sessionId, consent: ctx.consent.forSession({ getWindow, tag: `browser ${tag}` }), view: null, page: null, pane: null, paneOpen: false, covered: false, crashed: false, deciding: null, refused: '', call: 0, navigation: null, opening: false, strikes: 0 };
    pages.set(tag, p);
    let line = Promise.resolve(); // one call at a time: two clicks at once would race for the same page
    let released = false;
    const queued = (fn) => { const r = line.then(fn, fn); line = r.catch(() => {}); return r; };

    /** Run an action, wait for a question it raised, and say what became of it. */
    const act = (fn) => queued(async () => {
      if (!p.page) { const crashed = p.crashed; p.crashed = false; throw new PageError(crashed ? GONE : NO_PAGE); }
      p.refused = '';
      p.call += 1;
      const { call } = p;
      let value;
      try { value = await fn(p.page); } catch (err) {
        if (!p.page) throw new PageError(p.crashed ? GONE : NO_PAGE); // it was ended under the call
        throw err;
      }
      // A question this call raised belongs to its answer; one that was already open does not.
      for (let i = 0; p.deciding && p.deciding.call === call && i < 5; i++) { await p.deciding.job; if (p.page) await p.page.settle(); }
      if (!p.page) throw new PageError(p.crashed ? GONE : NO_PAGE);
      return { value, refused: p.refused, ...p.page.where() };
    });

    /** Until the page has loaded, for LOAD_MS or ARRIVED_MS at most besides the time a question takes. -> the error code, or ''. */
    async function load(wc, url) {
      let result = null;
      let arrived = false; // the browser moved on to the new page, whatever of it still loads
      const onArrived = () => { arrived = true; end = Math.min(end, Date.now() + ARRIVED_MS); };
      let end = Date.now() + LOAD_MS;
      wc.once('did-navigate', onArrived);
      wc.loadURL(url).then(() => { result = ''; }, (err) => { result = (err && err.code) || 'ERR_FAILED'; });
      const { call } = p;
      while (result === null && p.page && Date.now() < end) {
        if (p.deciding && p.deciding.call === call) { await p.deciding.job; end = Date.now() + LOAD_MS; }
        await new Promise((r) => { setTimeout(r, 50); });
      }
      if (!wc.isDestroyed()) wc.removeListener('did-navigate', onArrived);
      if (result === null && p.page) {
        if (arrived) return '';
        wc.stop(); // or it would get in the way of the next address
        return 'ERR_TIMED_OUT';
      }
      return result || '';
    }

    let closes = 0; // how often it was closed: an open that waited for an answer meanwhile must not bring it back
    async function openAddress(text, byUser) {
      const before = closes;
      const address = browserAddress(text);
      if (address.kind === 'refused') return { ok: false, error: refusalText('refused') };
      if (byUser) {
        p.strikes = 0;
        if (ctx.access.verdict(address, projectPath) === 'ask') p.consent.allow(address.entry);
      }
      const may = await decide(p, address);
      if (!may.ok) return { ok: false, error: refusalText(may.answer, address.entry) };
      if (released) return { ok: false, error: 'The session has ended.' };
      if (closes !== before) return { ok: false, error: ENDED };
      const fresh = !p.view;
      if (fresh) {
        p.crashed = false;
        try { await make(p); } catch (err) { end(p); throw err; }
        push(p);
      }
      p.refused = '';
      p.call += 1;
      const wc = p.view.webContents;
      p.opening = true;
      let failed;
      try { failed = await load(wc, address.url); } finally { p.opening = false; }
      if (!p.page) return { ok: false, error: p.crashed ? GONE : ENDED };
      if (p.refused) return { ok: false, error: p.refused };
      // ERR_ABORTED is also what a page that navigates on at once answers; it did open.
      if (failed && failed !== 'ERR_ABORTED') return { ok: false, error: `The page could not be loaded (${failed}).` };
      if (fresh) wc.navigationHistory.clear(); // no way back to the empty page
      await p.page.settle();
      return { ok: true, answer: may.answer, ...p.page.where() };
    }

    p.openByUser = (text) => queued(() => openAddress(text, true));
    return {
      open: (url) => queued(() => openAddress(url, false)),
      act,
      // Not in the line: a page that hangs a call must not keep itself open.
      close: async () => { const had = !!p.view; closes += 1; end(p); return had; },
      release() {
        if (released) return;
        released = true;
        p.consent.release();
        end(p);
        pages.delete(tag);
      },
    };
  }

  /** The pane's own controls. A back or forward step passes the guard like any other. */
  async function control(sessionId, action, url) {
    const p = bySession(sessionId);
    if (!p || !p.view) return { ok: false, error: 'This browser has ended.' };
    const wc = p.view.webContents;
    if (action === 'open') return p.openByUser(url).catch((err) => ({ ok: false, error: err instanceof PageError ? err.message : 'The page could not be opened.' }));
    if (action === 'back') wc.navigationHistory.goBack();
    else if (action === 'forward') wc.navigationHistory.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'stop') wc.stop();
    else if (action === 'end') end(p);
    else return { ok: false, error: 'Unknown action.' };
    return { ok: true };
  }

  function endAll() {
    for (const p of pages.values()) end(p);
    if (host && !host.isDestroyed()) host.destroy();
    host = null;
  }

  function registerIpc(ipc) {
    ipc.handle('browser-list', () => [...pages.values()].filter((p) => p.view).map(stateOf));
    ipc.handle('browser-picture', (_e, sessionId) => picture(sessionId));
    ipc.handle('browser-control', (_e, sessionId, action, url) => control(sessionId, action, url));
    ipc.on('browser-place', (e, sessionId, rect) => {
      const ok = rect && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(rect[k])) && rect.width > 0 && rect.height > 0;
      place(e.sender, sessionId, ok ? rect : null);
    });
    // The user wants the pane (or closed it). Kept here, so the pane follows its session into another window.
    ipc.on('browser-pane-open', (_e, sessionId, open) => { const p = bySession(sessionId); if (p && p.view) { p.paneOpen = open === true; push(p); } });
    ipc.on('browser-cover', (e, sessionId, covered) => cover(e.sender, sessionId, covered));
  }

  return { forSession, registerIpc, endAll, shutdown: () => { ctx.consent.shutdown(); endAll(); } };
}

module.exports = { createBrowserService, refusalText, TITLE };
