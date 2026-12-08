'use strict';
// What the native Codex backend says to app-server and what it takes from it, for `test/codex-app-server-schema.test.js`
// (#734, spec 49 "Regression coverage"). The test walks this list against every schema it has, so a message the backend
// builds and does not register here is not checked: a new builder adds its line in the same step.
//
// Filled from the backend's own builders, never typed by hand, so the list cannot agree with itself while the backend
// does something else.
const { calls, NOTIFICATIONS } = require('../../src/backends/codex-native/rpc-protocol');
const { launchInit } = require('../../src/backends/codex-native/launch-init');

const full = { model: 'm', effort: 'high', approvalMode: 'on-request', sandbox: 'workspace-write' };
const turn = { threadId: 't', turnId: 'u', text: 'hi' };

module.exports = {
  // { name, message: { method, params } } per request or notification the backend sends, at every shape it takes. Whether
  // the experimental half of the protocol is allowed is read off the `initialize` among them.
  sent: [
    ...[['as Codex is configured', {}], ['with every option', full]].flatMap(([how, options]) => [
      { name: `a new thread, ${how}`, message: calls.threadStart(launchInit({ cwd: 'x', options })) },
      { name: `a resume, ${how}`, message: calls.threadResume(launchInit({ cwd: 'x', resume: true, sessionId: 't', options })) },
      { name: `a fork, ${how}`, message: calls.threadFork(launchInit({ cwd: 'x', forkFrom: 't', options })) },
    ]),
    { name: 'the handshake', message: calls.initialize() },
    { name: 'its end', message: calls.initialized() },
    { name: 'a prompt', message: calls.turnStart(turn) },
    { name: 'a prompt with an effort', message: calls.turnStart({ ...turn, effort: 'high' }) },
    { name: 'a steer', message: calls.turnSteer(turn) },
    { name: 'a stop', message: calls.turnInterrupt(turn) },
    { name: 'a stop with nothing running', message: calls.turnInterrupt({ threadId: 't', turnId: null }) },
  ],
  // { name, method, result } per answer to a request of the server's: `method` is the server's.
  answered: [],
  // The notifications the decoder reads.
  notifications: NOTIFICATIONS,
  // The server's requests: `{ asked, refused }`, the ones that become a question and the ones answered with an error.
  // Null until both exist; from then on every request of every schema has to be in one of the two.
  serverRequests: null,
};
