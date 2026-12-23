'use strict';
// The model and the effort of a running Codex session, switched from its line (#909), over the stand-in for
// `codex app-server`.
const test = require('node:test');
const assert = require('node:assert/strict');

const { opened, ops, log, send, idle, busy, until, agentRpc, protocol } = require('./helpers/codex-native-harness');

const started = (t, effort, env) => opened(t, { options: { model: 'm-big', ...(effort ? { effort } : {}) } }, env);
const sent = async (h, method) => (await log(h)).filter((m) => m.method === method).map((m) => m.params);
const changes = async (h) => (await sent(h, 'thread/settings/update')).map(({ threadId, ...rest }) => rest);
const turns = async (h) => (await sent(h, 'turn/start')).map((p) => p.effort);
const list = (h) => agentRpc.listModels(h.id);

test('the models Codex lists, with the one in force and the efforts of each', async (t) => {
  const h = await started(t);
  const res = await list(h);
  assert.deepEqual(res.models.map((m) => [m.value, m.label, m.description, m.current, m.isDefault]), [
    ['m-big', 'M-BIG', 'about m-big', true, true], ['m-small', 'M-SMALL', 'about m-small', false, false], ['m-gone', 'M-GONE', 'about m-gone', false, false],
  ]);
  assert.deepEqual(res.models[0].effortLevels, [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'ultra', label: 'Ultra' }]);
  assert.deepEqual(res.tuning, { effort: 'medium', fast: false }, 'nobody set one, so it is the model\'s own');
  assert.equal((await agentRpc.attach(h.id)).canSwitchModel, true);
});

test('a model picked is the session\'s, and its figures wait for its own', async (t) => {
  const h = await started(t);
  await send(h, 'hello');
  await idle(h);
  await until(() => h.proc._agent.context.percent);
  await list(h);
  const res = await agentRpc.setModel(h.id, 'm-small');
  assert.deepEqual([res.context.model, res.context.percent, res.context.usage.map((g) => g.id)], ['m-small', undefined, ['total']], 'no figure of the model before, only what the conversation used in all (#921)');
  assert.deepEqual(await changes(h), [{ model: 'm-small' }]);
  assert.deepEqual((await list(h)).models.filter((m) => m.current).map((m) => m.value), ['m-small']);
  await send(h, 'hello');
  await idle(h, 2);
  assert.equal(h.proc._agent.context.model, 'm-small');
  assert.ok(h.proc._agent.context.percent);
});

test('a turn that runs on does not give the new model its figures', async (t) => {
  const h = await started(t);
  await send(h, 'long');
  await busy(h);
  await list(h);
  await agentRpc.setModel(h.id, 'm-small');
  await agentRpc.sendTurn(h.id, { text: 'figures', mode: 'steer' });
  await idle(h);
  assert.deepEqual(h.proc._agent.context, { model: 'm-small' });
});

test('an effort picked is what every turn goes out with, whatever the launch said', async (t) => {
  const h = await started(t, 'ultra');
  await send(h, 'hello');
  await idle(h);
  assert.equal((await list(h)).tuning.effort, 'ultra');
  assert.deepEqual((await agentRpc.setTuning(h.id, { effort: 'low' })).tuning, { effort: 'low', fast: false });
  await send(h, 'hello');
  await idle(h, 2);
  assert.deepEqual(await turns(h), ['ultra', 'low']);
  await agentRpc.cycleMode(h.id);
  assert.deepEqual((await changes(h)).at(-1).collaborationMode.settings, { model: 'm-big', reasoning_effort: 'low' }, 'and a switch of the mode keeps it');
  assert.equal((await agentRpc.setTuning(h.id, { effort: 'no such' })).ok, false);
  assert.equal((await agentRpc.setTuning(h.id, { fast: true })).ok, false);
});

test('an effort the new model does not take gives way to the one it starts with', async (t) => {
  const h = await started(t, 'ultra');
  await list(h);
  await agentRpc.setModel(h.id, 'm-small');
  assert.deepEqual(await changes(h), [{ model: 'm-small', effort: 'low' }]);
  assert.equal((await list(h)).tuning.effort, 'low');
  await send(h, 'hello');
  await idle(h);
  assert.deepEqual(await turns(h), ['low']);

  const kept = await started(t, 'low');
  await list(kept);
  await agentRpc.setModel(kept.id, 'm-small');
  assert.deepEqual(await changes(kept), [{ model: 'm-small' }]);
});

test('a switch Codex refuses changes nothing, and one it was not asked for is not sent', async (t) => {
  const h = await started(t, 'ultra');
  await list(h);
  assert.deepEqual(await agentRpc.setModel(h.id, 'm-gone'), { ok: false, error: 'no such model' });
  const { models, tuning } = await list(h);
  assert.deepEqual([models.find((m) => m.current).value, tuning.effort], ['m-big', 'ultra']);
  assert.equal((await agentRpc.setModel(h.id, 'm-secret')).ok, false);
  assert.equal((await changes(h)).length, 1);
  assert.equal(ops(h, 'context').length, 1, 'the line is the one of the start');
});

test('what is sent while a switch is under way goes by the switch', () => {
  const s = protocol.createInstance({ init: { effort: 'ultra' }, link: { write() {}, request: async () => ({}) } });
  s.modelsFromResponse({ data: { data: [{ model: 'b', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] } });
  s.setTuningCommand('1', { effort: 'high' });
  s.setModelCommand('2', 'b');
  assert.deepEqual(s.setModeCommand('3', 'plan').params.collaborationMode.settings, { model: 'b', reasoning_effort: 'low' });
  assert.equal(s.sendCommand({ id: '4', text: 'x' }).params.effort, 'low');
  s.responseOf({ id: '2', error: { message: 'no' } });
  assert.equal(s.sendCommand({ id: '5', text: 'x' }).params.effort, 'high', 'the one that was refused does not count');
  s.responseOf({ id: '1', result: {} });
  assert.equal(s.sendCommand({ id: '6', text: 'x' }).params.effort, 'high');
});

test('a model Codex changes to by itself is on the line, and a turn just before it keeps its figures', () => {
  const s = protocol.createInstance({ init: {}, link: { write() {}, request: async () => ({}) } });
  const { decode } = s.createDecoder();
  const say = (method, params) => decode({ method, params }).filter((o) => o.op === 'context').map((o) => o.context);
  const settings = (model, effort = null) => say('thread/settings/updated', { threadSettings: { model, effort, collaborationMode: { mode: 'default' } } });
  const figures = (turnId) => say('thread/tokenUsage/updated', { turnId, tokenUsage: { last: { inputTokens: 10 }, modelContextWindow: 100 } }).length;
  assert.deepEqual(settings('a'), [{ model: 'a' }]);
  assert.deepEqual(settings('a'), []);
  s.sendCommand({ id: '1', text: 'x' });
  assert.deepEqual(settings('b'), [{ model: 'b' }]);
  say('turn/started', { turn: { id: 'u1' } });
  assert.equal(figures('u1'), 0);
  say('turn/completed', { turn: { id: 'u1', status: 'completed' } });
  say('turn/started', { turn: { id: 'u2' } });
  assert.equal(figures('u2'), 1);
  const total = { inputTokens: 30, totalTokens: 31 };
  say('thread/tokenUsage/updated', { turnId: 'u2', tokenUsage: { last: { inputTokens: 10 }, total, modelContextWindow: 100 } });
  assert.deepEqual(settings('c'), [{ model: 'c', usage: [{ id: 'total', label: 'Whole conversation', session: true, rows: [{ label: 'Input', tokens: 30 }, { label: 'Total', tokens: 31 }] }] }], 'the last request was the old model\'s');
});

test('an effort the model does not take is not shown as its own', () => {
  const s = protocol.createInstance({ init: { effort: 'ultra' }, link: { write() {}, request: async () => ({}) } });
  s.createDecoder().decode({ method: 'thread/settings/updated', params: { threadSettings: { model: 'b', effort: 'low' } } });
  s.modelsFromResponse({ data: { data: [{ model: 'b', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] }] } });
  assert.equal(s.tuningNow().effort, 'low');
});

test('in plan mode a model is switched and the mode stays', async (t) => {
  const h = await started(t);
  await agentRpc.cycleMode(h.id);
  await list(h);
  await agentRpc.setModel(h.id, 'm-small');
  assert.equal((await agentRpc.attach(h.id)).mode.id, 'plan');
});
