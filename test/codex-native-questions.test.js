'use strict';
// What Codex asks, in a session (#734, spec 49 T9), over the stand-in for `codex app-server`. The cards themselves are
// test/codex-native-approvals.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { opened, ops, log, send, idle, busy, until, agentRpc } = require('./helpers/codex-native-harness');

// --- Questions ---

const openAsk = async (h) => { await until(() => h.proc._agent.asks.size === 1); return [...h.proc._agent.asks.values()][0]; };

test('an approval: the session waits, the answer goes back under Codex\' own id, and the turn goes on', async (t) => {
  const h = await opened(t);
  await send(h, 'approve');
  const ask = await openAsk(h);
  assert.equal(ask.kind, 'approval');
  assert.equal(ask.toolCallId, 'cmd-9');
  assert.ok(h.signals.some((s) => s.kind === 'waiting'));
  assert.deepEqual(agentRpc.answerAsk(h.id, ask.id, { value: ask.answers.once }), { ok: true });
  await idle(h);
  assert.deepEqual((await log(h)).find((m) => m.method === undefined), { id: 7, result: { decision: 'accept' } });
});

test('a question answered elsewhere is closed here', async (t) => {
  const h = await opened(t);
  await send(h, 'approve and resolve');
  await until(() => ops(h, 'answered').length === 1);
  assert.equal(h.proc._agent.asks.size, 0);
  assert.equal(ops(h, 'answered')[0].id, '7');
});

test('a stop while a question is open closes it and answers nothing', async (t) => {
  const h = await opened(t);
  await send(h, 'approve');
  await openAsk(h);
  assert.deepEqual(await agentRpc.abortTurn(h.id), { ok: true });
  await idle(h);
  await until(() => h.proc._agent.asks.size === 0);
  assert.deepEqual((await log(h)).filter((m) => m.method === undefined), []);
});

test('an agent\'s question outlives this session\'s turn and can still be answered', async (t) => {
  const h = await opened(t);
  await send(h, 'helper asks');
  await until(() => ops(h, 'busy').some((o) => !o.busy));
  const ask = await openAsk(h);
  assert.match(ask.message, /^Asked by an agent Codex started\./);
  assert.deepEqual(agentRpc.answerAsk(h.id, ask.id, { value: 'decline' }), { ok: true });
  await until(() => h.proc._agent.asks.size === 0);
  assert.deepEqual((await log(h)).find((m) => m.method === undefined), { id: 8, result: { decision: 'decline' } });
});

test('an agent\'s patch is asked about with its files', async (t) => {
  const h = await opened(t);
  await send(h, 'helper patches');
  const ask = await openAsk(h);
  assert.equal(ask.message, 'Asked by an agent Codex started.\nAdd: /p/one\nDelete: /p/two\n/p/one: new text');
  assert.deepEqual(ops(h, 'append'), [], 'and is not drawn in this conversation');
});

test('a core observer that refuses every question is heard (a review)', async (t) => {
  const h = await opened(t);
  agentRpc.observe(h.id, { onAsk: () => ({ cancelled: true }) });
  await send(h, 'approve');
  await idle(h);
  assert.deepEqual((await log(h)).find((m) => m.method === undefined), { id: 7, result: { decision: 'decline' } });
  assert.deepEqual(ops(h, 'ask'), []);
});
