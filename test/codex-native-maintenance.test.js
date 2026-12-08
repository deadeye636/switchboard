'use strict';
// Idle maintenance of the native Codex backend (#734, spec 45 and spec 49 T14), over the stand-in for `codex app-server`.
const test = require('node:test');
const assert = require('node:assert/strict');

const { opened, ops, log, send, idle, appended, until, agentRpc, protocol } = require('./helpers/codex-native-harness');
const { hitVerdict } = require('../src/app/idle-maintenance');

const maintain = (h, action) => agentRpc.maintain(h.id, { action });
const ended = (h) => until(() => !h.proc._agent.maintenance && !h.proc._agent.busy);
const usage = (h) => h.proc._agent.handle.usage();
const edges = (h) => h.maintenanceEdges.filter((e) => e.edge === 'idle').map((e) => e.confirmed);

async function started(t, env) {
  const h = await opened(t, { options: { effort: 'low' } }, env);
  await send(h, 'hello');
  await idle(h);
  return h;
}

test('a warm turn is a prompt of its own, quiet, folded, and judged by what it read from the cache', async (t) => {
  for (const [cached, verdict] of [['19900', 'warm'], ['0', 'cold']]) {
    const h = await started(t, { FAKE_CACHED: cached });
    const asked = h.signals.length;
    const res = await maintain(h, 'warm');
    assert.equal(res.ok, true);
    await ended(h);
    const line = (await log(h)).filter((m) => m.method === 'turn/start').at(-1).params;
    assert.deepEqual(line, { threadId: 'new-thread', input: [{ type: 'text', text: res.text }], effort: 'low' });
    for (const s of h.signals.slice(asked)) assert.equal(s.quiet, true, s.kind);
    assert.deepEqual(appended(h).slice(-2).map((e) => e.maintenance), [true, true], 'the prompt and the reply');
    assert.deepEqual(usage(h), { input: 20000 - cached, read: Number(cached), write: 0 });
    assert.equal(hitVerdict({ input: 20000, read: 0, write: 0 }, usage(h), true), verdict);
  }
});

test('a warm turn read back is known by its words', () => {
  const entry = { prompt: true, message: { role: 'user', content: [{ type: 'text', text: 'keep it' }] } };
  assert.equal(protocol.promptTextOf(entry), 'keep it');
  assert.deepEqual(agentRpc.stampWithRecords(protocol, [entry], [{ text: 'keep it' }]).map((e) => e.maintenance), [true]);
});

test('a compaction is confirmed by its item, and a prompt written meanwhile waits for its end', async (t) => {
  const h = await started(t);
  const going = maintain(h, 'compact');
  assert.ok((await send(h, 'during')).held);
  assert.equal((await going).ok, true);
  await idle(h, 3);
  const sent = (await log(h)).map((m) => m.method);
  assert.deepEqual(sent.slice(-2), ['thread/compact/start', 'turn/start']);
  assert.deepEqual(edges(h).filter((c) => c !== null), [true]);
  assert.ok(appended(h).some((e) => e.label === 'Conversation compacted'));
});

test('a compaction that failed, or was refused, is not confirmed and holds nothing up', async (t) => {
  const failed = await started(t, { FAKE_COMPACT_FAILS: '1' });
  await maintain(failed, 'compact');
  await ended(failed);
  assert.deepEqual(edges(failed).filter((c) => c !== null), [false]);

  const refused = await started(t, { FAKE_COMPACT_ERROR: 'not now' });
  assert.equal((await maintain(refused, 'compact')).ok, false);
  assert.equal(refused.proc._agent.maintenanceOpen(), true);
  await maintain(refused, 'warm');
  await idle(refused, 2);
  assert.deepEqual(ops(refused, 'notice'), []);
});

test('a Stop pressed before a compaction has begun stops it, and the next turn runs', async (t) => {
  const h = await started(t);
  await maintain(h, 'compact');
  await agentRpc.abortTurn(h.id);
  await ended(h);
  assert.equal((await maintain(h, 'warm')).ok, true);
  await ended(h);
  assert.equal((await log(h)).filter((m) => m.method === 'turn/interrupt' && m.params.turnId).length, 1);
});

test('nothing is sent while the session works or asks', async (t) => {
  const h = await opened(t);
  await send(h, 'approve');
  await until(() => h.proc._agent.asks.size === 1);
  for (const action of ['warm', 'compact']) assert.deepEqual(await maintain(h, action), { ok: false, reason: 'blocked' });
  assert.deepEqual((await log(h)).filter((m) => m.method === 'thread/compact/start'), []);
});

test('an agent\'s figures are not this conversation\'s', () => {
  const s = protocol.createInstance({ init: {}, link: { write() {}, request: async () => ({}) } });
  assert.equal(s.usageOf({ method: 'thread/tokenUsage/updated', params: { threadId: 'helper', tokenUsage: { last: { inputTokens: 5, cachedInputTokens: 1 } } } }), null);
  assert.equal(s.usageOf({ method: 'turn/started', params: {} }), null);
  assert.equal(s.usageOf(null), null);
  assert.equal(s.maintenanceCommand({ id: 'x', action: 'other' }), null);
});
