'use strict';
// src/app/agent-rpc.js (#657) with a stream-shaped runtime: background tasks, context fill, notices and models.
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

// #691: what runs in the background, the session's figures, stopping one task and reading its output — each a
// declaration of the protocol half, carried by the core without reading any format.
test('background tasks and the context reach the view, the sidebar count reaches the main window, stop and output go by task', async (t) => {
  const dir = tempDataDir(t);
  const outputFile = path.join(dir, 'task.output');
  fs.writeFileSync(outputFile, 'line one\nline two\n');
  const stops = [];
  const h = streamHarness(t, { rpc: {
    createDecoder: () => ({
      decode(msg) {
        if (msg.ev === 'append') return [{ op: 'append', entry: msg.entry }];
        if (msg.ev === 'result') {
          return [{ op: 'tasks', tasks: [{ id: 't1', kind: 'shell', description: 'dev server', detail: 'npm run dev' }, { id: 'a1', kind: 'agent', description: 'review' }] }, { op: 'busy', busy: false }];
        }
        return [];
      },
      currentPartial: () => null,
      taskOutputFile: (id) => (id === 't1' ? outputFile : null),
    }),
    contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx' }),
    contextFromResponse: (res) => (res.data.what === 'ctx' ? { percent: 42, tokens: 84000, window: 200000, model: 'Test 1.0' } : null),
    stopTaskCommand: (id, taskId) => { stops.push(taskId); return { type: 'ctl', request_id: id, what: `stop ${taskId}` }; },
  } });
  t.after(() => stopped(h));
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => ops(h).some((o) => o.op === 'tasks'));
  await until(() => ops(h).filter((o) => o.op === 'context').length >= 2);
  const context = ops(h).filter((o) => o.op === 'context').pop().context;
  assert.equal(context.percent, 42, 'asked at the start and after the settled run');
  const counts = h.sent.filter((m) => m.ch === 'agent-background');
  assert.deepEqual(counts.pop(), { ch: 'agent-background', id: 'launch-id', op: { shells: 1, agents: 1, other: 0 } });
  const attached = await agentRpc.attach('launch-id');
  assert.equal(attached.tasks.length, 2, 'a view mounted later gets the list');
  assert.equal(attached.context.model, 'Test 1.0');
  assert.deepEqual(await agentRpc.stopTask('launch-id', 't1'), { ok: true });
  assert.deepEqual(stops, ['t1']);
  const out = await agentRpc.taskOutput('launch-id', 't1');
  assert.equal(out.ok, true);
  assert.match(out.text, /line two/);
  assert.equal(out.path, undefined, 'the path is not handed to the view');
  assert.equal((await agentRpc.taskOutput('launch-id', 'a1')).ok, false, 'a task the runtime named no file for');
  assert.equal((await agentRpc.taskOutput('launch-id', '../../etc/passwd')).ok, false, 'a name is not a path');
});

// #692: a runtime whose fill answer names no model, but whose state does, shows the state's model on the line.
test('the model comes from the state answer where the fill names none, and follows a change', async (t) => {
  let model = 'Model A';
  const h = streamHarness(t, { rpc: {
    stateCommand: (id) => ({ type: 'ctl', request_id: id, what: 'state' }),
    sessionIdFromState: () => null,
    modelFromState: (res) => (res.data.what === 'state' ? model : null),
    contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx' }),
    contextFromResponse: (res) => (res.data.what === 'ctx' ? { percent: 7, tokens: 7, window: 100, model: '' } : null),
  } });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context' && o.context.model === 'Model A' && o.context.percent === 7));
  assert.equal((await agentRpc.attach('launch-id')).context.model, 'Model A', 'kept for a view that mounts later');
  model = 'Model B';
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => ops(h).some((o) => o.op === 'context' && o.context.model === 'Model B'));
  const last = ops(h).filter((o) => o.op === 'context').pop().context;
  assert.equal(last.model, 'Model B', 'a model switched inside the session is drawn after the run');
});

// #754: what the spawn path says at the start reaches a view that attaches later — the attach's reset clears
// every notice, so the attach hands these back.
test('a notice from the spawn path is handed to every attach until a turn runs, bounded', async (t) => {
  const h = streamHarness(t);
  t.after(() => stopped(h));
  h.proc.notice('info', 'Resumed on Model A, the model this session last used');
  for (let i = 0; i < 10; i++) h.proc.notice('info', `extra ${i}`);
  const first = await agentRpc.attach('launch-id');
  assert.deepEqual(first.notices[0], { level: 'info', text: 'Resumed on Model A, the model this session last used' });
  assert.ok(first.notices.length <= 4, 'bounded');
  assert.deepEqual((await agentRpc.attach('launch-id')).notices[0], first.notices[0], 'a re-mount gets it again');
  // Once a turn has run, the start is history: a later attach does not draw it under that turn.
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  assert.deepEqual((await agentRpc.attach('launch-id')).notices, []);
});

// #755 verifier G1: an attach that ASKS the runtime for the conversation (pi-native's path) notes the documents
// in it, as the transcript attach does — or a resumed session's earlier reads could be drawn but not opened.
test('an attach from the runtime\'s messages notes the documents in them', async (t) => {
  const doc = { type: 'document', path: '/work/report.pdf', kind: 'pdf', name: 'report.pdf', pages: 2 };
  const entry = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [doc] }] } };
  const seen = [];
  const h = streamHarness(t, { rpc: {
    messagesCommand: (id) => ({ type: 'ctl', request_id: id, what: 'messages' }),
    entriesFromMessages: (res, opts) => { seen.push(opts); return res.data.what === 'messages' ? [entry] : []; },
  } });
  t.after(() => stopped(h));
  assert.equal(agentRpc.documentRegistryOf('launch-id').has(doc.path), false, 'nothing before the attach');
  const res = await agentRpc.attach('launch-id');
  assert.equal(res.ok, true);
  assert.equal(agentRpc.documentRegistryOf('launch-id').has(doc.path), true);
  // Verifier L3: the session's directory reaches the backend, so a path it names relative to it can be made whole.
  assert.ok(seen.length && seen.every((o) => o && typeof o.cwd === 'string' && o.cwd), 'entriesFromMessages gets { cwd }');
});

// #697: the fill grows with every call inside a turn, so a runtime that answers mid-turn is asked then too.
test('the context is asked again during a turn only where the half declares that its runtime answers then', async (t) => {
  const ctx = { contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx' }), contextFromResponse: () => ({ percent: 10 }) };
  const timeouts = { contextFollowMs: 30 };
  const during = streamHarness(t, { rpc: { ...ctx, contextDuringTurn: true }, timeouts });
  t.after(() => stopped(during));
  await until(() => ops(during).some((o) => o.op === 'context'));   // the one at the start
  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });   // a turn that stays open
  await until(() => ops(during).filter((o) => o.op === 'context').length >= 2);
  assert.ok(!during.signals.some((s) => s.kind === 'idle'), 'asked while the turn still ran');
  await stopped(during);

  const settledOnly = streamHarness(t, { rpc: ctx, timeouts });
  t.after(() => stopped(settledOnly));
  await until(() => ops(settledOnly).some((o) => o.op === 'context'));
  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ops(settledOnly).filter((o) => o.op === 'context').length, 1, 'no ask inside the turn without the declaration');
});

// #758: the first ask comes before the servers have connected, so a half that can say when they have is asked again.
function settleRpc(answers) {
  const looks = { count: 0 };
  return { looks, rpc: {
    contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx' }),
    contextFromResponse: () => ({ percent: 10 }),
    serversCommand: (id) => ({ type: 'ctl', request_id: id, what: 'servers' }),
    serversSettled: () => { const a = answers[Math.min(looks.count, answers.length - 1)]; looks.count += 1; return a; },
  } };
}
const fillAsks = (h) => ops(h).filter((o) => o.op === 'context').length;

test('the fill is asked once more when the servers have settled, and not again after that', async (t) => {
  const { looks, rpc } = settleRpc([false, false, true]);
  const h = streamHarness(t, { rpc, timeouts: { contextSettleMs: 10 } });
  t.after(() => stopped(h));
  await until(() => fillAsks(h) >= 2);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(looks.count, 3, 'it stops looking once they have settled');
  assert.equal(fillAsks(h), 2);
});

test('an answer without a fill still brings the figures beside it, and leaves the fill there was (#921)', async (t) => {
  const answers = [{ percent: 42, tokens: 42, window: 100, model: 'm', usage: 'first' }, null];
  const h = streamHarness(t, { rpc: {
    contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx' }),
    contextFromResponse: () => (answers.length ? answers.shift() : null),
    usageFromResponse: () => 'second',
  } });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => ops(h).filter((o) => o.op === 'context').length >= 2);
  const context = ops(h).filter((o) => o.op === 'context').pop().context;
  assert.deepEqual(context, { percent: 42, tokens: 42, window: 100, model: 'm', usage: 'second' });
});

test('nothing to wait for asks the fill no second time', async (t) => {
  const { looks, rpc } = settleRpc([null]);
  const h = streamHarness(t, { rpc, timeouts: { contextSettleMs: 10 } });
  t.after(() => stopped(h));
  await until(() => looks.count >= 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(looks.count, 1);
  assert.equal(fillAsks(h), 1);
});

test('a server that never settles still gets the fill asked once, when the tries run out', async (t) => {
  const { looks, rpc } = settleRpc([false]);
  const h = streamHarness(t, { rpc, timeouts: { contextSettleMs: 1 } });
  t.after(() => stopped(h));
  await until(() => fillAsks(h) >= 2, 2000);
  assert.equal(looks.count, 6);
});

test('a look waits while a turn runs, and the wait goes on after it', async (t) => {
  const { looks, rpc } = settleRpc([false]);
  // Counted from the moment the turn runs: on a loaded machine a look may come before it, and that one is allowed.
  const h = streamHarness(t, { rpc, timeouts: { contextSettleMs: 200 } });
  t.after(() => stopped(h));
  await until(() => fillAsks(h) >= 1);
  await agentRpc.sendTurn('launch-id', { text: 'ask me', mode: 'prompt' });   // a turn that stays open
  const atTurn = looks.count;
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(looks.count, atTurn, 'no look while the turn runs');
});

test('a turn that ended before the servers settled does not end the wait', async (t) => {
  const { looks, rpc } = settleRpc([false, true]);
  const h = streamHarness(t, { rpc, timeouts: { contextSettleMs: 150 } });
  t.after(() => stopped(h));
  await until(() => fillAsks(h) >= 1);
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  const afterTurn = fillAsks(h);
  await until(() => looks.count >= 2 && fillAsks(h) > afterTurn, 4000);
});

test('a runtime that cannot stop a single task says so, and one that reads no context is not asked', async (t) => {
  const h = streamHarness(t);
  t.after(() => stopped(h));
  assert.equal((await agentRpc.stopTask('launch-id', 't1')).ok, false);
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  assert.ok(!ops(h).some((o) => o.op === 'context'));
});

// #865: the model of the running session is picked from the runtime's own list and switched by its own request;
// the fill is asked again, and a backend that declares nothing offers nothing.
function modelRpc(asked, running = {}) {
  const rows = [{ value: 'a', label: 'Model A' }, { value: 'b', label: 'Model B' }];
  return {
    modelsCommand: (id) => { running.listings = (running.listings || 0) + 1; return { type: 'ctl', request_id: id, what: 'models', data: { models: rows } }; },
    // Like the Claude half: a choice made here counts only if the caller still passes it, else the running model decides.
    modelsFromResponse: (res, { chosen, context } = {}) => res.data.models.map((m) => ({ ...m, description: '', current: chosen != null ? chosen === m.value : !!context && context.modelId === m.value })),
    setModelCommand: (id, value) => { asked.push(value); running.model = value; return { type: 'ctl', request_id: id, what: value === 'bad' ? 'fail' : `model ${value}` }; },
    contextCommand: (id) => ({ type: 'ctl', request_id: id, what: 'ctx', data: { model: running.model || 'start' } }),
    contextFromResponse: (res) => ({ percent: 10, tokens: 1, window: res.data.model === 'b' ? 1000 : 100, model: res.data.model, modelId: res.data.model }),
  };
}

test('a model is listed, switched, and the fill is asked again; a value the runtime did not list is never sent', async (t) => {
  const asked = [];
  const h = streamHarness(t, { rpc: modelRpc(asked) });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  assert.equal((await agentRpc.attach('launch-id')).canSwitchModel, true);
  const listed = await agentRpc.listModels('launch-id');
  assert.deepEqual(listed.models.map((m) => m.value), ['a', 'b']);
  assert.equal((await agentRpc.setModel('launch-id', 'zzz')).ok, false);
  assert.deepEqual(asked, [], 'a model nobody listed is not sent');
  const res = await agentRpc.setModel('launch-id', 'b');
  assert.equal(res.ok, true);
  assert.deepEqual(asked, ['b']);
  assert.equal(res.context.model, 'b', 'the answer carries the fill asked after the switch');
  assert.equal(ops(h).filter((o) => o.op === 'context').pop().context.model, 'b');
  assert.equal((await agentRpc.listModels('launch-id')).models.find((m) => m.value === 'b').current, true);
});

test('a switch the runtime has no fill for drops the old fill and keeps what was counted over the session (#921)', async (t) => {
  const running = {};
  const groups = [{ id: 'last', rows: [] }, { id: 'all', session: true, rows: [] }];
  const rpc = modelRpc([], running);
  const fill = rpc.contextFromResponse;
  rpc.contextFromResponse = (res) => (running.model ? null : { ...fill(res), usage: groups });
  rpc.usageFromResponse = () => groups;
  rpc.modelFromSwitch = () => 'Model B';
  const h = streamHarness(t, { rpc });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  const res = await agentRpc.setModel('launch-id', 'b');
  assert.deepEqual(res.context, { model: 'Model B', usage: [groups[1]] });
  assert.deepEqual(ops(h).filter((o) => o.op === 'context').pop().context, res.context);
});

// #872: effort and fast mode of the running session — read with the list, set only as the model in force offers them,
// and read back from the runtime after a change. A backend that declares no tuning answers none.
test('effort and fast mode are listed, checked against the model in force, set and read back', async (t) => {
  const asked = [];
  const running = { model: 'a', tuning: { effort: 'high', fast: false } };
  const rpc = modelRpc(asked, running);
  const levels = [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }];
  const baseRows = rpc.modelsFromResponse;
  rpc.modelsFromResponse = (res, o) => baseRows(res, o).map((m) => ({ ...m, effortLevels: m.value === 'a' ? levels : [], fastMode: m.value === 'b' }));
  const sent = [];
  rpc.tuningCommand = (id) => ({ type: 'ctl', request_id: id, what: 'tuning', data: { tuning: { ...running.tuning } } });
  rpc.tuningFromResponse = (res) => res.data.tuning;
  rpc.setTuningCommand = (id, patch) => { sent.push(patch); Object.assign(running.tuning, patch); return { type: 'ctl', request_id: id, what: 'tuned' }; };
  const h = streamHarness(t, { rpc });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  const listed = await agentRpc.listModels('launch-id');
  assert.deepEqual(listed.tuning, { effort: 'high', fast: false });
  assert.equal((await agentRpc.setTuning('launch-id', { effort: 'max' })).ok, false, 'a level the model does not list is refused');
  assert.deepEqual(sent, []);
  assert.equal((await agentRpc.setTuning('launch-id', { fast: true })).ok, false, 'fast mode on a model without it is refused');
  assert.deepEqual(sent, []);
  const res = await agentRpc.setTuning('launch-id', { effort: 'low', fast: false });
  assert.equal(res.ok, true, 'switching fast mode off is always allowed');
  assert.deepEqual(sent, [{ effort: 'low', fast: false }]);
  assert.deepEqual(res.tuning, { effort: 'low', fast: false }, 'the answer is read back from the runtime');
  assert.equal((await agentRpc.setTuning('launch-id', {})).ok, false, 'nothing to change sends nothing');
  assert.equal(sent.length, 1);
});

test('a backend without tuning lists models with no tuning and refuses a change', async (t) => {
  const h = streamHarness(t, { rpc: modelRpc([]) });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  assert.equal((await agentRpc.listModels('launch-id')).tuning, null);
  assert.equal((await agentRpc.setTuning('launch-id', { effort: 'low' })).ok, false);
});

test('a model switched another way is the one marked, not the one picked earlier', async (t) => {
  const asked = [];
  const running = {};
  const h = streamHarness(t, { rpc: modelRpc(asked, running) });
  t.after(() => stopped(h));
  assert.equal((await agentRpc.setModel('launch-id', 'b')).ok, true);
  assert.equal((await agentRpc.listModels('launch-id')).models.find((m) => m.value === 'b').current, true);
  running.model = 'a';   // a `/model` typed in the composer: the runtime now runs on another model, no pick of ours
  const again = (await agentRpc.listModels('launch-id')).models;
  assert.deepEqual(again.map((m) => [m.value, m.current]), [['a', true], ['b', false]]);
});

test('a pick right after the list does not list again, and a running session reports the live window', async (t) => {
  const asked = [];
  const running = {};
  const h = streamHarness(t, { rpc: modelRpc(asked, running) });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  assert.deepEqual(agentRpc.liveWindowOf('launch-id'), { windowTokens: 100, model: 'start' });
  assert.equal(agentRpc.liveWindowOf('nobody'), null, 'a session that is not running has none');
  await agentRpc.listModels('launch-id');
  const listed = running.listings;
  assert.equal((await agentRpc.setModel('launch-id', 'b')).ok, true);
  assert.equal(running.listings, listed, 'the pick reused the listing the open just made');
  assert.deepEqual(agentRpc.liveWindowOf('launch-id'), { windowTokens: 1000, model: 'b' }, 'the window is the one the runtime named after the switch');
});

test('the sidebar is told when the live window moved, once per change and never per fill', async (t) => {
  const asked = [];
  const running = {};
  let told = 0;
  const h = streamHarness(t, { rpc: modelRpc(asked, running), notifyProjectsChanged: () => { told++; } });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  assert.equal(told, 1, 'the first fill');
  await agentRpc.listModels('launch-id');   // asks the fill again, which names the same model and window
  assert.equal(told, 1, 'an unchanged fill tells nobody');
  await agentRpc.setModel('launch-id', 'b');
  assert.equal(told, 2, 'a pick moved the window');
  running.model = 'a';   // a `/model` typed in the composer
  await agentRpc.listModels('launch-id');
  assert.equal(told, 3, 'a switch made another way is followed too');
});

test('after a re-key only the current id answers for the live window', async (t) => {
  const h = streamHarness(t, { rpc: modelRpc([]) });
  t.after(() => stopped(h));
  await until(() => ops(h).some((o) => o.op === 'context'));
  assert.ok(agentRpc.liveWindowOf('launch-id'));
  await agentRpc.sendTurn('launch-id', { text: 'rename', mode: 'prompt' });
  await until(() => h.rekeys.length === 1);
  assert.equal(agentRpc.liveWindowOf('launch-id'), null, 'the old id is no longer a running session');
  assert.ok(agentRpc.liveWindowOf('renamed-session'));
});

test('a refused model switch changes nothing and says why', async (t) => {
  const rpc = modelRpc([]);
  rpc.modelsCommand = (id) => ({ type: 'ctl', request_id: id, what: 'models', data: { models: [{ value: 'bad', label: 'Bad' }] } });
  const h = streamHarness(t, { rpc });
  t.after(() => stopped(h));
  const res = await agentRpc.setModel('launch-id', 'bad');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'nope');
});

test('a runtime that declares no model switch offers none', async (t) => {
  const h = streamHarness(t);
  t.after(() => stopped(h));
  assert.equal((await agentRpc.attach('launch-id')).canSwitchModel, false);
  assert.equal((await agentRpc.listModels('launch-id')).ok, false);
  assert.equal((await agentRpc.setModel('launch-id', 'a')).ok, false);
});
