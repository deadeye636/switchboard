// A link in an app window opens in the system browser, never in the window itself: the page it leads to would replace
// the app and run with the window's preload, so with `window.api`. Every window the app shows uses it: the main one
// and the settings (windows.js, #955), the detached ones (detach.js, #950), the changes and diff windows (vcs.js, #956).
// A page the app loads itself (`loadFile`) does not pass through here.
'use strict';

function openOutside(url) {
  // Required at call time: detach.js is loaded by plain-node tests, where there is no `shell`.
  if (/^https?:\/\//i.test(url)) require('electron').shell.openExternal(url).catch(() => {});
}

function keepLinksOutside(win, open = openOutside) {
  const wc = win && win.webContents;
  if (!wc || typeof wc.setWindowOpenHandler !== 'function') return;   // a test's window
  wc.setWindowOpenHandler(({ url }) => {
    open(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (url === wc.getURL()) return;   // a reload
    event.preventDefault();
    open(url);
  });
}

module.exports = { keepLinksOutside };
