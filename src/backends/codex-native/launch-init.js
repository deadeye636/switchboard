// backends/codex-native/launch-init.js — what a launch hands to the session's protocol (#734, spec 49 P3).
//
// `codex app-server` takes no thread on its command line: which conversation to open, and how, is said over the pipe. So
// the launch answers it as an `init` object, the spawn path passes it on unread, and `rpc-protocol.js` opens the thread
// with it. Only what the user set is in it; what is not there Codex decides from its own configuration.
'use strict';

const text = (value) => (value === undefined || value === null || value === '' ? null : String(value));

/** @returns {{ cwd, resume, forkFrom, model, effort, approvalPolicy, sandbox, approvalsReviewer, permissionsFixed }} each null where nothing was asked for */
function launchInit({ cwd, resume, sessionId, forkFrom, options } = {}) {
  const opts = options || {};
  const fork = text(forkFrom) || text(opts.forkFrom);
  return {
    cwd: text(cwd),
    // A fork is started FROM a conversation and is not a resume of one, whatever else the launch says.
    resume: !fork && resume ? text(sessionId) : null,
    forkFrom: fork,
    model: text(opts.model),
    effort: text(opts.effort),
    approvalPolicy: text(opts.approvalMode),
    sandbox: text(opts.sandbox),
    // Who answers Codex' approvals: what a review or task profile (`index.js`) names, else the user's option (#990).
    approvalsReviewer: text(opts.approvalsReviewer) || text(opts.whoApproves),
    permissionsFixed: !!text(opts.approvalsReviewer),
  };
}

// A launch whose profile names who answers its approvals is a review or a task (spec 49, "A review or a task on Codex"), and stands on
// all three values. Codex answers the ones in force, which a managed configuration can hold back, so anything else is no start.
const SANDBOX_TYPE = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
function permissionsHold(init, inForce) {
  if (!init.permissionsFixed) return true;
  const { approvalPolicy, approvalsReviewer, sandbox } = inForce || {};
  return approvalsReviewer === init.approvalsReviewer && approvalPolicy === init.approvalPolicy
    && !!sandbox && sandbox.type === SANDBOX_TYPE[init.sandbox];
}

// An ordinary session is not refused over it, but a user who chose who approves is told when Codex keeps someone else (#990).
function reviewerNotice(init, inForce) {
  if (init.permissionsFixed || !init.approvalsReviewer) return null;
  const kept = inForce && inForce.approvalsReviewer;
  if (!kept || kept === init.approvalsReviewer) return null;
  return { level: 'warning', text: init.approvalsReviewer === 'user'
    ? 'Codex did not take "Who approves: You" here, so its automatic reviewer answers the approvals.'
    : 'Codex did not take "Who approves: Codex" here, so its approvals may come to you.' };
}

module.exports = { launchInit, permissionsHold, reviewerNotice };
