'use strict';
// The idle maintenance switch in the status bar (#989): what the button shows, and where it stands in the page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { idleSwitchView } = require('../src/renderer/shell/statusbar-idle');

test('hidden where maintenance is not in use, but never while it is off', () => {
  assert.equal(idleSwitchView(null).hidden, true);
  assert.equal(idleSwitchView({ paused: false, inUse: false }).hidden, true);
  assert.equal(idleSwitchView({ paused: false, inUse: true }).hidden, false);
  assert.equal(idleSwitchView({ paused: true, inUse: false }).hidden, false);
});

test('it says Auto or Off', () => {
  assert.equal(idleSwitchView({ paused: false, inUse: true }).label, 'Idle: Auto');
  assert.equal(idleSwitchView({ paused: true, inUse: true }).label, 'Idle: Off');
});

test('it is the first child of the zoom group, whose buttons are appended after it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<span id="status-bar-zoom"><button type="button" id="status-bar-idle" class="statusbar-zoom-btn" hidden>/);
});
