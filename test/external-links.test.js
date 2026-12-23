'use strict';
// #950: a link in the main, a detached or the settings window opens in the browser and never replaces the app in that window.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { keepLinksOutside } = require('../src/app/external-links');

test('a navigation is refused and handed out, a reload is let through', () => {
  const on = {};
  let popup;
  const opened = [];
  keepLinksOutside({ webContents: { setWindowOpenHandler: (fn) => { popup = fn; }, on: (ev, fn) => { on[ev] = fn; }, getURL: () => 'file:///app/index.html' } }, (url) => opened.push(url));
  const go = (url) => { let prevented = false; on['will-navigate']({ preventDefault() { prevented = true; } }, url); return prevented; };
  assert.equal(go('https://example.org/'), true);
  assert.equal(go('file:///app/index.html'), false);
  assert.deepEqual(popup({ url: 'https://example.org/2' }), { action: 'deny' });
  assert.deepEqual(opened, ['https://example.org/', 'https://example.org/2']);
});

// Every `new BrowserWindow` under src/app needs its own call, so a window added later is caught here (#950, #955, #956).
// flow-pdf.js is the exception: its hidden window has no preload and refuses every navigation itself.
test('every window the app shows uses it', () => {
  const dir = path.join(__dirname, '..', 'src', 'app');
  const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.js') && path.basename(f) !== 'flow-pdf.js');
  const seen = {};
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const windows = (src.match(/new (?:ctx\.)?BrowserWindow\(\{/g) || []).length;
    if (!windows) continue;
    seen[path.basename(f)] = windows;
    assert.equal((src.match(/^\s*keepLinksOutside\(\w+\);/gm) || []).length, windows, f);
  }
  assert.deepEqual(seen, { 'detach.js': 1, 'vcs.js': 4, 'windows.js': 2 });
});
