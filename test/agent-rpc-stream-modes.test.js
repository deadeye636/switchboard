'use strict';
// src/app/agent-rpc.js (#657) with a stream-shaped runtime: permission modes, start mode and approvals.
// Split from agent-rpc-stream.test.js (one file ran past the suite's per-file cap under concurrency); the
// shared stream-runtime setup below is repeated in each part.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { harness, stopped, until, agentRpc, tempDataDir } = require('./helpers/agent-rpc-harness');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-stream-agent.js');

function streamRpc(transcript, extra) {
  return {
    createDecoder: () => ({
      decode(msg) {
        switch (msg.ev) {
          case 'append': return [{ op: 'append', entry: msg.entry }];
          case 'result': return [{ op: 'busy', busy: false }];
          case 'identity': return [{ op: 'identity', sessionId: msg.id }];
          case 'reset': return [{ op: 'reset', entries: [] }];
          case 'ask': return [{ op: 'ask', request: { id: msg.id, method: 'confirm', title: 'May I?', input: msg.input } }];
          default: return [];
        }
      },
      currentPartial: () => null,
    }),
    responseOf: (m) => (m && m.type === 'ctl_response'
      ? { id: m.request_id, payload: m.ok ? { success: true, data: m.data } : { success: false, error: m.error } }
      : null),
    sendAcknowledged: false,
    sendCommand: ({ text }) => ({ type: 'user', text }),
    abortCommand: (id) => ({ type: 'ctl', request_id: id, what: 'interrupt' }),
    commandsCommand: (id) => ({ type: 'ctl', request_id: id, what: 'commands' }),
    commandsFromResponse: (res) => [{ name: String(res.data.what) }],
    answerCommand: (id, _answer, asked) => ({ type: 'answer', id, echoed: asked ? asked.input : null }),
    entriesFromTranscript: async () => {
      let text = '';
      try { text = await fs.promises.readFile(transcript, 'utf8'); } catch { return []; }
      return text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type !== 'marker');
    },
    entryKey: (e) => (e && e.uuid) || null,
    gracefulStopMs: 1500,
    ...(extra || {}),
  };
}

function streamHarness(t, { lag = false, ignoreEof = false, rpc: extra, timeouts, options, appliedOptions, approvalMemory, backendId, notifyProjectsChanged } = {}) {
  const dir = tempDataDir(t);
  const transcript = path.join(dir, 'transcript.jsonl');
  const env = { FAKE_TRANSCRIPT: transcript, FAKE_LAG: lag ? '1' : '', FAKE_IGNORE_EOF: ignoreEof ? '1' : '' };
  const h = harness({ rpc: streamRpc(transcript, extra), fixture: FIXTURE, env, timeouts, options, appliedOptions, approvalMemory, backendId, notifyProjectsChanged });
  return { ...h, transcript };
}

const ops = (h) => h.sent.filter((m) => m.ch === 'agent-event').map((m) => m.op);

// #696: the permission mode is the session's, switched in the backend's order; a mode the runtime refuses is
// skipped, and a backend without modes switches nothing.
test('the permission mode cycles in the declared order, skips a refused mode, and reaches a later view', async (t) => {
  const asked = [];
  const info = (id) => ({ id, label: `${id} words`, symbol: '', tone: '' });
  const h = streamHarness(t, { rpc: {
    modeCycle: ['one', 'two', 'three'],
    modeInfo: info,
    setModeCommand: (id, mode) => { asked.push(mode); return { type: 'ctl', request_id: id, what: mode === 'two' ? 'fail' : `mode ${mode}` }; },
  } });
  t.after(() => stopped(h));
  const first = await agentRpc.cycleMode('launch-id');
  assert.deepEqual(asked, ['two', 'three'], 'no mode heard yet counts as the first; the refused one is skipped');
  assert.deepEqual(first, { ok: true, mode: info('three') });
  assert.deepEqual(ops(h).filter((o) => o.op === 'mode').pop().mode, info('three'));
  assert.deepEqual((await agentRpc.cycleMode('launch-id')).mode, info('one'), 'past the end it starts over');
  const attached = await agentRpc.attach('launch-id');
  assert.deepEqual(attached.mode, info('one'));
  assert.equal(attached.canSwitchMode, true);
});

test('a backend without permission modes switches nothing and says so', async (t) => {
  const h = streamHarness(t);
  t.after(() => stopped(h));
  const res = await agentRpc.cycleMode('launch-id');
  assert.equal(res.ok, false);
  assert.equal((await agentRpc.attach('launch-id')).canSwitchMode, false);
});

test('a mode outside the declared order goes to the first mode on the next switch', async (t) => {
  const asked = [];
  const info = (id) => ({ id, label: id, symbol: '', tone: '' });
  const h = streamHarness(t, { rpc: {
    createDecoder: () => ({
      decode: (msg) => (msg.ev === 'result' ? [{ op: 'mode', mode: info('outside') }, { op: 'busy', busy: false }] : []),
      currentPartial: () => null,
    }),
    modeCycle: ['one', 'two', 'three'],
    modeInfo: info,
    setModeCommand: (id, mode) => { asked.push(mode); return { type: 'ctl', request_id: id, what: `mode ${mode}` }; },
  } });
  t.after(() => stopped(h));
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => ops(h).some((o) => o.op === 'mode'));
  assert.deepEqual((await agentRpc.cycleMode('launch-id')).mode, info('one'));
  assert.deepEqual(asked, ['one']);
});

// #730: the mode a session starts in is drawn before the runtime names it — the launch's first, else one the
// backend can ask for — and never over a mode the runtime has named itself.
test('the mode at the start comes from the launch, else from the backend\'s ask, and the runtime\'s own wins', async (t) => {
  const info = (id) => ({ id, label: id, symbol: '', tone: '' });
  const asked = [];
  const base = {
    modeCycle: ['one', 'two'],
    modeInfo: info,
    setModeCommand: (id, mode) => ({ type: 'ctl', request_id: id, what: mode }),
    launchMode: (opts) => opts.permissionMode || null,
    configuredModeCommand: (id) => { asked.push(id); return { type: 'ctl', request_id: id, what: 'configured' }; },
    configuredModeFromResponse: (res) => res.data.what,
  };

  const launched = streamHarness(t, { rpc: base, options: { permissionMode: 'two' } });
  t.after(() => stopped(launched));
  // Known before the session is even registered, so no view can hear an op for it: the attach carries it.
  assert.deepEqual((await agentRpc.attach('launch-id')).mode, info('two'), 'kept for the view that mounts');
  assert.equal(asked.length, 0, 'a mode the launch set is not asked for');
  assert.deepEqual((await agentRpc.cycleMode('launch-id')).mode, info('one'), 'the switch walks on from the launched mode');
  await stopped(launched);

  const configured = streamHarness(t, { rpc: base });
  t.after(() => stopped(configured));
  await until(() => ops(configured).some((o) => o.op === 'mode'));
  assert.deepEqual(ops(configured).find((o) => o.op === 'mode').mode, info('configured'));
  await stopped(configured);

  let namedRead = false;
  const named = streamHarness(t, { rpc: {
    ...base,
    createDecoder: () => ({ decode: () => [], currentPartial: () => null }),
    configuredModeCommand: (id) => ({ type: 'ctl', request_id: id, what: 'late' }),
    configuredModeFromResponse: () => {
      // The runtime names its mode while the ask is out: the answer arriving after it is dropped.
      named.proc._agent.mode = info('runtime');
      namedRead = true;
      return 'late';
    },
  } });
  t.after(() => stopped(named));
  await until(() => namedRead);
  await new Promise((r) => setImmediate(r));
  assert.ok(!ops(named).some((o) => o.op === 'mode'), 'no mode drawn over the one the runtime named');
  assert.deepEqual(named.proc._agent.mode, info('runtime'));
  await stopped(named);

  // A switch the user made while the ask was out sets the same `state.mode` the runtime's own op does, so the
  // case above covers it. One that arrives after the session ended draws nothing.
  let endedRead = false;
  const ended = streamHarness(t, { rpc: {
    ...base,
    createDecoder: () => ({ decode: () => [], currentPartial: () => null }),
    configuredModeCommand: (id) => ({ type: 'ctl', request_id: id, what: 'late' }),
    configuredModeFromResponse: () => { ended.proc._agent.exited = true; endedRead = true; return 'late'; },
  } });
  t.after(() => stopped(ended));
  await until(() => endedRead);
  await new Promise((r) => setImmediate(r));
  assert.ok(!ops(ended).some((o) => o.op === 'mode'), 'no mode for a session that has exited');
  ended.proc._agent.exited = false;
  await stopped(ended);

  let noneRead = false;
  const none = streamHarness(t, { rpc: { ...base, launchMode: () => null, configuredModeFromResponse: () => { noneRead = true; return null; } } });
  t.after(() => stopped(none));
  await until(() => noneRead);
  await new Promise((r) => setImmediate(r));
  assert.ok(!ops(none).some((o) => o.op === 'mode'), 'nothing known, nothing drawn');
});

// #753: a start mode that depends on the model is decided with the first context answer.
test('the start mode is asked of the backend again with the session\'s context, where it declares that', async (t) => {
  const info = (id) => ({ id, label: id, symbol: '', tone: '' });
  const seen = [];
  const base = {
    modeCycle: ['one', 'two'],
    modeInfo: info,
    setModeCommand: (id, mode) => ({ type: 'ctl', request_id: id, what: mode }),
    configuredModeCommand: (id) => ({ type: 'ctl', request_id: id, what: 'configured' }),
    configuredModeFromResponse: (res) => (res.data.what === 'configured' ? 'maybe' : null),
    contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx' }),
    contextFromResponse: (res) => (res.data.what === 'ctx' ? { percent: 5, model: 'Big 1', modelId: 'big-1' } : null),
    startModeFor: (id, context) => { seen.push([id, context && context.modelId]); return context && context.modelId === 'big-1' ? 'two' : null; },
  };

  const h = streamHarness(t, { rpc: base });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'mode'));
  assert.deepEqual(ops(h).find((o) => o.op === 'mode').mode, info('two'), 'the backend\'s answer for this model');
  assert.deepEqual(seen[seen.length - 1], ['maybe', 'big-1'], 'settled with the model the context named');
  await stopped(h);

  let declined = false;
  const none = streamHarness(t, { rpc: { ...base, startModeFor: () => { declined = true; return null; } } });
  t.after(() => stopped(none));
  await until(() => declined);
  await new Promise((r) => setImmediate(r));
  assert.ok(!ops(none).some((o) => o.op === 'mode'), 'a mode the backend cannot settle for this model is not drawn');
  await stopped(none);

  // A mode that needs no model is drawn without waiting for the context: the context is never answered here.
  const fixed = streamHarness(t, { rpc: {
    ...base,
    launchMode: () => 'one',
    contextCommand: (id) => ({ type: 'never', request_id: id }),
    startModeFor: (id) => (id === 'one' ? 'one' : null),
  }, options: {} });
  t.after(() => stopped(fixed));
  assert.deepEqual((await agentRpc.attach('launch-id')).mode, info('one'), 'drawn at once, not after the context');
  await stopped(fixed);

  // The runtime names its mode while the context is still out: the late answer is dropped.
  let raced = false;
  const race = streamHarness(t, { rpc: {
    ...base,
    contextFromResponse: () => { race.proc._agent.mode = info('runtime'); raced = true; return { percent: 1, modelId: 'big-1' }; },
  } });
  t.after(() => stopped(race));
  await until(() => raced);
  await new Promise((r) => setImmediate(r));
  assert.ok(!ops(race).some((o) => o.op === 'mode'), 'no start mode drawn over the runtime\'s own');
  assert.deepEqual(race.proc._agent.mode, info('runtime'));
});

// #731: an approval the user already gave is answered by the core without a card — from the mode, from what was
// allowed for the session, from the project's rules — and an answer the user gives is kept for the next one.
function approvalRpc(extra) {
  return {
    createDecoder: () => ({
      decode(msg) {
        if (msg.ev === 'ask') {
          return [{ op: 'ask', request: { id: msg.id, kind: 'approval', method: 'select', tool: 'bash', approvalKey: 'bash',
            input: msg.input, answers: { once: 'once', session: 'session', project: 'project', refuse: 'refuse' } } }];
        }
        if (msg.ev === 'result') return [{ op: 'busy', busy: false }];
        if (msg.ev === 'append') return [{ op: 'append', entry: msg.entry }];
        return [];
      },
      currentPartial: () => null,
    }),
    approvalRulesOption: 'rules',
    modeCycle: ['ask', 'all'],
    modeInfo: (id) => ({ id, label: id, symbol: '', tone: '' }),
    modeLocal: true,
    launchMode: () => 'ask',
    approvalAutoAnswer: (ask, memory) => (memory.mode === 'all' || memory.sessionKeys.has(ask.approvalKey)
      || memory.projectRules.includes('bash') ? { value: 'once' } : null),
    approvalRecord: (ask, answer) => (answer.value === 'session' ? { session: ask.approvalKey }
      : answer.value === 'project' ? { project: 'bash' } : null),
    ...(extra || {}),
  };
}

function fakeMemory() {
  const sessions = new Map();
  const rules = [];
  return {
    sessions, rules, carried: [],
    sessionKeys: (b, s) => new Set(sessions.get(`${b}:${s}`) || []),
    rememberSession: (b, s, k) => sessions.set(`${b}:${s}`, [...(sessions.get(`${b}:${s}`) || []), k]),
    carrySession(b, from, to) { this.carried.push([b, from, to]); },
    projectRules: () => rules.slice(),
    rememberProjectRule: (b, p, opt, rule) => { rules.push(rule); return true; },
  };
}

test('an approval already given is answered by the core, and the user\'s answer is kept for the next one', async (t) => {
  const memory = fakeMemory();
  const h = streamHarness(t, { rpc: approvalRpc(), approvalMemory: memory, backendId: 'b' });
  t.after(() => stopped(h));
  const cards = () => ops(h).filter((o) => o.op === 'ask');

  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await until(() => cards().length === 1);
  assert.equal((await agentRpc.answerAsk('launch-id', 'a1', { value: 'session' })).ok, true);
  assert.deepEqual([...memory.sessionKeys('b', 'launch-id')], ['bash'], 'the session allow is kept under the session id');
  await until(() => !h.proc._agent.busy);

  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await until(() => ops(h).filter((o) => o.op === 'append').length >= 4);
  assert.equal(cards().length, 1, 'the second question never reached the view');
  assert.equal(h.proc._agent.asks.size, 0);
});

test('a project answer is written as a rule, and the local mode answers open approvals at once', async (t) => {
  const memory = fakeMemory();
  const h = streamHarness(t, { rpc: approvalRpc(), approvalMemory: memory, backendId: 'b' });
  t.after(() => stopped(h));
  assert.equal((await agentRpc.attach('launch-id')).mode.id, 'ask', 'a session starts in the launch\'s mode');

  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await until(() => ops(h).some((o) => o.op === 'ask'));
  await agentRpc.answerAsk('launch-id', 'a1', { value: 'project' });
  assert.deepEqual(memory.rules, ['bash'], 'the project rule the backend named is written');
  await until(() => !h.proc._agent.busy);

  memory.rules.length = 0;
  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await until(() => ops(h).filter((o) => o.op === 'ask').length === 2);
  const res = await agentRpc.cycleMode('launch-id');
  assert.equal(res.ok, true);
  assert.equal(res.mode.id, 'all', 'switched in the app, with no request');
  await until(() => h.proc._agent.asks.size === 0);
  assert.ok(ops(h).some((o) => o.op === 'answered' && o.id === 'a1'), 'the open question was answered by the new mode');
});

test('modes a launch does not offer cannot be switched', async (t) => {
  const h = streamHarness(t, { rpc: approvalRpc({ modesOffered: (opts) => opts.gate !== false }), options: {}, appliedOptions: { gate: false } });
  t.after(() => stopped(h));
  assert.equal((await agentRpc.attach('launch-id')).canSwitchMode, false);
  assert.equal((await agentRpc.cycleMode('launch-id')).ok, false);
});

// #725: a task notice names its output file to the CORE. The view gets `hasOutput` and never the path, and the
// output reads by task id — for a notice drawn live and for one an attach read back from the transcript.
test('a task notice\'s output file stays in main: the view gets hasOutput, the output reads by task id', async (t) => {
  const dir = tempDataDir(t);
  const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const full = file('full.output', 'built\n');
  const empty = file('empty.output', '');
  const odd = file('not-an-output.txt', 'secret\n');
  const back = file('back.output', 'from the transcript\n');
  const notice = (id, outputFile) => ({ type: 'task-notice', uuid: `n-${id}`, _task: { id, kind: 'shell', outputFile } });
  const h = streamHarness(t, { rpc: {
    createDecoder: () => ({
      decode(msg) {
        if (msg.ev !== 'result') return [];
        return [
          { op: 'append', entry: notice('live', full) },
          { op: 'append', entry: notice('quiet', empty) },
          { op: 'append', entry: notice('odd', odd) },
          { op: 'append', entry: notice('unc', '\\\\host\\share\\x.output') },
          { op: 'busy', busy: false },
        ];
      },
      currentPartial: () => null,
    }),
  } });
  t.after(() => stopped(h));
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => ops(h).filter((o) => o.op === 'append').length >= 4);
  const drawn = Object.fromEntries(ops(h).filter((o) => o.op === 'append').map((o) => [o.entry._task.id, o.entry._task]));
  for (const task of Object.values(drawn)) assert.ok(!('outputFile' in task), 'no path reaches the view');
  assert.equal(drawn.live.hasOutput, true);
  assert.equal(drawn.quiet.hasOutput, false, 'an empty file offers nothing');
  assert.equal(drawn.odd.hasOutput, false, 'only a file of the shape a runtime names is read');
  assert.equal(drawn.unc.hasOutput, false, 'a network path is refused before anything asks the host');
  assert.match((await agentRpc.taskOutput('launch-id', 'live')).text, /built/);
  assert.equal((await agentRpc.taskOutput('launch-id', 'odd')).ok, false);

  fs.appendFileSync(h.transcript, JSON.stringify(notice('back', back)) + '\n');
  const attached = await agentRpc.attach('launch-id');
  const read = attached.entries.find((e) => e.type === 'task-notice' && e._task.id === 'back');
  assert.equal(read._task.hasOutput, true, 'a card read back from the transcript still offers its output');
  assert.ok(!('outputFile' in read._task));
  assert.match((await agentRpc.taskOutput('launch-id', 'back')).text, /from the transcript/);
});

// Spec 39 (T2's verifier, carried into T5): a core observer is asked BEFORE the approval memory. A project rule that would
// let the call through is never consulted for a watched session: the observer's refusal is what the runtime gets.
test('a core observer is asked before a remembered approval, and its refusal is what the runtime gets', async (t) => {
  const memory = fakeMemory();
  memory.rules.push('bash');
  const written = [];
  const rpc = approvalRpc({ answerCommand: (id, answer) => { written.push(answer); return { type: 'answer', id }; } });
  const h = streamHarness(t, { rpc, approvalMemory: memory, backendId: 'b' });
  t.after(() => stopped(h));
  const asked = [];
  assert.equal(agentRpc.observe('launch-id', { onAsk: (r) => { asked.push(r.id); return { cancelled: true }; } }), true);
  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await until(() => written.length === 1);
  assert.deepEqual(asked, ['a1']);
  assert.deepEqual(written, [{ cancelled: true }], 'the remembered rule did not answer it');
  assert.ok(!ops(h).some((o) => o.op === 'ask'), 'no card');
});

// Spec 41 E20 (#804): a task's observer leaves the ask to the card (null) and says `answersFromMemory: false`. Then a rule
// that would allow the call does not answer it, the user's answer on the card is not remembered, a mode switch settles
// nothing, and the observer hears when the question leaves the open set.
test('an observer without approval memory: the card always asks, nothing is remembered, and the settle is heard', async (t) => {
  const memory = fakeMemory();
  memory.rules.push('bash');
  const h = streamHarness(t, { rpc: approvalRpc(), approvalMemory: memory, backendId: 'b' });
  t.after(() => stopped(h));
  const asked = [];
  const settled = [];
  assert.equal(agentRpc.observe('launch-id', {
    answersFromMemory: false,
    onAsk: (r) => { asked.push(r.id); return null; },
    onAskSettled: (id) => settled.push(id),
  }), true);
  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await until(() => ops(h).some((o) => o.op === 'ask'));
  assert.deepEqual(asked, ['a1']);
  assert.ok(h.signals.some((s) => s.kind === 'waiting'), 'the open question is reported, so it raises attention');
  const res = await agentRpc.cycleMode('launch-id');
  assert.equal(res.mode.id, 'all');
  assert.equal(h.proc._agent.asks.size, 1, 'a mode that would allow it settles nothing either');
  assert.equal((await agentRpc.answerAsk('launch-id', 'a1', { value: 'project' })).ok, true);
  assert.deepEqual(settled, ['a1'], 'the observer heard the answer');
  assert.deepEqual(memory.rules, ['bash'], 'no rule was written from a task\'s card');
  assert.deepEqual([...memory.sessionKeys('b', 'launch-id')], [], 'and no session key');
});

