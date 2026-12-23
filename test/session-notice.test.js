'use strict';
// #912: the app's own word to a running session (src/app/session-notice.js) and Codex' way in (codex/queue-message.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { createSessionNotice } = require('../src/app/session-notice');
const { queueMessage } = require('../src/backends/codex/queue-message');
const codex = require('../src/backends/codex');
const codexNative = require('../src/backends/codex-native');

const ID = '01a2a193-01d6-7bf0-a6a7-f9e13939e74f';
const tick = () => new Promise((r) => setTimeout(r, 5));
const quiet = () => { const lines = []; const w = (l) => (m) => lines.push(`${l} ${m}`); return { lines, info: w('info'), warn: w('warn') }; };

test('a session on a pipe gets the message through the app\'s queue, under the id it has now', () => {
  const calls = [];
  let id = 'launch';
  const n = createSessionNotice({
    backend: { transport: 'x', messageRunningSession: () => assert.fail('not the terminal way') }, getSessionId: () => id, log: quiet(),
    agentRpc: { queueAppTurn: (...a) => { calls.push(a); return { ok: true }; }, recheckAppTurns: (sid) => calls.push(['recheck', sid]) },
  });
  id = 'runtime';
  const wanted = () => true;
  n.send('hello', wanted);
  n.recheck();
  assert.deepEqual(calls, [['runtime', { text: 'hello', wanted }], ['recheck', 'runtime']]);
});

test('a terminal session gets it through its descriptor\'s hook; no hook, no notice', async () => {
  const seen = [];
  const n = createSessionNotice({
    backend: { messageRunningSession: async (m) => { seen.push(m); return { ok: true }; } }, getSessionId: () => ID, getEnv: () => ({ A: '1' }), log: quiet(),
  });
  n.send('hello');
  await tick();
  assert.deepEqual([seen[0].sessionId, seen[0].text, seen[0].env], [ID, 'hello', { A: '1' }]);
  assert.equal(createSessionNotice({ backend: {}, getSessionId: () => ID }), null);
  assert.equal(createSessionNotice({ backend: { transport: 'x' }, getSessionId: () => ID }), null);
});

test('nothing goes out unwanted or into a quit, and a failure is one log line, never a throw', async () => {
  const seen = [];
  let quitting = false;
  const log = quiet();
  const make = (hook) => createSessionNotice({ backend: { messageRunningSession: hook }, getSessionId: () => ID, getEnv: () => ({}), quitting: () => quitting, log });
  const n = make(async (m) => { seen.push(m); return { ok: true }; });
  n.send('a', () => false);
  n.send('a', () => { throw new Error('x'); });
  quitting = true;
  n.send('a');
  quitting = false;
  await tick();
  assert.equal(seen.length, 0);
  make(() => { throw new Error('C:/secret'); }).send('a');
  make(async () => ({ ok: false, reason: 'too old' })).send('a');
  await tick();
  assert.equal(log.lines.length, 2);
  assert.ok(log.lines.some((l) => /too old/.test(l)));
  assert.ok(!log.lines.join().includes('secret'));
});

function fakeExec(outcomes) {
  const calls = [];
  const exec = (command, args, opts, cb) => { calls.push({ command, args, opts }); const o = outcomes[calls.length - 1]; setImmediate(() => cb(o, '', o ? o.stderr || '' : '')); return { stdin: { end() {} } }; };
  return { calls, deps: { exec, resolveCommand: () => ({ command: 'node', args: ['codex.js'] }), retryMs: 1 } };
}

test('codex: the command, away from any project, with the session\'s environment', async () => {
  const { calls, deps } = fakeExec([null]);
  assert.deepEqual(await queueMessage({ sessionId: ID, text: 'Switchboard: x', env: { CODEX_HOME: '/h' } }, deps), { ok: true });
  assert.deepEqual(calls[0].args, ['codex.js', 'queue', '--thread', ID, '--message', 'Switchboard: x']);
  assert.equal(calls[0].opts.cwd, os.tmpdir());
  assert.deepEqual(calls[0].opts.env, { CODEX_HOME: '/h' });
});

test('codex: a refusal is tried once more, a timeout is not, and one no longer wanted is dropped', async () => {
  const refused = Object.assign(new Error('x'), { code: 1, stderr: 'Error: cannot queue' });
  const again = fakeExec([refused, null]);
  assert.deepEqual(await queueMessage({ sessionId: ID, text: 'x' }, again.deps), { ok: true });
  assert.equal(again.calls.length, 2);
  const twice = fakeExec([refused, refused]);
  assert.equal((await queueMessage({ sessionId: ID, text: 'x' }, twice.deps)).ok, false);
  assert.equal(twice.calls.length, 2);
  const slow = fakeExec([Object.assign(new Error('x'), { killed: true })]);
  assert.equal((await queueMessage({ sessionId: ID, text: 'x' }, slow.deps)).ok, false);
  assert.equal(slow.calls.length, 1, 'it may be queued already');
  const moot = fakeExec([refused]);
  await queueMessage({ sessionId: ID, text: 'x', wanted: () => false }, moot.deps);
  assert.equal(moot.calls.length, 1);
});

test('codex: an id that is not a thread\'s, an empty text or no Codex starts nothing', async () => {
  const { calls, deps } = fakeExec([]);
  for (const m of [{ sessionId: 'launch-id', text: 'x' }, { sessionId: '--remote', text: 'x' }, { sessionId: ID, text: ' ' }, {}]) assert.equal((await queueMessage(m, deps)).ok, false);
  assert.equal((await queueMessage({ sessionId: ID, text: 'x' }, { ...deps, resolveCommand: () => null })).ok, false);
  assert.equal(calls.length, 0);
});

test('the terminal Codex declares the hook, and Codex (GUI) offers the diff tool again', () => {
  assert.equal(typeof codex.messageRunningSession, 'function');
  assert.equal(codexNative.messageRunningSession, undefined, 'its session has the app\'s own queue');
  const field = codexNative.configFields.find((f) => f.id === 'diffTool');
  assert.equal(field, codex.configFields.find((f) => f.id === 'diffTool'), 'one field, stored once for both modes');
  assert.equal(field.default, false);
  assert.match(field.more, /starts a turn and costs tokens/);
  assert.match(require('../src/backends/agy').configFields.find((f) => f.id === 'diffTool').more, /cannot reach a running session/);
});
