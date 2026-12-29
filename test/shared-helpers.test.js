'use strict';
// `isSharedHelper` of the descriptors (#986): which program is a server that all sessions of a CLI share. It is told by its command line, and
// a session's end spares it (`src/app/session-job.js`). The lines are the measured ones, with other paths.
const test = require('node:test');
const assert = require('node:assert/strict');
const backends = require('../src/backends');

const { isSharedHelper } = backends;

test('the shared servers of Codex, agy and Hermes are known, whichever session has started them', () => {
  for (const line of [
    '"\\\\?\\X:\\a home\\packages\\app-server-daemon\\releases\\0.179.0-x86_64-pc-windows-msvc\\bin\\codex.exe" app-server --listen unix:// --analytics-default-enabled --managed-daemon',
    '"\\\\?\\X:\\home\\bin\\codex.exe" app-server daemon pid-update-loop',
    'X:\\home\\bin\\agy.exe --log-file=X:\\home\\daemon\\cli-server.log server run',
    '"X:\\a home\\venv\\Scripts\\python.exe" -m hermes_cli.main gateway run',
    'codex.exe -c a=b --config "c=d e" app-server daemon pid-update-loop',
    'python.exe -m hermes_cli.main --profile w gateway run',
  ]) assert.equal(isSharedHelper(line), true, line);
});

test('a session of the same CLI, its other programs and what an agent starts are not', () => {
  for (const line of [
    '',
    'codex.exe',
    'X:\\bin\\codex.exe resume 0199',
    'X:\\bin\\codex.exe app-server --listen stdio://',
    'X:\\bin\\codex.exe app-server daemon start',
    'agy.exe',
    'agy.exe server start',
    'agy.exe -p "how does the server run"',
    'python -m hermes_cli.main chat',
    'node server run',
    'codex.exe exec "why does app-server daemon pid-update-loop spin"',
    'codex.exe exec "start app-server --managed-daemon now"',
    'agy.exe -p server run',
    'bash -c "python -m hermes_cli.main gateway run"',
    'bash -c "npm run dev"',
  ]) assert.equal(isSharedHelper(line), false, line);
});
