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

test('the main, the settings and the detached windows use it (#950, #955)', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'app', f), 'utf8');
  assert.match(src('windows.js'), /keepLinksOutside\(mainWindow\);/);
  assert.match(src('windows.js'), /keepLinksOutside\(settingsWindow\);/);
  assert.match(src('detach.js'), /keepLinksOutside\(win\);/);
});
