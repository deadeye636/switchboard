'use strict';
// A message from the app to a running session (#941, `agentRpc.queueAppTurn`): sent as a turn of its own once the session
// is free, after a turn that runs; its prompt line marked as the app's live and on read-back, its reply left the session's
// own; dropped when its sender no longer wants it. The child is the Pi stand-in of the other agent-rpc tests.
const test = require('node:test');
const assert = require('node:assert/strict');

const { harness, stopped, until, finishTurn, agentRpc, piNative } = require('./helpers/agent-rpc-harness');

const sid = (h) => [...h.activeSessions.keys()][0];
const idleCount = (h) => h.signals.filter((s) => s.kind === 'idle').length;
const appends = (h) => h.sent.filter((m) => m.ch === 'agent-event' && m.op.op === 'append' && m.op.entry).map((m) => m.op.entry);
const prompts = (h) => appends(h).filter((e) => e.prompt === true);

async function started(t, opts) {
  const h = harness(opts);
  t.after(() => stopped(h));
  await until(() => h.rekeys.length > 0);
  return h;
}

test('an idle session takes the message as a turn; its prompt is the app\'s, its reply the session\'s, and it is recorded', async (t) => {
  const records = [];
  const h = await started(t, { recordAppTurn: (r) => records.push(r) });
  const res = agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r1 you started has ended (done).' });
  assert.deepEqual(res, { ok: true });
  await until(() => idleCount(h) === 1);
  const [prompt] = prompts(h);
  assert.equal(prompt.appTurn, true);
  const replies = appends(h).filter((e) => e.prompt !== true);
  assert.ok(replies.length > 0 && replies.every((e) => e.appTurn !== true), 'the reply is drawn as the session\'s own');
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'app');
  assert.equal(records[0].text, 'Switchboard: the review r1 you started has ended (done).');
  assert.equal(records[0].sessionId, sid(h));
});

test('a busy session gets the message after its running turn, which is not interrupted', async (t) => {
  const h = await started(t);
  await agentRpc.sendTurn(sid(h), { text: 'hold the user\'s turn' });
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the task t1 you started has ended (failed).' });
  finishTurn(h);
  await until(() => idleCount(h) === 2);
  const lines = prompts(h);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].appTurn, undefined, 'the user\'s turn ran first and is the user\'s');
  assert.equal(lines[1].appTurn, true);
  assert.equal(h.signals.filter((s) => s.kind === 'busy').length, 2, 'two turns, one after the other');
});

test('a message its sender no longer wants is dropped unsent; an empty one or a gone session is refused', async (t) => {
  const h = await started(t);
  await agentRpc.sendTurn(sid(h), { text: 'hold it for a moment' });
  let wanted = true;
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r2 you started has ended (done).', wanted: () => wanted });
  wanted = false;
  finishTurn(h);
  await until(() => idleCount(h) === 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(prompts(h).length, 1, 'only the user\'s turn ran');
  assert.equal(idleCount(h), 1);
  assert.equal(agentRpc.queueAppTurn(sid(h), { text: '  ' }).ok, false);
  assert.equal(agentRpc.queueAppTurn('no-such-session', { text: 'x' }).ok, false);
});

test('read back, a recorded message marks its prompt only, and leaves a maintenance turn as it was', () => {
  const rpc = piNative.rpc;
  const user = (text) => ({ prompt: true, role: 'user', content: text });
  const reply = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] });
  const promptTextOf = (e) => (e && e.prompt === true ? e.content : null);
  const fake = { ...rpc, promptTextOf, entryKey: () => null, assistantTextOf: (e) => (e && e.role === 'assistant' ? e.content[0].text : null) };
  const entries = [user('mine'), reply('ok'), user('Switchboard: done'), reply('I will fetch it'), user('keep-alive'), reply('warm')];
  const out = agentRpc.stampWithRecords(fake, entries, [{ kind: 'app', key: null, text: 'Switchboard: done' }, { kind: 'warm', key: null, text: 'keep-alive' }]);
  assert.equal(out[0].appTurn, undefined);
  assert.equal(out[2].appTurn, true);
  assert.equal(out[2].maintenance, undefined);
  assert.equal(out[3].appTurn, undefined, 'the reply to the message is the session\'s own');
  assert.equal(out[3].maintenance, undefined);
  assert.equal(out[4].maintenance, true);
  assert.equal(out[5].maintenance, true);
});

test('a Stop holds the message, even with no prompt of the user\'s held, until the user sends again (#941 E1)', async (t) => {
  const h = await started(t);
  await agentRpc.sendTurn(sid(h), { text: 'hold a turn the user stops' });
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r3 you started has ended (done).' });
  await agentRpc.abortTurn(sid(h));
  await until(() => idleCount(h) === 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(prompts(h).length, 1, 'nothing started after the Stop');
  await agentRpc.sendTurn(sid(h), { text: 'the user goes on' });
  await until(() => idleCount(h) === 3);
  const lines = prompts(h);
  assert.equal(lines.length, 3);
  assert.equal(lines[1].appTurn, undefined, 'the user\'s turn first');
  assert.equal(lines[2].appTurn, true, 'then the message');
});

test('a draft in the composer holds the message until it is gone (#941)', async (t) => {
  const h = await started(t);
  agentRpc.noteDraft(sid(h), true);
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the task t2 you started has ended (done).' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(prompts(h).length, 0);
  agentRpc.noteDraft(sid(h), false);
  await until(() => idleCount(h) === 1);
  assert.equal(prompts(h)[0].appTurn, true);
});

// #944: the view is told that a message waits, and why, in the held queue's op and in the attach answer.
const heldOps = (h) => h.sent.filter((m) => m.ch === 'agent-event' && m.op.op === 'held').map((m) => m.op);
const lastApp = (h) => { const last = heldOps(h).pop(); return last ? last.app : null; };

test('a message a Stop holds back is told to the view as stopped, and the hint ends when it goes out (#944)', async (t) => {
  const h = await started(t);
  await agentRpc.sendTurn(sid(h), { text: 'hold a turn the user stops' });
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r4 you started has ended (done).' });
  assert.deepEqual(lastApp(h), { count: 1, reason: 'free' }, 'behind the running turn');
  await agentRpc.abortTurn(sid(h));
  await until(() => idleCount(h) === 1);
  assert.deepEqual(lastApp(h), { count: 1, reason: 'stopped' });
  const res = await agentRpc.attach(sid(h));
  assert.deepEqual(res.held.app, { count: 1, reason: 'stopped' }, 'a view that mounts later shows the same');
  await agentRpc.sendTurn(sid(h), { text: 'the user goes on' });
  assert.notEqual((lastApp(h) || {}).reason, 'stopped');
  await until(() => idleCount(h) === 3);
  assert.equal(lastApp(h), null);
});

test('a message a draft holds back is told as draft, and the hint ends when the input is empty (#944)', async (t) => {
  const h = await started(t);
  agentRpc.noteDraft(sid(h), true);
  assert.equal(heldOps(h).length, 0, 'a draft alone is nothing to tell');
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the task t3 you started has ended (done).' });
  assert.deepEqual(lastApp(h), { count: 1, reason: 'draft' });
  agentRpc.noteDraft(sid(h), false);
  assert.equal(lastApp(h), null);
  await until(() => idleCount(h) === 1);
  assert.equal(prompts(h)[0].appTurn, true);
});

test('a message sent at once is never announced; one no longer wanted takes its hint with it on a recheck (#944)', async (t) => {
  const h = await started(t);
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r5 you started has ended (done).' });
  await until(() => idleCount(h) === 1);
  assert.ok(heldOps(h).every((op) => !op.app));

  let wanted = true;
  agentRpc.noteDraft(sid(h), true);
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r6 you started has ended (done).', wanted: () => wanted });
  assert.deepEqual(lastApp(h), { count: 1, reason: 'draft' });
  wanted = false;
  agentRpc.recheckAppTurns(sid(h));
  assert.equal(lastApp(h), null);
  const told = heldOps(h).length;
  agentRpc.recheckAppTurns(sid(h));
  assert.equal(heldOps(h).length, told, 'nothing moved, nothing told');
  agentRpc.recheckAppTurns('no-such-session');
});

test('behind the user\'s own queued prompts the hint says so, through send now and withdraw (#944)', async (t) => {
  const h = await started(t);
  await agentRpc.sendTurn(sid(h), { text: 'hold a turn the user stops' });
  const first = await agentRpc.sendTurn(sid(h), { text: 'queued one' });
  const second = await agentRpc.sendTurn(sid(h), { text: 'queued two' });
  agentRpc.queueAppTurn(sid(h), { text: 'Switchboard: the review r7 you started has ended (done).' });
  assert.deepEqual(lastApp(h), { count: 1, reason: 'held' });
  await agentRpc.abortTurn(sid(h));
  await until(() => idleCount(h) === 1);
  assert.equal(lastApp(h).reason, 'stopped');
  assert.equal(agentRpc.heldAction(sid(h), 'withdraw', second.held).ok, true);
  assert.deepEqual(lastApp(h), { count: 1, reason: 'stopped' }, 'withdrawing a prompt keeps the hint');
  assert.equal(agentRpc.heldAction(sid(h), 'send', first.held).ok, true);
  assert.notEqual((lastApp(h) || {}).reason, 'stopped', 'send now ends the Stop\'s hold');
  await until(() => idleCount(h) === 3);
  assert.equal(lastApp(h), null);
});
