#!/usr/bin/env node
// Builds the app's own native module `native/session-job` (#986) with node-gyp. Windows only, and part of `npm install` (postinstall).
//
// It uses Node-API, so one build serves Node, where the tests run, and every Electron version. A failure is said and is no error: the app
// runs without it, and a session then ends as it did before. `npm run build:win` is the place that insists on it
// (`missingWindowsNative` in `build-and-verify.js`).
//
//   node scripts/build-session-job.js          builds when a source is newer than the module
//   node scripts/build-session-job.js --force  builds in any case
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, '..', 'native', 'session-job');
const TARGET = path.join(DIR, 'build', 'Release', 'session_job.node');

const changedAt = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };

function build({ force = false } = {}) {
  if (process.platform !== 'win32') return true;
  const newest = Math.max(...['binding.gyp', 'session_job.cc'].map((f) => changedAt(path.join(DIR, f))));
  if (!force && changedAt(TARGET) > newest) return true;
  const { status } = spawnSync(process.execPath, [require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--directory', DIR], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (status === 0 && fs.existsSync(TARGET)) return true;
  console.warn('[build-session-job] native/session-job was not built. The app runs without it: programs a session started can then run on after it ends.');
  return false;
}

module.exports = { build };
if (require.main === module) build({ force: process.argv.includes('--force') });
