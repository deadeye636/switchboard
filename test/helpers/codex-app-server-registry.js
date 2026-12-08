'use strict';
// What the native Codex backend says to app-server and what it takes from it, for `test/codex-app-server-schema.test.js`
// (#734, spec 49 "Regression coverage"). The test walks this list against every schema it has, so a message the backend
// builds and does not register here is not checked: a new builder adds its line in the same step.
//
// Filled from the backend's own builders, never typed by hand, so the list cannot agree with itself while the backend
// does something else. Empty until there is one.
module.exports = {
  // { name, message: { method, params } } per request or notification the backend sends, at every shape it takes. Whether
  // the experimental half of the protocol is allowed is read off the `initialize` among them.
  sent: [],
  // { name, method, result } per answer to a request of the server's: `method` is the server's.
  answered: [],
  // The notifications the decoder reads.
  notifications: [],
  // The server's requests: `{ asked, refused }`, the ones that become a question and the ones answered with an error.
  // Null until both exist; from then on every request of every schema has to be in one of the two.
  serverRequests: null,
};
