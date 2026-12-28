/**
 * context-tools.js — the agent-facing `context` tool group (#963, spec 56): schemas, argument checks and a pure `run`. No socket,
 * no Electron: the session's own object (src/app/session-context.js `forSession`) arrives as `entry.context`.
 *
 * Neither tool takes a session: a registration knows one, its own.
 */
'use strict';

const UNKNOWN = 'unknown';
const NO_CONTEXT = 'The context tools are not available for this session.';
const FAILED = 'The request could not be completed.';

const CONTEXT_TOOLS = [
  {
    name: 'contextStatus',
    description: 'How full the context of this session is: used tokens, window, percent, the point where the CLI compacts by itself, how old '
      + 'the figures are, and whether you can ask for a compaction. Worth a call before a large step and at the end of a work package, to '
      + 'decide whether to go on, to write a handoff or to compact. The figures only move with a model call, and in some CLIs they lag behind during a turn (see ageSeconds), so do not ask on every step. '
      + '"unknown" means that the value is not known; do not guess it. A subagent gets the figures of the main conversation.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'requestCompaction',
    description: 'Ask Switchboard to compact this session after the running turn. Use it at a sensible point, such as the end of a work '
      + 'package, when contextStatus shows that the next step may not fit. Save what must survive to a file first: a compaction loses detail. '
      + 'The answer says whether it is scheduled; it is not done yet, so end your turn after it. With followUp the work goes on by itself '
      + 'afterwards, without it the session waits for the user. A refusal says why; do not repeat the request.',
    inputSchema: {
      type: 'object',
      properties: {
        followUp: { type: 'string', description: 'Optional. The prompt you want to get after the compaction: what to do next, and which files hold the details. It is marked as written by you, not by the user, and is not sent when the compaction fails.' },
      },
    },
  },
];
const CONTEXT_TOOL_NAMES = CONTEXT_TOOLS.map((t) => t.name);

const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
const ok = (text) => ({ content: [{ type: 'text', text }] });
const known = (v) => (v === null || v === undefined ? UNKNOWN : v);

const RUN = {
  contextStatus(context) {
    const { figures, ageSeconds, canRequest, note } = context.status();
    const f = figures || {};
    return ok(JSON.stringify({
      usedTokens: known(f.usedTokens),
      windowTokens: known(f.windowTokens),
      percent: known(f.percent),
      compactsAtTokens: known(f.compactAtTokens),
      measuredAt: f.at ? new Date(f.at).toISOString() : UNKNOWN,
      ageSeconds: known(ageSeconds),
      compactedSinceMeasured: figures ? f.compacted === true : UNKNOWN,
      ...(f.compacted ? { warning: 'These figures are from before a compaction. The context is smaller now.' } : {}),
      canRequestCompaction: canRequest,
      compactionNote: note,
    }));
  },
  async requestCompaction(context, args) {
    if (args.followUp !== undefined && args.followUp !== null && typeof args.followUp !== 'string') return fail('followUp must be a string');
    const res = await context.requestCompaction({ followUp: args.followUp || '' });
    return res.ok ? ok(res.text) : fail(res.text);
  },
};

/** Run one context tool. Never throws. */
async function run(toolName, args, { context, log } = {}) {
  try {
    if (!Object.prototype.hasOwnProperty.call(RUN, toolName)) return fail(`Unknown tool: ${toolName}`);
    if (!context) return fail(NO_CONTEXT);
    return await RUN[toolName](context, args && typeof args === 'object' ? args : {});
  } catch (err) {
    if (log && typeof log.warn === 'function') log.warn(`[mcp] ${toolName} failed: ${err && err.name}`);
    return fail(FAILED);
  }
}

module.exports = { CONTEXT_TOOLS, CONTEXT_TOOL_NAMES, run, NO_CONTEXT, FAILED };
