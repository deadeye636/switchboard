#!/usr/bin/env node
'use strict';
// `npm test` (#916): the node test runner, with every temporary file of the run kept out of the system temp directory.
//
// Many test files make a folder with `fs.mkdtempSync(path.join(os.tmpdir(), '<prefix>-'))` and leave it there, and each run
// left a few hundred of them. Rather than teach every file to clean up (and every new one to remember), the run gets a folder
// of its own, `<tmp>/switchboard-tests/run-<id>`, and `TEMP`, `TMP` and `TMPDIR` point there for the runner and everything it
// starts: `os.tmpdir()` reads them (TEMP/TMP on Windows, TMPDIR elsewhere), child processes inherit them. The folder is removed
// when the run ends, and so is `switchboard-tests` when no other run is using it. A run folder holds an `owner.pid`: a later run
// removes the folder of a run whose process is gone (a killed run), and leaves one whose process still runs (a parallel run).
//
// `<tmp>` is `os.tmpdir()`, or the folder `SWITCHBOARD_TEST_TMP` names (#967), for example on a drive the virus scanner leaves alone.
// It is created when it is missing, and it stays: only `switchboard-tests` in it is removed. An empty value counts as not set. A
// relative one is refused: it would mostly end up inside this checkout, and some tests need a folder that is in no repository.
// Killed runs are looked for in the current place only, so after a change of the variable old ones stay in the previous one.
//
// Arguments pass through. A file or glob argument replaces the default glob, so a targeted run is
// `npm test -- test/a.test.js test/b.test.js`; a flag (`--test-name-pattern=x` or `--test-name-pattern x`) is added to the
// default run. A signal this process gets (SIGINT, SIGTERM) is passed to the runner, and the folder is removed once it ends.
// The exit code is the runner's, 128 plus the signal number when a signal ended it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// The test files only, recursively: node's own discovery with no path runs every `.js` under test/ (#625). Joined from parts:
// a slash followed by two stars in this file's text reads as a block comment opener to the guards that strip comments (#554).
const DEFAULT_GLOB = ['test', '**', '*.test.js'].join('/');
// Per test, and node applies it to each FILE too: the floor is pinned in test/npm-test-script.test.js (#630).
const TEST_TIMEOUT = '--test-timeout=120000';
// The runner's flags that take their value as the NEXT argument when written without `=`; that value is not a file.
const VALUE_FLAGS = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--test-reporter', '--test-reporter-destination', '--test-timeout',
  '--test-concurrency', '--test-shard', '--test-isolation', '--test-global-setup', '--import', '--require', '-r',
]);
const OWNER_FILE = 'owner.pid';
const SIGNAL_CODES = { SIGINT: 2, SIGTERM: 15 };

/** Where the run folders go, or null for a value that is not an absolute path. Trimmed: `set X=<dir> && npm test` in cmd keeps the space. */
function tempRoot(value = '') {
  const given = value.trim();
  if (!given) return path.join(os.tmpdir(), 'switchboard-tests');
  // Resolved: on Windows `\tmp` is absolute and still means another folder on another drive.
  return path.isAbsolute(given) ? path.resolve(given, 'switchboard-tests') : null;
}
const root = tempRoot(process.env.SWITCHBOARD_TEST_TMP);

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// The folders of runs whose process is gone. A folder without a readable owner is left alone: it may be a run starting now.
function removeAbandoned() {
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('run-')) continue;
    const dir = path.join(root, e.name);
    let pid = NaN;
    try { pid = Number(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8').trim()); } catch { continue; }
    if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still held: a later run looks again */ }
  }
}

function argsFor(given) {
  const flags = [];
  const positional = [];
  for (let i = 0; i < given.length; i++) {
    const a = given[i];
    if (!a.startsWith('-')) { positional.push(a); continue; }
    flags.push(a);
    if (!a.includes('=') && VALUE_FLAGS.has(a) && i + 1 < given.length) flags.push(given[++i]);
  }
  const hasTimeout = flags.some((a) => a.startsWith('--test-timeout'));
  return ['--test', ...(hasTimeout ? [] : [TEST_TIMEOUT]), ...flags, ...(positional.length ? positional : [DEFAULT_GLOB])];
}

function cleanUp(runDir) {
  try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (err) {
    process.stderr.write(`[run-tests] the run's temporary folder was not removed (${err.code || 'error'}); the next run removes it\n`);
  }
  try { fs.rmdirSync(root); } catch { /* another run still uses it, or something is left in it */ }
}

function main() {
  if (!root) {
    process.stderr.write('[run-tests] SWITCHBOARD_TEST_TMP must be an absolute path; nothing was run\n');
    process.exit(1);
  }
  removeAbandoned();
  let runDir;
  try {
    fs.mkdirSync(root, { recursive: true });
    runDir = fs.mkdtempSync(path.join(root, 'run-'));
  } catch (err) {
    process.stderr.write(`[run-tests] no folder for the run's temporary files (SWITCHBOARD_TEST_TMP, or the system temp directory): ${err.message}\n`);
    process.exit(1);
  }
  fs.writeFileSync(path.join(runDir, OWNER_FILE), String(process.pid));
  const env = { ...process.env, TEMP: runDir, TMP: runDir, TMPDIR: runDir };
  const child = spawn(process.execPath, argsFor(process.argv.slice(2)), { stdio: 'inherit', env, cwd: path.join(__dirname, '..') });
  let done = false;
  const finish = (code) => {
    if (done) return;
    done = true;
    cleanUp(runDir);
    process.exit(code);
  };
  // A signal that reaches only this process (a `kill`, a supervisor, `timeout`) goes on to the runner; a console Ctrl+C reaches
  // both, and the runner ending is what ends this process either way.
  for (const sig of Object.keys(SIGNAL_CODES)) {
    process.on(sig, () => { try { child.kill(sig); } catch { /* already gone */ } });
  }
  child.on('error', (err) => {
    process.stderr.write(`[run-tests] the test runner did not start (${err.code || 'error'})\n`);
    finish(1);
  });
  child.on('exit', (code, signal) => finish(code === null ? 128 + (SIGNAL_CODES[signal] || 1) : code));
}

if (require.main === module) main();

module.exports = { argsFor, tempRoot, DEFAULT_GLOB, TEST_TIMEOUT };
