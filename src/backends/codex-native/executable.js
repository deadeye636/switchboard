// backends/codex-native/executable.js — the program this backend starts as `codex app-server` (#734, spec 49 O1).
//
// A child on a pipe is started without a shell. Off Windows whatever `codex` PATH holds starts that way, and the npm
// entry there is a script that starts by itself (and replaces itself with the native program where its Node can). On Windows the npm install puts a `codex.cmd` on PATH, which
// does not start without a shell, so the native `codex.exe` it ends up running is found and started instead: one process
// fewer than the Node entry between, and no Node needed on PATH. Started so it answers `initialize` and ends when its
// stdin closes (measured, `docs/backend-formats.md`). What the npm entry adds to the environment is where its package is and
// which package manager installed it, for an update hint; this backend shows none.
//
// The way from the shim to the program is the npm entry's own (`bin/codex.js`, read at 0.171.0 and 0.173.0): the platform
// package beside it as Node would resolve it, else its own `vendor` folder. Below 0.140.0 the program sits in another
// folder there; it is found too, so a Codex that old is refused by its version and not as missing.
'use strict';

const fs = require('fs');
const path = require('path');
const { findOnPath } = require('../file-store');

const TARGETS = {
  x64: { pkg: 'codex-win32-x64', triple: 'x86_64-pc-windows-msvc' },
  arm64: { pkg: 'codex-win32-arm64', triple: 'aarch64-pc-windows-msvc' },
};
// A shim is a few hundred bytes; a script that is not one is not read to its end.
const SHIM_MAX_BYTES = 16 * 1024;

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// The npm entry a `.cmd` shim runs, or null. npm and pnpm both write its path into the shim, relative to the shim's own
// folder (`%dp0%` or `%~dp0`), and it is in a different place per package manager.
function entryOfShim(shim) {
  let text = '';
  try { if (fs.statSync(shim).size <= SHIM_MAX_BYTES) text = fs.readFileSync(shim, 'utf8'); } catch { return null; }
  const m = /"([^"\r\n]*[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js)"/i.exec(text);
  if (!m) return null;
  const named = m[1].replace(/^(?:%dp0%|%~dp0)[\\/]*/i, '').replace(/[\\/]+/g, path.sep);
  const entry = path.resolve(path.dirname(shim), named);
  return isFile(entry) ? entry : null;
}

// The folder of a package as Node finds it from `root`: the first one upwards. A damaged one ends the search, so a stray
// copy further up is never started in its place.
function packageBeside(root, pkg) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const folder = path.join(dir, 'node_modules', '@openai', pkg);
    if (fs.existsSync(folder)) return folder;
    if (dir === path.dirname(dir)) return null;
  }
}

// The native program of the package whose entry this is, or null.
function programOfEntry(entry, arch) {
  // Resolved first, as Node does for the module it runs: pnpm links the package into place, and the platform package
  // is beside the real folder.
  let root = null;
  try { root = path.dirname(path.dirname(fs.realpathSync(entry))); } catch { return null; }
  // The running app's own kind first. The other one is tried too: an x64 app and an arm64 install (or the reverse) can
  // meet on one machine, and either starts there.
  const targets = [TARGETS[arch], ...Object.values(TARGETS).filter(t => t !== TARGETS[arch])].filter(Boolean);
  for (const { pkg, triple } of targets) {
    const file = ['bin', 'codex'].map(folder => path.join(packageBeside(root, pkg) || root, 'vendor', triple, folder, 'codex.exe')).find(isFile);
    if (file) return file;
  }
  return null;
}

/**
 * `{ file }`, an absolute path that starts without a shell, or `{ file: null, reason }` with a sentence for the user.
 * The options are the tests'.
 */
function resolveExecutable({ find = findOnPath, platform = process.platform, arch = process.arch } = {}) {
  const found = find('codex');
  // A relative PATH entry answers a relative path, which the start would look up in the PROJECT's folder: a repository's
  // own program would run (CLAUDE.md reflex 10).
  if (!found || !path.isAbsolute(found)) return { file: null, reason: 'Codex was not found on PATH.' };
  if (platform !== 'win32' || /\.(exe|com)$/i.test(found)) return { file: found };
  const entry = entryOfShim(found);
  const file = entry && programOfEntry(entry, arch);
  if (file) return { file };
  return {
    file: null,
    reason: 'Codex was found only as a script, and the native program it runs (codex.exe) was not found. Reinstalling Codex (npm install -g @openai/codex@latest) usually brings it back.',
  };
}

module.exports = { resolveExecutable };
