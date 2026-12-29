'use strict';
// #977: a package install is for this machine. The shell goes by project, so the start is where WSL is refused: the real
// `openTerminal` with only node-pty and the shell's name replaced.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const stub = (file, exports) => { require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
const started = [];
const pty = () => ({ pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} });
stub(require.resolve('node-pty'), { spawn: (shell) => { started.push(shell); return pty(); } });
const profiles = require('../src/app/terminal/shell-profiles');
let shell = 'wsl.exe';
stub(require.resolve('../src/app/terminal/shell-profiles'), { ...profiles, resolveShell: () => ({ path: shell, args: [] }) });
const spawn = require('../src/app/terminal/spawn');

const quiet = { info() {}, warn() {}, error() {}, silly() {}, debug() {} };
spawn.init({
  activeSessions: new Map(), getMainWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }), getAppQuitting: () => false,
  liveStoreRef: new Map(), liveBusy: new Map(), cleanPtyEnv: {}, projectsDir: 'nope', bindingDir: 'nope',
  backends: { get: () => null, isLaunchable: () => true, backendCoreEnv: () => ({}) }, sessionBackends: { get: () => null, record() {} },
  getSetting: () => ({}), effectiveSettings: () => ({ shellProfile: 'auto' }), attentionHooksEnabled: () => false, classifyShellType: () => 'bash',
  resolveTerminalShellProfileId: () => 'auto', resolveLauncherCwd: (l, p) => p, composeLauncherCommand: () => '', resolveSpawnEnv: (e) => e,
  getCachedSession: () => null, cleanupSecretRefsForSession() {}, ensureProjectAdded() {}, windowForSession: () => null, startMcpServer: async () => null, shutdownMcpServer() {}, log: quiet,
});
const open = (id, extra) => spawn.openTerminal(id, os.tmpdir(), true, { type: 'terminal', launcher: { id: 'x', name: 'X', command: 'x' }, ...extra });

test('a host-only command starts no WSL shell and says why; an ordinary launcher and another shell start', async () => {
  const refused = await open('a', { hostShellOnly: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /WSL/);
  assert.deepEqual(started, []);
  assert.equal((await open('b')).ok, true, 'a launcher the user saved for WSL still runs there');
  shell = 'bash';
  assert.equal((await open('c', { hostShellOnly: true })).ok, true);
  assert.equal(started.length, 2);
});
