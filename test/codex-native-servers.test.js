'use strict';
// The server dialog's rows of a Codex (GUI) session come from the thread's own `mcpServer/startupStatus/updated`
// notifications (spec 50, O6) — never from `mcpServerStatus/list` — and the manual reload is `config/mcpServer/reload`.
const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../src/backends/codex-native/rpc-protocol');
const descriptor = require('../src/backends/codex-native');

// An instance whose handshake was answered by a fake link, so it holds a thread.
async function opened() {
  const sent = [];
  const link = {
    write: (obj) => { sent.push(obj); return true; },
    request: async (build) => {
      const line = build(`r${sent.length}`);
      sent.push(line);
      if (line.method === 'initialize') return { success: true, data: { userAgent: 'codex/0.174.0' } };
      return inst.responseOf({ id: line.id, result: { thread: { id: 'th-1' }, model: 'm-big' } }).payload;
    },
  };
  const inst = protocol.createInstance({ init: { cwd: '.' }, link });
  await inst.bootstrap();
  const decoder = inst.createDecoder();
  const note = (params) => decoder.decode({ method: 'mcpServer/startupStatus/updated', params });
  return { inst, sent, note };
}

test('the rows are the thread\'s startup states, in the order they came, one per name', async () => {
  const { inst, sent, note } = await opened();
  assert.deepEqual(note({ threadId: 'th-1', name: 'switchboard', status: 'starting', error: null, failureReason: null }), []);
  note({ threadId: 'th-1', name: 'files', status: 'starting', error: null, failureReason: null });
  note({ threadId: 'th-1', name: 'switchboard', status: 'ready', error: null, failureReason: null });
  const list = protocol.serverList(inst.serversNow());
  assert.equal(list.title, 'MCP servers');
  assert.deepEqual(list.rows.map((r) => [r.name, r.state, r.tone]), [['switchboard', 'ready', 'ok'], ['files', 'starting', 'waiting']]);
  assert.deepEqual(list.rows[0], {
    name: 'switchboard', scope: '', group: 'MCP servers', groupOrder: 0, state: 'ready', tone: 'ok', needsSignIn: false, settling: false,
    tools: null, toolList: [], error: '', actions: [],
  });
  assert.ok(!sent.some((m) => m.method === 'mcpServerStatus/list'), 'the list request is never made');
});

test('a failed server carries its error through the credential filter; another thread\'s notification is not ours', async () => {
  const { inst, note } = await opened();
  note({ threadId: 'th-1', name: 'remote', status: 'failed', error: 'connect to https://user:pw@host.example/mcp?key=abc failed', failureReason: null });
  note({ threadId: 'th-1', name: 'lost', status: 'failed', error: null, failureReason: 'spawn error' });
  note({ threadId: 'other', name: 'foreign', status: 'ready', error: null, failureReason: null });
  const rows = protocol.serverList(inst.serversNow()).rows;
  assert.deepEqual(rows.map((r) => r.name), ['remote', 'lost']);
  assert.equal(rows[0].tone, 'failed');
  assert.ok(!/pw|abc/.test(rows[0].error), rows[0].error);
  assert.equal(rows[1].error, 'spawn error');
});

test('a state this table does not know is shown as it came, waiting; an answer with no list is null', async () => {
  const { inst, note } = await opened();
  note({ threadId: 'th-1', name: 'x', status: 'cancelled', error: null, failureReason: null });
  assert.deepEqual(protocol.serverList(inst.serversNow()).rows.map((r) => [r.state, r.tone]), [['cancelled', 'waiting']]);
  assert.equal(protocol.serverList({ success: false }), null);
  assert.equal(protocol.serverList(null), null);
});

const ready = (note, name) => note({ threadId: 'th-1', name, status: 'ready', error: null, failureReason: null });
const names = (inst) => protocol.serverList(inst.serversNow()).rows.map((r) => r.name);

// Measured on 0.174 (spec 49 "#910"): after a reload Codex re-announces every remaining server and nothing for a dropped one;
// the order against the `{}` answer is not fixed.
test('a reload: a row announced again before the answer is settled, one announced after it is confirmed, one never is dropped after the grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { inst, note } = await opened();
  for (const name of ['alpha', 'beta', 'delta']) ready(note, name);
  assert.deepEqual(inst.mcpReloadCommand('probe', { rows: null }), { id: 'probe', method: 'config/mcpServer/reload' });
  assert.deepEqual(inst.mcpReloadCommand('rl-1', { rows: null }), { id: 'rl-1', method: 'config/mcpServer/reload' });
  ready(note, 'delta');                      // before the answer
  inst.responseOf({ id: 'rl-1', result: {} });
  const rows = () => protocol.serverList(inst.serversNow()).rows;
  assert.deepEqual(rows().map((r) => [r.name, r.settling]), [['alpha', true], ['beta', true], ['delta', false]], 'not dropped at the answer');
  ready(note, 'beta');                       // after the answer
  assert.deepEqual(rows().map((r) => [r.name, r.settling]), [['alpha', true], ['beta', false], ['delta', false]]);
  t.mock.timers.tick(2999);
  assert.deepEqual(names(inst), ['alpha', 'beta', 'delta']);
  t.mock.timers.tick(1);
  assert.deepEqual(names(inst), ['beta', 'delta'], 'alpha was never announced again');
});

test('every server announced again before the answer leaves nothing pending and no timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { inst, note } = await opened();
  ready(note, 'alpha');
  inst.mcpReloadCommand('rl-3', { rows: null });
  ready(note, 'alpha');
  inst.responseOf({ id: 'rl-3', result: {} });
  assert.equal(protocol.serverList(inst.serversNow()).rows[0].settling, false);
  t.mock.timers.tick(10000);
  assert.deepEqual(names(inst), ['alpha']);
});

test('a refused reload, and the probe line, leave the rows alone', async () => {
  const { inst, note } = await opened();
  note({ threadId: 'th-1', name: 'alpha', status: 'ready', error: null, failureReason: null });
  inst.mcpReloadCommand('probe', { rows: null });
  inst.mcpReloadCommand('rl-2', { rows: null });
  inst.responseOf({ id: 'rl-2', error: { message: 'no' } });
  inst.responseOf({ id: 'probe', result: {} });
  assert.deepEqual(protocol.serverList(inst.serversNow()).rows.map((r) => r.name), ['alpha']);
});

test('a bare /mcp opens the dialog; unsupported arguments are refused in the GUI', () => {
  assert.deepEqual(protocol.appCommandOp('/mcp'), { op: 'servers' });
  assert.deepEqual(protocol.appCommandOp('  /mcp  '), { op: 'servers' });
  assert.match(protocol.appCommandOp('/mcp list').error, /arguments/);
  assert.equal(protocol.appCommandOp('hello'), null);
});

test('the reload is config/mcpServer/reload with no params; the answer {} is ok, a refusal is worded', () => {
  assert.deepEqual(protocol.mcpReloadCommand('7', { rows: null, previous: null }), { id: '7', method: 'config/mcpServer/reload' });
  assert.deepEqual(protocol.mcpReloadResult({ success: true, data: {} }), { ok: true, error: '' });
  assert.deepEqual(protocol.mcpReloadResult({ success: false, error: 'bad' }), { ok: false, error: 'bad' });
  const lie = protocol.mcpReloadResult({ success: false, error: 'failed at https://u:p@h.example/x?t=1' });
  assert.ok(!/u:p|t=1/.test(lie.error), lie.error);
  assert.equal(protocol.mcpReloadResult(null).ok, false);
});

test('the descriptor declares the reload and the dialog hooks', () => {
  assert.deepEqual(descriptor.mcpReload(), { manual: true, auto: 'notice', when: 'any', removes: 'dynamic-only' });
  assert.equal(descriptor.capabilities.mcpReload.state, 'limited');
  assert.equal(descriptor.rpc.serversCommand, undefined, 'the dialog is answered from the instance, not by a request');
  for (const k of ['appCommandOp', 'serverList', 'mcpReloadCommand', 'mcpReloadResult']) assert.equal(typeof descriptor.rpc[k], 'function', k);
});
