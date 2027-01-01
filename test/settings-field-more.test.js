'use strict';
// #919 T2 — a descriptor field may carry `more` (the longer text) beside its short `description`; every form that
// draws the description draws `more` behind the same "?" (`.settings-help` + `.settings-more`).
//
// Four places read it: the global launch page, the project's inline rows, the integrations rows and the template
// editor (all `panels/backends-panel.js`), and the New Session Configure dialog (`dialogs/dialogs.js`). The "?" is
// wired in two ways that must not both fire: settings-panel.js binds each button (`helpBound`), and
// `lib/model-choices.js` delegates on the form root for the dialogs, which load no settings-panel.js.
//
// What this does not see: the real `backends-list` projection (main.js, IPC); `resource-sources.js` `projectFields`
// is asserted below to hand a field's `more` on untouched, which is the only transformation in that path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { pageScripts } = require('./helpers/page-scripts');
const resourceSources = require('../src/app/resource-sources');

const SRC = path.join(__dirname, '..', 'src');
const REN = path.join(SRC, 'renderer');
const PROJECT_PATH = '/projects/example/alpha';
const MORE_TEXT = 'zebrafish detail that only the longer text carries';

const BACKEND = {
  id: 'cli-x', label: 'CLI X', status: 'ready', available: true, enabled: true, isProfile: false,
  resourceDiscovery: false, transcriptsOf: null, modeLabel: null,
  configFields: [
    { id: 'plain', label: 'Plain', type: 'toggle', default: false, description: 'Short line.' },
    { id: 'rich', label: 'Rich', type: 'toggle', default: false, description: 'Short line.', more: MORE_TEXT + ' <b>not markup</b>' },
  ],
  integrations: { title: 'Integrations', fields: [
    { id: 'hook', domId: 'sv-hook', type: 'toggle', label: 'Hook', description: 'Short line.', more: MORE_TEXT },
  ] },
};

function makeApi(backends) {
  const anyCall = () => new Proxy(function () {}, { get: (t, p) => (p === 'then' ? undefined : anyCall()), apply: () => Promise.resolve({ ok: true }) });
  const target = {
    platform: 'linux',
    getSetting: async () => ({}),
    getShellProfiles: async () => [],
    projectTagsGet: async () => [],
    projectTagsListAll: async () => [],
    tagDefsList: async () => ({ ok: true, tags: [] }),
    getAboutInfo: async () => ({}),
    backends: {
      list: async () => ({ backends, defaultLaunchTarget: backends[0].id }),
      listResources: async () => ({ ok: true, resources: [] }),
    },
    profiles: { list: async () => ({ profiles: [] }) },
  };
  return new Proxy(target, { get: (t, p) => (p in t ? t[p] : (p === 'then' ? undefined : anyCall())) });
}

// The settings window the way settings-short-text.test.js builds it: every script settings.html names, one context.
async function settingsWindow(scope) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="settings-viewer" style="display:none;">
    <div id="settings-viewer-header"><span id="settings-viewer-title">Settings</span></div>
    <div id="settings-viewer-body"></div></div></body></html>`, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.api = makeApi([BACKEND]);
  window.bookmarksTags = { pickColor: () => '#61afef', palette: ['#e06c75'] };
  Object.defineProperty(window, 'CSS', { value: { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') }, configurable: true });
  const ctx = dom.getInternalVMContext();
  for (const rel of pageScripts('settings.html').filter((s) => !s.endsWith('settings-window.js'))) {
    vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  }
  await window.openSettingsViewer(scope, scope === 'project' ? PROJECT_PATH : undefined);
  await new Promise((r) => setTimeout(r, 300));
  return { window, body: window.document.getElementById('settings-viewer-body') };
}

const fieldOf = (root, label) => [...root.querySelectorAll('.settings-field')]
  .find((f) => f.querySelector('.settings-label') && f.querySelector('.settings-label').textContent.trim() === label);

function assertClosedThenToggles(field) {
  const info = field.querySelector('.settings-field-info');
  const btn = info.querySelector('.settings-field-header .settings-help');
  const more = info.querySelector('.settings-more');
  assert.ok(btn, 'a "?" sits in the field header');
  assert.ok(more, 'the longer text is a .settings-more in the same .settings-field-info');
  assert.ok(!more.classList.contains('open'), 'closed to start with');
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  btn.click();
  assert.ok(more.classList.contains('open'), 'one click opens it (and not twice: nested roots toggle once)');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  btn.click();
  assert.ok(!more.classList.contains('open'), 'the next click closes it');
}

test('the global launch page draws a "?" and a closed block for a field with more, none for one without', async () => {
  const { window, body } = await settingsWindow('global');
  try {
    body.querySelector('.backend-gear[data-id="cli-x"]').click();
    const rich = fieldOf(body, 'Rich');
    assert.ok(rich, 'the page has the field');
    assertClosedThenToggles(rich);
    assert.equal(rich.querySelector('.settings-more').textContent, MORE_TEXT + ' <b>not markup</b>', 'plain text, escaped, no markup');
    assert.equal(rich.querySelector('.settings-more b'), null);
    const plain = fieldOf(body, 'Plain');
    assert.equal(plain.querySelector('.settings-help'), null, 'no "?" without more');
    assert.equal(plain.querySelector('.settings-more'), null);
    assertClosedThenToggles(fieldOf(body, 'Hook'));
  } finally { window.close(); }
});

test('the project window draws the same "?" on an inline backend row', async () => {
  const { window, body } = await settingsWindow('project');
  try {
    const pane = body.querySelector('section[data-cat="backend:cli-x"]');
    assert.ok(pane, 'the backend has a pane in the project window');
    assertClosedThenToggles(fieldOf(pane, 'Rich'));
    assert.equal(fieldOf(pane, 'Plain').querySelector('.settings-help'), null);
  } finally { window.close(); }
});

test('the settings search finds text that sits only inside a closed .settings-more', async () => {
  const { window, body } = await settingsWindow('global');
  try {
    body.querySelector('.backend-gear[data-id="cli-x"]').click();
    const search = body.querySelector('#sv-search');
    search.value = 'zebrafish';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    const rich = fieldOf(body, 'Rich');
    assert.notEqual(rich.style.display, 'none', 'the field with the word in its more is shown');
    assert.ok(!rich.querySelector('.settings-more').classList.contains('open'), 'and the more is still closed');
    assert.equal(fieldOf(body, 'Plain').style.display, 'none', 'a field without the word is hidden');
  } finally { window.close(); }
});

test('the Configure dialog draws the "?" and opens it, without settings-panel.js', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
  const { window } = dom;
  const ctx = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync(path.join(REN, 'lib', 'model-choices.js'), 'utf8'), ctx, { filename: 'model-choices.js' });
  const mc = window.modelChoices;
  const field = BACKEND.configFields[1];
  // The row markup dialogs.js writes for a field: header with the "?", the short line, the block.
  const form = window.document.createElement('div');
  form.innerHTML = `<div class="settings-field"><div class="settings-field-info">
    <div class="settings-field-header"><span class="settings-label">Rich</span>${mc.helpButtonHtml(field)}</div>
    <div class="settings-description">Short line.</div>${mc.moreHtml(field)}</div></div>`;
  window.document.body.appendChild(form);
  mc.bind(form);
  try {
    assertClosedThenToggles(form.querySelector('.settings-field'));
    assert.equal(mc.helpButtonHtml(BACKEND.configFields[0]), '');
    assert.equal(mc.moreHtml(BACKEND.configFields[0]), '');
  } finally { window.close(); }
  // And both dialogs actually call the helpers on the descriptor's field (a source check: the dialogs have no seam).
  const dialogs = fs.readFileSync(path.join(REN, 'dialogs', 'dialogs.js'), 'utf8');
  assert.equal((dialogs.match(/modelChoices\.helpButtonHtml\(f\)/g) || []).length, 2, 'both dialog rows draw the "?"');
  assert.equal((dialogs.match(/modelChoices\.moreHtml\(f\)/g) || []).length, 2, 'both dialog rows draw the block');
});

test('the backends-list projection hands a field\'s more on untouched', () => {
  const b = { id: 'cli-x', configFields: BACKEND.configFields };
  assert.deepEqual(resourceSources.projectFields(b), BACKEND.configFields, 'a field with no source choice passes as it is');
  const sourced = { id: 'cli-y', configFields: [{ id: 'src', label: 'S', type: 'select', choices: ['none'], choicesFrom: 'sharedResourceSources', more: 'kept' }] };
  const out = resourceSources.projectFields(sourced);
  assert.equal(out[0].more, 'kept', 'a field the projection rewrites keeps its more');
});

// #919 G1: only a `more` with newlines (the per-mode paragraphs) keeps them; every other .settings-more collapses
// whitespace, so a pill row spread over indented lines is not drawn with line breaks. jsdom has no cascade for the
// stylesheet, so this pins the selector and the class moreHtml sets.
test('white-space: pre-line is scoped to .settings-more-paras, which moreHtml sets only for a multi-line more', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'renderer', 'style.css'), 'utf8');
  const rule = (sel) => new RegExp(sel.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}').exec(css);
  assert.ok(!/white-space:\s*pre-line/.test(rule('.settings-more')[1]), 'the base .settings-more does not keep newlines');
  assert.match(rule('.settings-more.settings-more-paras')[1], /white-space:\s*pre-line/);
  const mc = require('../src/renderer/lib/model-choices');
  assert.match(mc.moreHtml({ more: 'A: one\n\nB: two' }), /class="settings-more settings-more-paras"/);
  assert.doesNotMatch(mc.moreHtml({ more: 'one line' }), /settings-more-paras/);
});
