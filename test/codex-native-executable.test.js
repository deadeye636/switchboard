'use strict';
// src/backends/codex-native/executable.js: the program the GUI backend starts (#734, spec 49 O1). The installs are built in
// a temp folder in the layouts npm and pnpm leave, so they run on any platform; the last test asks the machine's own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveExecutable } = require('../src/backends/codex-native/executable');

const X64 = path.join('vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
const ARM = path.join('vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe');
const NPM_SHIM = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';

function install(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-exe-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (rel, text = 'x') => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const shim = (text = NPM_SHIM, rel = 'codex.cmd') => put(rel, text);
  const resolve = (found, arch = 'x64', platform = 'win32') => resolveExecutable({ find: () => found, arch, platform });
  return { dir, put, shim, resolve };
}
const entry = path.join('node_modules', '@openai', 'codex', 'bin', 'codex.js');

test('nothing on PATH is a sentence', () => {
  assert.deepEqual(resolveExecutable({ find: () => null }), { file: null, reason: 'Codex was not found on PATH.' });
});

test('what starts without a shell is taken as it is', (t) => {
  const { dir, resolve } = install(t);
  const exe = path.join(dir, 'codex.EXE');
  assert.deepEqual(resolve(exe), { file: exe });
  const bin = path.join(dir, 'codex');
  assert.deepEqual(resolve(bin, 'x64', 'linux'), { file: bin }, 'off Windows, whatever PATH holds');
});

test('a relative PATH entry is not taken: it would be looked up in the project', () => {
  for (const platform of ['win32', 'linux']) {
    for (const found of ['codex.exe', './codex', path.join('node_modules', '.bin', 'codex.cmd')]) {
      assert.equal(resolveExecutable({ find: () => found, platform }).file, null, `${platform}: ${found}`);
    }
  }
});

test('a Codex too old for the floor is still found, so its version can refuse it', (t) => {
  const { put, shim, resolve } = install(t);
  put(entry);
  const exe = put(path.join('node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'codex', 'codex.exe'));
  assert.deepEqual(resolve(shim()), { file: exe });
});

test('a damaged platform package is not replaced by one further up', (t) => {
  const { dir, put, resolve } = install(t);
  put(path.join('node_modules', '@openai', 'codex-win32-x64', X64));
  put(path.join('inner', entry));
  fs.mkdirSync(path.join(dir, 'inner', 'node_modules', '@openai', 'codex-win32-x64'));
  assert.equal(resolve(put(path.join('inner', 'codex.cmd'), NPM_SHIM)).file, null);
});

test('npm: the platform package nested in the package', (t) => {
  const { put, shim, resolve } = install(t);
  put(entry);
  const exe = put(path.join('node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', X64));
  assert.deepEqual(resolve(shim()), { file: exe });
});

test('npm: the platform package hoisted beside the package', (t) => {
  const { put, shim, resolve } = install(t);
  put(entry);
  const exe = put(path.join('node_modules', '@openai', 'codex-win32-x64', X64));
  assert.deepEqual(resolve(shim()), { file: exe });
});

test('an install that carries the program itself', (t) => {
  const { put, shim, resolve } = install(t);
  put(entry);
  const exe = put(path.join('node_modules', '@openai', 'codex', X64));
  assert.deepEqual(resolve(shim()), { file: exe });
});

test('a project install: the shim sits in node_modules/.bin', (t) => {
  const { put, shim, resolve } = install(t);
  put(entry);
  const exe = put(path.join('node_modules', '@openai', 'codex-win32-x64', X64));
  const cmd = shim('"%_prog%"  "%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*', path.join('node_modules', '.bin', 'codex.cmd'));
  assert.deepEqual(resolve(cmd), { file: exe });
});

test('pnpm: the package is a link, and the platform package is beside the real folder', (t) => {
  const { dir, put, shim, resolve } = install(t);
  const store = path.join('global', '5', '.pnpm', '@openai+codex@1', 'node_modules', '@openai');
  put(path.join(store, 'codex', 'bin', 'codex.js'));
  const exe = put(path.join(store, 'codex-win32-x64', X64));
  fs.mkdirSync(path.join(dir, 'global', '5', 'node_modules', '@openai'), { recursive: true });
  fs.symlinkSync(path.join(dir, store, 'codex'), path.join(dir, 'global', '5', 'node_modules', '@openai', 'codex'), 'junction');
  const cmd = shim('@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)');
  assert.deepEqual(resolve(cmd), { file: exe });
});

test('the running app\'s own kind wins, the other one is taken when it is the only one', (t) => {
  const { put, shim, resolve } = install(t);
  put(entry);
  const arm = put(path.join('node_modules', '@openai', 'codex-win32-arm64', ARM));
  const cmd = shim();
  assert.deepEqual(resolve(cmd, 'x64'), { file: arm });
  const x64 = put(path.join('node_modules', '@openai', 'codex-win32-x64', X64));
  assert.deepEqual(resolve(cmd, 'x64'), { file: x64 });
  assert.deepEqual(resolve(cmd, 'arm64'), { file: arm });
});

test('a missing program, a foreign script and a shim to nothing each say what to do, and name no path', (t) => {
  const { dir, put, shim, resolve } = install(t);
  const refused = (cmd) => {
    const r = resolve(cmd);
    assert.equal(r.file, null);
    assert.match(r.reason, /codex\.exe\) was not found\. Reinstalling Codex/);
    assert.ok(!r.reason.includes(dir));
  };
  refused(shim());                                // the shim names an entry that is not there
  put(entry);
  refused(shim());                                // the optional platform package was not installed
  put(path.join('node_modules', '@openai', 'codex-win32-x64', X64));
  refused(shim('@echo hello'));                   // a script of somebody else's
  refused(shim(NPM_SHIM + 'x'.repeat(20000)));    // far larger than any shim
  refused(path.join(dir, 'gone.cmd'));
});

test('the Codex installed on this machine resolves to something that starts without a shell', (t) => {
  const { file, reason } = resolveExecutable();
  if (!file) { t.skip(reason); return; }
  assert.ok(path.isAbsolute(file));
  assert.ok(fs.statSync(file).isFile());
  if (process.platform === 'win32') assert.match(file, /\.(exe|com)$/i);
});
