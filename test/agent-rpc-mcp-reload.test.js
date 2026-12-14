'use strict';
// The neutral half of the live MCP reload (spec 50 T1): the core asks the backend's two hooks and names no
// format. Driven against the shared harness; the hooks are a stand-in over a command the Pi stand-in answers.
const test = require('node:test');
const assert = require('node:assert/strict');

const { harness, stopped, until, agentRpc, piNative } = require('./helpers/agent-rpc-harness');

// The Pi stand-in WITHOUT the reload, server-list and instance members pi-native now declares itself (#910, plan T10): these tests are about the
// core, with stand-in hooks, and an instance would lay its own over them. pi-native's own are in test/pi-native-mcp-reload.test.js.
const { createInstance, mcpReloadCommand, mcpReloadResult, serversCommand, serverList, appCommandOp, ...base } = piNative.rpc;
void [createInstance, mcpReloadCommand, mcpReloadResult, serversCommand, serverList, appCommandOp];

const withHooks = (extra) => ({
  ...base,
  mcpReloadCommand: (id, plan) => (extra.seen ? (extra.seen.push(plan), { id, type: 'get_state' }) : { id, type: 'get_state' }),
  mcpReloadResult: (res) => (res && res.success !== false ? { ok: true, text: 'reloaded' } : { ok: false, error: 'refused' }),
});

test('a runtime with the hooks reloads, and gets no rows the renderer could have supplied', async (t) => {
  const seen = [];
  const h = harness({ rpc: withHooks({ seen }) });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1);
  assert.deepEqual(await agentRpc.reloadMcp('fake-session'), { ok: true, text: 'reloaded' });
  assert.ok(seen.every((plan) => plan.rows === null && plan.previous === null), 'no desired list until the core module supplies one');
});

test('a runtime without the hooks is refused, and so is a session that is not running', async (t) => {
  const h = harness({ rpc: base });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1);
  assert.deepEqual(await agentRpc.reloadMcp('fake-session'), { ok: false, error: 'This session cannot reload its servers.' });
  assert.deepEqual(await agentRpc.reloadMcp('nobody'), { ok: false, error: 'This session is not running.' });
});

test('a builder that builds nothing is a refusal', async (t) => {
  const h = harness({ rpc: { ...base, mcpReloadCommand: () => null, mcpReloadResult: () => ({ ok: true }) } });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1);
  assert.equal((await agentRpc.reloadMcp('fake-session')).ok, false);
});

test('a builder that throws on the real call answers a fixed sentence, never its own message', async (t) => {
  const h = harness({
    rpc: {
      ...base,
      mcpReloadCommand: (id) => { if (id !== 'probe') throw new Error('secret row content'); return { id, type: 'get_state' }; },
      mcpReloadResult: () => ({ ok: true }),
    },
  });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1);
  assert.deepEqual(await agentRpc.reloadMcp('fake-session'), { ok: false, error: 'The session did not answer.' });
});

test('a prompt sent while a reload is in flight is held and goes out when the answer is in', async (t) => {
  let handle = null;
  const h = harness({ rpc: withHooks({}), onMaintenanceEdge: (r) => { if (r.edge === 'start') handle = r.handle; } });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1 && handle);
  assert.equal(handle.settled(), true);
  const pending = agentRpc.reloadMcp('fake-session');
  assert.equal(handle.settled(), false, 'not settled while the reload is on its way');
  assert.equal(handle.open(), false, 'idle maintenance does not start under it either');
  const sent = await agentRpc.sendTurn('fake-session', { text: 'during the reload' });
  assert.ok(sent.held, 'held, not written to a runtime that is restarting servers');
  assert.equal((await pending).ok, true);
  assert.equal(handle.settled(), false, 'the flushed prompt started a turn, which is busy now');
  await until(() => handle.settled());
});

test('a reload that fails or throws clears the hold', async (t) => {
  let handle = null;
  const h = harness({
    rpc: { ...base, mcpReloadCommand: (id) => { if (id !== 'probe') throw new Error('x'); return { id, type: 'get_state' }; }, mcpReloadResult: () => ({ ok: true }) },
    onMaintenanceEdge: (r) => { if (r.edge === 'start') handle = r.handle; },
  });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1 && handle);
  assert.equal((await agentRpc.reloadMcp('fake-session')).ok, false);
  assert.equal(handle.settled(), true);
});

test('the IPC goes through the core reload module as a manual reload, not straight to the backend (T5)', async () => {
  const asked = [];
  agentRpc.init({
    activeSessions: new Map(), getMainWindow: () => null, log: { info() {}, warn() {}, debug() {} },
    requestMcpReload: async (sessionId, opts) => { asked.push({ sessionId, opts }); return { ok: true, held: true }; },
    canReloadMcp: () => true,
  });
  const handlers = new Map();
  agentRpc.registerIpc({ handle: (channel, fn) => handlers.set(channel, fn) });
  assert.deepEqual(await handlers.get('agent-reload-mcp')({}, 's1'), { ok: true, held: true });
  assert.deepEqual(asked, [{ sessionId: 's1', opts: { reason: 'manual' } }]);
});

test('the server list carries canReload from the core hook, false without one', async (t) => {
  const h = harness({ rpc: { ...base, serversCommand: (id) => ({ id, type: 'get_state' }), serverList: () => ({ title: 'MCP servers', rows: [] }) } });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1);
  assert.equal((await agentRpc.listServers('fake-session')).list.canReload, false);
});
