'use strict';
// The native Codex backend's conversation, live and read back (#734, spec 49 T8 and T10), over the stand-in for
// `codex app-server`. What an item is drawn as is test/codex-native-items.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { opened, ops, log, send, idle, appended, said, until, agentRpc } = require('./helpers/codex-native-harness');

// --- What a turn says and does ---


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
  assert.deepEqual(appended(h).map(said), [['talk'], ['I was about to']]);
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

// --- The conversation so far ---

const attached = async (h) => { const snap = await agentRpc.attach(h.id); assert.equal(snap.ok, true, snap.error); return snap.entries; };
const line = (e) => (e.message ? said(e).join() : e.label);
const resumed = (t, env) => opened(t, { resume: true, sessionId: 'old-thread' }, env);

test('a conversation of several pages is read whole, oldest first', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '250' });
  const entries = await attached(h);
  assert.deepEqual(entries.map(line), Array.from({ length: 250 }, (_, i) => `${i % 2 ? 'answer' : 'question'} ${i}`));
  assert.equal(entries[0].timestamp, '1970-01-01T00:00:01.000Z');
  assert.deepEqual((await log(h)).slice(3).map((m) => m.params.cursor), [undefined, '50', '100', '150', '200']);
});

test('of a very long one the end is read, and it says so', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '2100' });
  const entries = await attached(h);
  assert.equal(entries.length, 2001);
  assert.equal(line(entries[0]), 'Earlier parts of this conversation are not shown');
  assert.equal(line(entries[1]), 'question 100');
  assert.equal(line(entries.at(-1)), 'answer 2099');
});

test('a new conversation is empty', async (t) => {
  const h = await opened(t);
  assert.deepEqual(await attached(h), []);
});

test('a conversation that cannot be read is refused, not shown empty', async (t) => {
  const h = await resumed(t, { FAKE_LIST_ERROR: 'no' });
  assert.deepEqual(await agentRpc.attach(h.id), { ok: false, error: 'The session could not load its conversation.' });
});

test('a page that does not come is no conversation, however young the thread is', async (t) => {
  const h = await opened(t, {}, { FAKE_HISTORY: '60', FAKE_LIST_ERROR_FROM: '50' });
  assert.equal((await agentRpc.attach(h.id)).ok, false);
});

test('pages that never end are read to the bound', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '60', FAKE_LIST_FOREVER: '1' });
  assert.equal(line((await attached(h))[0]), 'Earlier parts of this conversation are not shown');
  assert.equal((await log(h)).filter((m) => m.method === 'thread/items/list').length, 40);
});

test('pictures are asked for whole, not as references (#928)', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '2' });
  await attached(h);
  const asked = (await log(h)).filter((m) => m.method === 'thread/items/list');
  assert.ok(asked.length);
  for (const m of asked) assert.equal(m.params.deferImages, undefined);
});

test('a command that still runs keeps its place, whether Codex lists it or not', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '2' });
  await send(h, 'dev server');
  await idle(h);
  await send(h, 'work');
  await idle(h, 2);
  assert.deepEqual((await attached(h)).map(line).slice(2, 5), ['dev server', 'Bash', 'work']);
});

test('a conversation read back is the one that was drawn', async (t) => {
  const h = await opened(t);
  await send(h, 'work');
  await idle(h);
  assert.deepEqual(await attached(h), appended(h));
});

test('what finishes while the pages are read is there once', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '150', FAKE_LIVE_WHILE_LISTING: '1' });
  const entries = await attached(h);
  assert.equal(entries.filter((e) => line(e) === 'meanwhile').length, 1);
  assert.equal(line(entries.at(-1)), 'meanwhile');
  assert.equal(new Set(entries.map((e) => e.uuid)).size, entries.length);
});

test('a message a Stop cut off keeps its place, though Codex does not list it', async (t) => {
  const h = await resumed(t, { FAKE_HISTORY: '2' });
  await send(h, 'talk');
  await until(() => h.proc._agent.decoder.currentPartial());
  await agentRpc.abortTurn(h.id);
  await idle(h);
  await send(h, 'work');
  await idle(h, 2);
  assert.deepEqual((await attached(h)).map(line), ['question 0', 'answer 1', 'talk', 'I was about to', 'work', 'why', 'Bash', 'cmd-1', 'All done.']);
});
