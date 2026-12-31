'use strict';
// A steer that is not delivered yet can be withdrawn (#995): src/app/agent-rpc.js through both shapes a runtime offers it in,
// each with the backend's own protocol half against its stand-in. claude-native takes one line back by its id; pi-native
// can only clear the whole queue, so the core sends the others again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { harness, stopped, until, agentRpc, tempDataDir, finishTurn, SESSION_CWD } = require('./helpers/agent-rpc-harness');
const claude = require('../src/backends/claude');
const native = require('../src/backends/claude-native');
const { encodeProjectPath } = require('../src/session/encode-project-path');

const ops = (h) => h.sent.filter((m) => m.ch === 'agent-event').map((m) => m.op);
const sid = (h) => [...h.activeSessions.keys()][0];
const say = (h, obj) => h.proc._agent.write(obj);
const waiting = (h) => h.proc._agent.heldView().steers.map((s) => s.text);
const held = (h) => h.proc._agent.heldView().items.map((s) => s.text);
const textOf = (e) => (typeof e.message.content === 'string' ? e.message.content : e.message.content[0].text);
const said = (h) => ops(h).filter((o) => o.op === 'append' && o.entry.prompt).map((o) => textOf(o.entry));
const givenBack = (h) => ops(h).filter((o) => o.op === 'held-back');
const steer = (h, text, more) => agentRpc.sendTurn(sid(h), { text, mode: 'steer', ...more });
const withdraw = (h, id) => agentRpc.heldAction(sid(h), 'withdraw', id);
const img = (data) => ({ mimeType: 'image/png', data });
const LATE = { ok: false, error: 'That message has already been delivered.' };

// A Claude session in a turn that runs until it is stopped.
async function claudeTurn(t, { timeouts } = {}) {
  const root = tempDataDir(t);
  const before = claude._roots();
  claude.setRoots([root]);
  t.after(() => claude.setRoots(before));
  const dir = path.join(root, encodeProjectPath(SESSION_CWD));
  fs.mkdirSync(dir, { recursive: true });
  const h = harness({ rpc: native.rpc, fixture: path.join(__dirname, 'fixtures', 'fake-claude-stream.js'), timeouts,
    env: { FAKE_TRANSCRIPT_DIR: dir, FAKE_SESSION: 'sess-1', FAKE_TURN_MS: '600000' } });
  t.after(() => stopped(h));
  assert.deepEqual(await agentRpc.sendTurn(sid(h), { text: 'work', mode: 'prompt' }), { ok: true });
  await until(() => said(h).length === 1);
  return h;
}

// A Pi session in a turn that runs until the test ends it. `written` is what went to the runtime.
async function piTurn(t, { timeouts } = {}) {
  const h = harness({ timeouts });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length === 1);
  await agentRpc.sendTurn(sid(h), { text: 'hold on', mode: 'prompt' });
  await until(() => h.proc._agent.busy);
  const { stdin } = h.proc._agent.child;
  h.written = [];
  const write = stdin.write.bind(stdin);
  stdin.write = (line) => { h.written.push(JSON.parse(line)); return write(line); };
  return h;
}

// --- by id ---

test('a waiting steer is listed, and withdrawn with its text and images; the other one stays and is delivered', async (t) => {
  const h = await claudeTurn(t);
  const a = await steer(h, 'first', { images: [img('QQ==')] });
  const b = await steer(h, 'second');
  assert.equal(a.ok && b.ok && typeof a.steer === 'string' && a.steer !== b.steer, true);
  assert.deepEqual(h.proc._agent.heldView().steers, [{ id: a.steer, text: 'first', images: 1 }, { id: b.steer, text: 'second', images: 0 }]);
  assert.deepEqual((await agentRpc.attach(sid(h))).held.steers.map((s) => s.id), [a.steer, b.steer], 'a view that mounts later sees them');
  assert.deepEqual(ops(h).filter((o) => o.op === 'held').pop().steers.map((s) => s.id), [a.steer, b.steer]);

  const [first, twice] = await Promise.all([withdraw(h, a.steer), withdraw(h, a.steer)]);
  assert.deepEqual(first, { ok: true, text: 'first', images: [img('QQ==')] });
  assert.equal(twice.ok, false, 'one request at a time');
  assert.deepEqual(waiting(h), ['second']);
  say(h, { type: 'deliver' });
  await until(() => said(h).length === 2);
  assert.deepEqual(said(h), ['work', 'second']);
  assert.deepEqual(waiting(h), []);
  assert.deepEqual(givenBack(h), [], 'a withdrawal somebody waited for is not handed back a second time');
});

test('a steer leaves the list before its line is drawn, and a withdrawal after that says it was delivered', async (t) => {
  const h = await claudeTurn(t);
  const a = await steer(h, 'now this');
  say(h, { type: 'deliver' });
  await until(() => said(h).length === 2);
  const all = ops(h);
  const drawn = all.findIndex((o) => o.op === 'append' && o.key === a.steer);
  const gone = all.findIndex((o, i) => o.op === 'held' && !o.steers.length && all.slice(0, i).some((p) => p.op === 'held' && p.steers.length));
  assert.ok(gone >= 0 && gone < drawn);
  assert.deepEqual(await withdraw(h, a.steer), LATE);
});

test('a delivery that crosses the withdrawal is told as delivered', async (t) => {
  const h = await claudeTurn(t);
  const a = await steer(h, 'too late');
  say(h, { type: 'deliver' });
  assert.deepEqual(await withdraw(h, a.steer), LATE);
  assert.deepEqual(waiting(h), []);
});

test('no answer claims nothing and leaves the steer; a confirmation that comes later hands it back', async (t) => {
  const h = await claudeTurn(t, { timeouts: { responseMs: 150 } });
  const a = await steer(h, 'maybe');
  say(h, { type: 'mute' });
  const res = await withdraw(h, a.steer);
  assert.equal(res.ok, false);
  assert.match(res.error, /did not confirm/);
  assert.deepEqual(waiting(h), ['maybe']);
  say(h, { type: 'unmute' });
  await until(() => givenBack(h).length === 1);
  assert.deepEqual(givenBack(h)[0].items, [{ text: 'maybe', images: [] }]);
  assert.equal(givenBack(h)[0].reason, 'withdrawn');
  assert.deepEqual(waiting(h), []);
});

test('a Stop leaves the steer listed until it starts a turn of its own', async (t) => {
  const h = await claudeTurn(t);
  await steer(h, 'after the stop');
  assert.deepEqual(await agentRpc.abortTurn(sid(h)), { ok: true });
  await until(() => said(h).length === 2);
  assert.deepEqual(said(h), ['work', 'after the stop']);
  assert.deepEqual(waiting(h), []);
  assert.equal(h.signals.filter((s) => s.kind === 'busy').length, 2, 'the turn it starts has its own busy edge');
  const idleAt = ops(h).findIndex((o) => o.op === 'busy' && !o.busy);
  const emptied = ops(h).findIndex((o, i) => i > idleAt && o.op === 'held' && !o.steers.length);
  assert.ok(ops(h).slice(0, idleAt).some((o) => o.op === 'held' && o.steers.length) && emptied > idleAt, 'it waited past the end of the turn');
});

test('the end of the process gives waiting steers back in front of the held prompts', async (t) => {
  const h = await claudeTurn(t);
  await agentRpc.sendTurn(sid(h), { text: 'a held one', mode: 'prompt' });
  await steer(h, 'a steer', { images: [img('QQ==')] });
  await stopped(h);
  await until(() => givenBack(h).length === 1);
  assert.deepEqual(givenBack(h)[0].items, [{ text: 'a steer', images: [img('QQ==')] }, { text: 'a held one', images: [] }]);
  assert.deepEqual(ops(h).filter((o) => o.op === 'held').pop().steers, []);
});

test('only a steer carries an id on its line, and only its end settles it', () => {
  const p = native.rpc;
  assert.equal(p.sendCommand({ id: 'x', text: 'a', mode: 'steer' }).uuid, 'x');
  assert.equal('uuid' in p.sendCommand({ id: 'x', text: 'a', mode: 'prompt' }), false);
  const d = p.createDecoder();
  const life = (state) => d.decode({ type: 'command_lifecycle', command_uuid: 'x', state });
  assert.deepEqual(life('queued'), []);
  assert.deepEqual(life('started'), [{ op: 'steer-settled', id: 'x' }]);
  assert.deepEqual(life('cancelled'), [{ op: 'steer-settled', id: 'x', withdrawn: true }]);
  assert.equal(p.steerWithdrawn({ success: true, data: { cancelled: false } }), false);
  assert.equal(p.steerWithdrawn({ success: true, data: {} }), null);
});

// --- by clearing ---

test('Pi: the queue is cleared and the others go back with their images, in order, a steer sent meanwhile behind them', async (t) => {
  const h = await piTurn(t);
  await steer(h, 'same');
  const b = await steer(h, 'take me', { images: [img('Qg==')] });
  await steer(h, '/skill:x go', { images: [img('Qw==')] });
  await steer(h, 'same');
  assert.deepEqual(waiting(h), ['same', 'take me', '/skill:x go', 'same'], 'the text the user typed, not the expanded one');
  h.written.length = 0;
  const [res, late] = await Promise.all([withdraw(h, b.steer), steer(h, 'meanwhile')]);
  assert.deepEqual(res, { ok: true, text: 'take me', images: [img('Qg==')] });
  assert.equal(typeof late.steer, 'string');
  assert.deepEqual(waiting(h), ['same', '/skill:x go', 'same', 'meanwhile']);
  assert.deepEqual(h.written.map((m) => m.message || m.type), ['clear_queue', 'same', '/skill:x go', 'same', 'meanwhile']);
  assert.deepEqual(h.written[2].images, [{ type: 'image', data: 'Qw==', mimeType: 'image/png' }]);
  for (let left = 3; left >= 0; left--) {
    say(h, { type: 'deliver' });
    await until(() => waiting(h).length === left);
  }
  await until(() => said(h).length === 5);   // the line comes behind the queue change that empties the list
  assert.deepEqual(said(h), ['hold on', 'same', '<skill name="x"> go', 'same', 'meanwhile']);
});

test('Pi: a delivery that crosses the clear is told as delivered, and leaves the others alone', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'gone');
  await steer(h, 'stays');
  say(h, { type: 'deliver' });
  assert.deepEqual(await withdraw(h, a.steer), LATE);
  await until(() => !h.proc._agent.steersMoving);
  assert.deepEqual(waiting(h), ['stays']);
  assert.deepEqual(await withdraw(h, a.steer), LATE, 'and again once it is off the list');
});

test('Pi: a message that is not ours is not cleared', async (t) => {
  for (const followUp of [false, true]) {
    const h = await piTurn(t);
    const a = await steer(h, 'mine');
    say(h, { type: 'extension_queue', text: 'an extension says', followUp });
    await until(() => h.proc._agent.queue.steering.length + h.proc._agent.queue.followUp.length === 2);
    h.written.length = 0;
    const res = await withdraw(h, a.steer);
    assert.equal(res.ok, false);
    assert.match(res.error, /not sent as a steer from here/);
    assert.deepEqual(h.written, []);
    assert.deepEqual(waiting(h), ['mine']);
    await stopped(h);
  }
});

test('Pi: a run that ended meanwhile turns the others into held prompts, in front', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'one', { images: [img('MQ==')] });
  await steer(h, 'two');
  await agentRpc.sendTurn(sid(h), { text: 'held before', mode: 'prompt' });
  say(h, { type: 'clear_mode', hold: true });
  const pending = withdraw(h, a.steer);
  // A Stop, so what is held stays held and can be read.
  await agentRpc.abortTurn(sid(h));
  await until(() => !h.proc._agent.busy);
  h.written.length = 0;
  say(h, { type: 'clear_now' });
  assert.equal((await pending).ok, true);
  await until(() => held(h).length === 3);
  assert.deepEqual(held(h), ['one', 'two', 'held before']);
  assert.equal(h.proc._agent.heldView().items[0].images, 1);
  assert.deepEqual(waiting(h), []);
  assert.ok(!h.written.some((m) => m.type === 'steer' || m.type === 'prompt'), 'nothing goes to the idle session');
});

test('Pi: with nothing held before, the Stop still holds what comes back', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'keep');
  say(h, { type: 'clear_mode', hold: true });
  const pending = withdraw(h, a.steer);
  await agentRpc.abortTurn(sid(h));
  await until(() => !h.proc._agent.busy);
  say(h, { type: 'clear_now' });
  await pending;
  await until(() => held(h).length === 1);
  assert.equal(h.proc._agent.heldView().paused, true);
  assert.deepEqual(held(h), ['keep']);
});

test('Pi: a run that ends by itself sends them on as prompts', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'keep');
  say(h, { type: 'clear_mode', hold: true });
  const pending = withdraw(h, a.steer);
  finishTurn(h);
  await until(() => !h.proc._agent.busy);
  say(h, { type: 'clear_now' });
  assert.equal((await pending).ok, true);
  await until(() => said(h).includes('keep'));
  assert.ok(h.written.some((m) => m.type === 'prompt' && m.message === 'keep'));
});

test('Pi: a steer refused on its way back becomes a held prompt', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'keep', { images: [img('MQ==')] });
  say(h, { type: 'steer_mode', refuse: true });
  assert.equal((await withdraw(h, a.steer)).ok, true);
  await until(() => held(h).length === 1);
  assert.deepEqual(h.proc._agent.heldView().items.map((i) => [i.text, i.images]), [['keep', 1]]);
  assert.deepEqual(waiting(h), []);
  assert.deepEqual(await steer(h, 'refused at once'), { ok: false, error: 'not now' });
});

test('Pi: a clear answered too late still puts the others back and hands the withdrawn one over', async (t) => {
  const h = await piTurn(t, { timeouts: { responseMs: 300 } });
  const a = await steer(h, 'drop');
  await steer(h, 'keep');
  say(h, { type: 'clear_mode', hold: true });
  const res = await withdraw(h, a.steer);
  assert.match(res.error, /did not confirm/);
  assert.deepEqual(waiting(h), ['drop', 'keep']);
  // Nothing goes out now, and the user is told so once, with the way out; "send now" does not pretend.
  const notices = () => ops(h).filter((o) => o.op === 'notice' && /End it and resume it/.test(o.text)).length;
  assert.equal(notices(), 1);
  const prompt = await agentRpc.sendTurn(sid(h), { text: 'a held one', mode: 'prompt' });
  const now = agentRpc.heldAction(sid(h), 'send', prompt.held);
  assert.equal(now.ok, false);
  assert.match(now.error, /does not answer/);
  // Not sent behind a withdrawal nobody has answered, and not sent later either.
  assert.deepEqual(await steer(h, 'no turn for it'), { ok: false, error: 'no answer' });
  say(h, { type: 'clear_now' });
  await until(() => givenBack(h).length === 1 && !h.proc._agent.steersMoving);
  assert.deepEqual(givenBack(h)[0].items, [{ text: 'drop', images: [] }]);
  assert.deepEqual(waiting(h), ['keep']);
  assert.ok(!h.written.some((m) => m.message === 'no turn for it'));
  assert.equal(notices(), 1);
  assert.deepEqual(agentRpc.heldAction(sid(h), 'send', prompt.held), { ok: true });
});

test('Pi: the process ending in the middle of a withdrawal gives every steer back once', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'keep');
  say(h, { type: 'clear_mode', hold: true });
  const pending = withdraw(h, a.steer);
  await stopped(h);
  assert.equal((await pending).ok, false);
  await until(() => givenBack(h).length === 1);
  assert.deepEqual(givenBack(h)[0].items.map((i) => i.text), ['drop', 'keep']);
});

test('Pi: after a Stop the steer still waits, keeps the session from idle maintenance, and can be withdrawn', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'left over');
  await agentRpc.abortTurn(sid(h));
  await until(() => !h.proc._agent.busy);
  assert.deepEqual(waiting(h), ['left over']);
  assert.equal(agentRpc.maintenanceOpen(sid(h)), false);
  assert.equal((await withdraw(h, a.steer)).ok, true);
  await until(() => agentRpc.maintenanceOpen(sid(h)));
});

test('Pi: a move to another conversation leaves its queue behind, so the steers come back to the input', async (t) => {
  const h = await piTurn(t);
  await steer(h, 'left there');
  say(h, { type: 'move_to', sessionId: 'another-session' });
  finishTurn(h);
  await until(() => givenBack(h).length === 1);
  assert.equal(givenBack(h)[0].reason, 'replaced');
  assert.deepEqual(givenBack(h)[0].items, [{ text: 'left there', images: [] }]);
  assert.deepEqual(waiting(h), []);
});

test('Pi: two steers after a Stop: what is left is held paused, and nothing starts until the user sends it', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'keep');
  await agentRpc.abortTurn(sid(h));
  await until(() => !h.proc._agent.busy);
  h.written.length = 0;
  assert.equal((await withdraw(h, a.steer)).ok, true);
  await until(() => held(h).length === 1);
  const view = h.proc._agent.heldView();
  assert.deepEqual([view.items.map((i) => i.text), view.paused], [['keep'], true]);
  assert.equal((await agentRpc.attach(sid(h))).held.paused, true);
  assert.ok(!h.written.some((m) => m.type === 'prompt' || m.type === 'steer'));
  assert.deepEqual(agentRpc.heldAction(sid(h), 'send', view.items[0].id), { ok: true });
  await until(() => said(h).includes('keep'));
});

test('Pi: two steers after a normal end: what is left is sent on', async (t) => {
  const h = await piTurn(t);
  const a = await steer(h, 'drop');
  await steer(h, 'keep');
  finishTurn(h);
  await until(() => !h.proc._agent.busy);
  assert.equal((await withdraw(h, a.steer)).ok, true);
  await until(() => said(h).includes('keep'));
  assert.equal(h.proc._agent.heldView().paused, false);
});

test('Pi: a clear answered by another conversation reports nothing as delivered', async (t) => {
  const h = await piTurn(t);
  await steer(h, 'delivered just before');
  const a = await steer(h, 'drop', { images: [img('MQ==')] });
  await steer(h, 'one');
  await steer(h, 'two');
  say(h, { type: 'deliver' });
  say(h, { type: 'move_to', sessionId: 'another-session' });
  assert.deepEqual(await withdraw(h, a.steer), { ok: true, text: 'drop', images: [img('MQ==')] });
  assert.deepEqual(givenBack(h).map((o) => [o.reason, o.items.map((i) => i.text)]), [['replaced', ['one', 'two']]]);
  await until(() => !h.proc._agent.steersMoving);
  assert.deepEqual([waiting(h), held(h)], [[], []]);
});

test('Pi: a steer that finds the turn just ended is a prompt, one in the gap before a turn is tracked', async (t) => {
  const h = await piTurn(t);
  finishTurn(h);
  await until(() => !h.proc._agent.busy);
  assert.deepEqual(await steer(h, 'just too late'), { ok: true });
  await until(() => said(h).includes('just too late'));
  assert.ok(h.written.some((m) => m.type === 'prompt' && m.message === 'just too late'));
  await until(() => !h.proc._agent.busy);
  await agentRpc.sendTurn(sid(h), { text: 'hold the start', mode: 'prompt' });
  assert.equal(h.proc._agent.busy, false);
  const early = await steer(h, 'early');
  assert.equal(typeof early.steer, 'string');
  assert.equal((await withdraw(h, early.steer)).ok, true);
});
