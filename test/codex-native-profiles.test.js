'use strict';
// How a review (spec 39) and a task (spec 41) open on Codex (GUI) (#939, spec 49 "A review or a task on Codex"), driven by the
// real src/app/agent-rpc.js against the stand-in for `codex app-server`: what is sent, and that a Codex which keeps other
// permissions in force ends the start.
const test = require('node:test');
const assert = require('node:assert/strict');

const { start, opened, notices, log, send, until } = require('./helpers/codex-native-harness');
const { launchInit, permissionsHold, reviewerNotice } = require('../src/backends/codex-native/launch-init');
const codexNative = require('../src/backends/codex-native');
const { callerChoicesOf } = require('../src/backends/review-targets');
const PROFILES = [['a review', codexNative.reviewProfile().options], ['a task', codexNative.taskProfile().options]];

for (const [what, options] of PROFILES) {
  test(`${what} opens with its policy, its sandbox and the user as the one who approves`, async (t) => {
    const h = await opened(t, { options });
    const { params } = (await log(h))[2];
    assert.deepEqual([params.approvalPolicy, params.sandbox, params.approvalsReviewer], [options.approvalMode, options.sandbox, 'user']);
  });
}

// #946: the options a run gets are the profile with the caller's released choice beside it (src/app/child-runner.js).
for (const [what, options] of PROFILES) {
  test(`${what} runs on the caller's model and effort, under the same permissions`, async (t) => {
    const h = await opened(t, { options: { ...options, model: 'gpt-6-luna', effort: 'high' } });
    await send(h, 'go');
    const sent = await log(h);
    const { params } = sent.find((m) => m.method === 'thread/start');
    assert.deepEqual([params.model, params.approvalPolicy, params.sandbox, params.approvalsReviewer], ['gpt-6-luna', options.approvalMode, options.sandbox, 'user']);
    assert.equal(sent.find((m) => m.method === 'turn/start').params.effort, 'high');
  });
}

test('only the model and the effort are a caller\'s to pick, from what the user released', () => {
  const choices = callerChoicesOf(codexNative);
  assert.deepEqual([choices.model.option, choices.effort.option], ['model', 'effort']);
  assert.deepEqual(choices.effort.levels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(choices.effort.notForRuns, ['persistent'], 'a session may have it, a run with a time limit may not (#948)');
  for (const [what, options] of PROFILES) for (const c of [choices.model, choices.effort]) assert.equal(c.option in options, false, `${what} fixes ${c.option}`);
  for (const id of ['callerModels', 'callerEfforts']) assert.equal(codexNative.configFields.find((f) => f.id === id).default, '', 'nothing is released by default');
});

const IN_FORCE = { never: { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } },
  untrusted: { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: { type: 'dangerFullAccess' } } };

test('the start holds only where Codex keeps all three values', () => {
  for (const [what, options] of PROFILES) {
    const init = launchInit({ cwd: '/project', options });
    const kept = IN_FORCE[options.approvalMode];
    assert.equal(permissionsHold(init, kept), true, what);
    for (const held of [{ approvalsReviewer: 'auto_review' }, { approvalPolicy: 'on-request' }, { sandbox: { type: 'workspaceWrite' } }, { sandbox: null }]) {
      assert.equal(permissionsHold(init, { ...kept, ...held }), false, `${what}, ${JSON.stringify(held)}`);
    }
    assert.equal(permissionsHold(init, undefined), false, `${what}, a Codex that does not say`);
  }
  assert.equal(permissionsHold(launchInit({ options: { approvalMode: 'never' } }), {}), true, 'an ordinary session is not held to it');
});

test('a review does not start where Codex keeps its automatic reviewer, and says so', async (t) => {
  const h = start(t, { options: PROFILES[0][1] }, { FAKE_IN_FORCE: JSON.stringify({ approvalsReviewer: 'auto_review' }) });
  await until(() => h.exits.length === 1);
  assert.deepEqual(notices(h), [['error', 'Codex did not take the permissions this session has to run with, so it was not started.']]);
});

test('an ordinary session is not held to what Codex keeps, and names no reviewer', async (t) => {
  const h = await opened(t, { options: { approvalMode: 'never', sandbox: 'read-only' } }, { FAKE_IN_FORCE: JSON.stringify({ approvalPolicy: 'on-request' }) });
  assert.equal('approvalsReviewer' in (await log(h))[2].params, false);
});

test('who approves is sent where the user chose it, on a start, a resume and a fork (#990)', () => {
  const { calls } = require('../src/backends/codex-native/rpc-protocol');
  for (const [open, launch] of [['threadStart', {}], ['threadResume', { resume: true, sessionId: 't' }], ['threadFork', { forkFrom: 't' }]]) {
    const sent = (options) => calls[open](launchInit({ cwd: '/w', ...launch, options })).params;
    for (const who of ['user', 'auto_review']) assert.equal(sent({ whoApproves: who }).approvalsReviewer, who, `${open}, ${who}`);
    for (const options of [{}, { whoApproves: '' }]) assert.equal('approvalsReviewer' in sent(options), false, `${open}, nothing chosen`);
  }
});

test('a review and a task keep the user as the one who approves, whatever is stored, and are still held to it', () => {
  for (const [what, options] of PROFILES) {
    const init = launchInit({ cwd: '/project', options: { whoApproves: 'auto_review', ...options } });
    assert.equal(init.approvalsReviewer, 'user', what);
    assert.equal(permissionsHold(init, { ...IN_FORCE[options.approvalMode], approvalsReviewer: 'auto_review' }), false, what);
    assert.equal(reviewerNotice(init, { approvalsReviewer: 'auto_review' }), null, `${what} is refused, not told`);
  }
});

test('an ordinary session starts where Codex keeps another reviewer, and says so once', async (t) => {
  const h = await opened(t, { options: { whoApproves: 'user' } }, { FAKE_IN_FORCE: JSON.stringify({ approvalsReviewer: 'auto_review', sandbox: { type: 'readOnly' } }) });
  assert.equal(h.exits.length, 0);
  assert.deepEqual(notices(h), [['warning', 'Codex did not take "Who approves: You" here, so its automatic reviewer answers the approvals.']]);
  assert.equal(reviewerNotice(launchInit({ options: { whoApproves: 'auto_review' } }), { approvalsReviewer: 'user' }).level, 'warning');
  for (const inForce of [{ approvalsReviewer: 'user' }, {}, undefined]) assert.equal(reviewerNotice(launchInit({ options: { whoApproves: 'user' } }), inForce), null);
  assert.equal(reviewerNotice(launchInit({ options: {} }), { approvalsReviewer: 'auto_review' }), null, 'nothing chosen, nothing to say');
});

test('a resumed task never runs a policy of the user\'s without a sandbox, in either Codex backend', () => {
  const codex = require('../src/backends/codex');
  const task = { resume: true, sessionId: 't', startedAs: 'task' };
  const init = (launch, options) => { const i = codexNative.buildLaunch({ cwd: '/w', ...launch, options }).init; return [i.approvalPolicy, i.sandbox]; };
  assert.deepEqual(init(task, { approvalMode: 'on-request' }), ['on-request', 'workspace-write']);
  assert.deepEqual(init(task, { approvalMode: 'never', sandbox: 'read-only' }), ['never', 'read-only'], 'what the user set stays');
  assert.deepEqual(init(task, {}), [null, null], 'the thread goes on asking about everything');
  assert.deepEqual(init(task, { whoApproves: 'auto_review' }), [null, 'workspace-write'], 'nor Codex\' own reviewer (#990)');
  assert.deepEqual(init(task, { whoApproves: 'user' }), [null, null]);
  assert.deepEqual(init({ ...task, startedAs: null }, { approvalMode: 'on-request' }), ['on-request', null], 'a session of the user\'s own is left alone');
  assert.deepEqual(init({ startedAs: 'task' }, codexNative.taskProfile().options), ['untrusted', 'danger-full-access'], 'the task\'s own start');
  assert.deepEqual(codex.buildLaunch({ ...task, options: { approvalMode: 'on-request' } }).args, ['resume', 't', '-a', 'on-request', '-s', 'workspace-write']);
  assert.equal(require('../src/backends/codex/resumed-permissions').SANDBOX_DEFAULT, codex.configFields.find((f) => f.id === 'sandbox').default);
  const spawn = require('node:fs').readFileSync(require.resolve('../src/app/terminal/spawn.js'), 'utf8');
  assert.match(spawn, /startedAs: spawnKind,/, 'the spawn path says what the session was started for');
});
