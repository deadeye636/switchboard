// backends/codex/transport-marker.js — how a Codex rollout says it was started over app-server by this app (#734).
//
// Two ways of running Codex share one binary and one session store: the terminal backend in this folder, and a driver
// that speaks `codex app-server`'s JSON-RPC over a pipe (spec 49). A session id can belong to only one row, so the row
// stays THIS backend's (`backendId: 'codex'`) and says how it was started in a field of its own, which the registry's
// `openerFor` turns into the backend that opens it. The same shape as `../claude/transport-marker.js` and
// `../pi/transport-marker.js`, and for the same reason: the scan reconciles per backend.
//
// The marker is the thread's source. `thread/start` and `thread/fork` take a free `threadSource` string, and Codex writes
// it as `thread_source` into the rollout's header line (measured, `docs/backend-formats.md`, "Driving a thread over
// app-server"). It says where the thread was STARTED (#734 E2): a resume in the terminal leaves it, a fork does not
// inherit it and the driver sends it again. `originator` and `source` cannot be the marker: they name the app-server
// client in general. This file is the one place the driver and the parser spell the value.
'use strict';

const THREAD_SOURCE = 'switchboard';
// What the row's `transport` says once the marker was seen — the value the driver declares as `transport`.
const TRANSPORT = 'rpc';

// The transport a `session_meta` payload names, or null when the thread was not started by the driver.
function transportFromHeader(payload) {
  return payload && payload.thread_source === THREAD_SOURCE ? TRANSPORT : null;
}

module.exports = { THREAD_SOURCE, TRANSPORT, transportFromHeader };
