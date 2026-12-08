'use strict';
// Codex' plan mode, switched from the session (#734, spec 49 T11a), over the stand-in for `codex app-server`.
const test = require('node:test');
const assert = require('node:assert/strict');

const { opened, ops, log, send, idle, until, agentRpc, protocol } = require('./helpers/codex-native-harness');

const attached = async (h) => { const a = await agentRpc.attach(h.id); return { mode: a.mode && a.mode.id, can: a.canSwitchMode }; };
const switches = async (h) => (await log(h)).filter((m) => m.method === 'thread/settings/update').map((m) => m.params.collaborationMode);
const drawn = (h) => ops(h, 'mode').map((o) => o.mode.id);
const started = (h) => until(() => h.proc._agent.mode);

test('a new session is in the default mode and can be switched, there and back', async (t) => {
  const h = await opened(t, { options: { model: 'm' } });
  await started(h);
  assert.deepEqual(await attached(h), { mode: 'default', can: true });
  assert.equal((await agentRpc.cycleMode(h.id)).mode.label, 'plan mode');
  assert.deepEqual(await attached(h), { mode: 'plan', can: true });
  assert.equal((await agentRpc.cycleMode(h.id)).mode.id, 'default');
  assert.deepEqual(await switches(h), [{ mode: 'plan', settings: { model: 'm' } }, { mode: 'default', settings: { model: 'm' } }]);
});

test('a switch keeps the model and the effort the session has', async (t) => {
  const own = await opened(t, { options: { model: 'm', effort: 'low' } });
  await agentRpc.cycleMode(own.id);
  assert.deepEqual((await switches(own))[0].settings, { model: 'm', reasoning_effort: 'low' });

  const configured = await opened(t, {}, { FAKE_EFFORT: 'xhigh' });
  await agentRpc.cycleMode(configured.id);
  assert.deepEqual((await switches(configured))[0].settings, { model: 'default-model', reasoning_effort: 'xhigh' });

  // Codex said the thread runs on another model now: the switch names that one, or it would take it back.
  await send(configured, 'other model');
  await idle(configured);
  await agentRpc.cycleMode(configured.id);
  assert.deepEqual((await switches(configured))[1].settings, { model: 'other', reasoning_effort: 'high' });
});

test('in plan mode Codex\' question is a card, and its answer goes back', async (t) => {
  const h = await opened(t);
  await send(h, 'which one');
  await idle(h);
  assert.equal(h.proc._agent.asks.size, 0);
  await agentRpc.cycleMode(h.id);
  await send(h, 'which one');
  await until(() => h.proc._agent.asks.size === 1);
  const ask = [...h.proc._agent.asks.values()][0];
  assert.equal(ask.kind, 'questions');
  agentRpc.answerAsk(h.id, ask.id, { answers: { 'Which language?': 'Go' } });
  await until(async () => (await log(h)).some((m) => m.id === 9));
  assert.deepEqual((await log(h)).find((m) => m.id === 9).result, { answers: { lang: { answers: ['Go'] } } });
});

test('a resumed session is in the mode it was left in, or in none when Codex does not say', async (t) => {
  const left = await opened(t, { resume: true, sessionId: 'old' }, { FAKE_MODE: 'plan', FAKE_HISTORY: '2' });
  await started(left);
  assert.equal((await attached(left)).mode, 'plan');
  assert.equal((await agentRpc.cycleMode(left.id)).mode.id, 'default', 'and is switched from there');
  const silent = await opened(t, { resume: true, sessionId: 'old' }, { FAKE_HISTORY: '2' });
  assert.deepEqual(await attached(silent), { mode: null, can: true });
  const fork = await opened(t, { forkFrom: 'old' }, { FAKE_HISTORY: '2' });
  await started(fork);
  assert.equal((await attached(fork)).mode, 'default');
});

test('a mode Codex refuses is not drawn', async (t) => {
  const h = await opened(t, {}, { FAKE_MODE_ERROR: 'no such request' });
  await started(h);
  assert.equal((await agentRpc.cycleMode(h.id)).ok, false);
  assert.equal((await attached(h)).mode, 'default');
  assert.ok(!drawn(h).includes('plan'));
});

test('what Codex says about another thread or leaves unsaid switches no mode', () => {
  const s = protocol.createInstance({ init: {}, link: { write() {}, request: async () => ({}) } });
  const { decode } = s.createDecoder();
  assert.deepEqual(decode({ method: 'thread/settings/updated', params: { threadId: 'other', threadSettings: { collaborationMode: { mode: 'plan' } } } }), []);
  for (const threadSettings of [undefined, {}, { collaborationMode: null }]) assert.deepEqual(decode({ method: 'thread/settings/updated', params: { threadSettings } }), []);
  assert.equal(protocol.modeInfo('toString').label, 'toString', 'a mode of a later Codex is shown by its name');
  assert.equal(protocol.modeInfo(undefined), null);
});
