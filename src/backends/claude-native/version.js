// backends/claude-native/version.js — which Claude Code this backend can drive (#660).
//
// The oldest Claude Code this backend was measured against. The control half of the protocol (approvals over
// stdio, the `priority` of a queued line, `conversation_reset`) is documented mainly by the SDK's source and
// changes without notice, so an older CLI is refused at launch rather than half-working. It is checked on
// `--version`, not on the capability list the stream carries: that list first appears in the `system/init` of
// the first turn (measured), which is after the user's first message has already gone out.
//
// How and when it is asked is `../cli-version.js`.
'use strict';

const { createVersionGate } = require('../cli-version');

module.exports = createVersionGate([2, 1, 283]);
