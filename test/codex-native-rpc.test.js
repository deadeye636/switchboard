'use strict';
// src/backends/codex-native/rpc-protocol.js driven by the real src/app/agent-rpc.js against a stand-in for
// `codex app-server` (#734, spec 49 T7): the handshake, opening a conversation, and the turns.
const test = require('node:test');
const assert = require('node:assert/strict');

const { start, opened, ops, notices, log, send, idle, busy, until, agentRpc, protocol } = require('./helpers/codex-native-harness');

// --- Opening ---

// The fill without the token figures beside it, which have a test of their own.
const fill = ({ usage: _usage, ...context }) => context;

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
  assert.deepEqual(fill(h.proc._agent.context), { percent: 10, tokens: 20000, window: 200000, model: 'm' });
  await until(() => h.proc._agent.startNotices.length === 2);
  assert.deepEqual(h.proc._agent.startNotices.map((n) => n.text), ['something about the configuration', 'something about this thread'],
    'kept for the view that attaches after the start');
});

test('a view that asks under the launch id, just after Codex named the session, gets the conversation', async (t) => {
  const h = await opened(t, { resume: true, sessionId: 'old-thread' }, { FAKE_HISTORY: '2' });
  const late = await agentRpc.attach('launch-id');
  assert.equal(late.ok, true);
  assert.equal(late.entries.length, 2);
  assert.equal((await agentRpc.attach('somebody-else')).ok, false);
  // The id of a conversation it left later is that conversation's own, not a way to this one.
  h.activeSessions.set('next', h.activeSessions.get(h.id));
  h.activeSessions.delete(h.id);
  assert.equal((await agentRpc.attach(h.id)).ok, false);
  assert.equal((await agentRpc.attach('next')).ok, true);
  h.activeSessions.set('launch-id', { exited: true });
  assert.equal((await agentRpc.attach('launch-id')).ok, false, 'a session of that name that has ended has ended');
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
  assert.deepEqual(fill(ops(h, 'context').at(-1).context), { percent: 25, tokens: 50000, window: 200000, model: 'default-model' });
  assert.deepEqual(fill(h.proc._agent.context), { percent: 25, tokens: 50000, window: 200000, model: 'default-model' }, 'kept for a view that attaches later');
  assert.deepEqual(notices(h), []);
});

test('a steer names the running turn', async (t) => {
  const h = await opened(t);
  await send(h, 'long');
  await busy(h);
  assert.deepEqual(await send(h, 'now this', 'steer'), { ok: true }, 'no `steer` id: app-server takes none back (#995)');
  await idle(h);
  const last = (await log(h)).at(-1);
  assert.equal(last.method, 'turn/steer');
  assert.deepEqual(last.params, { threadId: 'new-thread', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'now this' }] });
});

test('images go along behind the text, with a prompt, a steer and a held prompt', async (t) => {
  const h = await opened(t);
  const img = (type, data) => ({ mimeType: `image/${type}`, data });
  const sendWith = (text, images, mode = 'prompt') => agentRpc.sendTurn(h.id, { text, images, mode });
  const inputs = async () => (await log(h)).filter((m) => m.params && m.params.input).map((m) => m.params.input.map((i) => i.text ?? i.url));
  assert.deepEqual(await sendWith('long', [img('png', 'QUJD'), img('jpeg', 'REVG')]), { ok: true });
  await busy(h);
  assert.ok((await sendWith('later', [img('gif', 'R0hJ')])).held);
  assert.deepEqual(await sendWith('now', [img('webp', 'SktM')], 'steer'), { ok: true });
  await idle(h, 2);
  await sendWith('', [img('png', 'QUJD')]);
  await idle(h, 3);
  assert.deepEqual(await inputs(), [
    ['long', 'data:image/png;base64,QUJD', 'data:image/jpeg;base64,REVG'],
    ['now', 'data:image/webp;base64,SktM'],
    ['later', 'data:image/gif;base64,R0hJ'],
    ['data:image/png;base64,QUJD'],
  ]);
  assert.equal((await sendWith('x', [img('tiff', 'QUJD')])).ok, false);
  assert.equal((await inputs()).length, 4, 'what Codex does not take is not sent');
});

test('a prompt sent while a turn runs is held by the app and becomes the next turn', async (t) => {
  const h = await opened(t);
  await send(h, 'long');
  await busy(h);
  assert.ok((await send(h, '!next')).held, 'a `!` is nothing special here');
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

// --- The reader on its own ---

// #921: the figures as Codex 0.17x wrote them for a real session (the same numbers are in its rollout).
test('the token figures Codex sends are listed, and a field it leaves out has no row', () => {
  const { createDecoder } = protocol.createInstance({ init: null, link: { write: () => true, request: async () => ({}) } });
  const say = (tokenUsage) => createDecoder().decode({ method: 'thread/tokenUsage/updated', params: { turnId: 't', tokenUsage } })[0].context.usage;
  const last = { inputTokens: 13573, cachedInputTokens: 13428, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 0, totalTokens: 13603 };
  const usage = say({ last, total: { ...last, inputTokens: 53275, totalTokens: 53415 }, modelContextWindow: 258400 });
  assert.deepEqual(usage.map((g) => [g.id, g.label, g.session === true, g.rows.length]), [['last', 'Last request', false, 6], ['total', 'Whole conversation', true, 6]]);
  assert.deepEqual(usage[0].rows.map((r) => [r.label, r.tokens, r.part === true]), [['Input', 13573, false], ['from cache', 13428, true], ['written to cache', 0, true], ['Output', 30, false], ['reasoning', 0, true], ['Total', 13603, false]]);
  assert.deepEqual(say({ last: { inputTokens: 5 }, modelContextWindow: 10 }), [{ id: 'last', label: 'Last request', rows: [{ label: 'Input', tokens: 5 }] }]);
});

test('what is a response and what is not', () => {
  assert.deepEqual(protocol.responseOf({ id: 'a', result: { x: 1 } }), { id: 'a', payload: { success: true, data: { x: 1 } } });
  assert.deepEqual(protocol.responseOf({ id: 'a', error: { code: 1, message: 'no' } }), { id: 'a', payload: { success: false, refused: true, error: 'no' } });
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
