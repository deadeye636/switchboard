'use strict';
// src/app/agent-rpc.js: a runtime that must be initialised before it takes anything (#734, spec 49 T3). The half
// declares `bootstrap(link)`, replies to the runtime's own requests through the link, and reads its conversation in
// pages (`loadEntries`). The child is `test/fixtures/fake-jsonrpc-agent.js`; the half below speaks its format, which
// belongs to no real CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { harness, stopped, until, agentRpc } = require('./helpers/agent-rpc-harness');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-jsonrpc-agent.js');

function jsonRpcHalf({ bootstrap, instance, half } = {}) {
  return {
    sendAcknowledged: true,
    responseOf: (m) => (m && m.method === undefined && m.id != null
      ? { id: m.id, payload: m.error ? { success: false, error: m.error.message } : { success: true, data: m.result } }
      : null),
    createDecoder: () => ({ decode: () => [], currentPartial: () => null }),
    entryKey: (e) => (e && e.uuid) || null,
    abortCommand: (id) => ({ id, method: 'log' }),
    ...(half || {}),
    createInstance({ link }) {
      let thread = null;
      const ask = (method, params) => link.request((id) => ({ id, method, params }));
      return {
        createDecoder: () => ({
          decode(msg) {
            if (msg.method === 'turn/started') return [{ op: 'busy', busy: true }];
            if (msg.method === 'turn/ended') return [{ op: 'busy', busy: false }];
            if (msg.method === 'item') return [{ op: 'append', entry: msg.params.item }];
            if (msg.id != null) link.write({ id: msg.id, error: { code: -32601, message: 'not supported' } });
            return [];
          },
          currentPartial: () => null,
        }),
        sendCommand: ({ id, text }) => ({ id, method: 'send', params: { text, thread } }),
        bootstrap: bootstrap || (async (l) => {
          assert.equal(l, link, 'the bootstrap gets the instance\'s own link');
          const hello = await ask('hello');
          if (hello.success === false) return { error: `It said: ${hello.error}.` };
          const open = await ask('open');
          thread = open.data.thread;
          return { sessionId: thread, notices: [{ level: 'info', text: 'opened' }] };
        }),
        async loadEntries(l, { cwd }) {
          assert.equal(typeof cwd, 'string');
          const out = [];
          for (let from = 0; from !== null;) {
            const at = from;
            const res = await l.request((id) => ({ id, method: 'page', params: { from: at, during: true } }));
            if (res.success === false) throw new Error(res.error);
            out.push(...res.data.items);
            from = res.data.next;
          }
          return out;
        },
        ...(instance || {}),
      };
    },
  };
}

const start = (t, opts, harnessOpts) => {
  const h = harness({ rpc: jsonRpcHalf(opts), fixture: FIXTURE, ...harnessOpts });
  t.after(() => stopped(h));
  h.exits = [];
  h.proc.onExit((e) => h.exits.push(e));
  return h;
};
const ops = (h) => h.sent.filter((m) => m.ch === 'agent-event').map((m) => m.op);
const log = async (h) => (await h.proc._agent.request((id) => ({ id, method: 'log' }))).data.received;
const text = (e) => e.message.content[0].text;

test('the handshake comes first; a turn sent meanwhile is delayed, not lost, and built with what it learned', async (t) => {
  const h = start(t, {}, { env: { FAKE_HELLO_MS: '300' } });
  const sent = agentRpc.sendTurn('launch-id', { text: 'early', mode: 'prompt' });
  assert.equal(h.proc._agent.handle.open(), false, 'no idle maintenance during the handshake');
  assert.deepEqual(await sent, { ok: true });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  assert.deepEqual((await log(h)).map((m) => m.method), ['hello', 'open', 'send', 'log']);
  assert.ok(ops(h).some((o) => o.op === 'append' && text(o.entry) === 'on thread-1: early'), 'the line named the thread the handshake opened');
  assert.deepEqual(h.rekeys, [{ from: 'launch-id', to: 'thread-1' }], 'the id was adopted, once');
  assert.deepEqual(h.proc._agent.handle.open(), true);
});

test('a turn line nobody answers waits for the handshake too', async (t) => {
  const h = start(t, { half: { sendAcknowledged: false } }, { env: { FAKE_HELLO_MS: '300' } });
  assert.deepEqual(await agentRpc.sendTurn('launch-id', { text: 'early', mode: 'prompt' }), { ok: true });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  assert.deepEqual((await log(h)).map((m) => m.method), ['hello', 'open', 'send', 'log']);
});

test('the start\'s own questions wait for the handshake', async (t) => {
  const h = start(t, { half: { contextCommand: (id) => ({ id, method: 'log' }), contextFromResponse: () => null } });
  await until(() => h.rekeys.length === 1);
  assert.deepEqual((await log(h)).map((m) => m.method), ['hello', 'open', 'log', 'log']);
});

test('the notices of a handshake reach a view that attaches after it', async (t) => {
  const h = start(t);
  await until(() => h.rekeys.length === 1);
  const snap = await agentRpc.attach('thread-1');
  assert.deepEqual(snap.notices, [{ level: 'info', text: 'opened' }]);
});

test('a refused handshake says so in the backend\'s words and ends the session through the exit path', async (t) => {
  const h = start(t, {}, { env: { FAKE_REFUSE: '1' } });
  h.proc.write('typed early\r');
  const attaching = agentRpc.attach('launch-id');
  assert.deepEqual(await attaching, { ok: false, error: 'It said: too old.' }, 'a view that waited for it gets the reason');
  assert.deepEqual(await agentRpc.attach('launch-id'), { ok: false, error: 'It said: too old.' }, 'and so does a later one');
  await until(() => h.exits.length === 1);
  const notices = ops(h).filter((o) => o.op === 'notice');
  assert.deepEqual(notices.map((o) => [o.level, o.text]), [['error', 'It said: too old.']]);
  assert.ok(ops(h).some((o) => o.op === 'unsent' && o.text === 'typed early'), 'a turn that was waiting goes back to the input');
  assert.deepEqual(h.rekeys, []);
});

test('a handshake that throws never shows the thrown text', async (t) => {
  const h = start(t, { bootstrap: () => { throw new Error('secret detail'); } });
  await until(() => h.exits.length === 1);
  assert.deepEqual(ops(h).filter((o) => o.op === 'notice').map((o) => o.text), ['Fake could not be started.']);
  assert.ok(h.warned.some((l) => l.includes('secret detail')), 'it is in the log');
});

test('a silent runtime ends at the startup bound', async (t) => {
  const h = start(t, {}, { env: { FAKE_SILENT: '1' }, timeouts: { startupMs: 300, responseMs: 50 } });
  await until(() => h.exits.length === 1);
  assert.deepEqual(ops(h).filter((o) => o.op === 'notice').map((o) => o.text), ['Fake did not finish starting.']);
});

// A request that is told only "left" ms of the 5 s startup bound remain, so it runs out well before the startup timer does.
function askLate(link, method, left) {
  const now = Date.now;
  const late = now() + 5000 - left;
  try { Date.now = () => late; return link.request((id) => ({ id, method })); } finally { Date.now = now; }
}
const saidBy = (res) => (res.success === false ? { error: `It said: ${res.error}.` } : {});

test('the startup bound says the same when a request of the handshake runs out first (#980)', async (t) => {
  const h = start(t, { bootstrap: async (link) => saidBy(await askLate(link, 'hello', 300)) },
    { env: { FAKE_SILENT: '1' }, timeouts: { startupMs: 5000, responseMs: 50 } });
  await until(() => h.exits.length === 1);
  assert.deepEqual(ops(h).filter((o) => o.op === 'notice').map((o) => o.text), ['Fake did not finish starting.']);
});

test('and when another request of the handshake was answered meanwhile (#980)', async (t) => {
  const h = start(t, {
    bootstrap: async (link) => {
      const silent = askLate(link, 'silence', 1000);
      await link.request((id) => ({ id, method: 'hello' }));
      return saidBy(await silent);
    },
  }, { timeouts: { startupMs: 5000, responseMs: 50 } });
  await until(() => h.exits.length === 1);
  assert.deepEqual(ops(h).filter((o) => o.op === 'notice').map((o) => o.text), ['Fake did not finish starting.']);
});

test('a runtime that dies in the handshake releases what waited, and the exit speaks for itself', async (t) => {
  const h = start(t, {}, { env: { FAKE_DIE: '1' } });
  assert.deepEqual(await agentRpc.sendTurn('launch-id', { text: 'early', mode: 'prompt' }), { ok: false, error: 'not running' });
  await until(() => h.exits.length === 1);
  assert.equal(h.exits[0].exitCode, 3);
  assert.deepEqual(ops(h).filter((o) => o.op === 'notice'), []);
});

test('two early turns of a refused handshake come back without a notice about the queue', async (t) => {
  const h = start(t, {}, { env: { FAKE_REFUSE: '1' } });
  agentRpc.sendTurn('launch-id', { text: 'one', mode: 'prompt' });
  agentRpc.sendTurn('launch-id', { text: 'two', mode: 'prompt' });
  await until(() => h.exits.length === 1);
  assert.deepEqual(ops(h).filter((o) => o.op === 'notice').map((o) => o.text), ['It said: too old.']);
  assert.deepEqual(ops(h).filter((o) => o.op === 'held-back').flatMap((o) => o.items.map((i) => i.text)), ['two']);
});

for (const gracefulStopMs of [0, 1500]) {
  test(`a stop during the handshake releases what waited and says nothing (grace ${gracefulStopMs})`, async (t) => {
    const h = start(t, { half: { gracefulStopMs } }, { env: { FAKE_SILENT: '1' } });
    const sent = agentRpc.sendTurn('launch-id', { text: 'early', mode: 'prompt' });
    h.proc.kill();
    assert.equal((await sent).ok, false);
    await until(() => h.exits.length === 1);
    assert.deepEqual(ops(h).filter((o) => o.op === 'notice'), []);
  });
}

test('a request of the runtime\'s own is answered through the link, even under an id the core uses', async (t) => {
  const h = start(t);
  await until(() => h.rekeys.length === 1);
  assert.deepEqual(await agentRpc.sendTurn('thread-1', { text: 'ask something odd', mode: 'prompt' }), { ok: true });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  const reply = (await log(h)).find((m) => m.method === undefined);
  assert.deepEqual(reply.error, { code: -32601, message: 'not supported' });
});

test('a paged conversation is merged with what was sent while its pages were read', async (t) => {
  const h = start(t, {}, { env: { FAKE_HELLO_MS: '200' } });
  const snap = await agentRpc.attach('launch-id'); // asked during the handshake: it waits
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.entries.map(text), ['old 1', 'old 2', 'old 3', 'live, in a later page', 'live, in no page']);
  assert.deepEqual(snap.keys, ['i1', 'i2', 'i3', 'i4'], 'the keys are what the pages held');
  const late = ops(h).find((o) => o.op === 'append' && o.key === 'late');
  assert.ok(late.seq <= snap.seq, 'its op is older than the snapshot, so it is not drawn twice');
});

test('a page that fails is a refused attach, not half a conversation', async (t) => {
  const h = start(t, { instance: { loadEntries: async () => { throw new Error('page 2'); } } });
  await until(() => h.rekeys.length === 1);
  assert.deepEqual(await agentRpc.attach('thread-1'), { ok: false, error: 'The session could not load its conversation.' });
});
