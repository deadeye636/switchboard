'use strict';
// src/backends/codex-native/version.js: which Codex the GUI backend can drive (#734). The reading of `--version` itself is
// src/backends/cli-version.js, tested here for the Codex floor and in claude-native.test.js for Claude's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const version = require('../src/backends/codex-native/version');
const claudeVersion = require('../src/backends/claude-native/version');

test('the version is read off what Codex prints', () => {
  assert.deepEqual(version.parseVersion('codex-cli 0.173.0'), [0, 173, 0]);
  assert.deepEqual(version.parseVersion('codex-cli 0.144.0-alpha.2'), [0, 144, 0]);
  assert.equal(version.parseVersion('nonsense'), null);
});

test('the floor is 0.144.0, and the refusal names both versions', () => {
  assert.equal(version.refusalFor([0, 143, 9]), 'Codex (GUI) needs Codex 0.144.0 or newer; 0.143.9 is installed.');
  assert.equal(version.refusalFor([0, 144, 0]), null);
  assert.equal(version.refusalFor([1, 0, 0]), null);
  assert.equal(version.refusalFor(null), null, 'an unreadable version refuses nothing');
});

test('the answer is kept per binary, and each backend keeps its own', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-version-'));
  const file = path.join(dir, 'codex.exe');
  fs.writeFileSync(file, 'x');
  t.after(() => { version.resetCache(); claudeVersion.resetCache(); fs.rmSync(dir, { recursive: true, force: true }); });
  version.resetCache();
  claudeVersion.resetCache();
  const run = (stdout, status = 0) => async () => ({ status, stdout });
  assert.deepEqual(await version.installedVersion(file, { run: run('codex-cli 0.150.0') }), [0, 150, 0]);
  assert.deepEqual(await version.installedVersion(file, { run: run('codex-cli 9.9.9') }), [0, 150, 0], 'kept while the file is the same');
  assert.deepEqual(await claudeVersion.installedVersion(file, { run: run('2.1.300') }), [2, 1, 300], 'another backend asks for itself');
  fs.writeFileSync(file, 'longer');
  assert.deepEqual(await version.installedVersion(file, { run: run('codex-cli 0.151.0') }), [0, 151, 0], 'a changed binary is asked again');
  version.resetCache();
  assert.equal(await version.installedVersion(file, { run: run('', 1) }), null);
  assert.equal(await version.installedVersion(path.join(dir, 'gone.exe'), { run: run('1.2.3') }), null);
});
