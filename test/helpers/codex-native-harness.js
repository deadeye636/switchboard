'use strict';
// The native Codex backend's protocol under the real src/app/agent-rpc.js, against the stand-in for `codex app-server`
// (`test/fixtures/fake-codex-app-server.js`), for the codex-native test files (#734). One process per test, so the tests are
// split by subject across files: node runs files side by side and the tests of one file one after another.
const path = require('node:path');

const { harness, stopped, until, agentRpc } = require('./agent-rpc-harness');
const protocol = require('../../src/backends/codex-native/rpc-protocol');
const { launchInit } = require('../../src/backends/codex-native/launch-init');
const items = require('../../src/backends/codex-native/items');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'fake-codex-app-server.js');
const half = {
  createInstance: protocol.createInstance, responseOf: protocol.responseOf, answerStartsTurn: protocol.answerStartsTurn, answerCommand: protocol.answerCommand,
  entryKey: items.entryKey, assistantTextOf: items.assistantTextOf,
};

function start(t, launch = {}, env) {
  const h = harness({ rpc: half, fixture: FIXTURE, init: launchInit({ cwd: '/project', ...launch }), env });
  t.after(() => stopped(h));
  h.exits = [];
  h.proc.onExit((e) => h.exits.push(e));
  return h;
}
const opened = async (t, launch, env) => {
  const h = start(t, launch, env);
  await until(() => h.proc._agent.identitySettled);
  h.id = h.proc._agent && [...h.activeSessions.keys()][0];
  return h;
};
const ops = (h, name) => h.sent.filter((m) => m.ch === 'agent-event').map((m) => m.op).filter((o) => !name || o.op === name);
const notices = (h) => ops(h, 'notice').map((o) => [o.level, o.text]);
const log = async (h) => (await h.proc._agent.request((id) => ({ id, method: 'fake/log' }))).data.received.filter((m) => m.method !== 'fake/log');
const send = (h, text, mode = 'prompt') => agentRpc.sendTurn(h.id, { text, mode });
const idle = (h, n = 1) => until(() => h.signals.filter((s) => s.kind === 'idle').length >= n);
const busy = (h) => until(() => h.proc._agent.busy);
const appended = (h) => ops(h, 'append').map((o) => o.entry);
const said = (e) => e.message.content.map((b) => b.text || b.thinking || b.name || b.tool_use_id);

module.exports = { start, opened, ops, notices, log, send, idle, busy, appended, said, until, agentRpc, protocol };
