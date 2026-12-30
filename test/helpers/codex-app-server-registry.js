'use strict';
// What the native Codex backend says to app-server and what it takes from it, for `test/codex-app-server-schema.test.js`
// (#734, spec 49 "Regression coverage"). The test walks this list against every schema it has, so a message the backend
// builds and does not register here is not checked: a new builder adds its line in the same step.
//
// Filled from the backend's own builders, never typed by hand, so the list cannot agree with itself while the backend
// does something else.
const protocol = require('../../src/backends/codex-native/rpc-protocol');
const { askFor, answerLine, refusal, ASKED, REFUSED } = require('../../src/backends/codex-native/approvals');
const codexNative = require('../../src/backends/codex-native');
const { launchInit } = require('../../src/backends/codex-native/launch-init');

const { calls, NOTIFICATIONS } = protocol;
const full = { model: 'm', effort: 'high', approvalMode: 'on-request', sandbox: 'workspace-write', whoApproves: 'auto_review' };
const images = [{ mimeType: 'image/png', data: 'QUJD' }];
const turn = { threadId: 't', turnId: 'u', text: 'hi' };

// A request of the server's, what a user may answer to the card it becomes, and so every answer that can go out.
const about = { threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 1 };
const form = { properties: {}, type: 'object' };
const NO = { cancelled: true };
const REQUESTS = [
  ['item/commandExecution/requestApproval', { ...about, command: 'x', cwd: '/x' }, [{ value: 'accept' }, { value: 'acceptForSession' }, { value: 'decline' }, { value: 'nonsense' }, NO]],
  ['item/fileChange/requestApproval', about, [{ value: 'accept' }, { value: 'acceptForSession' }, { value: 'decline' }, NO]],
  ['item/permissions/requestApproval', { ...about, cwd: '/x', permissions: { network: { enabled: true }, fileSystem: { write: ['/y'] } } },
    [{ value: 'Allow for this turn' }, { value: 'Allow for this session' }, { value: 'Refuse' }, NO]],
  ['item/tool/requestUserInput', { ...about, startedAtMs: undefined, isBlocking: true, questions: [{ id: 'q', header: 'H', question: 'Which?', options: [{ label: 'A', description: '' }] }] },
    [{ answers: { 'Which?': 'A' }, notes: { 'Which?': 'because' } }, { answers: {}, chat: 'first tell me' }, NO]],
  ['item/tool/requestUserInput', { ...about, startedAtMs: undefined, isBlocking: true, questions: [{ id: 'q', header: 'H', question: 'Key?', isSecret: true }] }, [{ value: 'k' }, NO]],
  ['mcpServer/elicitation/request', { threadId: 't', serverName: 's', mode: 'form', message: 'm', requestedSchema: form, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'x', tool_params: {} } },
    [{ value: 'accept' }, { value: 'decline' }, NO]],
  ['mcpServer/elicitation/request', { threadId: 't', serverName: 's', mode: 'form', message: 'm', requestedSchema: form }, [{ confirmed: true }, { confirmed: false }, NO]],
  ['mcpServer/elicitation/request', { threadId: 't', serverName: 's', mode: 'url', message: 'm', elicitationId: 'e', url: 'https://example.org' }, [{ confirmed: true }, NO]],
];
const requests = REQUESTS.map(([method, params]) => ({ id: 1, method, params }));
const item = { changes: [{ path: 'a', kind: { type: 'add' }, diff: '' }] }; // what a patch is asked about

module.exports = {
  // { name, message: { method, params } } per request or notification the backend sends, at every shape it takes. Whether
  // the experimental half of the protocol is allowed is read off the `initialize` among them.
  sent: [
    ...[['as Codex is configured', {}], ['with every option', full]].flatMap(([how, options]) => [
      { name: `a new thread, ${how}`, message: calls.threadStart(launchInit({ cwd: 'x', options })) },
      { name: `a resume, ${how}`, message: calls.threadResume(launchInit({ cwd: 'x', resume: true, sessionId: 't', options })) },
      { name: `a fork, ${how}`, message: calls.threadFork(launchInit({ cwd: 'x', forkFrom: 't', options })) },
    ]),
    // The two launches of the app's own: what a review and a task start with.
    ...[['a review', codexNative.reviewProfile()], ['a task', codexNative.taskProfile()]].map(([how, { options }]) => (
      { name: `a new thread for ${how}`, message: calls.threadStart(launchInit({ cwd: 'x', options })) })),
    { name: 'the handshake', message: calls.initialize() },
    { name: 'its end', message: calls.initialized() },
    { name: 'a prompt', message: calls.turnStart(turn) },
    { name: 'a prompt with an effort', message: calls.turnStart({ ...turn, effort: 'high' }) },
    ...protocol.MODE_CYCLE.flatMap((mode) => [null, 'high'].map((effort) => (
      { name: `a switch to ${mode}, effort ${effort}`, message: calls.settingsUpdate({ threadId: 't', mode, model: 'm', effort }) }))),
    { name: 'a steer', message: calls.turnSteer(turn) },
    { name: 'a prompt with images', message: calls.turnStart({ ...turn, images }) },
    { name: 'a selected skill', message: calls.turnStart({ ...turn, skill: { name: 'example', path: '/skills/example/SKILL.md' } }) },
    { name: 'an image alone', message: calls.turnStart({ ...turn, text: '', images }) },
    { name: 'a steer with images', message: calls.turnSteer({ ...turn, images }) },
    { name: 'a steer with a selected skill', message: calls.turnSteer({ ...turn, skill: { name: 'example', path: '/skills/example/SKILL.md' } }) },
    { name: 'the conversation so far', message: calls.itemsList({ threadId: 't', cursor: null }) },
    { name: 'its next page', message: calls.itemsList({ threadId: 't', cursor: 'c' }) },
    { name: 'the models', message: calls.modelList() },
    { name: 'the enabled skills', message: calls.skillsList('/project') },
    { name: 'another model', message: calls.modelUpdate({ threadId: 't', model: 'm', effort: null }) },
    { name: 'another model and effort', message: calls.modelUpdate({ threadId: 't', model: 'm', effort: 'low' }) },
    { name: 'a reload of the servers', message: calls.mcpReload() },
    { name: 'a compaction', message: calls.compactStart(turn) },
    { name: 'a stop', message: calls.turnInterrupt(turn) },
    { name: 'a stop with nothing running', message: calls.turnInterrupt({ threadId: 't', turnId: null }) },
  ],
  // { name, method, result } per answer to a request of the server's: `method` is the server's.
  answered: [
    ...REQUESTS.flatMap(([method, params, answers]) => answers.map((answer) => ({
      name: `${method}, answered ${JSON.stringify(answer)}`, method, result: answerLine(askFor({ id: 1, method, params }, { item }), answer).result,
    }))),
    ...ASKED.map((method) => ({ name: `${method}, with no card for it`, method, result: refusal({ id: 1, method }).result })),
  ],
  // The requests those answers were made from, so the test can see that Codex really asks this way.
  requests,
  item,
  // The notifications the decoder reads.
  notifications: NOTIFICATIONS,
  // The server's requests: `{ asked, refused }`, the ones that become a question and the ones answered with an error.
  // Every request of every schema has to be in one of the two.
  serverRequests: { asked: ASKED, refused: REFUSED },
};
