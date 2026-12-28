'use strict';
// #970: the global layer of the app's own tool groups. off < app switch < backend (global) < project < template / session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const backends = require('../src/backends');
// Taken before any test resets the registry: the real descriptors, for the parity test below.
const BUILT_INS = backends.list();

const modes = require('../src/shared/backend-modes');
const spawn = require('../src/app/terminal/spawn');
const settings = require('../src/app/settings');
const skills = require('../src/app/skills');
const skillDelivery = require('../src/app/skill-delivery');
const transfer = require('../src/app/settings-transfer');
const { createContextWindowResolver } = require('../src/index/context-window');
const { stripComments } = require('./helpers/strip-comments');

const toggle = (id) => ({ id, type: 'toggle', default: false });
const OWNER = { id: 'ow', label: 'Owner', status: 'ready', enabled: true, configFields: [toggle('sshTools'), toggle('diffTool')] };
// A driver of the CLI group that does not declare the diff tool.
const DRIVER = { id: 'ow-gui', label: 'Owner GUI', status: 'ready', enabled: true, transcriptsOf: 'ow', modeLabel: 'GUI', configFields: [toggle('sshTools')] };
const TEMPLATE = { id: 'tpl', label: 'T', isProfile: true, baseId: 'ow', status: 'ready', configFields: OWNER.configFields };
const BY_ID = { ow: OWNER, 'ow-gui': DRIVER, tpl: TEMPLATE };

const spawnWith = (globalBlob, projectDefaults, list = [OWNER, DRIVER, TEMPLATE]) => spawn.init({
  getSetting: (key) => (key === 'global' ? globalBlob : (key.startsWith('project:') ? { backendDefaults: projectDefaults } : {})),
  backends: { list: () => list },
});

test('precedence: a later layer beats an earlier one, in both directions, and unset passes through', () => {
  const layers = ['app', 'backend', 'project', 'session'];
  const resolve = (set) => {
    const stored = (name) => (name in set ? { ow: { sshTools: set[name] } } : {});
    spawnWith({ appToolDefaults: 'app' in set ? { sshTools: set.app } : undefined, backendDefaults: stored('backend') }, stored('project'));
    return spawn.spawnOptionsFor(OWNER, '/proj', 'session' in set ? { sshTools: set.session } : {}).sshTools;
  };
  assert.equal(resolve({}), undefined, 'nothing stored is off');
  for (let i = 0; i < layers.length; i++) {
    for (const value of [true, false]) assert.equal(resolve({ [layers[i]]: value }), value, `${layers[i]} alone`);
    for (let j = i + 1; j < layers.length; j++) {
      for (const value of [true, false]) {
        assert.equal(resolve({ [layers[i]]: !value, [layers[j]]: value }), value, `${layers[j]}=${value} beats ${layers[i]}`);
      }
    }
  }
});

test('appToolLayer: only declared groups and real booleans', () => {
  const blob = { sshTools: true, diffTool: true, model: 'x', runEndMessages: true, nonsense: true };
  assert.deepEqual(modes.appToolLayer(blob, OWNER, BY_ID), { diffTool: true, sshTools: true });
  assert.deepEqual(modes.appToolLayer(blob, DRIVER, BY_ID), { sshTools: true }, 'an undeclared group stays out');
  assert.deepEqual(modes.appToolLayer({ sshTools: 'true', diffTool: 1 }, OWNER, BY_ID), {});
  assert.deepEqual(modes.appToolLayer({ sshTools: false }, OWNER, BY_ID), { sshTools: false });
  for (const bad of [undefined, null, 'x', 7]) assert.deepEqual(modes.appToolLayer(bad, OWNER, BY_ID), {});
  assert.deepEqual(modes.appToolLayer(blob, null, BY_ID), {});
});

test('appToolLayer: a template answers with its base\'s declarations', () => {
  const bare = { ...TEMPLATE, configFields: [] };
  assert.deepEqual(modes.appToolLayer({ diffTool: true }, bare, BY_ID), { diffTool: true });
  assert.deepEqual(modes.appToolLayer({ diffTool: true }, bare, new Map(Object.entries(BY_ID))), { diffTool: true });
});

test('a template over a base: the app switch is under the base\'s stored value, and a driver gets only its own groups', () => {
  spawnWith({ appToolDefaults: { sshTools: true, diffTool: true }, backendDefaults: { ow: { sshTools: false } } }, {});
  const viaTemplate = spawn.spawnOptionsFor(TEMPLATE, '/proj', {});
  assert.equal(viaTemplate.sshTools, false);
  assert.equal(viaTemplate.diffTool, true);
  const viaDriver = spawn.spawnOptionsFor(DRIVER, '/proj', {});
  assert.equal(viaDriver.sshTools, false, 'the field the group shares comes from the owner\'s entry, over the app switch');
  assert.equal('diffTool' in viaDriver, false);
});

function rendererStored(eff, backend) {
  const dom = new JSDOM('<!DOCTYPE html><body></body>', { url: 'http://localhost/', runScripts: 'outside-only' });
  const ctxVm = dom.getInternalVMContext();
  dom.window._backendsById = BY_ID;
  for (const f of ['src/shared/backend-modes.js', 'src/renderer/dialogs/dialogs.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), ctxVm, { filename: f });
  }
  return { ...dom.window.storedDefaultsFor(eff, backend) };
}

test('every reader gives the same answer for one mixed setup', async () => {
  backends._resetForTests();
  backends.init({ getGlobalSettings: () => ({ backendEnabled: { ow: true, 'ow-gui': true } }) });
  for (const d of [OWNER, DRIVER]) backends.register({ ...d, availability: () => ({ status: 'ready' }) });
  const globalBlob = { appToolDefaults: { sshTools: true, diffTool: true }, backendDefaults: { ow: { diffTool: false } } };
  const projectBlob = { backendDefaults: { 'ow-gui': { sshTools: false } }, appToolDefaults: { sshTools: false, diffTool: true } };
  const blobs = { global: globalBlob, 'project:/proj': projectBlob };
  const expected = { ow: { sshTools: true, diffTool: false }, 'ow-gui': { sshTools: false } };

  settings.init({ db: { getSetting: (k) => blobs[k] }, log: { info() {}, warn() {}, error() {} } });
  const eff = settings.effectiveSettings('/proj');
  assert.deepEqual(eff.appToolDefaults, globalBlob.appToolDefaults, 'global only: a project blob does not carry it');

  spawn.init({ getSetting: (k) => blobs[k] || {}, backends: { list: () => [OWNER, DRIVER] } });
  const resolver = createContextWindowResolver((k) => blobs[k], { listBackends: () => [OWNER, DRIVER] });
  const fallback = { ...eff, launchDefaults: undefined };
  for (const d of [OWNER, DRIVER]) {
    assert.deepEqual(spawn.spawnOptionsFor(d, '/proj', {}), expected[d.id], `spawn ${d.id}`);
    assert.deepEqual(eff.launchDefaults[d.id], expected[d.id], `effective ${d.id}`);
    assert.deepEqual(resolver.launchOptionsFor({ projectPath: '/proj' }, d, d.id), expected[d.id], `context window ${d.id}`);
    assert.deepEqual(rendererStored(eff, d), expected[d.id], `dialog ${d.id}`);
    assert.deepEqual(rendererStored(fallback, d), expected[d.id], `dialog fallback ${d.id}`);
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-apptools-'));
  fs.mkdirSync(path.join(dataDir, 'skills', 'house-style'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'skills', 'house-style', 'SKILL.md'), ['---', 'name: house-style', 'description: d', '---', 'body', ''].join('\n'));
  const original = skillDelivery.deliveryFor;
  try {
    for (const answer of [eff, fallback]) {
      const seen = {};
      skillDelivery.deliveryFor = async ({ target, options }) => { seen[target.id] = { ...options }; return { state: 'none', sentence: '', invocation: null }; };
      skills.init({
        backends: {
          list: () => [OWNER, DRIVER].map(b => ({ id: b.id, isProfile: false, status: 'ready', enabled: true, transcriptsOf: b.transcriptsOf })),
          get: (id) => BY_ID[id] || null,
          cliOwnerOf: (b) => b,
        },
        log: { warn() {}, error() {}, info() {} },
        dataDir,
        effectiveSettings: () => answer,
      });
      const row = skills.getSkillInventory({}).skills.find(r => r.name === 'house-style');
      await skills.getSkillDetail({ id: row.id });
      assert.deepEqual(seen, expected, 'skill detail');
    }
  } finally { skillDelivery.deliveryFor = original; }
});

test('export keeps appToolDefaults and an import carries it, like the toggles in backendDefaults', () => {
  const blob = { appToolDefaults: { sshTools: true, diffTool: false } };
  const payload = transfer.buildExportPayload(blob, 'now', []);
  const check = transfer.validateImportPayload(JSON.parse(JSON.stringify(payload)));
  assert.equal(check.ok, true);
  assert.deepEqual(transfer.mergeImport({ sidebarWidth: 1 }, check.global), { sidebarWidth: 1, ...blob });
});

// Parity (#970 A8). The descriptor side is what a launch actually gates on in spawn.js: a toggle that opens a group of
// the app's server is exactly a `declares('<id>')` in front of `mcpGroups.push`. A marker on the field could be
// forgotten on a new one; a group cannot open without its gate.
test('every backend that can offer the discovery tools offers the documentation tools (#973)', () => {
  const has = (b, id) => (b.configFields || []).some((f) => f.id === id);
  const offering = BUILT_INS.filter((b) => has(b, 'discoveryTools'));
  assert.ok(offering.length > 3);
  for (const b of offering) assert.ok(has(b, 'docsTools'), b.id);
});

test('the list, the launch gates and the descriptors name the same tool groups', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'terminal', 'spawn.js'), 'utf8'));
  const gated = [...src.matchAll(/mcpOptions\.(\w+) === true && declares\('(\w+)'\)\) mcpGroups\.push\(/g)];
  // `check` is not a user's option (#964): the session a project check runs in gets it. Every other group goes through a toggle.
  const pushed = [...src.matchAll(/mcpGroups\.push\('(\w+)'\)/g)].map(m => m[1]);
  assert.equal(pushed.length, src.split('mcpGroups.push(').length - 1, 'every push names its group');
  assert.ok(pushed.includes('check'));
  assert.equal(pushed.length - 1, gated.length, 'every group but `check` is opened through the gate read here');
  for (const m of gated) assert.equal(m[1], m[2]);
  const listed = modes.APP_TOOL_GROUPS.map(g => g.id);
  assert.deepEqual(gated.map(m => m[2]).sort(), [...listed].sort(), 'the global list and the launch gates');
  const declared = new Set(BUILT_INS.flatMap(b => (b.configFields || []).map(f => f.id)));
  for (const id of listed) assert.ok(declared.has(id), `${id} is declared by no backend`);
  for (const g of modes.APP_TOOL_GROUPS) assert.ok(g.label && g.description, g.id);
});
