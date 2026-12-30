'use strict';
// The native Codex backend's descriptor (#734, spec 49 T11): whose rows it opens, what it starts, what it refuses. Its
// protocol has files of its own (test/codex-native-*.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const backends = require('../src/backends');
const codex = require('../src/backends/codex');
const version = require('../src/backends/codex-native/version');
const { resolveExecutable } = require('../src/backends/codex-native/executable');

const native = () => backends.get('codex-native');
function enabled(t, flags) {
  backends.init({ getGlobalSettings: () => ({ backendEnabled: flags }) });
  t.after(() => backends.init({ getGlobalSettings: () => ({}) }));
}

test('it drives Codex\' rows: the store and the trust file are Codex\', the discovery and the account stay there', () => {
  const d = native();
  assert.equal(d.transport, 'rpc');
  assert.equal(d.transcriptsOf, 'codex');
  assert.equal(d.modeLabel, 'GUI');
  assert.equal(d.trustBeforeStart, true);
  assert.equal(backends.isEnabled(d, {}), false, 'off until the user switches it on');
  for (const k of ['projectTrust', 'transcriptPathFor', 'deleteSessions', 'rewriteProjectPath', 'resolveLineage', 'contextWindow', 'PARSER_SCHEMA_VERSION', 'cliHomeEnv', 'listResources', 'listModels']) {
    assert.ok(codex[k] !== undefined, `${k} is something Codex answers`);
    assert.strictEqual(d[k], codex[k], `${k} is Codex' own answer, forwarded`);
  }
  for (const k of ['usage', 'liveRefFor', 'matchLiveSession', 'discoverSessions', 'parseSession', 'watchTargets', 'sharedResources']) {
    assert.ok(!d[k], `${k} stays with the terminal backend`);
  }
});

test('its options are Codex\' own declarations, so both modes store them once', () => {
  const { sharedIdsOfGroup, cliGroups } = require('../src/shared/backend-modes');
  assert.deepEqual(native().configFields.map(f => f.id), ['model', 'effort', 'approvalMode', 'sandbox', 'whoApproves', 'diffTool', 'discoveryTools', 'reviewTools', 'taskTools', 'browserTools', 'sshTools', 'contextTools', 'docsTools', 'runEndMessages', 'callerModels', 'callerEfforts']);
  // #941: `runEndMessages` is the pipe's own field (only a pipe has a queue for the app's message), so it is not shared. Nor are
  // the two release fields (#946): only this backend is a target of a review or task. Nor `whoApproves` (#990): terminal Codex is not measured.
  const OWN = ['whoApproves', 'runEndMessages', 'callerModels', 'callerEfforts'];
  for (const f of native().configFields.filter((x) => !OWN.includes(x.id))) assert.strictEqual(f, codex.configFields.find(c => c.id === f.id));
  const group = cliGroups([codex, native()]).find(g => g.owner.id === 'codex');
  assert.deepEqual([...sharedIdsOfGroup(group)].sort(), ['approvalMode', 'browserTools', 'contextTools', 'diffTool', 'discoveryTools', 'docsTools', 'effort', 'model', 'reviewTools', 'sandbox', 'sshTools', 'taskTools']);
});

test('a marked row opens here, an unmarked one in the terminal, and a stored choice wins', (t) => {
  enabled(t, { codex: true, 'codex-native': true });
  const both = new Set(['codex', 'codex-native']);
  const marked = { backendId: 'codex', transport: 'rpc' };
  assert.equal(backends.openerFor(marked, null, both), 'codex-native');
  assert.equal(backends.openerFor({ backendId: 'codex' }, null, both), 'codex');
  assert.equal(backends.openerFor(marked, 'codex', both), 'codex');
  assert.equal(backends.openerFor({ backendId: 'codex' }, 'codex-native', both), 'codex-native');
  assert.equal(backends.openerFor({ backendId: 'claude', transport: 'rpc' }, 'codex-native', both), 'claude', 'another CLI\'s row is not its to open');
  // Codex is gone or cannot be started: the row goes back to the terminal backend.
  assert.equal(backends.openerFor(marked, 'codex-native', new Set(['codex'])), 'codex');
});

test('switched off, every row is the terminal backend\'s', (t) => {
  enabled(t, { codex: true, 'codex-native': false });
  assert.equal(backends.openerFor({ backendId: 'codex', transport: 'rpc' }), 'codex');
  assert.equal(backends.openerFor({ backendId: 'codex' }, 'codex-native'), 'codex');
});

test('a session it starts is recorded under Codex, and Codex\' store is read with the terminal backend off', (t) => {
  assert.equal(backends.rowOwnerOf('codex-native'), 'codex');
  assert.equal(backends.recordOwnerOf(native()), backends.get('codex'));
  enabled(t, { codex: false, 'codex-native': true });
  assert.equal(backends.storesRead().has('codex'), true);
});

test('the launch is the program and one argument; the conversation is said over the pipe', () => {
  const launch = (more) => native().buildLaunch({ cwd: '/p', sessionId: 's1', options: {}, ...more });
  const fresh = launch();
  assert.deepEqual([fresh.args, fresh.env, fresh.spawnMode, fresh.cwd], [['app-server'], {}, 'argv', '/p']);
  assert.equal(fresh.init.resume, null, 'the app\'s own id for a new session is not a conversation of Codex\'');
  assert.equal(launch({ resume: true }).init.resume, 's1');
  const fork = launch({ resume: true, forkFrom: 'parent' }).init;
  assert.deepEqual([fork.resume, fork.forkFrom], [null, 'parent']);
  const set = launch({ options: { model: 'm', effort: 'low', approvalMode: 'never', sandbox: 'read-only', profile: 'x', addDirs: '/y' } });
  assert.deepEqual(set.args, ['app-server'], 'an option of the terminal\'s is not put on this command line');
  assert.deepEqual([set.init.model, set.init.effort, set.init.approvalPolicy, set.init.sandbox], ['m', 'low', 'never', 'read-only']);
  assert.deepEqual([fresh.init.model, fresh.init.effort, fresh.init.approvalPolicy, fresh.init.sandbox], [null, null, null, null], 'what nobody set Codex decides');
});

test('the registry only looks for the program; the version is asked for a launch, and one that cannot be read starts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cxn-'));
  const file = path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
  fs.writeFileSync(file, 'x', { mode: 0o755 });
  const realPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = realPath;
    version.resetCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.PATH = dir;
  version.resetCache();
  const { file: found } = resolveExecutable();
  assert.equal(String(found).toLowerCase(), file.toLowerCase(), 'the stand-in is what is found');
  assert.deepEqual(native().probe(), { ok: true, exe: found }, 'answered at once');
  assert.deepEqual(await native().probe({ launch: true }), { ok: true, exe: found }, 'not a program that says its version');

  // The answer is kept per file, so the version this stand-in has is the one given here.
  version.resetCache();
  await version.installedVersion(found, { run: async () => ({ status: 0, stdout: 'codex-cli 0.150.0' }) });
  assert.deepEqual(await native().probe({ launch: true }), { ok: false, reason: 'Codex (GUI) needs Codex 0.151.0 or newer; 0.150.0 is installed.' });
  assert.equal(native().probe().ok, true, 'and the list still asks nothing');

  process.env.PATH = path.join(dir, 'empty');
  const none = native().probe();
  assert.equal(none.ok, false);
  assert.ok(none.reason.length > 10);
});
