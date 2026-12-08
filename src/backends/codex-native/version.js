// backends/codex-native/version.js — which Codex this backend can drive (#734, spec 49 E3).
//
// 0.151.0 is the first Codex whose conversation can be read in pages without the experimental capability
// (`scripts/measure-codex-app-server-schema.js`). Turns complete from 0.144.0 on, and that older bound is the server's: a
// version gets only some models, and the list moves. So a turn the server refuses on a newer Codex is passed on in its
// own words rather than guarded here.
//
// How and when it is asked is `../cli-version.js`.
'use strict';

const { createVersionGate } = require('../cli-version');

const gate = createVersionGate([0, 151, 0]);

/** The sentence for a Codex that is too old, or null. A version that could not be read says nothing about the install. */
function refusalFor(version) {
  if (!version || !gate.olderThan(version)) return null;
  return `Codex (GUI) needs Codex ${gate.MIN_VERSION.join('.')} or newer; ${version.join('.')} is installed.`;
}

module.exports = { ...gate, refusalFor };
