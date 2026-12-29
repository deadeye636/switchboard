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

const USAGE_BACKENDS = [BACKEND, { ...BACKEND, id: 'cli-y', label: 'CLI Y' }].map((b) => ({ ...b, usage: { read: true } }));

/** The settings page over `store`, with a Save that answers what it wrote. */
async function settingsWindow(store, projectPath, backends = [BACKEND]) {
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
    backends: { list: async () => ({ backends, defaultLaunchTarget: 'cli-x' }), listResources: async () => ({ ok: true, resources: [] }) },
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

test('a second Save before the page is rebuilt keeps what the first one kept, and takes an edit made between them (#985)', async () => {
  const key = 'project:' + PROJECT;
  for (const [blob, projectPath, name, id, was, newer, typed] of [
    ['global', undefined, 'terminalFontSize', 'sv-terminal-font-size', 13, 18, 15],
    [key, PROJECT, 'planDir', 'sv-plan-dir', 'plans', 'newer', 'typed'],
  ]) {
    const store = { [blob]: { [name]: was } };
    const { window, field, save } = await settingsWindow(store, projectPath);
    try {
      store[blob][name] = newer;
      assert.equal((await save())[name], newer);
      assert.equal(field(id).value, String(was), 'the page still shows the old value');
      assert.equal((await save())[name], newer, 'the second Save');
      field(id).value = String(typed);
      assert.equal((await save())[name], typed);
      field(id).value = String(was);
      assert.equal((await save())[name], was, 'set back by hand');
    } finally { window.close(); }
  }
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

// The usage section (#982): it was filled from an empty object, so it showed defaults and a Save wrote them back.
const USAGE = {
  usageBackends: { 'cli-x': false, 'cli-off': false },
  usageTray: { enabled: true, mode: 'rotate', backendId: 'cli-gone', rotateSeconds: 20, style: 'badge' },
};
const usageRow = (window, id) => window.document.querySelector(`.sv-usage-backend[data-backend="${id}"]`);
const usageOf = ({ usageBackends, usageTray }) => ({ usageBackends, usageTray });

test('the usage section shows what is stored, and a Save that leaves it alone keeps it', async () => {
  const store = { global: structuredClone(USAGE) };
  const { window, field, save } = await settingsWindow(store, undefined, USAGE_BACKENDS);
  try {
    assert.deepEqual([usageRow(window, 'cli-x').checked, usageRow(window, 'cli-y').checked], [false, true]);
    assert.deepEqual([field('sv-usage-tray').checked, field('sv-usage-tray-mode').value, field('sv-usage-tray-backend').value,
      field('sv-usage-tray-seconds').value, field('sv-usage-tray-style').value], [true, 'rotate', 'cli-gone', '20', 'badge']);
    field('sv-terminal-font-size').value = '15';
    assert.deepEqual(usageOf(await save()), USAGE);
  } finally { window.close(); }
});

test('an edit in the usage section is saved, and only the edit', async () => {
  const store = { global: structuredClone(USAGE) };
  const { window, field, save } = await settingsWindow(store, undefined, USAGE_BACKENDS);
  try {
    usageRow(window, 'cli-x').checked = true;
    usageRow(window, 'cli-y').checked = false;
    field('sv-usage-tray-style').value = 'ring';
    assert.deepEqual(usageOf(await save()), {
      usageBackends: { 'cli-x': true, 'cli-y': false, 'cli-off': false },
      usageTray: { ...USAGE.usageTray, style: 'ring' },
    });
  } finally { window.close(); }
});

test('a usage value written elsewhere meanwhile survives the Save, stored before, in part or not at all', async () => {
  for (const before of [structuredClone(USAGE), { usageTray: { enabled: false } }, {}]) {
    const store = { global: structuredClone(before) };
    const { window, save } = await settingsWindow(store, undefined, USAGE_BACKENDS);
    try {
      store.global.usageBackends = { 'cli-y': false };
      store.global.usageTray = { ...before.usageTray, enabled: true, style: 'badge' };
      const written = structuredClone(store.global);
      written.usageTray.backendId ||= 'cli-x'; // the one the select shows
      assert.deepEqual(usageOf(await save()), usageOf(written), JSON.stringify(before));
    } finally { window.close(); }
  }
});

test('a tray backend that was never stored is the one the select shows', async () => {
  const store = { global: { usageTray: { enabled: true } } };
  const { window, field, save } = await settingsWindow(store, undefined, USAGE_BACKENDS);
  try {
    assert.equal(field('sv-usage-tray-backend').value, 'cli-x');
    assert.deepEqual((await save()).usageTray, { enabled: true, backendId: 'cli-x' });
    store.global.usageTray.enabled = false; // written elsewhere before the page is rebuilt (#985)
    assert.deepEqual((await save()).usageTray, { enabled: false, backendId: 'cli-x' });
  } finally { window.close(); }
});

test('typed seconds are saved where the stored ones lie outside the range', async () => {
  const store = { global: { usageTray: { ...USAGE.usageTray, rotateSeconds: 1000 } } };
  const { window, field, save } = await settingsWindow(store, undefined, USAGE_BACKENDS);
  try {
    field('sv-usage-tray-seconds').value = '600';
    assert.equal((await save()).usageTray.rotateSeconds, 600);
  } finally { window.close(); }
});
