'use strict';
// The review runner (#507 slice 2b, spec 39, T5): a session started for a review, followed without a view, one turn,
// the last assistant text, stopped once. Everything it touches is a fake handed through `ctx`; no process starts.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createReviewRunner, forgetRunning, PREAMBLE, SENTENCES, MAX_MS, MAX_TEXT, APP_CAP } = require('../src/app/review-runner');
const { stopSession } = require('../src/app/terminal/stop-session');
const { stripComments } = require('./helpers/strip-comments');

beforeEach(() => forgetRunning());

const PROJECT = '/projects/example/alpha';
const TARGETS = [
  { id: 'pi-native', label: 'Pi (GUI)', options: { approvalGate: true } },
  { id: 'claude-native', label: 'Claude (GUI)', options: { permissionMode: 'plan', promptSuggestionsOff: true } },
];

// A fake world. `open` decides what openTerminal answers; everything the runner did is recorded.
function world({ open, quitting = false, callerIsReview = false, targets = TARGETS, notifyCaller = false, stored = {}, models = null, access } = {}) {
  const activeSessions = new Map([['caller-id', { _terminalTag: 'caller-tag', exited: false }]]);
  const calls = { open: [], sent: [], aborted: [], timeline: [], links: [], told: [], rechecked: [] };
  const observers = new Map();
  const timers = [];
  const state = { now: 1000, quitting };
  const ctx = {
    activeSessions,
    listTargets: () => targets,
    storedOptions: (id) => stored[id] || {},
    storedModel: (id) => (stored[id] && stored[id].model) || '',
    listModels: async () => (models === 'fallback' ? { ok: true, models: [{ id: 'haiku' }], fallback: true } : models ? { ok: true, models } : { ok: false }),
    now: () => state.now,
    getAppQuitting: () => state.quitting,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, fired: false, unref() {} }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    defer: (fn) => fn(),
    timeline: { recordLifecycle: (...args) => calls.timeline.push(args) },
    stopSession,
    linkSession: (...args) => calls.links.push(args),
    log: { info() {}, warn() {}, debug() {} },
    openTerminal: async (id, projectPath, isNew, opts) => {
      calls.open.push({ id, projectPath, isNew, opts });
      if (open) { const answer = open(id); if (answer) return answer; }
      const s = { _terminalTag: `tag-${id}`, exited: false, kills: 0 };
      s.pty = { kill: () => { s.kills += 1; } };
      activeSessions.set(id, s);
      return { ok: true };
    },
    agentRpc: {
      observe: (id, obs) => { if (!activeSessions.has(id)) return false; observers.set(id, obs); return true; },
      sendTurn: async (id, payload) => { calls.sent.push({ id, payload }); return { ok: true }; },
      abortTurn: async (id) => { calls.aborted.push(id); return { ok: true }; },
      queueAppTurn: (id, msg) => { calls.told.push({ id, ...msg }); return { ok: true }; },
      recheckAppTurns: (id) => { calls.rechecked.push({ id, wanted: calls.told.map((m) => m.wanted()) }); },
    },
  };
  const runner = createReviewRunner({ projectPath: PROJECT, callerTag: 'caller-tag', callerIsReview, ctx, notifyCaller, access });
  const reviewId = () => calls.open[calls.open.length - 1].id;
  return {
    runner, ctx, calls, state, timers, activeSessions,
    obs: () => observers.get(reviewId()),
    session: () => activeSessions.get(reviewId()),
    armed: () => timers.filter((t) => !t.cleared && !t.fired),
    fire: () => { for (const t of timers.filter((x) => !x.cleared && !x.fired)) { t.fired = true; t.fn(); } },
  };
}

const startOk = async (w, backend = 'pi-native', prompt = 'Review src/app.js please.') => {
  const res = await w.runner.start({ backend, prompt });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.accepted.id;
};

test('the happy path: one session with the profile, one turn, the last text, stopped once', async () => {
  const w = world();
  const id = await startOk(w);
  const [open] = w.calls.open;
  assert.equal(open.projectPath, PROJECT);
  assert.equal(open.isNew, true);
  assert.deepEqual(open.opts, { backendId: 'pi-native', approvalGate: true, model: '', reviewTools: false, spawnedBy: 'caller-id' });
  assert.equal(w.calls.sent.length, 1);
  assert.equal(w.calls.sent[0].payload.text, PREAMBLE + 'Review src/app.js please.');
  assert.deepEqual(w.calls.links, [[open.id, 'caller-id', 'review']]);
  assert.equal(w.runner.result(id).result.state, 'running');

  const o = w.obs();
  o.onBusy(true);
  o.onEntry({}, null);
  o.onEntry({}, 'first thought');
  o.onEntry({}, '   ');
  o.onEntry({}, 'The final answer.');
  o.onBusy(false);
  const r = w.runner.result(id).result;
  assert.equal(r.state, 'done');
  assert.equal(r.text, 'The final answer.');
  assert.equal(r.truncated, false);
  assert.equal(r.refusedActions, 0);
  assert.equal(r.sessionId, open.id);
  assert.equal(w.session().kills, 1);
  assert.deepEqual(w.calls.timeline, [[open.id, 'stopped', 'Session stopped', SENTENCES.stopReason]], 'the runner\'s reason is recorded');
  assert.deepEqual(w.armed(), []);
  o.onBusy(false);
  o.onExit();
  assert.equal(w.session().kills, 1, 'stopped once');
});

test('an idle edge before the turn began is the start settling, not the end', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(false);
  assert.equal(w.runner.result(id).result.state, 'running');
  w.obs().onBusy(true);
  w.obs().onBusy(false);
  assert.equal(w.runner.result(id).result.state, 'failed', 'a turn with no text is no answer');
  assert.equal(w.runner.result(id).result.reason, SENTENCES.noReply);
});

test('every ask is refused and counted; a plan is the answer only when no text follows it', async () => {
  const w = world();
  const id = await startOk(w, 'claude-native');
  const o = w.obs();
  o.onBusy(true);
  assert.deepEqual(o.onAsk({ id: 'q1', kind: 'approval', tool: 'Bash' }), { cancelled: true });
  assert.deepEqual(o.onAsk({ id: 'q2', kind: 'plan', plan: 'Step one, step two.' }), { cancelled: true });
  o.onBusy(false);
  const r = w.runner.result(id).result;
  assert.equal(r.state, 'done');
  assert.equal(r.text, 'Step one, step two.');
  assert.equal(r.refusedActions, 2);

  const w2 = world();
  const id2 = await startOk(w2, 'claude-native');
  w2.obs().onBusy(true);
  w2.obs().onAsk({ id: 'q', kind: 'plan', plan: 'The plan.' });
  w2.obs().onEntry({}, 'The real answer.');
  w2.obs().onBusy(false);
  assert.equal(w2.runner.result(id2).result.text, 'The real answer.');
});

test('the cap aborts the turn, keeps what was written as a timeout, and stops the session once', async () => {
  const w = world();
  const id = await startOk(w);
  assert.equal(w.timers[0].ms, MAX_MS);
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'half of it');
  w.fire();
  const r = w.runner.result(id).result;
  assert.equal(r.state, 'timeout');
  assert.equal(r.text, 'half of it', 'the partial text is kept, never labelled done');
  assert.equal(r.reason, SENTENCES.timeout);
  assert.deepEqual(w.calls.aborted, [w.calls.open[0].id]);
  assert.equal(w.session().kills, 1);
  w.obs().onBusy(false);
  assert.equal(w.runner.result(id).result.state, 'timeout', 'the late idle changes nothing');
});

test('the session ending before an answer is stopped, and nothing is stopped twice', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(true);
  w.session().exited = true;
  w.obs().onExit({ exitCode: 1 });
  const r = w.runner.result(id).result;
  assert.equal(r.state, 'stopped');
  assert.equal(r.reason, SENTENCES.sessionStopped);
  assert.equal(w.session().kills, 0, 'an exited session is not killed again');
  assert.deepEqual(w.armed(), []);
});

test('one running review per caller, named; and an app-wide cap', async () => {
  const w = world();
  const id = await startOk(w);
  const second = await w.runner.start({ backend: 'pi-native', prompt: 'again' });
  assert.equal(second.ok, false);
  assert.match(second.error, new RegExp(id));

  const others = [world(), world()];
  for (const o of others) await startOk(o);
  const over = await world().runner.start({ backend: 'pi-native', prompt: 'one too many' });
  assert.deepEqual(over, { ok: false, error: SENTENCES.appCap });
  assert.equal(APP_CAP, 3);
});

test('refusals before anything starts: a review caller, quitting, an unknown backend, an empty or long prompt', async () => {
  const cases = [
    [world({ callerIsReview: true }), { backend: 'pi-native', prompt: 'x' }, SENTENCES.callerIsReview],
    [world({ quitting: true }), { backend: 'pi-native', prompt: 'x' }, SENTENCES.quitting],
    [world(), { backend: 'codex', prompt: 'x' }, SENTENCES.noTarget],
    [world({ targets: [] }), { backend: 'pi-native', prompt: 'x' }, SENTENCES.noTarget],
    [world(), { backend: 'pi-native', prompt: '   ' }, SENTENCES.emptyPrompt],
    [world(), { backend: 'pi-native', prompt: 'x'.repeat(16001) }, SENTENCES.longPrompt],
  ];
  for (const [w, args, sentence] of cases) {
    assert.deepEqual(await w.runner.start(args), { ok: false, error: sentence });
    assert.equal(w.calls.open.length, 0);
    assert.deepEqual(w.armed(), []);
  }
});

test('a start the spawn path refuses answers a fixed sentence, leaks nothing and leaves nothing running', async () => {
  const cases = [
    [() => ({ ok: false, error: 'no window' }), SENTENCES.noWindow],
    [() => ({ ok: false, untrusted: { backendId: 'pi-native' } }), SENTENCES.untrusted],
    [() => ({ ok: false, error: 'project directory no longer exists: /home/someone/secret' }), SENTENCES.notStarted],
  ];
  for (const [open, sentence] of cases) {
    const w = world({ open });
    assert.deepEqual(await w.runner.start({ backend: 'pi-native', prompt: 'x' }), { ok: false, error: sentence });
    assert.deepEqual(w.armed(), []);
  }
  // None of them counted against the app-wide cap.
  for (let i = 0; i < APP_CAP; i += 1) await startOk(world());
});

test('release stops a running review and forgets every result', async () => {
  const w = world();
  const id = await startOk(w);
  w.runner.release();
  assert.equal(w.session().kills, 1);
  assert.deepEqual(w.runner.result(id), { ok: false, error: SENTENCES.unknownId });
  assert.deepEqual(await w.runner.start({ backend: 'pi-native', prompt: 'x' }), { ok: false, error: SENTENCES.callerEnded });
  assert.deepEqual(w.armed(), []);
});

// T5 verifier F7. `openTerminal` held open until the test lets it answer: what ends a review while its session is still
// starting, and what happens to the session that starts after that.
function holdOpen(w) {
  const open = w.ctx.openTerminal;
  const held = [];
  w.ctx.openTerminal = (...args) => new Promise((resolve) => held.push(() => resolve(open(...args))));
  return { let: async () => { while (held.length) held.shift()(); await new Promise((r) => setImmediate(r)); } };
}

test('the cap firing while the session starts: a timeout, and the session that starts late is stopped once', async () => {
  const w = world();
  const gate = holdOpen(w);
  const pending = w.runner.start({ backend: 'pi-native', prompt: 'x' });
  w.fire();
  await gate.let();
  assert.deepEqual(await pending, { ok: false, error: SENTENCES.timeout });
  assert.equal(w.session().kills, 1, 'the session that did start is stopped');
  assert.equal(w.calls.sent.length, 0, 'no turn is sent into it');
  assert.deepEqual(w.armed(), []);
  for (let i = 0; i < APP_CAP; i += 1) await startOk(world());
});

test('release while the session starts: the caller ended, and the session that starts late is stopped once', async () => {
  const w = world();
  const gate = holdOpen(w);
  const pending = w.runner.start({ backend: 'pi-native', prompt: 'x' });
  w.runner.release();
  await gate.let();
  assert.deepEqual(await pending, { ok: false, error: SENTENCES.callerEnded });
  assert.equal(w.session().kills, 1);
  assert.equal(w.calls.sent.length, 0);
  assert.deepEqual(w.armed(), []);
  for (let i = 0; i < APP_CAP; i += 1) await startOk(world());
});

// T8 verifier F1: the caller re-keyed (a fork, a /clear) while its review session started. The link names the caller's
// id as it is when the link is written, and so does the live session.
test('a caller re-keyed while the session starts is linked under its new id', async () => {
  const w = world();
  const gate = holdOpen(w);
  const pending = w.runner.start({ backend: 'pi-native', prompt: 'x' });
  const caller = w.activeSessions.get('caller-id');
  w.activeSessions.delete('caller-id');
  w.activeSessions.set('caller-new', caller);
  await gate.let();
  assert.equal((await pending).ok, true);
  assert.equal(w.calls.open[0].opts.spawnedBy, 'caller-id', 'the launch went out under the id it had then');
  assert.deepEqual(w.calls.links, [[w.calls.open[0].id, 'caller-new', 'review']]);
  assert.equal(w.session()._spawnedBy, 'caller-new');
});

// The runtime names the session itself (Codex): the review's id changes while it starts, and once it has ended it is gone
// from the live map. The answer has to keep naming the id its transcript is under, which readSession takes.
test('an ended review keeps the id its runtime gave it, however it ended', async () => {
  for (const end of ['turn', 'process']) {
    const w = world();
    const observe = w.ctx.agentRpc.observe;
    let seen = null;
    w.ctx.agentRpc.observe = (id, obs) => { seen = obs; return observe(id, obs); };
    const id = await startOk(w);
    const launchId = w.calls.open[0].id;
    const session = w.activeSessions.get(launchId);
    w.activeSessions.delete(launchId);
    w.activeSessions.set('runtime-id', session);
    seen.onBusy(true);
    seen.onEntry({}, 'Done.');
    if (end === 'turn') seen.onBusy(false);
    session.exited = true;
    w.activeSessions.delete('runtime-id');
    if (end === 'process') seen.onExit();
    const r = w.runner.result(id).result;
    assert.equal(r.state, end === 'turn' ? 'done' : 'stopped');
    assert.equal(r.sessionId, 'runtime-id', end);
  }
});

test('a session that cannot be observed, or does not take the prompt, is stopped once and leaves nothing running', async () => {
  const cases = [
    [(w) => { w.ctx.agentRpc.observe = () => false; }, SENTENCES.notStarted, 0],
    [(w) => { w.ctx.agentRpc.observe = () => { throw new Error('gone'); }; }, SENTENCES.notStarted, 0],
    [(w) => { w.ctx.agentRpc.sendTurn = async () => ({ ok: false, error: 'busy' }); }, SENTENCES.notSent, 1],
    [(w) => { w.ctx.agentRpc.sendTurn = async () => { throw new Error('pipe closed'); }; }, SENTENCES.notSent, 1],
  ];
  for (const [breakIt, sentence, linked] of cases) {
    const w = world();
    breakIt(w);
    assert.deepEqual(await w.runner.start({ backend: 'pi-native', prompt: 'x' }), { ok: false, error: sentence });
    assert.equal(w.session().kills, 1, sentence);
    assert.equal(w.calls.links.length, linked);
    assert.deepEqual(w.armed(), []);
  }
  for (let i = 0; i < APP_CAP; i += 1) await startOk(world());
});

test('starts at the same moment: one per caller, and no more than the app-wide cap', async () => {
  const w = world();
  const gate = holdOpen(w);
  const [first, second] = [w.runner.start({ backend: 'pi-native', prompt: 'a' }), w.runner.start({ backend: 'pi-native', prompt: 'b' })];
  await gate.let();
  const answers = await Promise.all([first, second]);
  assert.equal(answers[0].ok, true);
  assert.equal(answers[1].ok, false);
  assert.match(answers[1].error, new RegExp(answers[0].accepted.id));
  assert.equal(w.calls.open.length, 1, 'the second start opened nothing');

  forgetRunning();
  const worlds = Array.from({ length: APP_CAP + 1 }, () => world());
  const gates = worlds.map(holdOpen);
  const starts = worlds.map((x) => x.runner.start({ backend: 'pi-native', prompt: 'x' }));
  for (const g of gates) await g.let();
  const results = await Promise.all(starts);
  assert.equal(results.filter((r) => r.ok).length, APP_CAP);
  assert.deepEqual(results[APP_CAP], { ok: false, error: SENTENCES.appCap });
  assert.equal(worlds[APP_CAP].calls.open.length, 0);
});

test('another caller\'s review id answers the same sentence as one that never existed', async () => {
  const a = world();
  const id = await startOk(a);
  const b = world();
  assert.deepEqual(b.runner.result(id), { ok: false, error: SENTENCES.unknownId });
  assert.deepEqual(b.runner.result('nope'), b.runner.result(id));
  assert.deepEqual(b.runner.result(42), b.runner.result(id));
});

test('a long answer is cut on a character boundary and says so', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(true);
  w.obs().onEntry({}, '\u{1F600}'.repeat(MAX_TEXT + 500));
  w.obs().onBusy(false);
  const r = w.runner.result(id).result;
  assert.equal(r.truncated, true);
  assert.match(r.text, /\[\.\.\. 500 characters omitted \.\.\.\]/);
  assert.doesNotMatch(r.text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, 'no lone surrogate');
});

test('once the app is quitting nothing is called into it: no stop, no abort', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(true);
  w.state.quitting = true;
  w.obs().onBusy(false);
  assert.equal(w.runner.result(id).result.state, 'stopped');
  assert.equal(w.runner.result(id).result.reason, SENTENCES.appQuitting);
  assert.equal(w.session().kills, 0);

  const w2 = world();
  const id2 = await startOk(w2);
  w2.state.quitting = true;
  w2.fire();
  assert.deepEqual(w2.calls.aborted, []);
  assert.equal(w2.runner.result(id2).result.state, 'stopped');
});

test('the read-only profile wins over a stored default through the real options merge', () => {
  const spawn = require('../src/app/terminal/spawn');
  const stored = { 'pi-native': { approvalGate: false, model: 'big-model' }, 'claude-native': { permissionMode: 'bypassPermissions', model: 'opus' } };
  spawn.init({ getSetting: (key) => (key === 'global' ? { backendDefaults: stored } : {}) });
  for (const target of TARGETS) {
    // The options the runner hands openTerminal, as the happy-path test pins them.
    const opts = { backendId: target.id, ...target.options, model: '', reviewTools: false, spawnedBy: 'caller-id' };
    const merged = spawn.spawnOptionsFor({ id: target.id }, PROJECT, opts);
    for (const [k, v] of Object.entries(target.options)) assert.equal(merged[k], v, `${target.id}.${k}`);
    assert.equal(merged.model, '', 'the model the runner sends wins over the merged stored one (here: none stored for the runner to name)');
  }
});

// T5 verifier F3. `buildLaunch` gets the session options as the runner sent them, not `spawnOptionsFor`'s merge
// (`src/app/terminal/spawn.js`, `launchOptions`), so the argv is decided by them alone: the profile's mode is on it, and
// with nothing stored for the target the empty `model` puts no `--model` there (O15). Each target's real descriptor,
// with its real profile.
test('each target launches with its read-only profile and, with nothing stored, no model', async () => {
  for (const id of ['claude-native', 'pi-native']) {
    const descriptor = require(`../src/backends/${id}`);
    const w = world({ targets: [{ id, label: id, options: descriptor.reviewProfile().options }] });
    await startOk(w, id);
    const { args } = descriptor.buildLaunch({ cwd: PROJECT, resume: false, sessionId: 'review-1', options: w.calls.open[0].opts });
    assert.ok(!args.includes('--model') && !args.some((a) => String(a).startsWith('--model=')), `${id}: no model on the argv`);
    if (id === 'claude-native') {
      const at = args.indexOf('--permission-mode');
      assert.equal(args[at + 1], 'plan', 'claude-native starts in plan mode');
      assert.ok(!args.includes('--prompt-suggestions'), 'a review asks for no prompt suggestions');
    }
  }
});

// Measured on the demo (spec 39, M7): one long reply still streaming at the cap gave an empty text, because only
// finished entries reached the runner. The streaming text now arrives through `onPartial`.
test('a review cut off mid-reply returns what was streaming, and a finished entry clears it', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'An earlier finished paragraph.');
  w.obs().onPartial('1 one\n2 two\n3 thr');
  w.fire();
  assert.equal(w.runner.result(id).result.text, '1 one\n2 two\n3 thr');

  forgetRunning();
  const v = world();
  const vid = await startOk(v);
  v.obs().onBusy(true);
  v.obs().onPartial('streaming');
  v.obs().onPartial(null);
  v.obs().onEntry({}, 'The finished reply.');
  v.fire();
  assert.equal(v.runner.result(vid).result.text, 'The finished reply.', 'a cleared partial does not linger');

  forgetRunning();
  const d = world();
  const did = await startOk(d);
  d.obs().onBusy(true);
  d.obs().onPartial('half a sentence');
  d.obs().onEntry({}, 'The whole reply.');
  d.obs().onBusy(false);
  assert.equal(d.runner.result(did).result.text, 'The whole reply.', 'done takes the finished text, never a partial');
});

// Owner decision 2026-10-29: the review runs on the model the user set for the target in Switchboard. Claude in plan
// mode ignores its own settings' model and falls back to Opus (measured), so naming none would cost more.
test('the review is launched with the model stored for the target, or none when nothing is stored', async () => {
  const w = world();
  const asked = [];
  w.ctx.storedModel = (id, p) => { asked.push([id, p]); return 'haiku'; };
  await startOk(w, 'claude-native');
  assert.equal(w.calls.open[0].opts.model, 'haiku');
  assert.deepEqual(asked, [['claude-native', PROJECT]]);

  forgetRunning();
  const none = world();
  none.ctx.storedModel = () => '';
  await startOk(none);
  assert.equal(none.calls.open[0].opts.model, '');

  forgetRunning();
  const broken = world();
  broken.ctx.storedModel = () => { throw new Error('settings gone'); };
  await startOk(broken);
  assert.equal(broken.calls.open[0].opts.model, '', 'a failing lookup sends none');

  const descriptor = require('../src/backends/claude-native');
  const { args } = descriptor.buildLaunch({ cwd: PROJECT, resume: false, sessionId: 'review-2', options: { ...w.calls.open[0].opts } });
  const at = args.indexOf('--model');
  assert.ok(at >= 0 ? args[at + 1] === 'haiku' : args.includes('--model=haiku'), args.join(' '));
});

test('the cap can be shortened for a measurement, and anything but a positive number keeps ten minutes', async () => {
  const make = (maxMs) => {
    const w = world();
    const runner = createReviewRunner({ projectPath: PROJECT, callerTag: 'caller-tag', maxMs, ctx: w.ctx });
    return { w, runner };
  };
  const short = make(90000);
  const res = await short.runner.start({ backend: 'pi-native', prompt: 'x' });
  assert.equal(res.accepted.maxMinutes, 1.5);
  assert.equal(short.w.timers.at(-1).ms, 90000);
  short.w.fire();
  assert.equal(short.runner.result(res.accepted.id).result.reason, 'The review took longer than 90 seconds and was stopped.');
  forgetRunning();
  const tiny = make(0.5);
  const t = await tiny.runner.start({ backend: 'pi-native', prompt: 'x' });
  assert.equal(tiny.w.timers.at(-1).ms, 1000, 'one second at the least');
  tiny.w.fire();
  assert.equal(tiny.runner.result(t.accepted.id).result.reason, 'The review took longer than 1 second and was stopped.');
  for (const bad of [undefined, 0, -5, NaN, 'abc', MAX_MS, MAX_MS * 100]) {
    forgetRunning();
    const k = make(bad);
    await k.runner.start({ backend: 'pi-native', prompt: 'x' });
    assert.equal(k.w.timers.at(-1).ms, MAX_MS, String(bad));
  }
});

test('the runner names no backend and needs no electron', () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'review-runner.js'), 'utf8'));
  assert.doesNotMatch(src, /require\(['"]electron['"]\)/);
  assert.doesNotMatch(src, /['"](claude|claude-native|codex|agy|pi|pi-native|hermes)['"]/);
  assert.doesNotMatch(src, /require\(['"]\.\.\/backends\//, 'src/app does not import a backend folder');
});

// T5 verifier F1, F2, F4.
test('narration before the plan does not beat it; a failed model call is no answer; a gone caller starts nothing', async () => {
  const w = world();
  const id = await startOk(w, 'claude-native');
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'I will start by reading the files.');
  w.obs().onAsk({ id: 'p', kind: 'plan', plan: 'The full review.' });
  w.obs().onBusy(false);
  assert.equal(w.runner.result(id).result.text, 'The full review.');

  const f = world();
  const fid = await startOk(f);
  f.obs().onBusy(true);
  f.obs().onEntry({}, 'Let me look at X.');
  f.obs().onEntry({ _failed: true }, null);
  f.obs().onBusy(false);
  assert.equal(f.runner.result(fid).result.state, 'failed');

  // F2: a turn the user stopped is no answer, whatever it narrated before the Stop; a failed outcome is failed.
  const s = world();
  const sid = await startOk(s);
  s.obs().onBusy(true);
  s.obs().onEntry({}, 'I will start by reading the files.');
  s.obs().onBusy(false, 'stopped');
  assert.deepEqual(s.runner.result(sid).result, { id: sid, state: 'stopped', reason: SENTENCES.sessionStopped, sessionId: s.calls.open[0].id });
  assert.equal(s.session().kills, 1, 'the review session is stopped once');

  const e = world();
  const eid = await startOk(e);
  e.obs().onBusy(true);
  e.obs().onEntry({}, 'Partial.');
  e.obs().onBusy(false, 'failed');
  assert.equal(e.runner.result(eid).result.state, 'failed');
  assert.equal(e.runner.result(eid).result.text, undefined);

  const g = world();
  g.activeSessions.delete('caller-id');
  assert.deepEqual(await g.runner.start({ backend: 'pi-native', prompt: 'x' }), { ok: false, error: SENTENCES.callerEnded });
  assert.equal(g.calls.open.length, 0);
});

test('the caller cancels its running review: turn aborted, session stopped once, a cancel reason, and the next review can start (#942)', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'half of it');
  const res = w.runner.cancel(id);
  assert.equal(res.ok, true);
  assert.equal(res.result.state, 'stopped');
  assert.equal(res.result.reason, SENTENCES.cancelled);
  assert.notEqual(SENTENCES.cancelled, SENTENCES.sessionStopped, 'told apart from a stop by the user');
  assert.deepEqual(res.result, w.runner.result(id).result, 'the answer is what reviewResult answers');
  assert.deepEqual(w.calls.aborted, [w.calls.open[0].id]);
  const first = w.session();
  assert.equal(first.kills, 1);
  assert.deepEqual(w.armed(), [], 'the cap timer is cleared');
  w.obs().onBusy(false, 'stopped');
  w.obs().onExit({ exitCode: 0 });
  assert.equal(w.runner.result(id).result.reason, SENTENCES.cancelled, 'the late idle and exit change nothing');
  assert.deepEqual(w.runner.cancel(id), w.runner.result(id), 'a second cancel answers the final state');
  assert.equal(first.kills, 1, 'and stops nothing twice');
  await startOk(w, 'pi-native', 'The right prompt this time.');
});

test('cancelling an ended review changes nothing; a foreign or unknown id answers the result sentence (#942)', async () => {
  const w = world();
  const id = await startOk(w);
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'Looks fine.');
  w.obs().onBusy(false);
  const done = w.runner.result(id);
  assert.equal(done.result.state, 'done');
  assert.deepEqual(w.runner.cancel(id), done);
  assert.deepEqual(w.calls.aborted, []);

  const a = world();
  const theirs = await startOk(a);
  const b = world();
  assert.deepEqual(b.runner.cancel(theirs), { ok: false, error: SENTENCES.unknownId });
  assert.deepEqual(b.runner.cancel('nope'), b.runner.cancel(theirs));
  assert.deepEqual(b.runner.cancel(42), b.runner.cancel(theirs));
  assert.equal(a.runner.result(theirs).result.state, 'running', 'another session cannot cancel it');
  assert.equal(a.session().kills, 0);
});

test('with notifyCaller the caller is told once when its review ends, and the message is moot once the result is fetched (#941)', async () => {
  const w = world({ notifyCaller: true });
  const id = await startOk(w);
  assert.deepEqual(w.calls.told, [], 'nothing while it runs');
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'Looks fine.');
  w.obs().onBusy(false);
  assert.equal(w.calls.told.length, 1);
  const [told] = w.calls.told;
  assert.equal(told.id, 'caller-id');
  assert.match(told.text, new RegExp(`review ${id} .*\\(done\\).*reviewResult`));
  assert.equal(told.wanted(), true, 'still wanted before the agent looked');
  assert.deepEqual(w.calls.rechecked, []);
  w.runner.result(id);
  assert.equal(told.wanted(), false, 'the agent has the final state now');
  assert.deepEqual(w.calls.rechecked, [{ id: 'caller-id', wanted: [false] }], 'a hint about the waiting message goes (#944)');
  w.runner.result(id);
  assert.equal(w.calls.rechecked.length, 1, 'once');
});

test('no message without notifyCaller, after a cancel, when the caller ends, or while the app quits (#941)', async () => {
  const off = world();
  await startOk(off);
  off.obs().onBusy(true); off.obs().onEntry({}, 'x'); off.obs().onBusy(false);
  assert.deepEqual(off.calls.told, []);

  const cancelled = world({ notifyCaller: true });
  const id = await startOk(cancelled);
  cancelled.runner.cancel(id);
  assert.deepEqual(cancelled.calls.told, [], 'the cancel answered the final state itself');

  const gone = world({ notifyCaller: true });
  await startOk(gone);
  gone.runner.release();
  assert.deepEqual(gone.calls.told, []);

  const quitting = world({ notifyCaller: true });
  await startOk(quitting);
  quitting.state.quitting = true;
  quitting.obs().onExit({ exitCode: 0 });
  assert.deepEqual(quitting.calls.told, []);
});

test('waitResult answers when the review ends, or with running when the wait is over; the wait is capped (#941)', async () => {
  const w = world();
  const id = await startOk(w);
  const waiting = w.runner.waitResult(id, 600);
  const timer = w.timers.at(-1);
  assert.equal(timer.ms, 45 * 1000, 'capped at 45 seconds');
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'Done reading.');
  w.obs().onBusy(false);
  const res = await waiting;
  assert.equal(res.result.state, 'done');
  assert.equal(timer.cleared, true);

  const v = world();
  const id2 = await startOk(v);
  const waited = v.runner.waitResult(id2, 5);
  const t2 = v.timers.at(-1);
  assert.equal(t2.ms, 5000);
  t2.fired = true; t2.fn();
  assert.equal((await waited).result.state, 'running');
  assert.equal((await v.runner.waitResult(id2, 0)).result.state, 'running', 'no wait answers at once');
  assert.deepEqual(await v.runner.waitResult('nope', 5), { ok: false, error: SENTENCES.unknownId });
});

// #940: a caller may name a model and an effort the user released for the target.
const CHOOSING = [
  { id: 'claude-native', label: 'Claude (GUI)', options: { permissionMode: 'plan', promptSuggestionsOff: true },
    choices: { model: { option: 'model', releasedBy: 'callerModels' }, effort: { option: 'effort', releasedBy: 'callerEfforts', levels: ['low', 'medium', 'high'] } } },
  { id: 'pi-native', label: 'Pi (GUI)', options: { approvalGate: true } },
];
const RELEASED = { 'claude-native': { model: 'sonnet', callerModels: 'haiku\nsonnet', callerEfforts: 'low\nhigh' } };
const MODELS = [{ id: 'haiku', effortLevels: [] }, { id: 'sonnet', effortLevels: ['low', 'medium', 'high'] }];

test('a released model and effort reach the launch, for this run only; the profile stays (#940)', async () => {
  const w = world({ targets: CHOOSING, stored: RELEASED, models: MODELS });
  const res = await w.runner.start({ backend: 'claude-native', prompt: 'x', model: 'sonnet', effort: 'high' });
  assert.equal(res.ok, true, JSON.stringify(res));
  const { opts } = w.calls.open[0];
  assert.equal(opts.model, 'sonnet');
  assert.equal(opts.effort, 'high');
  assert.equal(opts.permissionMode, 'plan', 'the profile\'s mode is not the caller\'s');
  assert.equal(opts.promptSuggestionsOff, true);
  const listed = w.runner.targets().find((t) => t.id === 'claude-native');
  assert.deepEqual(listed.released, { models: ['haiku', 'sonnet'], efforts: ['low', 'high'] }, 'the caller can see what is released');
});

test('Codex (GUI) as it declares itself: released values start, others are refused, the profile stays (#946)', async () => {
  const targets = require('../src/backends/review-targets').reviewTargets([require('../src/backends/codex-native')], new Set(['codex-native']));
  const models = [{ id: 'gpt-6-luna', effortLevels: ['low', 'high', 'max'] }, { id: 'gpt-6-sol', effortLevels: ['low', 'high', 'max', 'ultra'] }];
  const released = { callerModels: 'gpt-6-luna\ngpt-6-sol\ngone', callerEfforts: 'high\nultra\npersistent' };
  const run = async (args, stored = released) => {
    forgetRunning();
    const w = world({ targets, stored: { 'codex-native': stored }, models });
    const res = await w.runner.start({ backend: 'codex-native', prompt: 'x', ...args });
    return { res, opts: w.calls.open[0] && w.calls.open[0].opts };
  };
  const { res, opts } = await run({ model: 'gpt-6-sol', effort: 'ultra' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual([opts.model, opts.effort, opts.approvalMode, opts.sandbox, opts.approvalsReviewer], ['gpt-6-sol', 'ultra', 'never', 'read-only', 'user']);
  // No model to look the level up for: the release decides, as for the other targets.
  assert.equal((await run({ effort: 'ultra' })).opts.effort, 'ultra');
  for (const [args, re, stored] of [
    [{ model: 'gpt-5.5' }, /not released/], [{ effort: 'low' }, /not released/], [{ model: 'gone' }, /does not offer the model "gone"/],
    [{ model: 'gpt-6-luna', effort: 'ultra' }, /does not take the effort level "ultra"/], [{ effort: 'persistent' }, /has no effort level "persistent"/],
    [{ model: 'gpt-6-luna' }, /not released/, {}], [{ model: 'gpt-6-luna' }, /name a released effort level too/, { ...released, effort: 'ultra' }],
  ]) {
    const r = await run(args, stored);
    assert.match(String(r.res.error), re, JSON.stringify(args));
    assert.equal(r.opts, undefined, 'nothing starts');
  }
});

// #947: what the caller does not name is the value stored for the target, the effort like the model.
for (const [id, option, words] of [['claude-native', 'effort', (l) => l.args.includes('--effort=high')],
  ['pi-native', 'thinking', (l) => l.args[l.args.indexOf('--thinking') + 1] === 'high'], ['codex-native', 'effort', (l) => l.init.effort === 'high']]) {
  test(`${id}: a review and a task launch at the stored effort, and at none when none is stored (#947)`, async () => {
    const native = require(`../src/backends/${id}`);
    const { reviewTargets, taskTargets } = require('../src/backends/review-targets');
    const levels = ['low', 'high'];
    for (const list of [reviewTargets, taskTargets]) {
      const targets = list([native], new Set([id]));
      const launch = async (stored, args = {}) => {
        forgetRunning();
        const w = world({ targets, stored: { [id]: stored }, models: [{ id: 'one', effortLevels: levels }, { id: 'two', effortLevels: levels }] });
        const res = await w.runner.start({ backend: id, prompt: 'x', ...args });
        assert.equal(res.ok, true, JSON.stringify(res));
        const { opts } = w.calls.open[0];
        for (const [k, v] of Object.entries(targets[0].options)) assert.deepEqual(opts[k], v, `the profile's ${k} stays`);
        return { opts, launched: native.buildLaunch({ cwd: '/w', sessionId: 's', options: opts }) };
      };
      const plain = await launch({ model: 'one', [option]: 'high' });
      assert.equal(plain.opts[option], 'high');
      assert.ok(words(plain.launched), JSON.stringify(plain.launched));

      const none = await launch({ model: 'one', [option]: '' });
      assert.equal(option in none.opts, false);
      assert.equal(words(none.launched), false);

      const released = { model: 'one', [option]: 'high', callerModels: 'two', callerEfforts: 'low' };
      assert.equal((await launch(released, { effort: 'low' })).opts[option], 'low', 'the one the caller named wins');
      const model = await launch(released, { model: 'two' });
      assert.deepEqual([model.opts.model, model.opts[option]], ['two', 'high'], 'a chosen model keeps the stored effort');
    }
  });
}

test('a level for sessions only reaches no review and no task, stored or released (#948)', async () => {
  const native = require('../src/backends/codex-native');
  const { reviewTargets, taskTargets } = require('../src/backends/review-targets');
  const models = [{ id: 'one', effortLevels: ['low', 'persistent'] }];
  const stored = { 'codex-native': { model: 'one', effort: 'persistent', callerModels: 'one', callerEfforts: 'low\npersistent' } };
  for (const list of [reviewTargets, taskTargets]) {
    const targets = list([native], new Set(['codex-native']));
    const start = async (args) => {
      forgetRunning();
      const w = world({ targets, stored, models });
      const res = await w.runner.start({ backend: 'codex-native', prompt: 'x', ...args });
      return { res, w, opts: w.calls.open[0] && w.calls.open[0].opts };
    };
    for (const args of [{}, { model: 'one' }]) {
      const { res, opts } = await start(args);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual([opts.model, 'effort' in opts], ['one', false], 'the run is left to the CLI\'s own setting');
    }
    const named = await start({ effort: 'persistent' });
    assert.match(String(named.res.error), /has no effort level "persistent"/);
    assert.equal(named.opts, undefined, 'nothing starts');
    assert.deepEqual(named.w.runner.targets()[0].released.efforts, ['low'], 'the caller is not shown a level it cannot have');
  }
});

test('a stored effort never replaces one the profile sets (#947)', async () => {
  const w = world({ targets: [{ ...CHOOSING[0], options: { ...CHOOSING[0].options, effort: 'low' } }], stored: { 'claude-native': { effort: 'high' } } });
  await startOk(w, 'claude-native');
  assert.equal(w.calls.open[0].opts.effort, 'low');
});

test('without model or effort the stored values decide, released or not (#940)', async () => {
  const w = world({ targets: CHOOSING, stored: RELEASED, models: MODELS });
  await startOk(w, 'claude-native');
  const { opts } = w.calls.open[0];
  assert.equal(opts.model, 'sonnet', 'the stored model');
  assert.equal('effort' in opts, false, 'none stored');
});

test('a value that is not released, not offered or not taken by the model is refused, and nothing starts (#940)', async () => {
  const cases = [
    [{ model: 'opus' }, /not released/],
    [{ effort: 'medium' }, /not released/],
    [{ model: 'haiku', effort: 'high' }, /does not take the effort level "high"/],
    [{ backend: 'pi-native', model: 'haiku' }, /does not let a calling agent choose a model/],
  ];
  for (const [args, re] of cases) {
    const w = world({ targets: CHOOSING, stored: RELEASED, models: MODELS });
    const res = await w.runner.start({ backend: 'claude-native', prompt: 'x', ...args });
    assert.equal(res.ok, false, JSON.stringify(args));
    assert.match(res.error, re);
    assert.equal(w.calls.open.length, 0);
    assert.deepEqual(w.armed(), []);
  }
  const notOffered = world({ targets: CHOOSING, stored: { 'claude-native': { callerModels: 'gone' } }, models: MODELS });
  const res = await notOffered.runner.start({ backend: 'claude-native', prompt: 'x', model: 'gone' });
  assert.match(res.error, /does not offer the model "gone"/);
  const unknown = world({ targets: CHOOSING, stored: RELEASED, models: null });
  assert.equal((await unknown.runner.start({ backend: 'claude-native', prompt: 'x', model: 'haiku' })).ok, true, 'no list to ask: the release decides');
});

test('an effort option the profile sets is never the caller\'s (#940)', async () => {
  const targets = [{ ...CHOOSING[0], options: { ...CHOOSING[0].options, effort: 'low' } }];
  const w = world({ targets, stored: RELEASED, models: MODELS });
  const res = await w.runner.start({ backend: 'claude-native', prompt: 'x', effort: 'high' });
  assert.equal(res.ok, false);
  assert.equal(w.calls.open.length, 0);
});

test('an alias list the backend only fell back to is no list; a stored effort the chosen model does not take is refused; a busy caller is refused at once (#940)', async () => {
  const fallback = world({ targets: CHOOSING, stored: { 'claude-native': { callerModels: 'claude-haiku-4-5' } }, models: 'fallback' });
  assert.equal((await fallback.runner.start({ backend: 'claude-native', prompt: 'x', model: 'claude-haiku-4-5' })).ok, true);

  const stored = { 'claude-native': { ...RELEASED['claude-native'], effort: 'high' } };
  const mismatch = world({ targets: CHOOSING, stored, models: MODELS });
  const res = await mismatch.runner.start({ backend: 'claude-native', prompt: 'x', model: 'haiku' });
  assert.equal(res.ok, false);
  assert.match(res.error, /set in Switchboard; name a released effort level too/);
  assert.equal(mismatch.calls.open.length, 0);

  let asked = 0;
  const busy = world({ targets: CHOOSING, stored: RELEASED, models: MODELS });
  const first = await startOk(busy, 'claude-native');
  busy.ctx.listModels = async () => { asked += 1; return { ok: true, models: MODELS }; };
  const again = await busy.runner.start({ backend: 'claude-native', prompt: 'x', model: 'haiku' });
  assert.match(again.error, new RegExp(first));
  assert.equal(asked, 0, 'no model list is asked for a start the caps refuse');
});

test('a start in another project says that project\'s settings decide, not tools/list (#940)', async () => {
  const access = { check: async () => ({ ok: true, path: '/projects/example/beta' }) };
  const w = world({ targets: CHOOSING, stored: {}, models: MODELS, access });
  const res = await w.runner.start({ backend: 'claude-native', prompt: 'x', project: 'beta', model: 'haiku' });
  assert.equal(res.ok, false);
  assert.match(res.error, /target project's settings decide/);
  const here = world({ targets: CHOOSING, stored: {}, models: MODELS });
  assert.match((await here.runner.start({ backend: 'claude-native', prompt: 'x', model: 'haiku' })).error, /Ask tools\/list/);
});

test('a waiting message is moot, and its hint rechecked, when its result is dropped or the caller ends (#944)', async () => {
  const w = world({ notifyCaller: true });
  await startOk(w);
  w.obs().onBusy(true);
  w.obs().onEntry({}, 'Looks fine.');
  w.obs().onBusy(false);
  w.state.now += 2 * 60 * 60 * 1000;
  w.runner.result('nope'); // any call drops what is past its keep time
  assert.deepEqual(w.calls.rechecked, [{ id: 'caller-id', wanted: [false] }]);

  const gone = world({ notifyCaller: true });
  await startOk(gone);
  gone.obs().onBusy(true);
  gone.obs().onEntry({}, 'Looks fine.');
  gone.obs().onBusy(false);
  gone.runner.release();
  assert.deepEqual(gone.calls.rechecked, [{ id: 'caller-id', wanted: [false] }]);
});
