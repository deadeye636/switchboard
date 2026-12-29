// The app's windows: the main BrowserWindow, the popped-out settings window, the menu (there isn't one),
// the close guard's wiring and the Electron UI zoom (#34).
//
// The main window's size, position and display mode (maximized, fullscreen) are persisted by Electron
// itself (`windowStatePersistence`, #846; stored in `Local State` under userData, so
// SWITCHBOARD_USER_DATA keeps a demo run apart). Electron's saved state BEATS the x/y/width/height given
// to the constructor, so those are only the fallback: the first start after the update (nothing saved by
// Electron yet) and a hard kill inside Electron's write batch. The `windowBounds` setting is that
// fallback's source. Detached windows (detach.js) keep their own persistence.
//
// This module OWNS `settingsWindow` and `closeConfirmed` — nothing outside reads either. It does not own
// `mainWindow`: 46 handlers still in main.js read it, so it stays declared there and is reached through
// ctx's getter/setter pair. That is the ctx rule: a `let` is never passed by value. A module that captured
// `mainWindow` would address a window that no longer exists after a reopen, and the symptom is a UI that
// quietly stops updating, with no error anywhere.
//
// `getSetting`/`setSetting` come in through ctx on purpose: they live in db.js, which resolves DATA_DIR at
// module load. A top-level `require('../db/db')` here would run before main.js sets DATA_DIR and hand the
// dev build the installed app's database. `test/main-modules-no-db.test.js` guards it.
'use strict';

const { BrowserWindow, dialog, ipcMain, Menu, screen } = require('electron');
const { keepLinksOutside } = require('./external-links');
const { worktreeLabelOf, settingsOwnerPath } = require('../shared/worktree-path');
const { findCatalogItem } = require('../shared/mcp-addon-catalog');
const path = require('path');
const fs = require('fs');
const quitGuard = require('./quit-guard');
const sessionShutdown = require('./session-shutdown');

let ctx = null;
let settingsWindow = null;
let closeConfirmed = false;

/**
 * @param {object} context
 * @param {() => Electron.BrowserWindow|null} context.getMainWindow  a GETTER — see the header.
 * @param {(win: Electron.BrowserWindow|null) => void} context.setMainWindow
 * @param {() => boolean} context.getAppQuitting  also a getter: it flips during quit.
 * @param {(key: string) => any} context.getSetting
 * @param {(key: string, value: any) => void} context.setSetting
 * @param {Map} context.activeSessions  the live PTY sessions — killed with the window
 * @param {Map} context.subagentWatchers  subagent live-tail watchers — released with the window
 * @param {() => void} context.stopSubagentSweep
 */
function init(context) {
  ctx = context;
}

// Pop the settings panel out into its own window (Phase 2 — multi-window POC).
// Loads a minimal settings.html that reuses settings-panel.js. Changes saved
// there reach every other window via the 'settings-changed' IPC (`broadcastSettingsChanged`).
//
// Two things it must not do (#175):
//  - show an unpainted window. Without a backgroundColor and a deferred show, the
//    first frame is Chromium's default white, and it sits there for as long as the
//    renderer takes to come up.
//  - be rebuilt on every open. Closing used to destroy it, so each open paid a full
//    renderer cold start: a new process, the stylesheet and every panel script from
//    scratch — seconds, spent staring at that white frame. It is now hidden on close
//    and kept warm.
//
// A hidden window is re-seeded by loading it again, and it has to be: it is a live
// renderer holding the values it was seeded with, so without that it would reopen
// showing settings as they were when it was last closed — and a Save from there
// would write them back over anything changed in the meantime. The reload is also
// what discards the unsaved edits the destroy used to take with it. It keeps the
// process, the compiled scripts and the paint, so it costs a fraction of the cold
// start — and it happens BEFORE the window is shown, never in front of the user.
//
// `scope`/`projectPath` say WHICH settings (#365). They travel in the URL rather than as a message
// because the re-seed is a load either way, and a load carries its query with it — a message would
// have to be re-sent on every one of them, and a missed one would show the previous project's
// settings under the new project's name. A window already showing the same thing is just focused.
//
// `seed` (#790, spec 38 D11) opens the project's MCP servers Add form prefilled from a catalog entry:
// `{ addon: <catalog id> }`. Only an id the catalog knows joins the query, and only for a project; anything
// else is dropped here, so no text from a renderer reaches the form through the URL.
function settingsQuery(scope, projectPath, seed) {
  const query = { scope: scope === 'project' && projectPath ? 'project' : 'global' };
  // Opened for a WORKTREE, this shows the project it belongs to. Its settings are that project's since
  // the cascade resolves the owner, so a screen keyed on the worktree's own path would show global
  // values and write a blob nothing reads — a page that lies twice. Resolved here, at the one place the
  // scope is decided, rather than in the panel: everything else the panel loads for a project (tags, the
  // per-backend panes) then describes the same thing the fields do.
  if (query.scope === 'project') {
    query.path = settingsOwnerPath(projectPath);
    // …and WHICH worktree it was opened from, when it was one. Without it the screen is silently about
    // something other than the row that was clicked: same fields, same values, a different name in the
    // title. The NAME rides in the query rather than the path, because settings.html does not load the
    // worktree helper and should not have to — this is a label, not a decision.
    //
    // No second "and the path actually moved" test: the pattern only matches when there IS a parent
    // above the worktrees directory, and that parent is always a strictly shorter path. A guard for the
    // other case reads as if the case existed.
    // `worktreeLabelOf`, not the leaf name (#586): a nested worktree is drawn beside its own parent, so
    // the leaf alone names two checkouts identically and disagrees with the row that was clicked.
    const wt = worktreeLabelOf(projectPath);
    if (wt) query.worktree = wt;
    const addon = seed && typeof seed === 'object' ? seed.addon : undefined;
    if (findCatalogItem(addon)) query.addon = addon;
  }
  // #803: land on a category of the Plugins group. Only an id from this fixed list rides along; anything else is
  // dropped and the window opens where it always does. The list is `SEED_CATS` in panels/settings-plugins.js.
  const cat = seed && typeof seed === 'object' ? seed.cat : undefined;
  if (typeof cat === 'string' && SETTINGS_SEED_CATS.includes(cat)) {
    query.cat = cat;
    // #823 T7: the item to land on in that category — an opaque inventory id (lowercase hex), never a path. Only
    // with a category; anything else is dropped here, so no text from a renderer reaches the page through the URL.
    const item = seed.item;
    if (typeof item === 'string' && SETTINGS_SEED_ITEM.test(item)) query.item = item;
  }
  return query;
}

// The categories a deep link may name — a copy of `SEED_CATS` in src/renderer/panels/settings-plugins.js (the two are
// compared by test/settings-plugins.test.js). `mcp` exists only in a project window, `plugins-mcps` only in the global.
const SETTINGS_SEED_CATS = ['plugins-plugins', 'plugins-apps', 'plugins-skills', 'plugins-agents', 'plugins-commands', 'plugins-rules', 'plugins-mcps', 'mcp', 'mcp-addons', 'instructions', 'ssh', 'idle-maintenance', 'backends'];

// The shape of an inventory id (a sha1 hex, cut to 16 characters — resource-inventory.js, instruction-files.js, skills.js).
const SETTINGS_SEED_ITEM = /^[0-9a-f]{16}$/;

function loadSettings(win, query) {
  win.loadFile(path.join(__dirname, '..', 'renderer', 'settings.html'), { query });
}

// What the window is ABOUT, for the "already showing this" test: the scope and the project, not the one-shot seed
// (#790). A seeded open still differs from what is shown and loads; a later plain open of the same project then
// only raises the window instead of reloading it over the form the seed opened.
function shownQueryKey(query) {
  const { addon, cat, item, ...about } = query;
  return JSON.stringify(about);
}

// Deliver a goto to a window that already shows the right settings. One still loading gets it when it has loaded.
function sendSettingsGoto(win, goto) {
  const wc = win.webContents;
  const send = () => { if (!win.isDestroyed()) wc.send('settings-goto', goto); };
  if (wc.isLoading()) wc.once('did-finish-load', send);
  else send();
}

function openSettingsWindow(scope, projectPath, seed) {
  const query = settingsQuery(scope, projectPath, seed);
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    const win = settingsWindow;
    // Showing this already? Then there is nothing to re-seed and nothing to discard — raising it is
    // the whole of the answer, and reloading would throw away edits in progress.
    // A category to land on (`cat`, #803) does not make it a different thing: the window is raised as it is, edits
    // kept, rather than reloaded onto that category. A catalog hand-off (`addon`) still reloads — it has a form to fill.
    // One that stepped aside for the main window (`runInMainWindow`) still holds what it held, so it comes back as it was.
    const sameThing = (win.isVisible() || win.__steppedAside) && !query.addon && win.__settingsQuery === shownQueryKey(query);
    const cameBack = sameThing && win.__steppedAside;
    win.__steppedAside = false;
    if (sameThing) {
      win.show();
      win.focus();
      if (cameBack) win.webContents.send('settings-back');
      // #823 T7 (spec 40's recorded gap): a deep link used to only raise the window. It now also tells the window
      // to go to the category (and item). The window asks its pages before it moves, so unsaved work stays.
      if (query.cat) sendSettingsGoto(win, { cat: query.cat, item: query.item || null });
      return;
    }
    win.__settingsQuery = shownQueryKey(query);
    win.webContents.once('did-finish-load', () => {
      if (win.isDestroyed()) return;
      win.show();
      win.focus();
    });
    loadSettings(win, query);
    return;
  }
  const mainWindow = ctx.getMainWindow();
  settingsWindow = new BrowserWindow({
    width: 900, height: 820, minWidth: 640, minHeight: 480,
    title: 'Switchboard — Settings',
    parent: mainWindow || undefined,
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    show: false,
    backgroundColor: '#0d1117', // settings.html's body background — no white first frame
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), nodeIntegration: false, contextIsolation: true },
  });
  settingsWindow.setMenu(null);
  keepLinksOutside(settingsWindow);
  settingsWindow.__settingsQuery = shownQueryKey(query);
  loadSettings(settingsWindow, query);
  settingsWindow.once('ready-to-show', () => {
    if (!settingsWindow || settingsWindow.isDestroyed()) return;
    settingsWindow.show();
    settingsWindow.focus();
  });
  // The title-bar X. (Cancel/Save go through the hide-settings-window IPC instead — a
  // renderer-initiated window.close() destroys the window without emitting this event.)
  settingsWindow.on('close', (event) => {
    // Quitting, or the main window is on its way out: let it die for real, or the
    // hidden window keeps the app alive and `window-all-closed` never fires.
    const main = ctx.getMainWindow();
    if (ctx.getAppQuitting() || !main || main.isDestroyed()) return;
    event.preventDefault();
    settingsWindow.hide();
  });
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

/**
 * Hand something to the main window that the user has to see there (#977: a command in a terminal tab). The settings
 * window is its child and would cover it, so it steps aside, unsaved edits kept: the next open of the same settings
 * shows it as it was. -> false when there is no main window.
 */
function runInMainWindow(channel, payload) {
  const mainWindow = ctx.getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) {
    settingsWindow.__steppedAside = true;
    settingsWindow.hide();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  mainWindow.webContents.send(channel, payload);
  return true;
}

/**
 * Tell the windows to re-apply the global settings. `except` skips the window that already
 * applied the change itself (that is the renderer-initiated save path, issue #76). A change
 * made in MAIN — the settings import — passes nothing and reaches every window, including
 * the one that triggered it: nobody has applied it yet.
 *
 * Every window of the app, not a list of them (#829): a detached session window loads the main shell and
 * listens, and while this sent to the main and the settings window only, a detached window took a global
 * setting (the theme, the font, the sidebar's section order) at its next start. A window whose page has no
 * listener (the changes and diff windows) drops the message.
 */
function broadcastSettingsChanged(except) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w && !w.isDestroyed() && w.webContents !== except) {
      w.webContents.send('settings-changed');
    }
  }
}

/**
 * Closing the main window kills every PTY it owns — a Claude mid-turn, a build running in a terminal, all
 * of it, and an accidental Alt+F4 was enough. Ask first.
 *
 * The question goes to the RENDERER, so it looks like the rest of the app rather than like a Windows system
 * box. That makes it asynchronous, and a 'close' event cannot wait: so the close is cancelled, the dialog is
 * put up, and if the answer is yes the window is closed again with `closeConfirmed` set, which walks past
 * this guard. The decision and the wording live in quit-guard.js, where they can be tested.
 *
 * The native box is the fallback for the one case where the renderer cannot answer — it is gone or it has
 * crashed. Without it, a broken renderer would leave a window that cannot be closed.
 *
 * @returns {boolean} true = go ahead and close now.
 */
function confirmCloseWithRunningSessions() {
  const mainWindow = ctx.getMainWindow();
  const running = quitGuard.runningSessions(ctx.activeSessions);
  if (!quitGuard.shouldAskBeforeClose(running, ctx.getSetting('global') || {})) return true;

  const warning = quitGuard.closeWarning(running);
  const wc = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;

  if (!wc || wc.isDestroyed() || wc.isCrashed()) {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      noLink: true,
      buttons: ['Cancel', warning.confirmLabel || 'Close and stop them'],
      defaultId: 0,   // Enter cancels: the safe answer is the one you get by reflex
      cancelId: 0,    // Escape too
      title: warning.title,
      message: warning.message,
      detail: warning.detail,
    });
    return choice === 1;
  }

  wc.send('confirm-close', warning);
  return false;   // the renderer answers on 'confirm-close-result'
}

// The persistence name of the main window in Electron's window-state store. `windowStatePersistence` is
// marked EXPERIMENTAL in Electron 45: check it on every Electron upgrade.
const MAIN_WINDOW_STATE_NAME = 'main';

// Is a window's top-left corner on a display that exists now? The same 100 px slack the fallback always had.
function positionOnScreen(x, y) {
  return screen.getAllDisplays().some((d) => {
    const b = d.bounds;
    return x >= b.x - 100 && x < b.x + b.width && y >= b.y - 100 && y < b.y + b.height;
  });
}

function createWindow() {
  // Fallback bounds from our own `windowBounds` setting. Electron's persisted state wins over these when
  // it has one (see the header), so they matter only when it has nothing.
  const savedBounds = ctx.getSetting('global')?.windowBounds;
  let bounds = { width: 1400, height: 900 };

  if (savedBounds && savedBounds.width && savedBounds.height) {
    bounds.width = savedBounds.width;
    bounds.height = savedBounds.height;

    // Only restore position if it's on a visible display
    if (savedBounds.x != null && savedBounds.y != null && positionOnScreen(savedBounds.x, savedBounds.y)) {
      bounds.x = savedBounds.x;
      bounds.y = savedBounds.y;
    }
  }

  // Position goes into the constructor, not a setBounds after it. The old post-creation setBounds
  // (there to stop macOS clamping the size) would run after Electron's own restore and overwrite it, and
  // `persisted-state-restored` cannot be known to have fired by the time the constructor returns, so
  // "apply only when not restored" is not decidable here. Passing x/y up front is safe for the restore
  // (it wins). On macOS it is expected to be safe for the size clamp too, since size and position arrive
  // together on the target display; not verified there.
  const mainWindow = new BrowserWindow({
    ...bounds,
    name: MAIN_WINDOW_STATE_NAME,
    windowStatePersistence: true,   // bounds AND displayMode: a maximized window comes back maximized
    minWidth: 800,
    minHeight: 500,
    title: 'Switchboard',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  ctx.setMainWindow(mainWindow);

  // What Electron restored is checked against the displays there are now, with the same guard the fallback
  // gets. Electron says its state adapts to display changes; an unplugged monitor was not measured, so a
  // restored window whose corner is on no display is brought onto the primary one. This corrects after the
  // restore and never overwrites a good one. A maximized, fullscreen or minimized window is placed by the OS.
  // The event fires after the constructor returns, so a listener attached here hears it (measured in the
  // #846 spike: a listener added after `new BrowserWindow` reported the restore).
  mainWindow.once('persisted-state-restored', () => {
    if (mainWindow.isDestroyed() || mainWindow.isMaximized() || mainWindow.isFullScreen() || mainWindow.isMinimized()) return;
    const restored = mainWindow.getBounds();
    if (positionOnScreen(restored.x, restored.y)) return;
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(restored.width, area.width);
    const height = Math.min(restored.height, area.height);
    mainWindow.setBounds({
      x: area.x + Math.round((area.width - width) / 2),
      y: area.y + Math.round((area.height - height) / 2),
      width,
      height,
    });
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Bring back the windows the last run left standing (#371). Alongside the main window rather than
  // after it: each one is an independent renderer that reads the session index for itself, and they
  // load in parallel instead of one after the main window has settled. Its own guard makes this a
  // no-op the second time, which is what the macOS `activate` path needs.
  try { require('./detach').restoreWindows(); } catch { /* module not wired in a test build */ }

  // Open external links in the system browser instead of a child BrowserWindow
  keepLinksOutside(mainWindow);
  // Override window.open so xterm WebLinksAddon's default handler (which does
  // window.open() then sets location.href) routes through our IPC instead of
  // creating a child BrowserWindow.
  mainWindow.webContents.on('did-finish-load', () => {
    // Restore persisted Electron UI zoom (#34). setZoomLevel resets to 0 on each
    // load, so re-apply after the page is ready.
    try {
      const g = ctx.getSetting('global') || {};
      if (typeof g.electronZoomLevel === 'number' && g.electronZoomLevel !== 0) {
        mainWindow.webContents.setZoomLevel(clampZoomLevel(g.electronZoomLevel));
      }
    } catch { /* best-effort */ }
    mainWindow.webContents.executeJavaScript(`
      window.open = function(url) {
        if (url && /^https?:\\/\\//i.test(url)) { window.api.openExternal(url); return null; }
        const proxy = {};
        Object.defineProperty(proxy, 'location', { get() {
          const loc = {};
          Object.defineProperty(loc, 'href', {
            set(u) { if (/^https?:\\/\\//i.test(u)) window.api.openExternal(u); }
          });
          return loc;
        }});
        return proxy;
      };
      void 0;
    `);
  });

  // Prevent Cmd+R / Ctrl+Shift+R from reloading the page (Chromium built-in).
  // Ctrl+R alone on macOS is NOT a reload shortcut and must pass through to xterm
  // for reverse-i-search.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    if (key === 'r' && input.meta) event.preventDefault();
    if (key === 'r' && input.control && input.shift) event.preventDefault();

    // The application menu (and its View-role accelerators) was removed, so wire
    // the useful ones here. primary = Cmd on macOS, Ctrl elsewhere.
    const primary = process.platform === 'darwin' ? input.meta : input.control;
    const wc = mainWindow.webContents;

    // Zoom accelerators, matched on the produced character (`key`) so they follow
    // the keyboard layout. Modifiers beyond `primary` must be rejected explicitly:
    //   - alt: Ctrl+Alt IS AltGr on Windows, so without this every AltGr chord on
    //     one of these keys zoomed.
    //   - the cross-modifier (Meta here / Ctrl on macOS), same reasoning.
    //   - shift: it never belongs to a zoom chord... except on layouts where '+'
    //     exists only as Shift+'=' (US). Allow it there and nowhere else, keyed on
    //     the physical `code` — otherwise Ctrl+Shift+numpad-plus zooms, and on a
    //     German layout Shift+'0' produces '=', so Ctrl+Shift+0 zoomed IN instead
    //     of resetting.
    const secondary = process.platform === 'darwin' ? input.control : input.meta;
    const zoomChord = primary && !input.alt && !secondary;
    const shiftAllowedForPlus = !input.shift || input.code === 'Equal';

    if (key === 'f12' || (primary && input.shift && key === 'i')) {
      // Open DevTools in a SEPARATE (detached) window, not docked to the app.
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      else wc.openDevTools({ mode: 'detach' });
      event.preventDefault();
    } else if (key === 'f11') {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      event.preventDefault();
    } else if (zoomChord && (key === '+' || key === '=') && shiftAllowedForPlus) {
      applyMainZoom(wc.getZoomLevel() + 0.5);
      event.preventDefault();
    } else if (zoomChord && !input.shift && key === '-') {
      applyMainZoom(wc.getZoomLevel() - 0.5);
      event.preventDefault();
    } else if (zoomChord && !input.shift && key === '0') {
      applyMainZoom(0);
      event.preventDefault();
    }
  });

  // Save window bounds on move/resize (debounced). Electron persists the state itself now (#846), but
  // it batches its writes (up to 10 s) and a hard kill inside the batch restores nothing, so this stays
  // as the fallback writer the constructor bounds are read from. It saves the NORMAL bounds
  // (`getNormalBounds`), which equal `getBounds` for a plain window and are the un-maximized rectangle
  // for a maximized or fullscreen one: the fallback has no display mode, and a maximized rectangle saved
  // as a normal one would come back as a window filling the screen that is not maximized.
  const writeFallbackBounds = () => {
    if (mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    const b = mainWindow.getNormalBounds();
    const global = ctx.getSetting('global') || {};
    global.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
    ctx.setSetting('global', global);
  };
  let boundsTimer = null;
  const saveBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(writeFallbackBounds, 500);
  };
  mainWindow.on('resize', saveBounds);
  mainWindow.on('move', saveBounds);

  // Also save immediately before close (debounce may not have flushed)
  mainWindow.on('close', (event) => {
    // Closing the window kills every PTY it owns (see the 'closed' handler below), and it did that
    // without a word: a Claude mid-turn, a build running in a terminal — gone, with an accidental
    // Alt+F4 enough to do it. Ask first, and ask BEFORE anything here is torn down, or a cancelled
    // close would still have taken the settings window with it.
    if (!closeConfirmed && !ctx.getAppQuitting() && !confirmCloseWithRunningSessions()) {
      event.preventDefault();
      // Said out loud: from the outside, a close held for an answer looks exactly like a close that
      // did nothing — the window stays, and the dialog is in the renderer where a log reader is not.
      // AFTER the cancel, not before: `test/quit-guard.test.js` reads this file and wants to see the
      // two next to each other, because what it is really pinning is that a no cancels at all.
      ctx.log?.info?.('[windows] close held: waiting for the answer about the running sessions');
      return;
    }

    // The settings window survives its own close (it hides, #175) — take it down
    // with the main window, or `window-all-closed` never fires and the app lingers
    // with no window. `destroy()` skips its close handler by design.
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.destroy();
    // #277/#287: take down any open changes and diff windows too, or `window-all-closed` never fires.
    try { require('./vcs').destroyAllVcsWindows(); } catch { /* module not wired in a test build */ }
    // #952: and the hidden window the built-in browser's pages wait in.
    try { ctx.endBrowsers?.(); } catch { /* best effort */ }
    // #2: same for detached session windows. They are deliberately not `parent`-ed to the main window
    // (a child is always on top, which defeats a second monitor), so nothing else takes them down.
    // Said out loud when it fails. A silent catch here meant a teardown that threw looked exactly
    // like a teardown that ran: the main window went, its detached windows stayed, and the app hung
    // on with no window to reach them from and nothing written anywhere.
    try { require('./detach').closeAll(); } catch (err) { ctx.log?.warn?.('[windows] detach teardown failed', err); }
    if (boundsTimer) clearTimeout(boundsTimer);
    writeFallbackBounds();
  });

  mainWindow.on('closed', () => {
    // On macOS the app stays alive in the dock after the last window closes.
    // Kill all running PTY processes so orphaned `claude` processes don't
    // accumulate in the background with no way for the user to interact.
    // Through session-shutdown (#424), which REMEMBERS each pid: this handler empties the map below, so
    // by the time `before-quit` runs there is no session list left to check that any of them actually
    // died. The pid list is what survives that, and it is what the wait and the tree-kill escalation
    // work from.
    sessionShutdown.killAll(ctx.activeSessions, ctx.log);
    for (const [id] of ctx.activeSessions) ctx.activeSessions.delete(id);
    // Release all subagent file watchers
    for (const [, entry] of ctx.subagentWatchers) {
      try { fs.unwatchFile(entry.filePath, entry.listener); } catch {}
    }
    ctx.subagentWatchers.clear();
    try { ctx.stopSubagentSweep(); } catch {}
    ctx.setMainWindow(null);
  });
}

function buildMenu() {
  // No application menu — the top menu bar (Switchboard/Edit/View) is removed.
  // The Edit roles' clipboard accelerators are preserved by Chromium for native
  // editable fields; the terminal's Ctrl+V pastes itself (terminal-manager.js).
  // DevTools/zoom/fullscreen accelerators are wired in the before-input-event
  // handler in createWindow().
  Menu.setApplicationMenu(null);
}

// --- Electron UI zoom (#34) ---
// Zoom level (not factor); Electron factor = 1.2 ** level. Clamped so the UI stays
// usable. Applied via applyMainZoom, which also persists (survives restart) and
// broadcasts `zoom-changed` so the statusbar button stays in sync — including when
// the user zooms via the keyboard accelerators.
const ZOOM_LEVEL_MIN = -3;
const ZOOM_LEVEL_MAX = 3;
function clampZoomLevel(level) {
  const v = Number(level);
  if (!Number.isFinite(v)) return 0;
  return Math.max(ZOOM_LEVEL_MIN, Math.min(ZOOM_LEVEL_MAX, v));
}
function applyMainZoom(level) {
  const mainWindow = ctx.getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return 0;
  const l = clampZoomLevel(level);
  mainWindow.webContents.setZoomLevel(l);
  try {
    const g = ctx.getSetting('global') || {};
    g.electronZoomLevel = l;
    ctx.setSetting('global', g);
  } catch { /* best-effort */ }
  mainWindow.webContents.send('zoom-changed', l);
  return l;
}

function registerIpc(ipc = ipcMain) {
  ipc.on('open-settings-window', (_event, scope, projectPath, seed) => openSettingsWindow(scope, projectPath, seed));

  // Cancel/Save in the standalone settings window (#175). The renderer used to call
  // window.close(), which destroys the window without ever emitting 'close' — there is
  // nothing to intercept and turn into a hide. So it asks for the hide directly, and the
  // warm renderer survives to serve the next open.
  ipc.on('hide-settings-window', (event) => {
    const w = BrowserWindow.fromWebContents(event.sender);
    if (w && w === settingsWindow && !w.isDestroyed()) w.hide();
  });

  ipc.on('settings-changed', (event) => broadcastSettingsChanged(event.sender));

  // Show the welcome tour again, from the button in Settings → Maintenance (#146).
  //
  // Three things this has to do that a plain `send` would not. The settings window is a CHILD of the
  // main window, so hiding it does not un-minimise the parent — a tour drawn into a minimised window is
  // a button that did nothing. It goes to the MAIN window only: every window loads the same shell
  // (#390), so a broadcast would open a copy in each detached window too. And the settings window goes
  // away first, because it is seeded from the blob when it opens and never redraws — its Save would
  // write a stale copy back over whatever the tour just changed.
  ipc.on('show-welcome-tour', () => {
    if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) settingsWindow.hide();
    const mainWindow = ctx.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('show-welcome-tour');
  });

  // The renderer's answer. Only a yes does anything: a no has already been honoured by the cancelled close.
  ipc.on('confirm-close-result', (_event, confirmed) => {
    if (!confirmed) return;
    closeConfirmed = true;
    const mainWindow = ctx.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });

  // --- IPC: Electron UI zoom (#34) ---
  ipc.handle('get-zoom-level', () => {
    const mainWindow = ctx.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) return mainWindow.webContents.getZoomLevel();
    const g = ctx.getSetting('global') || {};
    return typeof g.electronZoomLevel === 'number' ? g.electronZoomLevel : 0;
  });
  // delta 0 = reset to 100 %; otherwise nudge current level by delta (±0.5 like the keys).
  ipc.handle('nudge-zoom', (_event, delta) => {
    const mainWindow = ctx.getMainWindow();
    const cur = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow.webContents.getZoomLevel() : 0;
    return applyMainZoom(delta === 0 ? 0 : cur + Number(delta || 0));
  });
}

module.exports = {
  init,
  registerIpc,
  // The deep-link categories, exported so the test can compare them with the renderer's `SEED_CATS` both ways.
  SETTINGS_SEED_CATS,
  // Pure, and exported so it can be tested without a window: it decides WHICH settings a load is about,
  // and the worktree half of that answer has no other seam.
  settingsQuery,
  // Pure, for the same reason: whether an open only raises the window that already shows it (#790).
  shownQueryKey,
  sendSettingsGoto,
  createWindow,
  buildMenu,
  openSettingsWindow,
  runInMainWindow,
  broadcastSettingsChanged,
  applyMainZoom,
  clampZoomLevel,
};
