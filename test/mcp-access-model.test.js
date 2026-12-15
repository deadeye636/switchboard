'use strict';
// #918 T8: the settings UI for other projects' access: the pure model, the section over fake doors, the global ask
// select, and the stale Save seen from the UI over the real `set-setting` path with a fake database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const model = require('../src/renderer/panels/settings-mcp-access');
const access = require('../src/app/project-access');
const settings = require('../src/app/settings');
const { settingsOwnerPath } = require('../src/shared/worktree-path');

const REN = path.join(__dirname, '..', 'src', 'renderer');
const tick = () => new Promise(r => setTimeout(r, 0));
const ROOT = path.join(os.tmpdir(), 'sb-access-ui-fake');
const p = (name) => path.join(ROOT, name);

// ---- the model

test('rowsOf: a row per source, a missing label falls back to the folder name, malformed rows are dropped', () => {
  const rows = model.rowsOf({ ok: true, sources: [
    { path: '/w/alpha', label: 'Alpha', read: true, start: false, listed: true },
    { path: '/w/beta', read: false, start: true, listed: false },
    { label: 'no path' }, null,
  ] });
  assert.deepEqual(rows, [
    { path: '/w/alpha', label: 'Alpha', read: true, start: false, listed: true },
    { path: '/w/beta', label: 'beta', read: false, start: true, listed: false },
  ]);
  assert.deepEqual(model.rowsOf({ ok: false }), []);
  assert.deepEqual(model.rowsOf(null), []);
});

test('addChoices: exactly what main answered, no path compared here', () => {
  const answered = [{ path: '/w/a', label: 'A' }, { path: '/w/b' }, { label: 'no path' }, null];
  assert.deepEqual(model.addChoices(answered), [{ path: '/w/a', label: 'A' }, { path: '/w/b', label: 'b' }]);
  assert.deepEqual(model.addChoices([]), []);
  assert.deepEqual(model.addChoices(null), []);
});

test('afterToggle: unchecking Read leaves Start, and the other way round', () => {
  const row = { read: true, start: true };
  assert.deepEqual(model.afterToggle(row, 'read', false), { read: false, start: true });
  assert.deepEqual(model.afterToggle(row, 'start', false), { read: true, start: false });
  assert.deepEqual(model.afterToggle({ read: false, start: true }, 'read', true), { read: true, start: true });
});

test('askValue: only ask and refuse exist, anything else is ask', () => {
  assert.equal(model.askValue({ mcpAccessAsk: 'refuse' }), 'refuse');
  assert.equal(model.askValue({ mcpAccessAsk: 'ask' }), 'ask');
  for (const bad of [null, undefined, {}, { mcpAccessAsk: 'always' }, { mcpAccessAsk: 1 }, 'refuse']) assert.equal(model.askValue(bad), 'ask');
});

// ---- the section, over the real doors and a fake database

function world(blobs = {}) {
  const db = new Map(Object.entries(blobs));
  const states = new Map(['alpha', 'beta', 'gamma'].map(n => [p(n), { registered: true }]));
  const handlers = new Map();
  const log = { info() {}, warn() {}, debug() {} };
  settings.init({
    db: {
      getSetting: (k) => (db.has(k) ? JSON.parse(JSON.stringify(db.get(k))) : null),
      setSetting: (k, v) => { db.set(k, JSON.parse(JSON.stringify(v))); },
      deleteSetting: (k) => db.delete(k),
      listSettings: () => [],
      getProjectStates: () => states,
    },
    startBackendWatchers() {},
    indexWorker: { postReconcile() {} },
    notifyRendererProjectsChanged() {},
    log,
  });
  settings.registerIpc({ handle: (name, fn) => handlers.set(name, fn) });
  const ctx = {
    getProjectBlob: (o) => settings.getProjectBlob(o),
    persistProjectBlob: (o, v) => settings.persistProjectBlob(o, v),
    getGlobalSettings: () => (db.has('global') ? db.get('global') : null),
    projectStates: () => states,
    exists: () => true,
    isForeignNetworkFile: () => false,
    displayNames: () => new Map([[p('alpha'), 'Alpha'], [p('beta'), 'Beta'], [p('gamma'), 'Gamma']]),
    log,
  };
  const store = access.createAccessStore(ctx);
  access.init(ctx);
  const ipc = new Map();
  access.registerIpc({ handle: (name, fn) => ipc.set(name, fn) });
  return { db, handlers, ipc, store };
}
const plain = (v) => JSON.parse(JSON.stringify(v)); // a value built in the jsdom realm has other prototypes
const key = (name) => 'project:' + settingsOwnerPath(p(name));

function page(w, extraApi = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="body"><section class="settings-cat" data-cat="mcp"><div id="sv-mcp-access"></div></section>'
    + '<div id="sv-mcp-access-ask"></div></div></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
  const ctx = dom.getInternalVMContext();
  const calls = [];
  dom.window.api = {
    mcpAccessGet: (a) => Promise.resolve(w.ipc.get('mcp-access-get')({}, a)),
    mcpAccessSet: (a) => { calls.push(a); return Promise.resolve(w.ipc.get('mcp-access-set')({}, a)); },
    mcpAccessProjects: (a) => Promise.resolve(w.ipc.get('mcp-access-projects')({}, a)),
    ...extraApi,
  };
  vm.runInContext(fs.readFileSync(path.join(REN, 'panels/settings-mcp-access.js'), 'utf8'), ctx, { filename: 'settings-mcp-access.js' });
  return { dom, calls, body: dom.window.document.getElementById('body'), mod: dom.window.settingsMcpAccess };
}

const sourcesIn = (body) => [...body.querySelectorAll('.sv-mcp-access-row')].map(r => r.dataset.path);
const pickerPaths = (body) => [...body.querySelectorAll('#sv-mcp-access-picker option')].map(o => o.value).filter(Boolean);

test('the section lists the grants, offers only main\'s answer minus listed and self, and adds, toggles and removes', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta')], start: [] } } });
  const { body, mod, dom, calls } = page(w);
  const ac = new dom.window.AbortController();
  await mod.bindProject(body, ac.signal, p('alpha'));
  assert.deepEqual(sourcesIn(body), [p('beta')]);
  assert.deepEqual(pickerPaths(body), [p('gamma')], 'beta is listed, alpha is the project itself');
  // Add: a new source starts with Read only.
  body.querySelector('#sv-mcp-access-picker').value = p('gamma');
  body.querySelector('#sv-mcp-access-add').click();
  await tick(); await tick();
  assert.deepEqual(plain(calls.at(-1)), { projectPath: p('alpha'), sourcePath: p('gamma'), read: true, start: false });
  assert.deepEqual(sourcesIn(body).sort(), [p('beta'), p('gamma')].sort());
  // Start on, then Read off: Start stays.
  const beta = () => body.querySelector(`.sv-mcp-access-row[data-path="${p('beta').replace(/\\/g, '\\\\')}"]`);
  const flip = (kind) => { const i = beta().querySelector(`input[data-kind="${kind}"]`); i.checked = !i.checked; i.dispatchEvent(new dom.window.Event('change')); };
  flip('start'); await tick(); await tick();
  flip('read'); await tick(); await tick();
  assert.deepEqual(plain(calls.at(-1)), { projectPath: p('alpha'), sourcePath: p('beta'), read: false, start: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess.start, [p('beta')]);
  assert.equal(beta().querySelector('input[data-kind="read"]').checked, false);
  assert.equal(beta().querySelector('input[data-kind="start"]').checked, true);
  // Remove.
  beta().querySelector('[data-action="remove"]').click();
  await tick(); await tick();
  assert.deepEqual(sourcesIn(body), [p('gamma')]);
  assert.deepEqual(pickerPaths(body), [p('beta')]);
  ac.abort();
});

test('a source that is no longer on the project list is marked', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('gone')], start: [] } } });
  const { body, mod, dom } = page(w);
  await mod.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  assert.equal(body.querySelectorAll('.sv-mcp-access-unlisted').length, 1);
});

test('a refused write shows main\'s sentence and the list still shows what is stored', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta')], start: [] } } });
  const { body, mod, dom } = page(w, { mcpAccessSet: () => Promise.resolve({ ok: false, error: 'No.' }) });
  await mod.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  body.querySelector('[data-action="remove"]').click();
  await tick(); await tick();
  assert.equal(body.querySelector('#sv-mcp-access-msg').textContent, 'No.');
  assert.deepEqual(sourcesIn(body), [p('beta')]);
});

test('every string is set as text: a hostile project name makes no element', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta')], start: [] } } });
  const { body, mod, dom } = page(w, { mcpAccessProjects: () => Promise.resolve([{ path: p('gamma'), label: '<img src=x onerror=1>' }]) });
  await mod.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  assert.equal(body.querySelector('img'), null);
  assert.ok([...body.querySelectorAll('#sv-mcp-access-picker option')].some(o => o.textContent === '<img src=x onerror=1>'));
});

test('the section re-reads on mcp-access-changed, subscribes once per bind and lets go when the bind ends', async () => {
  const w = world({ [key('alpha')]: {} });
  const subs = new Set();
  const { body, mod, dom } = page(w, { onMcpAccessChanged: (cb) => { subs.add(cb); return () => subs.delete(cb); } });
  const first = new dom.window.AbortController();
  await mod.bindProject(body, first.signal, p('alpha'));
  assert.equal(subs.size, 1, 'one listener for one bind');
  assert.deepEqual(sourcesIn(body), []);
  w.store.writeGrant(p('alpha'), p('beta'), { read: true }); // an "Allow always" while the page is open
  [...subs][0]();
  await tick(); await tick();
  assert.deepEqual(sourcesIn(body), [p('beta')]);
  // An Apply rebuild: the old bind ends, the new one subscribes; the count never grows.
  first.abort();
  assert.equal(subs.size, 0, 'the old listener is released with its signal');
  const second = new dom.window.AbortController();
  await mod.bindProject(body, second.signal, p('alpha'));
  assert.equal(subs.size, 1);
  second.abort();
  assert.equal(subs.size, 0);
});

test('a fast second toggle while a write is out is not built from the stale row and cannot re-grant Read', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta')], start: [p('beta')] } } });
  let release;
  const gate = new Promise(r => { release = r; });
  const { body, mod, dom, calls } = page(w, {
    mcpAccessSet: async (a) => { calls.push(a); await gate; return w.ipc.get('mcp-access-set')({}, a); },
  });
  await mod.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  const row = () => body.querySelector('.sv-mcp-access-row');
  const flip = (kind) => { const i = row().querySelector(`input[data-kind="${kind}"]`); i.checked = !i.checked; i.dispatchEvent(new dom.window.Event('change')); };
  flip('read');
  assert.ok([...row().querySelectorAll('input, button')].every(c => c.disabled), 'every control of the list is off while the write is out');
  flip('start'); // a change event that still arrives (a synthetic one ignores `disabled`)
  assert.equal(calls.length, 1, 'the second change sends nothing');
  release();
  await tick(); await tick();
  assert.deepEqual(plain(calls[0]), { projectPath: p('alpha'), sourcePath: p('beta'), read: false, start: true });
  assert.deepEqual(w.db.get(key('alpha')).mcpAccess, { read: [], start: [p('beta')] }, 'Read was not re-granted');
  assert.ok([...row().querySelectorAll('input, button')].every(c => !c.disabled), 'the redraw turns the controls back on');
});

test('a read that started before a write cannot redraw the controls enabled while the write is out', async () => {
  const w = world({ [key('alpha')]: { mcpAccess: { read: [p('beta')], start: [p('beta')] } } });
  let holdGet = false, releaseGet, releaseSet;
  const gateSet = new Promise(r => { releaseSet = r; });
  const subs = new Set();
  const { body, mod, dom } = page(w, {
    mcpAccessGet: async (a) => {
      if (holdGet) await new Promise(r => { releaseGet = r; });
      return w.ipc.get('mcp-access-get')({}, a);
    },
    mcpAccessSet: async (a) => { await gateSet; return w.ipc.get('mcp-access-set')({}, a); },
    onMcpAccessChanged: (cb) => { subs.add(cb); return () => subs.delete(cb); },
  });
  await mod.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  const row = () => body.querySelector('.sv-mcp-access-row');
  holdGet = true;
  [...subs][0](); // a read starts and is held
  await tick();
  holdGet = false;
  const i = row().querySelector('input[data-kind="read"]');
  i.checked = false; i.dispatchEvent(new dom.window.Event('change')); // the write goes out
  releaseGet(); // the older read answers while the write is still out
  await tick(); await tick();
  assert.ok([...row().querySelectorAll('input, button')].every(c => c.disabled), 'the older read did not turn the controls back on');
  releaseSet();
  await tick(); await tick(); await tick();
  assert.ok([...row().querySelectorAll('input, button')].every(c => !c.disabled));
});

test('the stale Save: a window opened before the grant saves the project and the grant is still there', async () => {
  const w = world({ [key('alpha')]: { displayName: 'A' } });
  const { body, mod, dom } = page(w);
  await mod.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  assert.deepEqual(sourcesIn(body), []);
  w.store.writeGrant(p('alpha'), p('beta'), { read: true }); // the "Allow always" from the ask box
  await w.handlers.get('set-setting')({}, key('alpha'), { displayName: 'B' }); // the window's whole-blob Save, which never held the grant
  assert.deepEqual(w.db.get(key('alpha')), { displayName: 'B', mcpAccess: { read: [p('beta')], start: [] } });
  await dom.window.settingsMcpAccess.bindProject(body, new dom.window.AbortController().signal, p('alpha'));
  assert.deepEqual(sourcesIn(body), [p('beta')]);
});

// ---- the global ask select

test('the ask select shows the stored value and writes only mcpAccessAsk through merge-setting on global', async () => {
  const merged = [];
  const w = world();
  const { body, mod, dom } = page(w, {
    getSetting: () => Promise.resolve({ mcpAccessAsk: 'refuse', sidebarWidth: 3 }),
    mergeSetting: (k, v) => { merged.push([k, v]); return Promise.resolve({ ok: true }); },
  });
  mod.bindAsk(body, new dom.window.AbortController().signal);
  await tick();
  const select = body.querySelector('#sv-mcp-access-ask-select');
  assert.equal(select.value, 'refuse');
  assert.deepEqual([...select.options].map(o => o.value), ['ask', 'refuse']);
  select.value = 'ask';
  select.dispatchEvent(new dom.window.Event('change'));
  await tick();
  assert.deepEqual(plain(merged), [['global', { mcpAccessAsk: 'ask' }]]);
});

test('a failed ask write puts the select back and says so', async () => {
  const w = world();
  const { body, mod, dom } = page(w, {
    getSetting: () => Promise.resolve({ mcpAccessAsk: 'ask' }),
    mergeSetting: () => Promise.reject(new Error('x')),
  });
  mod.bindAsk(body, new dom.window.AbortController().signal);
  await tick();
  const select = body.querySelector('#sv-mcp-access-ask-select');
  select.value = 'refuse';
  select.dispatchEvent(new dom.window.Event('change'));
  await tick();
  assert.equal(select.value, 'ask');
  assert.match(body.querySelector('#sv-mcp-access-ask .sv-mcp-form-msg').textContent, /could not be saved/);
});

// ---- the "?" help: long text behind the existing toggle, one short line visible (owner request)

function loadSections() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="body"></div></body></html>', { url: 'http://localhost/', runScripts: 'outside-only' });
  const ctx = dom.getInternalVMContext();
  for (const rel of ['lib/utils.js', '../shared/external-mcp-validate.js', '../shared/external-mcp-form.js', '../shared/mcp-addon-catalog.js',
    'panels/plugins-kit.js', 'panels/settings-mcp-access.js', 'panels/settings-external-mcp.js', 'panels/settings-plugins.js']) {
    vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  }
  return dom;
}

// What `bindHelpToggles` in settings-panel.js reads: a `.settings-help` inside a `.settings-field-info` that holds a `.settings-more`.
const helpPairs = (root) => [...root.querySelectorAll('.settings-help')].filter(b => {
  const info = b.closest('.settings-field-info');
  return info && info.querySelector('.settings-more');
});

test('the access section: one short visible line, the long text, Start/Read meaning and the vendor sentence behind the ?', () => {
  const dom = loadSections();
  const body = dom.window.document.getElementById('body');
  body.innerHTML = dom.window.settingsExternalMcp.sectionHtml([], false);
  const info = body.querySelector('#sv-mcp-access-info');
  assert.equal(helpPairs(info).length, 1);
  const visible = info.querySelector('.settings-description').textContent;
  assert.ok(visible.length < 90 && !/vendor|Start|Read/.test(visible), 'the visible line is short and says no detail');
  const more = info.querySelector('.settings-more').textContent;
  assert.match(more, /Start lets their sessions start a review or task here, and that review or task can read this project/);
  assert.match(more, /does not let their sessions list or read this project's sessions, that is Read/);
  assert.match(more, /Read lets their sessions list and read this project's sessions and handoffs/);
  assert.match(more, /goes to the vendor/);
  assert.ok(body.querySelector('#sv-mcp-access'), 'the host for the rows is there');
});

test('the prune list: a short summary is visible, the per-CLI lines are behind the ? and keep their data', async () => {
  const dom = loadSections();
  const { window } = dom;
  window.api = { backends: { list: async () => ({ backends: [
    { id: 'a', label: 'Alpha CLI', enabled: true, capabilities: { mcpPrune: { state: 'yes', note: null } } },
    { id: 'b', label: 'Beta CLI', enabled: true, capabilities: { mcpPrune: { state: 'no', note: 'declines for now' } } },
    { id: 'c', label: 'Gamma CLI', enabled: true, capabilities: { mcpPrune: { state: 'limited', note: 'only some' } } },
  ] }) } };
  const body = window.document.getElementById('body');
  body.innerHTML = window.settingsExternalMcp.sectionHtml([], true);
  const field = body.querySelector('#sv-external-mcp-prune').closest('.settings-field');
  assert.equal(helpPairs(field).length, 1);
  window.settingsExternalMcp.bind(body, new window.AbortController().signal);
  await tick();
  assert.equal(body.querySelector('#sv-external-mcp-prune-summary').textContent, 'Applied for 1 of 3 CLIs, partly for 1.');
  const more = body.querySelector('#sv-external-mcp-prune-more');
  assert.ok(more.classList.contains('settings-more'));
  assert.match(more.textContent, /Alpha CLI: applied/);
  assert.match(more.textContent, /Beta CLI: not applied \(declines for now\)/);
  assert.match(more.textContent, /Gamma CLI: partly applied \(only some\)/);
});

test('the global ask field has its long text behind the ?', () => {
  const dom = loadSections();
  const body = dom.window.document.getElementById('body');
  body.innerHTML = dom.window.settingsPlugins.sectionsHtml('global');
  const host = body.querySelector('#sv-mcp-access-ask');
  const info = host.closest('.settings-field').querySelector('.settings-field-info');
  assert.equal(helpPairs(info).length, 1);
  assert.ok(info.querySelector('.settings-description').textContent.length < 90);
  assert.match(info.querySelector('.settings-more').textContent, /Ask me.*Refuse without asking/);
});
