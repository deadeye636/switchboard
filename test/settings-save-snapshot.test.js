'use strict';
// The settings window is a snapshot (#146), and since #977 it can wait behind the main window while a command runs
// there. Its Save keeps a value another window wrote meanwhile, unless the user edited that field here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { pageScripts } = require('./helpers/page-scripts');

const REN = path.join(__dirname, '..', 'src', 'renderer');

const PROJECT = '/projects/example/alpha';
const BACKEND = {
  id: 'cli-x', label: 'CLI X', status: 'ready', available: true, enabled: true, isProfile: false, transcriptsOf: null, modeLabel: null,
  configFields: [{ id: 'rich', label: 'Rich', type: 'toggle', default: false, description: 'Short line.' }],
};

/** The settings page over `store`, with a Save that answers what it wrote. */
async function settingsWindow(store, projectPath) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="settings-viewer" style="display:none;">
    <div id="settings-viewer-header"><span id="settings-viewer-title">Settings</span></div>
    <div id="settings-viewer-body"></div></div></body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const anyCall = () => new Proxy(function () {}, { get: (t, p) => (p === 'then' ? undefined : anyCall()), apply: () => Promise.resolve({ ok: true }) });
  const target = {
    platform: 'linux',
    getSetting: async (key) => JSON.parse(JSON.stringify(store[key] || {})),
    setSetting: async (key, value) => { store[key] = JSON.parse(JSON.stringify(value)); return { ok: true }; },
    getShellProfiles: async () => [], projectTagsGet: async () => [], projectTagsListAll: async () => [],
    tagDefsList: async () => ({ ok: true, tags: [] }), getAboutInfo: async () => ({}),
    backends: { list: async () => ({ backends: [BACKEND], defaultLaunchTarget: 'cli-x' }), listResources: async () => ({ ok: true, resources: [] }) },
    profiles: { list: async () => ({ profiles: [] }) },
  };
  window.api = new Proxy(target, { get: (t, p) => (p in t ? t[p] : (p === 'then' ? undefined : anyCall())) });
  window.bookmarksTags = { pickColor: () => '#61afef', palette: ['#e06c75'] };
  Object.defineProperty(window, 'CSS', { value: { escape: (s) => String(s) }, configurable: true });
  const ctx = dom.getInternalVMContext();
  for (const rel of pageScripts('settings.html').filter((s) => !s.endsWith('settings-window.js'))) {
    vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  }
  await window.openSettingsViewer(projectPath ? 'project' : 'global', projectPath);
  await new Promise((r) => setTimeout(r, 300));
  const field = (id) => window.document.getElementById(id);
  const save = async () => { field('sv-apply-btn').click(); await new Promise((r) => setTimeout(r, 100)); return store[projectPath ? 'project:' + projectPath : 'global']; };
  return { window, field, save };
}

test('a value written elsewhere since the window opened survives its Save, stored before or not', async () => {
  for (const before of [{ terminalFontSize: 13 }, {}]) {
    const store = { global: { ...before } };
    const { window, save } = await settingsWindow(store);
    try {
      store.global.terminalFontSize = 18;
      assert.equal((await save()).terminalFontSize, 18, JSON.stringify(before));
    } finally { window.close(); }
  }
});

test('a field edited here wins over the newer stored value', async () => {
  const store = { global: { terminalFontSize: 13 } };
  const { window, field, save } = await settingsWindow(store);
  try {
    field('sv-terminal-font-size').value = '15';
    store.global.terminalFontSize = 18;
    assert.equal((await save()).terminalFontSize, 15);
  } finally { window.close(); }
});

test('a value set back before the page is rebuilt after Apply is saved', async () => {
  const store = { global: { terminalFontSize: 13 } };
  const { window, field, save } = await settingsWindow(store);
  try {
    field('sv-terminal-font-size').value = '15';
    assert.equal((await save()).terminalFontSize, 15);
    field('sv-terminal-font-size').value = '13';
    assert.equal((await save()).terminalFontSize, 13);
  } finally { window.close(); }
});

test('a project keeps what was written, added or removed meanwhile, and its own edits', async () => {
  const key = 'project:' + PROJECT;
  const store = { [key]: { displayName: 'Old', planDir: 'plans', backendDefaults: { 'cli-x': { rich: true, rules: ['a'] } }, handoffDir: 'hand' } };
  const { window, field, save } = await settingsWindow(store, PROJECT);
  try {
    field('sv-plan-dir').value = 'edited';
    store[key] = { displayName: 'New', planDir: 'other', backendDefaults: { 'cli-x': { rich: true, rules: ['a', 'b'] } }, added: 1 };
    const saved = await save();
    assert.deepEqual([saved.displayName, saved.planDir, saved.added, 'handoffDir' in saved], ['New', 'edited', 1, false]);
    assert.deepEqual(saved.backendDefaults, { 'cli-x': { rich: true, rules: ['a', 'b'] } });
  } finally { window.close(); }
});
