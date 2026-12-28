'use strict';
// Where `npm test` puts the temporary files of a run (#916), and `SWITCHBOARD_TEST_TMP`, which moves them (#967). The wrapper is really
// started here, on a probe test file that writes down which temp directory it was given.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempRoot } = require('../scripts/run-tests');

const wrapper = path.join(__dirname, '..', 'scripts', 'run-tests.js');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-run-tests-')));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const probe = path.join(dir, 'probe.test.js');
const out = path.join(dir, 'probe.json');
fs.writeFileSync(probe, `require('node:test')('probe', () => {
  const { TEMP, TMP, TMPDIR } = process.env;
  require('node:fs').writeFileSync(process.env.PROBE_OUT, JSON.stringify({ tmpdir: require('node:os').tmpdir(), TEMP, TMP, TMPDIR }));
});`);

/** Runs the wrapper on the probe; `saw` is what the probe wrote, null when it did not run. */
function runWith(vars) {
  fs.rmSync(out, { force: true });
  const env = { ...process.env, PROBE_OUT: out };
  delete env.SWITCHBOARD_TEST_TMP;   // this run may have been started with it
  delete env.NODE_TEST_CONTEXT;      // with it, node takes the inner runner for a part of this one and runs nothing
  const res = spawnSync(process.execPath, [wrapper, probe.replace(/\\/g, '/')], { env: { ...env, ...vars }, encoding: 'utf8', timeout: 60000 });
  return { status: res.status, stderr: res.stderr, saw: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
}

/** The probe ran in a run folder under `base`, by every name a temp directory has, and that folder is gone again. */
function assertRanUnder(base, { status, stderr, saw }) {
  assert.equal(status, 0, stderr);
  assert.ok(saw, 'the probe ran');
  assert.equal(path.dirname(saw.tmpdir), path.join(base, 'switchboard-tests'));
  assert.match(path.basename(saw.tmpdir), /^run-/);
  assert.deepEqual([saw.TEMP, saw.TMP, saw.TMPDIR], [saw.tmpdir, saw.tmpdir, saw.tmpdir]);
  assert.ok(!fs.existsSync(saw.tmpdir), 'removed at the end of the run');
}

test('without the variable, or with an empty one, the run folder is in the system temp directory', () => {
  const system = path.join(dir, 'system');
  fs.mkdirSync(system);
  const temp = { TEMP: system, TMP: system, TMPDIR: system };
  assertRanUnder(system, runWith(temp));
  assertRanUnder(system, runWith({ ...temp, SWITCHBOARD_TEST_TMP: '' }));
  assert.deepEqual(fs.readdirSync(system), [], 'and nothing is left there');
  for (const value of [undefined, '', '  ']) assert.equal(tempRoot(value), path.join(os.tmpdir(), 'switchboard-tests'));
});

test('with the variable the run folder is there; a folder that is missing is created and stays', () => {
  const chosen = path.join(dir, 'not', 'there yet');
  assertRanUnder(chosen, runWith({ SWITCHBOARD_TEST_TMP: chosen }));
  assert.deepEqual(fs.readdirSync(chosen), [], 'only the folder itself is left');
  assert.equal(tempRoot(`${chosen} `), path.join(chosen, 'switchboard-tests'), 'the space cmd leaves behind a value is not part of it');
});

test('the folder of a killed run is removed in the chosen place too, and the one of a running run is not', () => {
  const chosen = path.join(dir, 'chosen');
  const ended = spawnSync(process.execPath, ['-e', '']).pid;
  for (const [name, pid] of [['run-killed', ended], ['run-parallel', process.pid]]) {
    fs.mkdirSync(path.join(chosen, 'switchboard-tests', name), { recursive: true });
    fs.writeFileSync(path.join(chosen, 'switchboard-tests', name, 'owner.pid'), String(pid));
  }
  assertRanUnder(chosen, runWith({ SWITCHBOARD_TEST_TMP: chosen }));
  assert.deepEqual(fs.readdirSync(path.join(chosen, 'switchboard-tests')), ['run-parallel']);
});

test('a relative value stops the run and says why', () => {
  const { status, stderr, saw } = runWith({ SWITCHBOARD_TEST_TMP: 'tmp' });
  assert.deepEqual([status, saw], [1, null]);
  assert.match(stderr, /SWITCHBOARD_TEST_TMP must be an absolute path/);
  for (const value of ['tmp', './tmp', '../tmp', '~/tmp', ...(process.platform === 'win32' ? ['D:tmp'] : [])]) assert.equal(tempRoot(value), null, value);
});

test('a place where no folder can be made stops the run and names the variable', () => {
  const { status, stderr, saw } = runWith({ SWITCHBOARD_TEST_TMP: probe });   // a file
  assert.deepEqual([status, saw], [1, null]);
  assert.match(stderr, /^\[run-tests\] .*SWITCHBOARD_TEST_TMP.*\n$/, 'one line, no stack');
});

test('a path without a drive is pinned to one, or a child in another directory reads another folder', { skip: process.platform !== 'win32' }, () => {
  assert.equal(tempRoot('\\tmp'), path.join(path.parse(process.cwd()).root, 'tmp', 'switchboard-tests'));
});
