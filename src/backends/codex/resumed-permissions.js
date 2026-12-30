'use strict';
// The permissions a session Switchboard started as a task goes on with when it is resumed (#939), for both Codex backends.
//
// Codex keeps a thread's own policy and sandbox and lets a resume replace either alone (measured, spec 49 "A review or a task on
// Codex"). A task's thread has no sandbox, only a policy that asks about everything, so a policy the user has set may not
// replace that without a sandbox: it gets the one the Sandbox field starts with. The same for Codex' own reviewer in the user's
// place (#990, `whoApproves`, an option of Codex (GUI) only).

const SANDBOX_DEFAULT = 'workspace-write';

/** `startedAs` is what the app started the session for ('review', 'task' or null), from the spawn path. */
function resumedPermissions(options, { resume, startedAs } = {}) {
  const opts = options || {};
  const loosened = opts.approvalMode || opts.whoApproves === 'auto_review';
  if (!resume || startedAs !== 'task' || !loosened || opts.sandbox) return opts;
  return { ...opts, sandbox: SANDBOX_DEFAULT };
}

module.exports = { resumedPermissions, SANDBOX_DEFAULT };
