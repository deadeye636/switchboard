'use strict';
// #970: the "Switchboard tools" category of the global settings, in the real settings window (the harness of
// settings-vcs-without-subagents.test.js), with the backend page reading the switches of the same window.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { pageScripts } = require('./helpers/page-scripts');
const { APP_TOOL_GROUPS, APP_TOOL_CONSENT } = require('../src/shared/backend-modes');
const { DOCS_LIMITS } = require('../src/shared/docs-limits');

const REN = path.join(__dirname, '..', 'src', 'renderer');
const TOOLED = {
  id: 'tooled', label: 'Tooled', status: 'ready', available: true, enabled: true, isProfile: false,
  configFields: [{ id: 'sshTools', label: 'SSH tools', type: 'toggle', default: false }],
};

async function openGlobal(stored, projectPath) {
  const saved = [];
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="settings-viewer" style="display:none;">
    <div id="settings-viewer-header"><span id="settings-viewer-title">Settings</span></div>
    <div id="settings-viewer-body"></div></div></body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const anyCall = () => new Proxy(function () {}, {
    get: (t, p) => (p === 'then' ? undefined : anyCall()),
    apply: () => Promise.resolve({ ok: true }),
  });
  const target = {
    platform: 'linux',
    getSetting: async (key) => (key === 'global' ? JSON.parse(JSON.stringify(stored)) : {}),
    setSetting: async (key, value) => { saved.push({ key, value: JSON.parse(JSON.stringify(value)) }); return { ok: true }; },
    getShellProfiles: async () => [],
    projectTagsGet: async () => [],
    projectTagsListAll: async () => [],
    tagDefsList: async () => ({ ok: true, tags: [] }),
    getAboutInfo: async () => ({}),
    backends: { list: async () => ({ backends: [TOOLED], defaultLaunchTarget: 'tooled' }) },
    profiles: { list: async () => ({ profiles: [] }), setDefault: async () => ({ ok: true }) },
    hideSettingsWindow: () => {},
  };
  window.api = new Proxy(target, { get: (t, p) => (p in t ? t[p] : (p === 'then' ? undefined : anyCall())) });
  window.bookmarksTags = { pickColor: () => '#61afef', palette: ['#e06c75'] };
  window.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
  const ctx = dom.getInternalVMContext();
  for (const rel of pageScripts('settings.html').filter(s => !s.endsWith('settings-window.js'))) {
    vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  }
  await window.openSettingsViewer(projectPath ? 'project' : 'global', projectPath);
  await new Promise(r => setTimeout(r, 100));
  const $ = (sel) => window.document.querySelector(sel);
  const flip = (el, on) => { el.checked = on; el.dispatchEvent(new window.Event('change', { bubbles: true })); };
  const save = async () => {
    $('#sv-save-btn').click();
    for (let i = 0; i < 50 && !saved.some(s => s.key === 'global'); i++) await new Promise(r => setTimeout(r, 10));
    return saved.find(s => s.key === 'global').value;
  };
  return { window, $, flip, save, saved, close: () => window.close() };
}

test('the category lists one switch per group, all off on a fresh install, with the consent facts behind "?"', async () => {
  const h = await openGlobal({});
  try {
    assert.ok(h.$('.settings-nav-item[data-cat="app-tools"]'));
    const inputs = [...h.window.document.querySelectorAll('.settings-cat[data-cat="app-tools"] .sv-app-tool')];
    assert.deepEqual(inputs.map(i => i.dataset.tool), APP_TOOL_GROUPS.map(g => g.id));
    assert.equal(inputs.some(i => i.checked), false);
    assert.equal(h.$('.settings-nav-item[data-cat="app-tools"] .settings-nav-count').textContent, String(APP_TOOL_GROUPS.length + DOCS_LIMITS.length + 1));
    const more = (id) => h.$(`#sv-app-tool-${id}`).closest('.settings-field').querySelector('.settings-more').textContent;
    assert.ok(more('taskTools').includes(APP_TOOL_CONSENT.otherVendor) && more('taskTools').includes(APP_TOOL_CONSENT.taskNotSandbox));
    assert.match(more('browserTools'), /not a barrier/);
    assert.match(more('sshTools'), /does not stop an agent that has a shell/);
    assert.match(more('contextTools'), /\(GUI\)/);
    assert.deepEqual((await h.save()).appToolDefaults, {});
  } finally { h.close(); }
});

test('the stored switches are shown, and Save writes what the switches say', async () => {
  const h = await openGlobal({ appToolDefaults: { sshTools: true } });
  try {
    assert.equal(h.$('#sv-app-tool-sshTools').checked, true);
    h.flip(h.$('#sv-app-tool-sshTools'), false);
    h.flip(h.$('#sv-app-tool-browserTools'), true);
    const blob = await h.save();
    assert.deepEqual(blob.appToolDefaults, { browserTools: true });
    assert.deepEqual(blob.backendDefaults, {}, 'the backends store nothing for it');
  } finally { h.close(); }
});

test('an unsaved switch is what a backend page shows, opened afterwards or already drawn', async () => {
  const h = await openGlobal({});
  try {
    const own = () => h.$('.backend-default-input[data-opt="sshTools"]');
    h.flip(h.$('#sv-app-tool-sshTools'), true);
    h.$('.backend-gear[data-id="tooled"]').click();
    assert.equal(own().checked, true, 'opened after the switch');
    h.flip(h.$('#sv-app-tool-sshTools'), false);
    assert.equal(own().checked, false, 'already drawn');
    h.flip(h.$('#sv-app-tool-sshTools'), true);
    assert.equal(own().checked, true);
    const blob = await h.save();
    assert.deepEqual(blob.appToolDefaults, { sshTools: true });
    assert.deepEqual(blob.backendDefaults, {});
  } finally { h.close(); }
});

test('a project window shows the stored switch on its backend pages and never writes it', async () => {
  for (const on of [true, false]) {
    const h = await openGlobal({ appToolDefaults: { sshTools: on } }, '/work/demo');
    try {
      assert.equal(h.$('.sv-app-tool'), null, 'the switches are global only');
      assert.equal(h.$('.backend-default-input[data-backend="tooled"][data-opt="sshTools"]').checked, on);
      h.$('#sv-save-btn').click();
      for (let i = 0; i < 50 && !h.saved.length; i++) await new Promise(r => setTimeout(r, 10));
      assert.ok(h.saved.length, 'the project was saved');
      assert.equal(h.saved.some(s => 'appToolDefaults' in (s.value || {})), false);
    } finally { h.close(); }
  }
});

test('the longer texts keep what a user has to know before switching a group on for every backend', () => {
  const more = (id) => APP_TOOL_GROUPS.find(g => g.id === id).more;
  assert.match(more('reviewTools'), /MCP server that says it only reads/);
  assert.match(more('reviewTools'), /On Windows/);
  assert.match(more('diffTool'), /45 seconds/);
  assert.match(more('diffTool'), /costs tokens/);
});
