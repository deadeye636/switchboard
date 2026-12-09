'use strict';
// The automatic trigger of the live MCP reload (plan 910 T4): the settings write door tells `mcp-reload.js` which
// project's external server list or prune flag changed; the core picks the sessions of that settings owner.
const test = require('node:test');
const assert = require('node:assert/strict');

const settings = require('../src/app/settings');
const reload = require('../src/app/mcp-reload');

const entry = (name, extra = {}) => ({ name, transport: 'http', url: `https://example.invalid/${name}`, ...extra });

function wire(stored = {}) {
  const calls = [];
  const handlers = new Map();
  settings.init({
    db: {
      getSetting: (key) => stored[key] || null,
      setSetting: (key, value) => { stored[key] = value; },
    },
    log: { info() {}, warn() {}, error() {} },
    startBackendWatchers: () => {},
    indexWorker: { postReconcile: () => {} },
    notifyRendererProjectsChanged: () => {},
    noteMcpSettings: (owner, changed) => calls.push({ owner, changed }),
  });
  settings.registerIpc({ on() {}, handle: (ch, fn) => handlers.set(ch, fn) });
  return { calls, save: (key, value) => handlers.get('set-setting')(null, key, value) };
}

test('a changed external list is reported once with the owner path', () => {
  const { calls, save } = wire({ 'project:/p': { externalMcpServers: [entry('a')] } });
  save('project:/p', { externalMcpServers: [entry('a'), entry('b')] });
  assert.deepEqual(calls, [{ owner: '/p', changed: { list: true, prune: false } }]);
});

test('an unchanged list, or an unrelated key, is not reported', () => {
  const { calls, save } = wire({ 'project:/p': { externalMcpServers: [entry('a')] } });
  save('project:/p', { externalMcpServers: [entry('a')], displayName: 'X' });
  save('project:/p', { externalMcpServers: [entry('a')], displayName: 'X', diffTool: true, discoveryTools: true });
  save('global', { sidebarWidth: 300 });
  assert.equal(calls.length, 0);
});

test('an enabled flag counts as a change; a prune-only change is the prune entry only', () => {
  const { calls, save } = wire({ 'project:/p': { externalMcpServers: [entry('a')] } });
  save('project:/p', { externalMcpServers: [entry('a', { enabled: false })] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].changed.list, true);
  save('project:/p', { externalMcpServers: [entry('a', { enabled: false })], externalMcpPrune: true });
  assert.deepEqual(calls[1].changed, { list: false, prune: true });
});

test('a failing hook never fails the save', () => {
  const stored = {};
  settings.init({
    db: { getSetting: (k) => stored[k] || null, setSetting: (k, v) => { stored[k] = v; } },
    log: { info() {}, warn() {}, error() {} },
    notifyRendererProjectsChanged: () => {},
    noteMcpSettings: () => { throw new Error('boom'); },
  });
  const handlers = new Map();
  settings.registerIpc({ on() {}, handle: (ch, fn) => handlers.set(ch, fn) });
  assert.deepEqual(handlers.get('set-setting')(null, 'project:/p', { externalMcpServers: [entry('a')] }), { ok: true });
});

// The core half: sessions are picked by settings owner (a worktree resolves to its project).
function session(tag, projectPath, id) {
  const notices = [];
  const handle = {
    tag, backendId: 'fake', projectPath, sessionId: () => id, settled: () => true,
    notice: (level, text) => notices.push({ level, text }),
    reloadMcp: async () => ({ ok: true }),
  };
  return { handle, notices };
}

test('the core reaches the sessions of the owner and its worktrees only, and prune gives the notice only', async () => {
  const rows = [];
  reload.init({
    capabilityOf: (h) => (h.backendId === 'none' ? { manual: true, auto: 'none' } : { manual: true, auto: 'apply', when: 'any', removes: 'all' }),
    desiredRows: () => rows,
    settingsOwnerOf: (p) => p.replace(/\/wt$/, ''),
    log: { debug() {}, info() {}, warn() {} },
  });
  const a = session('a', '/p', 's1');
  const wt = session('wt', '/p/wt', 's2');
  const other = session('o', '/q', 's3');
  const off = session('n', '/p', 's4');
  off.handle.backendId = 'none';
  for (const s of [a, wt, other, off]) reload.track({ edge: 'start', handle: s.handle });

  assert.equal(reload.noteSettingsChanged('/p'), 2);
  assert.equal(reload.notePruneChanged('/p'), 2);
  await new Promise((r) => setImmediate(r));
  const pruneText = 'The MCP prune setting changed. Restart the session to apply.';
  assert.equal(a.notices.filter((n) => n.text === pruneText).length, 1);
  assert.equal(wt.notices.filter((n) => n.text === pruneText).length, 1);
  assert.equal(other.notices.length, 0);
  assert.equal(off.notices.length, 0);
  reload.stop();
});

test('a prune change is told only to sessions whose backend prunes', () => {
  reload.init({
    capabilityOf: () => ({ manual: true, auto: 'apply', when: 'any', removes: 'all' }),
    desiredRows: () => [],
    settingsOwnerOf: (p) => p,
    prunes: (h) => h.backendId === 'prunes',
    log: { debug() {}, info() {}, warn() {} },
  });
  const yes = session('y', '/p', 's1');
  const no = session('n', '/p', 's2');
  yes.handle.backendId = 'prunes';
  for (const s of [yes, no]) reload.track({ edge: 'start', handle: s.handle });
  assert.equal(reload.notePruneChanged('/p'), 1);
  assert.equal(yes.notices.length, 1);
  assert.equal(no.notices.length, 0);
  reload.stop();
});
