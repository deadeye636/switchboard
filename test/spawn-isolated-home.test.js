'use strict';
// #938: the spawn path prepares an isolated CLI home before the process starts, with the global settings, and a hook
// that throws does not cost the session.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('./helpers/strip-comments');

test('openTerminal calls prepareIsolatedHome with the global settings, guarded, before it spawns', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '../src/app/terminal/spawn.js'), 'utf8'));
  const at = src.indexOf('backend.prepareIsolatedHome(');
  assert.ok(at > 0);
  assert.match(src.slice(at, at + 120), /settings: ctx\.getSetting\('global'\)/);
  assert.match(src.slice(at - 60, at), /try \{/);
  const spawnAt = Math.min(...['pty.spawn(', 'agentRpc.start('].map(s => src.indexOf(s, at)).filter(i => i > 0));
  assert.ok(at < spawnAt);
});
