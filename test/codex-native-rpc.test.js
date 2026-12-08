'use strict';
// src/backends/codex-native/rpc-protocol.js driven by the real src/app/agent-rpc.js against a stand-in for
// `codex app-server` (#734, spec 49 T7): the handshake, opening a conversation, and the turns.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { harness, stopped, until, agentRpc } = require('./helpers/agent-rpc-harness');
const protocol = require('../src/backends/codex-native/rpc-protocol');
const { launchInit } = require('../src/backends/codex-native/launch-init');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-codex-app-server.js');
const items = require('../src/backends/codex-native/items');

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

// --- Opening ---

test('a new conversation: the handshake, then a marked thread with what the user set, then its id', async (t) => {
  const h = await opened(t, { options: { model: 'm', effort: 'high', approvalMode: 'on-request', sandbox: 'read-only' } });
  const [hello, ready, open, ...rest] = await log(h);
  assert.equal(hello.method, 'initialize');
  assert.equal(hello.params.capabilities.experimentalApi, true);
  assert.ok(!('jsonrpc' in hello));
  assert.deepEqual(ready, { method: 'initialized' });
  assert.equal(open.method, 'thread/start');
  assert.deepEqual(open.params, { cwd: '/project', model: 'm', approvalPolicy: 'on-request', sandbox: 'read-only', threadSource: 'switchboard' });
  assert.deepEqual(rest, []);
  assert.deepEqual(h.rekeys, [{ from: 'launch-id', to: 'new-thread' }]);
  assert.equal(h.proc._agent.context.model, 'm', 'the session line knows the model before the first turn');
});

test('nothing the user did not set is sent', async (t) => {
  const h = await opened(t);
  assert.deepEqual((await log(h))[2].params, { cwd: '/project', threadSource: 'switchboard' });
});

test('a resume names the thread, takes no turns along and leaves the marker alone', async (t) => {
  const h = await opened(t, { resume: true, sessionId: 'old-thread', options: { model: 'm' } });
  const open = (await log(h))[2];
  assert.equal(open.method, 'thread/resume');
  assert.deepEqual(open.params, { cwd: '/project', model: 'm', threadId: 'old-thread', excludeTurns: true });
  assert.equal(h.rekeys[0].to, 'old-thread');
});

test('a fork names its parent and is marked again, whatever else the launch says', async (t) => {
  const h = await opened(t, { resume: true, sessionId: 'x', forkFrom: 'parent-thread' });
  const open = (await log(h))[2];
  assert.equal(open.method, 'thread/fork');
  assert.deepEqual(open.params, { cwd: '/project', threadId: 'parent-thread', excludeTurns: true, threadSource: 'switchboard' });
  assert.equal(h.rekeys[0].to, 'forked-thread');
});

test('what arrives in the same breath as the opened conversation is not lost', async (t) => {
  const h = await opened(t, { resume: true, sessionId: 'old-thread' }, { FAKE_BEHIND_OPEN: '1' });
  assert.deepEqual(h.proc._agent.context, { percent: 10, tokens: 20000, window: 200000, model: 'm' });
  await until(() => h.proc._agent.startNotices.length === 2);
  assert.deepEqual(h.proc._agent.startNotices.map((n) => n.text), ['something about the configuration', 'something about this thread'],
    'kept for the view that attaches after the start');
});

for (const [said, shown] of [
  ['thread abc already has an active writer', 'This conversation is open in another app or terminal. Close it there, then open it here again.'],
  ['no rollout found for thread id abc', 'Codex has no record of this conversation.'],
  ['please sign in first', 'Codex could not open the conversation: please sign in first'],
  ['cannot read C:\\somewhere\\rollout.jsonl', 'Codex could not open the conversation.'],
]) {
  test(`a conversation that does not open: "${said}"`, async (t) => {
    const h = start(t, {}, { FAKE_OPEN_ERROR: said });
    await until(() => h.exits.length === 1);
    assert.deepEqual(notices(h), [['error', shown]]);
  });
}

test('a refused handshake ends the session too', async (t) => {
  const h = start(t, {}, { FAKE_HELLO_ERROR: 'no thanks' });
  await until(() => h.exits.length === 1);
  assert.deepEqual(notices(h), [['error', 'Codex could not open the conversation: no thanks']]);
});

// --- Turns ---

test('a turn: busy from its start to its end, and the context it left', async (t) => {
  const h = await opened(t, { options: { effort: 'low' } });
  assert.deepEqual(await send(h, 'hello'), { ok: true });
  await idle(h);
  assert.deepEqual((await log(h)).at(-1).params, { threadId: 'new-thread', input: [{ type: 'text', text: 'hello' }], effort: 'low' });
  assert.deepEqual(h.signals.map((s) => s.kind), ['busy', 'idle']);
  assert.deepEqual(ops(h, 'context').at(-1).context, { percent: 25, tokens: 50000, window: 200000, model: 'default-model' });
  assert.deepEqual(h.proc._agent.context, { percent: 25, tokens: 50000, window: 200000, model: 'default-model' }, 'kept for a view that attaches later');
  assert.deepEqual(notices(h), []);
});

test('a steer names the running turn', async (t) => {
  const h = await opened(t);
  await send(h, 'long');
  await busy(h);
  assert.deepEqual(await send(h, 'now this', 'steer'), { ok: true });
  await idle(h);
  const last = (await log(h)).at(-1);
  assert.equal(last.method, 'turn/steer');
  assert.deepEqual(last.params, { threadId: 'new-thread', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'now this' }] });
});

test('a prompt sent while a turn runs is held by the app and becomes the next turn', async (t) => {
  const h = await opened(t);
  await send(h, 'long');
  await busy(h);
  assert.ok((await send(h, 'next')).held);
  await send(h, 'enough', 'steer');
  await idle(h, 2);
  assert.deepEqual((await log(h)).slice(3).map((m) => m.method), ['turn/start', 'turn/steer', 'turn/start']);
});

test('a stop interrupts the running turn, says so, and the outcome is a stop', async (t) => {
  const h = await opened(t);
  const outcomes = [];
  agentRpc.observe(h.id, { onBusy: (b, outcome) => { if (!b) outcomes.push(outcome); } });
  await send(h, 'long');
  await busy(h);
  assert.deepEqual(await agentRpc.abortTurn(h.id), { ok: true });
  await idle(h);
  assert.deepEqual((await log(h)).at(-1).params, { threadId: 'new-thread', turnId: 'turn-1' });
  assert.deepEqual(notices(h), [['info', 'Stopped.']]);
  assert.deepEqual(outcomes, ['stopped']);
});

test('a stop pressed before the turn has started stops it once it has', async (t) => {
  const h = await opened(t);
  await send(h, 'late');
  assert.equal(h.proc._agent.busy, false);
  assert.deepEqual(await agentRpc.abortTurn(h.id), { ok: true });
  await idle(h);
  assert.deepEqual((await log(h)).filter((m) => m.method === 'turn/interrupt').map((m) => m.params.turnId), ['', 'turn-1']);
  assert.deepEqual(notices(h), [['info', 'Stopped.']]);
});

test('a stop that meets the turn\'s own end has stopped it, and a held prompt stays held', async (t) => {
  const h = await opened(t);
  await send(h, 'ending');
  await busy(h);
  assert.ok((await send(h, 'next')).held);
  assert.deepEqual(await agentRpc.abortTurn(h.id), { ok: true });
  await idle(h);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual((await log(h)).slice(3).map((m) => m.method), ['turn/start', 'turn/interrupt']);
  assert.equal(h.proc._agent.heldView().paused, true);
});

test('a stop with nothing running stops nothing later', async (t) => {
  const h = await opened(t);
  await agentRpc.abortTurn(h.id);
  await send(h, 'hello');
  await idle(h);
  assert.deepEqual((await log(h)).filter((m) => m.method === 'turn/interrupt').map((m) => m.params.turnId), ['']);
  assert.deepEqual(notices(h), []);
});

test('a refused prompt is the sender\'s to hear, and a stop after it stops nothing later', async (t) => {
  const h = await opened(t);
  assert.deepEqual(await send(h, 'refuse me'), { ok: false, error: 'the server is busy' });
  await agentRpc.abortTurn(h.id);
  await send(h, 'hello');
  await idle(h);
  assert.deepEqual(notices(h), []);
});

test('a model the server does not give this Codex is a readable failure, said once', async (t) => {
  const h = await opened(t);
  const outcomes = [];
  agentRpc.observe(h.id, { onBusy: (b, outcome) => { if (!b) outcomes.push(outcome); } });
  await send(h, 'old model');
  await idle(h);
  assert.deepEqual(notices(h), [['error', "The 'x' model requires a newer version of Codex.\nChoose another model, or update Codex (0.171.0 is installed)."]]);
  assert.deepEqual(outcomes, ['failed']);
});

test('a connection Codex tries again is said once per turn', async (t) => {
  const h = await opened(t);
  await send(h, 'flaky');
  await idle(h);
  await send(h, 'flaky');
  await idle(h, 2);
  assert.deepEqual(notices(h), Array(2).fill(['warning', 'Codex is trying again: Reconnecting... 1/5']));
});

test('an agent\'s own thread is not this session\'s turn', async (t) => {
  const h = await opened(t);
  await send(h, 'helper');
  await idle(h);
  assert.deepEqual(h.signals.map((s) => s.kind), ['busy', 'idle']);
  assert.deepEqual(notices(h), []);
});

test('a question of the server\'s under the id of our own request is not taken for its answer, and is answered', async (t) => {
  const h = await opened(t);
  assert.deepEqual(await send(h, 'ask'), { ok: true });
  await idle(h);
  const reply = (await log(h)).find((m) => m.method === undefined);
  assert.equal(reply.error.code, -32601);
});

// --- What a turn says and does ---

const appended = (h) => ops(h, 'append').map((o) => o.entry);
const said = (e) => e.message.content.map((b) => b.text || b.thinking || b.name || b.tool_use_id);

test('a turn with a command is drawn as it goes, and what streamed is gone once it is there', async (t) => {
  const h = await opened(t);
  const texts = [];
  agentRpc.observe(h.id, { onEntry: (e, text) => { if (text) texts.push(text); } });
  await send(h, 'work');
  await idle(h);
  assert.deepEqual(appended(h).map(said), [['work'], ['why'], ['Bash'], ['cmd-1'], ['All done.']]);
  assert.equal(appended(h)[0].prompt, true);
  assert.deepEqual(ops(h, 'append').map((o) => o.key), ['user-1', 'think-1', 'cmd-1', 'cmd-1:result', 'msg-1']);
  assert.deepEqual(ops(h, 'tool').map((o) => [o.status, o.output]), [['running', ''], ['running', 'hel'], ['running', 'hello\n'], ['done', '']]);
  assert.deepEqual(ops(h, 'partial').at(-1).entry, null);
  const order = ops(h).map((o) => o.op);
  assert.ok(order.lastIndexOf('partial') < order.lastIndexOf('append'), 'the streamed copy goes before the entry comes');
  assert.deepEqual(texts, ['All done.'], 'the core\'s observer hears what the agent said and nothing else');
});

test('what a stopped turn had written so far stays', async (t) => {
  const h = await opened(t);
  await send(h, 'talk');
  await until(() => h.proc._agent.decoder.currentPartial());
  await agentRpc.abortTurn(h.id);
  await idle(h);
  assert.deepEqual(appended(h).map(said), [['I was about to']]);
  assert.equal(h.proc._agent.decoder.currentPartial(), null);
});

test('a command that outlives its turn gets its result, and its call is not drawn again', async (t) => {
  const h = await opened(t);
  await send(h, 'leave running');
  await until(() => appended(h).length === 2);
  assert.deepEqual(ops(h, 'append').map((o) => o.key), ['cmd-2', 'cmd-2:result']);
  assert.ok(ops(h, 'tool').every((o) => o.output !== 'late'));
});

test('a message Codex gave up and wrote again is there once', async (t) => {
  const h = await opened(t);
  await send(h, 'lost');
  await idle(h);
  assert.deepEqual(appended(h).map(said), [['The answer is 4.']]);
  assert.equal(h.proc._agent.decoder.currentPartial(), null);
});

test('a message a failure cut off is on screen and is no reply', async (t) => {
  const h = await opened(t);
  const texts = [];
  agentRpc.observe(h.id, { onEntry: (e, text) => { if (text) texts.push(text); } });
  await send(h, 'break off');
  await idle(h);
  assert.deepEqual(appended(h).map(said), [['The ans']]);
  assert.deepEqual(texts, []);
});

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

// --- The reader on its own ---

test('what is a response and what is not', () => {
  assert.deepEqual(protocol.responseOf({ id: 'a', result: { x: 1 } }), { id: 'a', payload: { success: true, data: { x: 1 } } });
  assert.deepEqual(protocol.responseOf({ id: 'a', error: { code: 1, message: 'no' } }), { id: 'a', payload: { success: false, error: 'no' } });
  for (const not of [null, {}, { method: 'turn/started' }, { id: 'a', method: 'x' }, { id: null, result: {} }]) assert.equal(protocol.responseOf(not), null);
});

test('the decoder takes anything and answers ops', () => {
  const { createDecoder } = protocol.createInstance({ init: null, link: { write: () => true, request: async () => ({}) } });
  const d = createDecoder();
  for (const odd of [{ method: 'item/started', params: {} }, { method: 'item/completed', params: { item: {} } }, { method: 'item/agentMessage/delta', params: {} },
    { method: 'item/commandExecution/outputDelta', params: { itemId: 'x', delta: 'y' } }, null, {}, { method: 1 }, { method: 'turn/started' }, { method: 'turn/completed', params: {} }, { method: 'error', params: {} },
    { method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 0 }, modelContextWindow: 10 } } }]) {
    assert.deepEqual(d.decode(odd), []);
  }
});
