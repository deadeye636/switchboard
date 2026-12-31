// backends/claude-native/rpc-protocol.js — Claude Code's stream-json protocol, spoken in Claude's words and
// answered in neutral ones (#660).
//
// `claude -p --input-format stream-json --output-format stream-json` takes one JSON line per user turn or
// control request on stdin and writes messages, stream events and control traffic to stdout. This file is the
// only place that knows what those lines mean. What leaves it is the app's own vocabulary — the ops
// `src/app/agent-rpc.js` moves and the conversation view draws, listed at the top of
// `../pi-native/rpc-protocol.js` — so neither the core nor the renderer learns a Claude event name.
//
// The entries are Claude's own transcript lines (`{ type: 'user'|'assistant', uuid, message }`), which the
// Message History viewer already draws, so a live session and its history look the same and there is no
// second mapping of Claude's message format.
//
// What the protocol does that decides the code below, all measured against Claude Code 2.1.283 rather than
// read off the SDK's source:
//
//   1. A turn line is never answered. The core writes it and takes the write as the turn's start
//      (`sendAcknowledged: false`), and `result` is its end.
//   2. A turn the core did not write still starts: a line queued behind a running turn runs after that
//      turn's `result` with nothing written in between. Every turn opens with a `system/init`, so that is
//      the busy edge for it — for a turn the core wrote, the core has already said busy and this repeats it.
//   3. The user's own line comes back only with `--replay-user-messages`, and it comes back when its turn
//      STARTS, not when it was written — so a queued follow-up is drawn where it ran, not where it was typed.
//   4. Each finished content block arrives as an `assistant` line of its own, under the uuid the transcript
//      gives the same line. So the uuid is the entry's key, unique for the conversation, and the streamed
//      partial is emptied as each block lands rather than when the model's message ends.
//   5. `/clear` answers with `conversation_reset` and then continues under a new session id; `/compact`
//      keeps the id. The id is read off every line, so either move — and a `--fork-session` launch, whose
//      first line names the fork — reaches the core as one `identity` op.
//   6. A local slash command (`/cost`, `/context`, `/login`) answers with an assistant line whose model is
//      `<synthetic>` and an ordinary `result`. It is an entry like any other, NOT a `localCommand` op — that
//      op is a `!` shell line of the core's own and is dropped for an id the core did not start.
//      The TRANSCRIPT writes the same output differently (#681, measured on 2.1.283 with `/cost`): a
//      `type: 'system'`, `subtype: 'local_command'` line whose top-level `content` is the text wrapped in
//      `<local-command-stdout>`, under the SAME uuid as the synthetic assistant line. The typed command is a
//      user line of `<command-name>` markup the stream does not replay. So an attach turns that system line
//      into the entry the stream sent (`localCommandEntry`), and the key matches without a second mapping.
//   7. A tool that needs an approval asks over the control channel (`control_request`, `can_use_tool`) only
//      with `--permission-prompt-tool stdio`. The answer echoes the tool's input back as `updatedInput`, which
//      is why `answerCommand` is handed the question it answers. A request the CLI withdraws
//      (`control_cancel_request`) must not be answered.
//   8. Stop (`interrupt`) is answered at once and ends the running turn with an ordinary `result` whose
//      subtype is `error_during_execution`, `is_error` set and a diagnostic line as its `errors` — the same
//      shape a turn that really failed has. So the decoder hears what the core wrote (`noteSent`) and reads
//      that result, when it follows a Stop, as the stop it is. The session takes the next turn as usual.
//   9. Three kinds of approval (#661), all `can_use_tool`:
//      - An ordinary tool may carry `permission_suggestions` — only when no rule of the user's matched
//        (measured: a Bash call under an `ask` rule carried none, a Write carried `setMode acceptEdits` for
//        the session, `mkdir` carried an allow rule for `localSettings` beside two for the session). Handed
//        back as `updatedPermissions`, the CLI applies them — a `localSettings` rule by writing it into the
//        project's `.claude/settings.local.json` itself (#674, measured).
//        In auto mode (measured on 2.1.285) the CLI asks for a PERMISSION only where an `ask` rule matches:
//        everything else runs or is refused by the classifier without a question (`denied by the Claude Code
//        auto mode classifier`, a tool result, never a request) — `cd <dir>; git log …` included. Such an ask
//        carries no suggestions, and says why instead: a plain match `decision_reason_type: 'rule'`; a compound
//        command `matched_ask_rule` ({ source, tool_name, rule_content }), `decision_reason_type: 'other'` and a
//        `decision_reason` sentence (about the `cd` before a git command). `askReason` turns that into `reason`.
//      - `AskUserQuestion` is a question, not a permission. Its answer is an allow whose `updatedInput`
//        carries `answers: { <question>: <text> }`; a multi-select answer is the labels joined with ", ",
//        and any text is taken as a free answer (both measured). The line with the call's result carries the
//        questions, the answers and the annotations back (`tool_use_result` here, `toolUseResult` in the
//        transcript, same uuid; measured on 2.1.289), and both paths draw them as the user's entry (#724).
//      - `ExitPlanMode` carries the plan as markdown and NO permission suggestions. Approving is a plain
//        allow (the session goes back to its mode before planning); "keep planning" is a deny with
//        `interrupt: true`, which ends the turn with the same `error_during_execution` result a Stop gets —
//        so `noteSent` reads that answer the way it reads a Stop.
//  10. A skill the MODEL loads (#710, measured on 2.1.284): the `Skill` call's result is one line ("Launching
//      skill: <name>"), and the skill's whole text follows as a user line of its own. On the stream that
//      line carries `isSynthetic: true` and nothing that names the call; in the transcript the same uuid
//      carries `isMeta: true` and `sourceToolUseID`. It is drawn as more output of that `Skill` call
//      (`skillTextEntry`), which a tool block shows collapsed, never as a user entry. A skill the USER types
//      (`/<name>`) streams only the command line. Its text is in the transcript, as an `isMeta` line with no
//      `sourceToolUseID`, and stays out there too: drawing it on a reopen alone would make the reopened view
//      differ from the live one, so the command line is all either path shows.
//  11. A compaction (#712, measured on 2.1.284 with `/compact`): `system/compact_boundary`, then the summary
//      the model goes on from as a user line with `isSynthetic: true`, then the command's played-back output
//      ("Compacted", `isReplay: true`) and an ordinary `result`. The transcript keeps the summary under the
//      same uuid with `isCompactSummary` and `isVisibleInTranscriptOnly`, and no `isMeta`. Both paths draw it
//      as a `transcript-meta` note with the text folded in (`compactSummaryEntry`), the shape pi-native gives
//      Pi's own summary, never as a user message.
//  12. A local command is NOT played back (#718, measured on 2.1.284 with `/mcp`, `/cost`, `/context` and
//      `/compact`): the typed line never comes back, with or without `--replay-user-messages`. `/mcp` and
//      `/context` answer `system/init`, the `<synthetic>` line and a `result`; `/compact` sends its
//      `system/status` lines even BEFORE the `init`. So the decoder keeps the turn lines the core wrote
//      (`noteSent`) and draws a `/` line itself, as the user's entry, in front of the first thing its turn
//      shows, unless the turn played it back first (a skill the user types is). A line written while the
//      session is idle is the next turn's, since the core holds a prompt while a turn runs (#702); one written
//      during a turn (a follow-up) waits for its own turn. A turn that ends in nothing but a failure or a Stop
//      still draws its line, in front of that notice, and a replay that comes after the line was drawn is not
//      drawn again. The drawn entry has no uuid, because the stream names none: an attach reads the
//      transcript's own `<command-name>` line in its place. Not covered: a turn nothing of ours started (a
//      background task's) while a follow-up waits in the CLI takes that follow-up's place here, so a `/`
//      follow-up in that window is left to the view's pending line.
//  13. `/mcp` over the pipe prints one line and sends the user to the terminal for the rest. The control
//      request `mcp_status` answers a row per server (#719, measured on 2.1.284): `name`, `status` (`pending`
//      right after the start, then `connected`, `needs-auth`, `failed` or `disabled`), `error` for a failed one,
//      `serverInfo`, `tools`, `scope`, `source` and the server's `config`. So a bare `/mcp` is answered by the
//      app from that request (`appCommandOp`, `serversCommand`, `serverList`) and never written as a turn. The
//      `config` is never passed on: its URL, arguments, environment and headers may carry secrets, and a
//      failed server's `error` loses the credentials, query and fragment of any URL it names. Only a line sent
//      from the view reaches `appCommandOp`: `/mcp` typed in as keys (a trigger, a launcher) is a turn.
//      The servers are MANAGED from there too (#728, measured on 2.1.285 against an isolated config home):
//      `mcp_reconnect { serverName }` restarts a server (new process) and answers its failure as text ("Server
//      not found: x", a failed server's own error, "… is disabled — enable it (mcp_toggle) before reconnecting");
//      `mcp_toggle { serverName, enabled }` disables and enables, and it PERSISTS per project — it writes
//      `disabledMcpServers` into the project's entry of Claude's user config, a fresh process in that project
//      starts with the server disabled, a terminal session included — so the view asks first;
//      `mcp_authenticate { serverName }` answers `{ authUrl, requiresUserAction, callbackExpected, callbackPort,
//      … }` for a remote OAuth server and listens on that localhost port for the browser's redirect, and refuses
//      a stdio server; `mcp_oauth_callback_url { serverName, callbackUrl }` takes a redirect the browser could
//      not deliver; `mcp_clear_auth { serverName }` signs out of an http/sse server. None of them pushes a state
//      change on the stream, so the view asks `mcp_status` again. `tools` in `mcp_status` carries names and the
//      read-only/destructive hints only, no descriptions.
//  14. A `!` line (#786). The protocol has no shell command: over the pipe `!ls` is a prompt like any other, and
//      the model answers it. So a `!` line typed into the view is the app's (`appCommandOp` answers `shell`), the
//      core runs it in the project's shell (`src/app/agent-shell.js`) and draws it, and the next turn carries it:
//      `sendCommand` puts the caveat, `<bash-input>` and `<bash-stdout>`+`<bash-stderr>` the terminal interface
//      writes as lines of their own (measured on 2.1.285) in front of the prompt, as text blocks of its content.
//      A line no prompt took goes out alone once the session is idle (#788): `sendCommand` gets an empty text and
//      writes the blocks only, and the decoder has no prompt to draw for that turn.
//      A `/` line does not carry them (`carriesShellLines`) — Claude would no longer read it as a command — so
//      they wait for the next prompt, or for their own turn once the session is idle (#788). Such a turn is NOT played back (measured on 2.1.296 with
//      `--replay-user-messages`: no `user` line at all), so the decoder draws its prompt itself, the way
//      it draws a `/` line (point 12), and drops the blocks from a replay should one come. The transcript keeps
//      the whole line, and an attach turns its blocks into the same `local-command` entries the view drew. A `!!` line is not a shell line here and goes to the
//      model as typed: in Pi's terminal it means "keep the output out of the context", and this path exists to
//      put it in — the same reason pi-native refuses it.
//  15. A steer that waits can be taken back (#995, measured on 2.1.358 with this backend's flags, on Haiku). A user line
//      with a `uuid` is answered by `command_lifecycle` lines naming it (`command_uuid`): `queued` at once; `started`
//      right behind its replay, which carries the same uuid; `completed` at the turn's end. The control request
//      `cancel_async_message` with that uuid answers `{ cancelled: true }` before delivery, behind a `cancelled` line,
//      and the model never sees the text; after delivery it answers `{ cancelled: false }`. Other waiting steers stay.
//      A Stop leaves a waiting steer in the queue (`still_queued` in its answer), and it then starts a turn of its own:
//      `started`, `system/init`, and the replay later. Only a steer carries a uuid here (and the warm turn, spec 45).
'use strict';

// IMAGE_INPUT is the images a turn may carry (#662), shared with pi-native because both answer to the same
// limits; re-exported below, where the descriptor takes it from.
const crypto = require('crypto');
const { neutralToConfig } = require('../claude/mcp-inject');
const { parseSpec, windowFor } = require('../claude/model-windows');
const { EDIT_PATH_FIELD } = require('../claude/change-events');
const { textOf, argsFromText, oneLineDescription, safeError, NOTICES, IMAGE_INPUT } = require('../rpc-shared');
// Claude's slash-command grammar, from Claude's own reader — one copy of it, beside the transcript format
// it belongs to (#229, #680).
const { isUsersPrompt, shellPreface, shellPrefaceBlocks, shellOutputText } = require('../claude/session-reader');
// Claude's injected lines as neutral entries — one copy, shared with the history viewer (#705).
const {
  plainUserText, subagentIdOf, kindOfTool, isTaskNotification, taskNoticeEntry, isPeerMessage, peerReportEntry, displayedLine,
  localCommandEntry, taskOutputFileOf, questionAnswerEntry, noteReadCalls, stampDocuments, isNoResponseLine,
} = require('../claude/transcript-view');

// The answers an approval card offers. "For this session" only where the CLI suggested something for the
// session (point 9). "In this project" only where it suggested an allow rule for the project's LOCAL settings
// (#674, which narrowed #661 E17): Claude writes that rule into `.claude/settings.local.json` itself, and a
// suggestion for the shared project settings or the user's settings is still not offered — one click must not
// change the rules for a whole team or for every project on the machine.
const ALLOW = 'allow';
const ALLOW_SESSION = 'allow-session';
const ALLOW_PROJECT = 'allow-project';
const REFUSE = 'deny';

// The two answers of a plan (point 9). No "approve and accept edits": measured working, left out by the
// owner's decision (#661 E16).
const APPROVE_PLAN = 'approve';
const KEEP_PLANNING = 'keep';

// What Claude is told when the user refuses a tool. The model reads it, so it says what happened.
const REFUSED_MESSAGE = 'The user refused this tool call in Switchboard.';
const KEEP_PLANNING_MESSAGE = 'The user wants to keep planning. Stay in plan mode and wait for their next message.';
const UNANSWERED_MESSAGE = 'The user dismissed the question without answering it.';

// The decline "Chat about this" sends (#704), worded as the CLI's own (read from 2.1.283) with the text the user
// wrote added after it.
function clarifyMessage(questions, answers, notes, text) {
  const lines = questions.map((q) => {
    const out = [`- "${q.question}"`, answers[q.question] ? `  Answer: ${answers[q.question]}` : '  (No answer provided)'];
    const note = typeof notes[q.question] === 'string' ? notes[q.question].trim() : '';
    if (note) out.push(`  User notes: ${note}`);
    return out.join('\n');
  });
  return [
    'The user wants to clarify these questions.',
    'This means they may have additional information, context or questions for you.',
    'Take their response into account and then reformulate the questions if appropriate.',
    '',
    'Questions asked:',
    ...lines,
    '',
    'What the user wrote:',
    text,
  ].join('\n');
}

// Claude's own tools that ask the user something rather than asking to do something (point 9).
const QUESTION_TOOL = 'AskUserQuestion';
const PLAN_TOOL = 'ExitPlanMode';

// A stream event, a message or a result that belongs to a subagent's own conversation carries the tool call
// that started it. Those are the subagent's, drawn under that call by Claude's history reader, not turns of
// this conversation.
const ofSubagent = (msg) => !!(msg && msg.parent_tool_use_id);

// The questions of an `AskUserQuestion` call as the card draws them, or [] when the input is not that shape.
function questionsOf(input) {
  const list = input && Array.isArray(input.questions) ? input.questions : [];
  const out = [];
  for (const q of list) {
    if (!q || typeof q.question !== 'string' || !q.question) continue;
    const options = (Array.isArray(q.options) ? q.options : [])
      .filter(o => o && typeof o.label === 'string' && o.label)
      // `preview` is the text graphic an option may carry (a mock-up, a diagram, a code excerpt), drawn beside
      // the list for the option in focus, as the CLI does (#704). Plain text, never markup.
      .map(o => ({
        label: o.label,
        description: typeof o.description === 'string' ? o.description : '',
        ...(typeof o.preview === 'string' && o.preview ? { preview: o.preview } : {}),
      }));
    out.push({ question: q.question, header: typeof q.header === 'string' ? q.header : '', options, multiSelect: q.multiSelect === true });
  }
  return out;
}

// The suggestions an approval may hand back for "this session": only those whose destination IS the session.
// One naming a settings file would outlive the session and write a file of the user's (#661 E17).
function sessionPermissions(suggestions) {
  return (Array.isArray(suggestions) ? suggestions : []).filter(s => s && typeof s === 'object' && s.destination === 'session');
}

// The suggestions "in this project" hands back (#674): allow rules for the project's local settings, nothing
// else. Measured on 2.1.283: handed back as `updatedPermissions`, Claude wrote `Bash(mkdir -p <dir>)` into
// `.claude/settings.local.json`, and a new session ran that command without asking while a different one
// still asked.
function projectPermissions(suggestions) {
  return (Array.isArray(suggestions) ? suggestions : []).filter(s => s && typeof s === 'object'
    && s.destination === 'localSettings' && s.type === 'addRules' && s.behavior === 'allow'
    && Array.isArray(s.rules) && s.rules.length);
}

// The button names what it allows, because the rule outlasts the session: the command for a rule with
// content, the tool for a rule without.
const rulesOf = (permissions) => permissions.flatMap(p => p.rules).filter(r => r && typeof r.toolName === 'string' && r.toolName);
// A rule as Claude spells it in its settings: `Tool(content)`, or the bare tool for a rule without content.
const ruleText = (r) => (typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
function projectLabel(permissions) {
  const rules = rulesOf(permissions);
  if (rules.length !== 1) return 'Always allow these in this project';
  const r = rules[0];
  // A rule without content allows every call of the tool, and the button says so.
  if (!(typeof r.ruleContent === 'string' && r.ruleContent)) return `Always allow every ${r.toolName} call in this project`;
  // A Bash rule reads best as the command alone; any other tool's content (a domain, a path glob) says nothing
  // without the tool, so it is shown the way the settings file spells it.
  const what = r.toolName === 'Bash' ? r.ruleContent : ruleText(r);
  return `Always allow “${what.length > 60 ? what.slice(0, 57) + '…' : what}” in this project`;
}
// Where the rule lands and how it is taken back — the app does not show it again once it is written. The full
// rule leads, because the label may have cut a long command short.
function projectNote(permissions) {
  return `Rule: ${rulesOf(permissions).map(ruleText).join(', ')}. Claude Code writes it into .claude/settings.local.json in the project. Remove it there, or with /permissions in Claude.`;
}

// WHY Claude asks, in words, for the card (point 9 above). Measured on 2.1.285 in auto mode: a call that
// matches an `ask` rule is asked with `decision_reason_type: 'rule'` and, for a compound command, a
// `matched_ask_rule` naming the rule and the settings it came from, plus a `decision_reason` sentence of
// Claude's own; such a call carries no `permission_suggestions`, since an ask rule wins over every allow. The
// compound one's type was `'other'` and its sentence was about the `cd` before a git command — yet the same
// `cd <dir>; git log …` without a matching rule was not asked at all, so the rule is what asked and leads.
// Only `projectSettings` was measured as a source; the other names are Claude's own setting sources, and one
// this table does not know is named in brackets as Claude spelled it. The "nothing lasting" sentence is said
// only where the card really offers nothing lasting — a request carrying suggestions as well was not measured.
const RULE_SOURCES = {
  projectSettings: 'in the project’s .claude/settings.json',
  localSettings: 'in the project’s .claude/settings.local.json',
  userSettings: 'in your user settings',
  policySettings: 'in the managed policy settings',
  cliArg: 'passed on the command line',
  session: 'set for this session',
};
const NOTHING_LASTING = 'An ask rule wins over every allow, so there is no lasting allow to offer.';
function askReason(r, offersLasting) {
  const parts = [];
  const rule = r.matched_ask_rule && typeof r.matched_ask_rule === 'object' ? r.matched_ask_rule : null;
  if (rule && typeof rule.tool_name === 'string' && rule.tool_name) {
    const text = ruleText({ toolName: rule.tool_name, ruleContent: rule.rule_content });
    const where = RULE_SOURCES[rule.source] || (typeof rule.source === 'string' && rule.source ? `(source: ${rule.source})` : '');
    parts.push(`Asked because of the “ask” rule ${text}${where ? ' ' + where : ''}.`);
  } else if (r.decision_reason_type === 'rule') {
    parts.push('Asked because one of your permission rules says to ask.');
  }
  if (parts.length && !offersLasting) parts.push(NOTHING_LASTING);
  if (typeof r.decision_reason === 'string' && r.decision_reason.trim()) parts.push(`Claude Code: ${r.decision_reason.trim()}`);
  return parts.join(' ');
}

// What "for this session" actually allows, in the button's own words. A mode switch reaches every later call,
// not just this one — `acceptEdits` lets every edit through for the rest of the session — and a card that only
// said "allow for this session" would hide that. Claude's own terminal words the same suggestion this way.
const MODE_LABELS = {
  acceptEdits: 'Allow all edits for this session',
  bypassPermissions: 'Allow everything for this session',
  plan: 'Switch to plan mode for this session',
};
function sessionLabel(permissions) {
  const mode = permissions.find(p => p.type === 'setMode');
  if (mode && MODE_LABELS[mode.mode]) return MODE_LABELS[mode.mode];
  if (permissions.length && permissions.every(p => p.type === 'addRules')) return 'Always allow this for this session';
  return 'Allow for this session';
}

// One stream line as the entry the viewer draws: Claude's own shape, and the uuid the transcript has for it.
// A typed line as it is compared with what the stream plays back (point 12): whitespace runs are one space, and
// the ends are trimmed — a completion leaves `/mcp ` behind it.
const normText = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
// How many written lines wait for their turn at most. Follow-ups queue behind a turn one per press; a count
// past this is a miscount, and the oldest line is the one least likely to still be coming.
const DUE_CAP = 16;

function entryOf({ type, uuid, timestamp, message }) {
  return {
    type,
    uuid: typeof uuid === 'string' ? uuid : undefined,
    timestamp: typeof timestamp === 'string' ? timestamp : new Date().toISOString(),
    message,
  };
}

// --- background tasks (#691) ---
//
// Measured on 2.1.283 (spec 32, "Background tasks and session figures"): a background shell or agent is
// reported as `system` lines — `background_tasks_changed` with the whole running list, `task_started`,
// `task_updated`, `task_notification` — and when one ends Claude starts a turn of its own and puts a user line
// into the conversation whose `origin.kind` is `task-notification` and whose text is a block of tags. What
// leaves this file is the app's own vocabulary: a `tasks` op with the running list, and a `task-notice` entry
// in place of that user line.

const kindOfTaskType = (t) => (t === 'local_bash' ? 'shell' : t === 'local_agent' ? 'agent' : 'task');

// Where a background shell writes its output, as the tool result that started it says (measured: "Command
// running in background with ID: <id>. Output is being written to: <path>"). The notification names the same
// file when the task ends; this is what makes it readable while the task still runs.
const OUTPUT_PATH = /Output is being written to: (.+?\.output)\b/;

// A task notice carries the file on `_task.outputFile` (#725). The core reads it, decides whether there is output
// to offer, and takes it off before the view sees the entry — the view never names a path. The transcript has the
// same two places the stream has (the tool result and the notification), so a card read back after a restart can
// still open its output.
function withOutputFile(entry, file) {
  entry._task.outputFile = file || null;
  return entry;
}

// The text a `Skill` call loaded, as more output of that call (point 10): a tool result for the same id,
// holding the call's own one-line result and the skill's text after it, so the view redraws the call's block
// with it and the line never becomes a user entry. Under the line's own uuid, which stream and transcript
// share. `null` for a line that is not plain text.
function skillTextEntry(line, toolUseId, launched) {
  const text = plainUserText(line && line.message);
  if (text == null || !toolUseId) return null;
  const content = launched ? `${launched}\n\n${text}` : text;
  return entryOf({ type: 'user', uuid: line.uuid, timestamp: line.timestamp,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } });
}

// A compaction's summary (point 11) as the neutral note pi-native draws for Pi's own: a label, and the text
// the model continues from folded into its details. Under the line's own uuid, which stream and transcript
// share. `null` for a line that is not plain text.
function compactSummaryEntry(line) {
  const text = plainUserText(line && line.message);
  if (text == null) return null;
  return {
    type: 'transcript-meta',
    uuid: typeof line.uuid === 'string' ? line.uuid : undefined,
    timestamp: typeof line.timestamp === 'string' ? line.timestamp : new Date().toISOString(),
    icon: 'i',
    label: 'Compaction summary',
    detail: '',
    content: text,
  };
}

/**
 * One decoder per running session: it holds the assistant message being streamed and the session id the
 * CLI last named. `decode(line)` takes one parsed stdout record and answers the ops it amounts to.
 */
function createDecoder() {
  // The content blocks of the model message being streamed, by the index the stream gives them. A block that
  // finished has already arrived as an `assistant` line and been taken out (point 4 above).
  let partial = null;
  let sessionId = null;
  // A Stop — or an answer that interrupts, "keep planning" — went out and the turn it ended has not ended
  // yet (points 8 and 9 above). Holds the sentence that result is drawn as. Cleared by the result that ends
  // that turn, and by a turn starting — a Stop sent while nothing ran ends nothing, and must not turn the
  // next turn's real failure into "Stopped.".
  let stopping = null;
  // Whether `stopping` came from a Stop (an `interrupt`) rather than an answer that interrupts.
  let stoppingByStop = false;
  // Background tasks (#691). `running` is the list Claude last sent, in its order, enriched from
  // `task_started` and from the call that started each one. The rest outlives a task's end: which kind a call
  // was (for the notice that arrives after it), what it ran, and where each task wrote its output.
  let running = [];
  // A FOREGROUND agent (#768) is never in that list, but gets a `task_started` with `is_backgrounded: false` and a
  // `task_updated` that ends it (measured). Kept here from the one to the other, in start order, so it is counted
  // beside the background tasks while it runs.
  let foreground = [];            // [{ id, kind: 'agent', description }]
  const liveAgents = new Set();   // agent task ids whose start has been reported and whose end has not (#769)
  const started = new Map();      // task id -> { toolUseId, description, detail, startedAt }
  const toolKinds = new Map();    // tool_use id -> 'shell' | 'agent' | 'task'
  const readCalls = new Map();    // tool_use id -> { file_path, pages } of a Read (#755)
  const toolDetails = new Map();  // tool_use id -> the command a shell ran, or an agent's type
  const toolOutputs = new Map();  // tool_use id -> the output file its tool result named
  const taskOutputs = new Map();  // task id -> the output file
  const noticed = new Set();      // task ids whose end has been drawn
  // Tasks a SUBAGENT started inside its own run (#771). Measured on 2.1.293: their `task_started` carries
  // `owned_by_subagent: true` and the running list names the agent as `parent_task_id` (taken only when it
  // names an agent live here), while the
  // `task_notification` says neither and has no `parent_tool_use_id`. Their end is the subagent's business and
  // draws no card here; the parent's transcript holds no line for them either, only a queue entry.
  const subagentTasks = new Set();
  // Point 10: the `Skill` calls seen, and the results that arrived and still wait for their text. The synthetic
  // line holding a skill's text names no call, so it takes the oldest result still waiting — in the order the
  // results came, which is the one measured for a single call; parallel calls are assumed to keep it. A failed
  // call waits for nothing, and a new model line or the turn's end drops what is still waiting.
  const skillCalls = new Set();
  let skillResults = [];          // [{ id, output }]
  // Point 11: a compaction just ended, and the synthetic line after it is the summary the model goes on from.
  let summaryNext = false;
  // Point 12: the turn lines written and not yet drawn, oldest first, as the text the user typed. `armed` is
  // set while the turn that runs (or starts next) has not drawn the line that started it; `inTurn` tells a
  // line written to an idle session from a follow-up written during a turn.
  let due = [];
  let armed = false;
  let placed = false;
  let inTurn = false;
  // The `/` line drawn here for the running turn, so a replay of it that comes after all (a skill the user
  // typed, behind a notice or a task's card) is not drawn a second time.
  let drawn = null;
  // The written lines that carried shell lines (point 14). Claude does not play such a turn back either
  // (measured on 2.1.296), so it is drawn here like a `/` line.
  const carrying = new Set();

  const matches = (sent, played) => sent === played || played.startsWith(`${sent} `) || sent.startsWith(`${played} `);
  const isPrompt = (o) => o.op === 'append' && o.entry && o.entry.prompt;
  const playedText = (o) => normText(textOf(o.entry.message && o.entry.message.content));

  // Point 12: the first thing a turn shows settles the line that started it. A played-back prompt is that line
  // drawn by the stream; anything else, in front of a `/` line that was never played back, gets the line drawn
  // here first. A plain line always comes back, so it waits for its replay.
  function placeCommand(ops) {
    if (drawn) {
      const again = ops.findIndex(o => isPrompt(o) && matches(drawn, playedText(o)));
      if (again >= 0) { drawn = null; ops = [...ops.slice(0, again), ...ops.slice(again + 1)]; }
    }
    if (!due.length) return ops;
    // A follow-up Claude folded into the running turn is played back there: it is drawn, and no longer due.
    if (!armed) {
      for (const o of ops) {
        if (!isPrompt(o)) continue;
        const at = due.findIndex(t => matches(t, playedText(o)));
        if (at >= 0) due.splice(at, 1);
      }
      return ops;
    }
    const i = ops.findIndex(o => o.op === 'append' || o.op === 'notice');
    if (i < 0) return ops;
    const first = ops[i];
    if (isPrompt(first)) {
      const played = playedText(first);
      const at = due.findIndex(t => matches(t, played));
      // The line this turn ran, and every older one with it: what was written before it has had its turn.
      // A replay that matches nothing written still started this turn; the oldest line is the one it ran.
      due.splice(0, at >= 0 ? at + 1 : 1);
      armed = false;
      placed = true;
      return ops;
    }
    if (!due[0].startsWith('/') && !carrying.has(due[0])) return ops;
    const typed = due.shift();
    carrying.delete(typed);
    armed = false;
    placed = true;
    drawn = typed;
    const entry = { ...entryOf({ type: 'user', message: { role: 'user', content: typed } }), prompt: true };
    return [...ops.slice(0, i), { op: 'append', entry }, ...ops.slice(i)];
  }

  // Point 12: a turn is over. Asked AFTER its result was placed, so a command whose turn ends in nothing but a
  // failure or a Stop still has its line drawn in front of that notice. A line whose turn showed nothing at all
  // (`/clear`) is over with it too, drawn or not.
  function endTurn() {
    if (armed && due.length) due.shift();
    armed = false;
    placed = false;
    inTurn = false;
    drawn = null;
  }
  // The notice for a task that ended, from the `task_notification` system line (see its case below). Its
  // `summary` is Claude's sentence about a shell ("Background command "x" completed (exit code 0)") and an
  // agent's own result; the description comes from the start, where the list gave one.
  function liveTaskNotice(msg) {
    const id = msg.task_id;
    const s = started.get(id) || {};
    const toolUseId = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : (s.toolUseId || '');
    const kind = (toolUseId && toolKinds.get(toolUseId)) || 'task';
    const summary = typeof msg.summary === 'string' ? msg.summary : '';
    const quoted = /"([^"]+)"/.exec(summary);
    const exit = /exit code (-?\d+)/.exec(summary);
    const u = msg.usage && typeof msg.usage === 'object' ? msg.usage : {};
    const num = (v) => (Number.isFinite(v) ? v : null);
    return {
      type: 'task-notice',
      timestamp: new Date().toISOString(),
      _task: {
        id,
        toolUseId,
        kind,
        subagentId: subagentIdOf(id, kind),
        status: typeof msg.status === 'string' ? msg.status : '',
        description: s.description || (quoted ? quoted[1] : summary),
        summary,
        result: kind === 'agent' ? summary : '',
        exitCode: exit ? Number(exit[1]) : null,
        tokens: num(u.total_tokens),
        toolUses: num(u.tool_uses),
        durationMs: num(u.duration_ms),
      },
    };
  }
  const tasksOp = () => ({
    op: 'tasks',
    tasks: running.concat(foreground.filter(f => !running.some(t => t.id === f.id))).map((t) => {
      const s = started.get(t.id) || {};
      return {
        id: t.id,
        kind: t.kind,
        description: t.description || s.description || '',
        detail: (s.toolUseId && toolDetails.get(s.toolUseId)) || s.detail || '',
        toolUseId: s.toolUseId || null,
        subagentId: subagentIdOf(t.id, t.kind),
        startedAt: s.startedAt || null,
      };
    }),
  });
  function taskOutputFile(taskId) {
    const id = String(taskId || '');
    if (taskOutputs.has(id)) return taskOutputs.get(id);
    const s = started.get(id);
    return (s && s.toolUseId && toolOutputs.get(s.toolUseId)) || null;
  }

  const partialEntry = () => {
    if (!partial) return null;
    const content = partial.filter(Boolean).map((b) => {
      if (b.type !== 'tool_use') return b;
      const { _argText, ...rest } = b;
      return rest;
    });
    return content.length ? { type: 'assistant', message: { role: 'assistant', content } } : null;
  };
  const partialOp = () => ({ op: 'partial', entry: partialEntry() });

  function onStreamEvent(ev) {
    if (!ev || typeof ev !== 'object') return [];
    switch (ev.type) {
      case 'message_start':
        partial = [];
        return [partialOp()];
      case 'content_block_start': {
        if (!partial) partial = [];
        const b = ev.content_block && typeof ev.content_block === 'object' ? { ...ev.content_block } : null;
        if (!b || !Number.isInteger(ev.index)) return [];
        if (b.type === 'text') b.text = typeof b.text === 'string' ? b.text : '';
        if (b.type === 'thinking') b.thinking = typeof b.thinking === 'string' ? b.thinking : '';
        if (b.type === 'tool_use') { b.input = {}; b._argText = ''; }
        partial[ev.index] = b;
        return [partialOp()];
      }
      case 'content_block_delta': {
        const b = partial && Number.isInteger(ev.index) ? partial[ev.index] : null;
        const d = ev.delta || {};
        if (!b) return [];
        if (d.type === 'text_delta' && b.type === 'text') b.text += d.text || '';
        else if (d.type === 'thinking_delta' && b.type === 'thinking') b.thinking += d.thinking || '';
        else if (d.type === 'input_json_delta' && b.type === 'tool_use') {
          b._argText += d.partial_json || '';
          b.input = argsFromText(b._argText);
        } else return [];
        return [partialOp()];
      }
      case 'message_stop':
        partial = null;
        return [{ op: 'partial', entry: null }];
      default:
        return [];
    }
  }

  // The id the CLI is on, read off any line that names one. A change is announced once, as the core's
  // `identity` op; the first id seen is announced too, and the core's re-key ignores an id it already holds.
  function followId(msg) {
    const id = msg && typeof msg.session_id === 'string' ? msg.session_id : '';
    if (!id || id === sessionId) return [];
    sessionId = id;
    return [{ op: 'identity', sessionId: id }];
  }

  function onAssistant(msg) {
    const m = msg.message;
    if (!m || typeof m !== 'object') return [];
    const ops = [];
    // The block this line carries is finished; the partial keeps only what is still being written.
    if (partial) { partial = partial.map(() => undefined); ops.push({ op: 'partial', entry: null }); }
    skillResults = [];
    summaryNext = false;
    if (isNoResponseLine(msg)) return ops;   // as in `conversationEntries` (#987)
    noteReadCalls(msg, readCalls);
    const entry = entryOf(msg);
    // A failed model call is drawn like a reply but is not one: marked, so `assistantTextOf` does not hand its
    // sentence to an observer as the answer (spec 39).
    if (msg.error) entry._failed = true;
    ops.push({ op: 'append', entry });
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b && b.type === 'tool_use' && b.id) {
        if (b.name === 'Skill') skillCalls.add(b.id);
        ops.push({ op: 'tool', id: b.id, status: 'running', output: '' });
        const input = b.input && typeof b.input === 'object' ? b.input : {};
        toolKinds.set(b.id, kindOfTool(b.name));
        const detail = typeof input.command === 'string' ? input.command : typeof input.subagent_type === 'string' ? input.subagent_type : '';
        if (detail) toolDetails.set(b.id, detail);
      }
    }
    // A failed model call (a lapsed login, an exhausted account) arrives as an assistant line with an
    // `error` and a sentence as its text. Said as a notice too, so it is not read as an ordinary reply.
    if (msg.error) ops.push({ op: 'notice', level: 'error', text: textOf(m.content) || NOTICES.modelFailed });
    return ops;
  }

  function onUser(msg) {
    const m = msg.message;
    // A subagent's report or another session's message (#701): its own entry, not a line the user typed. Asked
    // before the `isMeta` gate, because the transcript writes this line with `isMeta: true` (measured on 2.1.283
    // in a session this app drove) — it is still the one place the report reaches the conversation.
    if (m && typeof m === 'object' && isPeerMessage(msg)) {
      return [{ op: 'append', entry: peerReportEntry(msg, (taskId) => (started.get(taskId) || {}).toolUseId) }];
    }
    if (!m || typeof m !== 'object' || msg.isMeta) return [];
    // A task ending (#691): drawn as a notice of its own, not as the tags Claude wrote for the model — once,
    // whichever of the two lines about it arrives first.
    if (isTaskNotification(msg)) {
      const entry = taskNoticeEntry(msg, toolKinds);
      if (entry._task.id && (noticed.has(entry._task.id) || subagentTasks.has(entry._task.id))) return [];
      if (entry._task.id) noticed.add(entry._task.id);
      return [{ op: 'append', entry: withOutputFile(entry, taskOutputFileOf(msg) || taskOutputFile(entry._task.id)) }];
    }
    // A line the CLI plays BACK is the user's (#934): 2.1.332 relays a message sent mid-turn as the user's and marks
    // relayed text `isSynthetic`, so the flag alone no longer says "skill text" or "summary". Measured on 2.1.352 with
    // telemetry off, on Haiku 5.5 and Opus 4.8: a mid-turn message came back with `isReplay: true`, and the skill text
    // and the compaction summary never carry it. So a replayed line is never taken for either.
    const replayed = msg.isReplay === true;
    // A compaction's summary (point 11): a note, not a message of the user's.
    if (msg.isSynthetic && !replayed && summaryNext) {
      summaryNext = false;
      const entry = compactSummaryEntry(msg);
      return entry ? [{ op: 'append', entry }] : [];
    }
    // A skill's text (point 10): more output of the `Skill` call whose result is the oldest still waiting. One
    // that is not plain text is left out, as the transcript leaves out its `isMeta` twin.
    if (msg.isSynthetic && !replayed && skillResults.length) {
      const skill = skillResults.shift();
      const entry = skillTextEntry(msg, skill.id, skill.output);
      return entry ? [{ op: 'append', entry }] : [];
    }
    // A prompt carrying shell lines (point 14) is drawn as the prompt: the view drew each line when it ran.
    const preface = shellPreface(m.content);
    if (preface && !preface.rest.length) return [];
    const shown = displayedLine(preface ? { ...msg, message: { ...m, content: promptContent(preface.rest) } } : msg);
    if (!shown) return [];
    // The user's own line (#709): on the stream it is one played back, `isReplay` (point 3, measured on
    // 2.1.284). A local command's output is played back too (`/compact`'s "Compacted", measured), and the
    // stream copy carries no `promptSource`, so the reader's rule without that field decides the rest. The
    // view reads `prompt` and nothing else.
    const entry = entryOf(stampDocuments(shown, readCalls));
    if (msg.isReplay === true && isUsersPrompt(msg)) entry.prompt = true;
    const ops = [{ op: 'append', entry }];
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b && b.type === 'tool_result' && b.tool_use_id) {
        const output = textOf(b.content);
        if (skillCalls.has(b.tool_use_id) && !b.is_error) skillResults.push({ id: b.tool_use_id, output });
        ops.push({ op: 'tool', id: b.tool_use_id, status: b.is_error ? 'error' : 'done', output });
        // Only a shell call's result names its output file; nothing else's text is read for a path.
        const file = toolKinds.get(b.tool_use_id) === 'shell' ? OUTPUT_PATH.exec(output || '') : null;
        if (file) toolOutputs.set(b.tool_use_id, file[1]);
      }
    }
    // An answered question (#724): what the user chose, as their entry after the call it answers.
    const answer = questionAnswerEntry(msg);
    // Its `prompt` can match no `/` line still due (point 12): its text always opens with "- ".
    if (answer) ops.push({ op: 'append', entry: answer });
    return ops;
  }

  function onResult(msg) {
    const ops = [];
    skillResults = [];
    summaryNext = false;
    if (partial) { partial = null; ops.push({ op: 'partial', entry: null }); }
    const stopped = stopping && msg.subtype === 'error_during_execution' ? stopping : null;
    const byStop = stopped && stoppingByStop;
    stopping = null;
    stoppingByStop = false;
    // The turn's outcome rides on the idle edge (spec 39): a Stop is `stopped`, an error `failed`. An answer that
    // interrupts ("keep planning") ended the turn on purpose and is neither.
    let outcome = null;
    if (stopped) {
      ops.push({ op: 'notice', level: 'info', text: stopped });
      if (byStop) outcome = 'stopped';
    } else if (msg.is_error || (msg.subtype && msg.subtype !== 'success')) {
      // `errors` is the CLI's own sentences about what went wrong; `result` is the reply text, which for a
      // failed turn is usually the same sentence. Neither is a thrown message naming a path.
      const why = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.map(String).join(' ')
        : (typeof msg.result === 'string' && msg.result ? msg.result : '');
      ops.push({ op: 'notice', level: 'error', text: why || 'The turn ended with an error.' });
      outcome = 'failed';
    }
    ops.push(outcome ? { op: 'busy', busy: false, outcome } : { op: 'busy', busy: false });
    return ops;
  }

  function onSystem(msg) {
    switch (msg.subtype) {
      // Every turn opens with it — the busy edge for a turn nothing of ours started (point 2 above).
      // It names the permission mode as well (#696).
      case 'init': {
        stopping = null;
        stoppingByStop = false;
        // Point 12: the turn that starts is the one whose line is still to be drawn, unless it already was.
        inTurn = true;
        armed = !placed;
        const mode = modeInfo(msg.permissionMode);
        return mode ? [{ op: 'busy', busy: true }, { op: 'mode', mode }] : [{ op: 'busy', busy: true }];
      }
      case 'status': {
        // A status line follows every change of the permission mode (#696).
        const out = msg.status === 'compacting' ? [{ op: 'notice', level: 'info', text: NOTICES.compacting }] : [];
        const mode = modeInfo(msg.permissionMode);
        if (mode) out.push({ op: 'mode', mode });
        return out;
      }
      case 'compact_boundary':
        summaryNext = true;
        // `compacted` is the one sign a compaction took place: a declined `/compact` ends in an ordinary `result` too
        // (measured, `docs/backend-formats.md`). Idle maintenance waits for it (`confirmedBy` below).
        return [{ op: 'notice', level: 'info', text: NOTICES.compacted }, { op: 'compacted' }];
      case 'api_retry':
        return [{ op: 'notice', level: 'warning', text: 'The model call failed and is being retried.' }];
      case 'permission_denied':
        return [{ op: 'notice', level: 'warning', text: `A ${msg.tool_name ? `${msg.tool_name} ` : ''}call was refused by the permission rules.` }];
      // Background tasks (#691). The list is the truth about what runs; a start only adds what the list
      // does not carry (the call behind it, when it began).
      case 'task_started': {
        const id = typeof msg.task_id === 'string' ? msg.task_id : '';
        if (!id) return [];
        if (msg.owned_by_subagent === true) subagentTasks.add(id);
        started.set(id, {
          toolUseId: typeof msg.tool_use_id === 'string' ? msg.tool_use_id : null,
          description: typeof msg.description === 'string' ? msg.description : '',
          detail: typeof msg.subagent_type === 'string' ? msg.subagent_type : '',
          startedAt: Date.now(),
        });
        const live = msg.task_type === 'local_agent' ? subagentEdge(id, true) : [];
        if (msg.is_backgrounded === false && msg.task_type === 'local_agent' && !foreground.some(f => f.id === id)) {
          foreground.push({ id, kind: 'agent', description: typeof msg.description === 'string' ? msg.description : '' });
          return [tasksOp(), ...live];
        }
        return running.some(t => t.id === id) ? [tasksOp(), ...live] : live;
      }
      // A foreground agent's end (#768) and every agent's end (#769): a background task's place in the list
      // ends with the list shrinking.
      case 'task_updated': {
        const status = msg.patch && typeof msg.patch.status === 'string' ? msg.patch.status : '';
        if (!status || status === 'running') return [];
        return [...(endForeground(msg.task_id) ? [tasksOp()] : []), ...subagentEdge(msg.task_id, false)];
      }
      case 'background_tasks_changed':
        running = (Array.isArray(msg.tasks) ? msg.tasks : [])
          .filter(t => t && typeof t.task_id === 'string');
        // The list's own word for a subagent's task, for a notification whose start this decoder did not see —
        // taken only when it names an agent that is live here, so a field stamped on every task by a later
        // CLI could not hide the parent's own cards.
        for (const t of running) {
          const parent = typeof t.parent_task_id === 'string' ? t.parent_task_id : '';
          if (parent && liveAgents.has(parent)) subagentTasks.add(t.task_id);
        }
        running = running
          .map(t => ({ id: t.task_id, kind: kindOfTaskType(t.task_type), description: typeof t.description === 'string' ? t.description : '' }));
        return [tasksOp()];
      case 'task_notification': {
        const id = typeof msg.task_id === 'string' ? msg.task_id : '';
        if (!id) return [];
        if (typeof msg.output_file === 'string' && msg.output_file) taskOutputs.set(id, msg.output_file);
        // A notification without the `task_updated` before it still ends a foreground agent (#768).
        const ended = [...(endForeground(id) ? [tasksOp()] : []), ...subagentEdge(id, false)];
        // The user line Claude injects for the model is NOT sent on the pipe (measured in the app: the turn it
        // starts arrives, the line does not), only written to the transcript. So the live notice is drawn from
        // this line, and an injected line for the same task — replayed after all, or read back — is dropped.
        if (noticed.has(id) || subagentTasks.has(id)) return ended;
        noticed.add(id);
        return [...ended, { op: 'append', entry: withOutputFile(liveTaskNotice(msg), taskOutputFile(id)) }];
      }
      default:
        return [];
    }
  }

  // A subagent's exact start or end (#769), once each: the task id of an agent IS its subagent's agentId (#695).
  // The core hands it on the way a terminal session's SubagentStart / SubagentStop hooks arrive.
  function subagentEdge(taskId, live) {
    const id = typeof taskId === 'string' ? taskId : '';
    if (!id || liveAgents.has(id) === live) return [];
    if (live) liveAgents.add(id); else liveAgents.delete(id);
    return [{ op: 'subagent', agentId: id, live }];
  }

  // Drops a foreground agent (#768); true when one was there to drop.
  function endForeground(taskId) {
    const before = foreground.length;
    foreground = foreground.filter(f => f.id !== taskId);
    return foreground.length !== before;
  }

  function onControlRequest(msg) {
    const r = msg.request || {};
    if (r.subtype !== 'can_use_tool' || msg.request_id == null) return [];
    const input = r.input && typeof r.input === 'object' ? r.input : {};
    const base = {
      id: String(msg.request_id),
      tool: String(r.tool_name || ''),
      toolCallId: r.tool_use_id ? String(r.tool_use_id) : '',
      method: 'select',
      title: '',
      requestedBy: '',
      options: [],
      // Kept for the answer: an allow hands the tool's input back as `updatedInput` (point 7 above).
      input,
      // The call is a question to the user or a plan approval, whichever way the card is drawn (a malformed one falls
      // back to an approval). A maintenance turn holding one is taken over (spec 45, #855).
      ...(r.tool_name === QUESTION_TOOL || r.tool_name === PLAN_TOOL ? { asksUser: true } : {}),
    };
    if (r.tool_name === QUESTION_TOOL) {
      const questions = questionsOf(input);
      // A question the card could not draw is still an approval: better "allow AskUserQuestion?" than nothing.
      if (questions.length) return [{ op: 'ask', request: { ...base, kind: 'questions', questions } }];
    }
    if (r.tool_name === PLAN_TOOL && typeof input.plan === 'string') {
      return [{ op: 'ask', request: { ...base, kind: 'plan', plan: input.plan, answers: { approve: APPROVE_PLAN, keep: KEEP_PLANNING } } }];
    }
    const permissions = sessionPermissions(r.permission_suggestions);
    const project = projectPermissions(r.permission_suggestions);
    const answers = { once: ALLOW };
    if (permissions.length) answers.session = ALLOW_SESSION;
    if (project.length) answers.project = ALLOW_PROJECT;
    answers.refuse = REFUSE;
    const reason = askReason(r, permissions.length > 0 || project.length > 0);
    // The one file this call writes, for a core observer that may allow it (#964: a check applying an accepted finding; Claude
    // asks for every file under `.claude/`, whatever the mode). Measured on 2.1.358: that check says `safetyCheck`; a PreToolUse hook that asks says
    // `hook`, or adds `hook_asked` to a safety check. A rule or a hook of the user's is theirs to answer, so only the bare check names the file.
    const byUser = !!r.matched_ask_rule || r.hook_asked === true || ['rule', 'hook'].includes(r.decision_reason_type);
    const appTool = byUser ? '' : (/^mcp__switchboard__(\w+)$/.exec(base.tool) || [])[1]; // a tool of the app's own server (mcp-inject.js)
    const edits = !byUser && r.decision_reason_type === 'safetyCheck' && Object.hasOwn(EDIT_PATH_FIELD, r.tool_name) ? input[EDIT_PATH_FIELD[r.tool_name]] : null;
    return [{
      op: 'ask',
      request: {
        ...base,
        kind: 'approval',
        // Claude's own words about the call, where it gave some (a Bash call's description).
        message: typeof r.description === 'string' ? r.description : '',
        answers,
        // What this question is worth, for the card: Claude asks it under its own permission rules, the same
        // question its terminal would put, and a tool its rules allow never reaches this card.
        note: 'Claude Code asks this under its own permission rules, as it would in a terminal.',
        ...(reason ? { reason } : {}),
        ...(typeof edits === 'string' && edits ? { edits } : {}),
        ...(appTool ? { appTool } : {}),
        permissions,
        ...(permissions.length ? { sessionLabel: sessionLabel(permissions) } : {}),
        ...(project.length ? { projectPermissions: project, projectLabel: projectLabel(project), projectNote: projectNote(project) } : {}),
      },
    }];
  }

  function decode(msg) {
    const ops = placeCommand(translate(msg));
    if (msg && msg.type === 'result') {
      endTurn();
      // A foreground agent cannot outlive the turn that waits for it, so one whose end never came is gone (#768).
      // A subagent's own result ends no turn of ours.
      if (foreground.length && !ofSubagent(msg)) {
        const left = foreground;
        foreground = [];
        ops.push(tasksOp());
        for (const f of left) ops.push(...subagentEdge(f.id, false));
      }
    }
    return ops;
  }

  // A subagent's own line draws nothing here, but its shell calls are what the Background list shows for the
  // tasks it starts (#771): the command they ran, and the output file their result names, so Output works while
  // such a shell runs. Measured on 2.1.293: the result of a subagent's background Bash call carries the same
  // "Output is being written to" sentence as the parent's.
  function noteSubagentLine(msg) {
    const content = msg.message && Array.isArray(msg.message.content) ? msg.message.content : [];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (msg.type === 'assistant' && b.type === 'tool_use' && b.id && kindOfTool(b.name) === 'shell') {
        toolKinds.set(b.id, 'shell');
        if (b.input && typeof b.input.command === 'string') toolDetails.set(b.id, b.input.command);
      }
      if (msg.type === 'user' && b.type === 'tool_result' && b.tool_use_id && toolKinds.get(b.tool_use_id) === 'shell') {
        const file = OUTPUT_PATH.exec(textOf(b.content) || '');
        if (file) toolOutputs.set(b.tool_use_id, file[1]);
      }
    }
  }

  function translate(msg) {
    if (!msg || typeof msg !== 'object') return [];
    if (ofSubagent(msg)) { noteSubagentLine(msg); return []; }
    const ops = followId(msg);
    switch (msg.type) {
      case 'stream_event': return ops.concat(onStreamEvent(msg.event));
      // A next prompt the CLI proposes after a turn (#693, `--prompt-suggestions`; spec 32). The text only.
      case 'prompt_suggestion':
        return typeof msg.suggestion === 'string' && msg.suggestion.trim()
          ? ops.concat([{ op: 'suggestion', text: msg.suggestion.trim() }]) : ops;
      case 'assistant': return ops.concat(onAssistant(msg));
      case 'user': return ops.concat(onUser(msg));
      case 'result': return ops.concat(onResult(msg));
      case 'system': return ops.concat(onSystem(msg));
      case 'control_request': return ops.concat(onControlRequest(msg));
      case 'command_lifecycle':
        // What became of a user line that carried a `uuid` (point 15): out of the CLI's queue in any state but `queued`.
        return typeof msg.command_uuid === 'string' && msg.command_uuid && typeof msg.state === 'string' && msg.state !== 'queued'
          ? ops.concat([{ op: 'steer-settled', id: msg.command_uuid, ...(msg.state === 'cancelled' && { withdrawn: true }) }]) : ops;
      case 'control_cancel_request':
        return msg.request_id == null ? ops : ops.concat([{ op: 'answered', id: String(msg.request_id) }]);
      case 'conversation_reset':
        // `/clear`: the conversation on screen is over. The new id arrives on the next line.
        partial = null;
        return ops.concat([{ op: 'partial', entry: null }, { op: 'reset', entries: [] }]);
      default:
        return ops;
    }
  }

  // A line the core wrote. What ends the running turn: a Stop (point 8 above), and an answer that interrupts,
  // which is "keep planning" (point 9). And a turn line, for the line its turn has to show (point 12) — not a
  // steer, which goes into the running turn and is played back there.
  function noteSent(line) {
    if (!line) return;
    if (line.type === 'user' && line.message && line.priority !== PRIORITIES.steer) {
      // What the user typed, without the shell lines the turn carries (point 14): its replay is matched without them.
      const preface = shellPreface(line.message.content);
      const typed = normText(textOf(preface ? preface.rest : line.message.content));
      if (typed) {
        // Written to an idle session, the line starts a turn: the next one, or the one after a follow-up still
        // queued in the CLI, which stays ahead of it here too.
        due.push(typed);
        if (preface) {
          // A bound, like `due`'s: a text left here by a line that went another way only draws a later identical
          // line itself, and a replay of that is not drawn twice (`drawn`).
          if (carrying.size >= DUE_CAP) carrying.clear();
          carrying.add(typed);
        }
        if (!inTurn) { armed = true; placed = false; }
        if (due.length > DUE_CAP) carrying.delete(due.shift());
      }
    }
    if (line.type === 'control_request' && line.request && line.request.subtype === 'interrupt') {
      stopping = NOTICES.stopped;
      stoppingByStop = true;
    }
    const answer = line.type === 'control_response' && line.response && line.response.response;
    if (answer && answer.behavior === 'deny' && answer.interrupt === true) {
      stopping = 'Kept planning. Say what to change.';
      stoppingByStop = false;
    }
  }

  return { decode, noteSent, currentPartial: partialEntry, taskOutputFile };
}

// --- commands ---

// How a line of input reaches the agent (M8 of the plan). `prompt` is a turn of its own — queued by the CLI
// behind a running one, which is what a plain line written while it runs does anyway. `steer` goes into the
// running turn at its next tool boundary (`next`); `follow_up` waits until it is done (`later`). Claude's
// third priority, `now`, cuts the running turn off and is not offered.
const PRIORITIES = { steer: 'next', follow_up: 'later' };

// A turn with images is a content array: the text first, then the images in their order, which is what
// Claude Code's own TUI writes (measured in its transcripts: one text block carrying `[Image #1]`, `[Image
// #2]` where each was pasted, then the image blocks). The conversation view types the same placeholders
// (#688), so the n-th image is the one the text calls `[Image #n]`. It used to be images first, the order
// Anthropic's documentation recommends; the CLI's own pairing won, because it is what the model sees from
// the TUI every day. A turn without images stays a plain string, as it always was.
//
// Shell lines the app ran since the last turn (point 14) go first, as the terminal interface's own lines would
// have come first; the turn is then a content array even without images.
//
// A steer carries the core's id as its `uuid` (point 15), so it can be withdrawn and its replay is known.
function sendCommand({ id, text, mode, images, shellLines } = {}) {
  const body = String(text == null ? '' : text);
  const list = Array.isArray(images) ? images : [];
  const shells = Array.isArray(shellLines) && shellLines.length ? shellPrefaceBlocks(shellLines.map(shellParts)) : [];
  const content = list.length || shells.length
    ? [...shells,
      ...(body.trim() ? [{ type: 'text', text: body }] : []),
      ...list.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } }))]
    : body;
  const line = {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: '',
  };
  if (PRIORITIES[mode]) line.priority = PRIORITIES[mode];
  if (mode === 'steer' && id) line.uuid = String(id);
  return line;
}

// Idle maintenance (spec 45). Both end in a `result`, so both are ended by the idle edge. A warm turn carries the id as
// its `uuid`, which stays on the replay and the transcript line (measured), so it can be told apart after a restart.
// A `/compact` Claude declines ends in a `result` as well, `success` included, with no boundary (measured), so a
// compaction names the op that confirms it: without a `compacted` op before its idle edge, it did not take place.
const WARM_PROMPT = 'This is an automatic keep-alive from Switchboard. Reply with only the word: ok';
function maintenanceCommand({ id, action, instructions } = {}) {
  if (action === 'warm') return { line: { ...sendCommand({ text: WARM_PROMPT }), uuid: id }, endsBy: 'idle', key: id, text: WARM_PROMPT };
  if (action === 'compact') {
    const focus = String(instructions || '').replace(/\s+/g, ' ').trim();
    const text = focus ? `/compact ${focus}` : '/compact';
    return { line: sendCommand({ text }), endsBy: 'idle', key: null, text, confirmedBy: 'compacted' };
  }
  return null;
}

// The words of a user's line read back, for a maintenance turn with no key (`/compact`).
function promptTextOf(entry) {
  return entry && entry.message ? textOf(entry.message.content) : null;
}

// The figures of a finished model call, in neutral words (spec 45, "Hit check"). The `assistant` line's, because `result`
// adds up every call of its turn.
function usageOf(msg) {
  // A compaction writes no usage line of its own, and it is still a turn that reached the model.
  if (msg && msg.type === 'system' && msg.subtype === 'compact_boundary') return { input: 0, read: 0, write: 0 };
  // A local command's answer (`<synthetic>`, point 6) reached no model, and a subagent's call is not the session's prompt.
  const own = msg && msg.type === 'assistant' && msg.message && msg.message.model !== '<synthetic>' && !ofSubagent(msg);
  const u = own ? msg.message.usage : null;
  return u ? { input: u.input_tokens || 0, read: u.cache_read_input_tokens || 0, write: u.cache_creation_input_tokens || 0 } : null;
}

const control = (id, request) => ({ type: 'control_request', request_id: String(id), request });

// Stop is a control request, not a signal: the turn ends and the process stays.
const abortCommand = (id) => control(id, { subtype: 'interrupt' });

// A steer still waiting, taken back by its uuid (point 15). True when the CLI did, false when it was too late, null when
// the answer says neither.
const withdrawSteerCommand = (id, steerId) => control(id, { subtype: 'cancel_async_message', message_uuid: String(steerId) });
function steerWithdrawn(response) {
  const said = response && response.success !== false && response.data ? response.data.cancelled : null;
  return typeof said === 'boolean' ? said : null;
}

// One background task, not the turn (#691). Measured: the task ends at once (`task_updated` killed, a
// `task_notification` stopped), the other tasks keep running, and a task that has already ended answers
// success too.
const stopTaskCommand = (id, taskId) => control(id, { subtype: 'stop_task', task_id: String(taskId) });

// The session's figures for the line under the input (#691): `get_context_usage` answers `totalTokens`,
// `maxTokens`, `percentage` and `model` (measured). The model id becomes the name the TUI shows for it.
const contextCommand = (id) => control(id, { subtype: 'get_context_usage' });

// The permission mode of the running session (#696), measured on 2.1.283:
//   - `{ subtype: 'set_permission_mode', mode }` answers success with `{ mode }` and is followed at once by a
//     `system/status` line carrying `permissionMode`; every turn's `system/init` names the mode too. A change
//     applies to the RUNNING turn: set to `acceptEdits` while a Write waited on a card, the next Write of the
//     same turn asked nothing.
//   - A mode the session cannot enter is REFUSED and changes nothing: `auto` on a model without it
//     (`auto_mode_model`, on Haiku; Sonnet and Opus accepted it), `bypassPermissions` on a session not launched
//     so that it may (`bypass_not_launched`). So the cycle tries the next mode and skips a refusal, which is the
//     TUI's "skip what is unavailable" answered by the CLI itself rather than guessed here.
// The cycle is the TUI's Shift+Tab order, read from the binary: default → acceptEdits → plan → bypassPermissions
// (where allowed) → auto (where available) → default. `dontAsk` is never entered by the cycle; from it the next
// press goes to default. The labels and glyphs are the TUI's status-line words for each mode.
const MODE_CYCLE = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto'];
const PERMISSION_MODES = {
  default: { label: 'manual mode', symbol: '⏸', tone: '' },
  acceptEdits: { label: 'accept edits', symbol: '⏵⏵', tone: 'accept' },
  plan: { label: 'plan mode', symbol: '⏸', tone: 'plan' },
  bypassPermissions: { label: 'bypass permissions', symbol: '⏵⏵', tone: 'danger' },
  dontAsk: { label: 'don\'t ask', symbol: '⏵⏵', tone: 'danger' },
  auto: { label: 'auto mode', symbol: '⏵⏵', tone: 'warn' },
};
// A mode as the view draws it: `{ id, label, symbol, tone }` in the app's words. A mode this table does not
// know is shown by its own name, so a new one in a later CLI is still visible.
function modeInfo(mode) {
  const id = typeof mode === 'string' ? mode : '';
  if (!id) return null;
  const m = PERMISSION_MODES[id];
  return m ? { id, ...m } : { id, label: id, symbol: '', tone: '' };
}
const setModeCommand = (id, mode) => control(id, { subtype: 'set_permission_mode', mode: String(mode) });

// The model of the running session (#865), measured on 2.1.322 against Haiku, Sonnet and a non-auto Haiku 4.5:
//   - The list is the answer to `initialize` (the CLI's own `models`: `value`, `resolvedModel`, `displayName`,
//     `description`, and flags such as `supportsAutoMode`). It is asked again like `commandsCommand` is; nothing
//     here names a model.
//   - `{ subtype: 'set_model', model }` takes a `value` of that list (or `default`, the CLI's own default) and
//     answers success with `{ model }`, the id it resolved to, at once and before any turn. It changes the
//     running session only: nothing is written to the settings, and the transcript carries no trace until the
//     next turn runs on the new model. An unknown model answers `{ subtype: 'error', error, error_code:
//     'not_found', model }` (the model still in force) and changes nothing.
//   - Everything that depends on the model follows from the CLI: `get_context_usage` answers the NEW model and its
//     window straight away (Sonnet 5.5 1 000 000, Haiku 4.5 200 000), and a mode the model does not take falls back
//     (`auto` to `default`) with a `system/status` line carrying `permissionMode`, which the decoder already reads.
// A switch costs the prompt cache: each model has its own, so the next request is read uncached.
const modelsCommand = (id) => control(id, { subtype: 'initialize' });
const setModelCommand = (id, model) => control(id, { subtype: 'set_model', model: String(model) });
// The words of Claude's effort levels (#872), as its own picker writes them. A level this table does not know is
// shown as the CLI spelled it, capitalised.
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const effortLabel = (level) => EFFORT_LABELS[level] || (String(level).charAt(0).toUpperCase() + String(level).slice(1));

// The picker's rows, `{ value, label, description, current, more, isDefault, effortLevels, fastMode }`. `current` is
// the model the session runs on: the value just chosen in this session if there is one, else every entry that resolves
// to the model of the last `get_context_usage`.
// #872, measured on 2.1.323: the list opens with the aliases (`default`, `opus`, `fable`, `sonnet`, `haiku`) and goes
// on with explicit ids (`claude-opus-4-8`, …); an alias carries no digit, an id does. The aliases are the picker's top
// rows and the ids its "More models" (`more: true`). `default` ("Default (recommended)") resolves to the same model as
// one of the aliases: that alias carries `isDefault` and the `default` row is left out, as Claude's own picker does —
// a session that chose `default` shows that alias as current. Each entry says whether it takes an effort
// (`supportsEffort`, `supportedEffortLevels`) and fast mode (`supportsFastMode`); both are passed on as
// `effortLevels: [{ value, label }]` and `fastMode`.
function modelsFromResponse(response, { context, chosen } = {}) {
  const list = response && response.success !== false && response.data && response.data.models;
  if (!Array.isArray(list)) return [];
  // The launch form's list is the same answer (#878): keep it for the next form opened, so a user of this mode
  // never waits for the probe there. A failure here must not cost the picker its rows.
  try { require('../claude/models').remember(response); } catch { /* the picker still answers */ }
  const running = String((context && context.modelId) || '').replace(/\[[^\]]*\]$/, '');
  const entries = list.filter((m) => m && typeof m.value === 'string' && m.value);
  const resolvedOf = (m) => (typeof m.resolvedModel === 'string' ? m.resolvedModel : '');
  const isAlias = (m) => !/\d/.test(m.value);
  const fallback = entries.find((m) => m.value === 'default');
  const defaultTwin = fallback && resolvedOf(fallback)
    ? entries.find((m) => m !== fallback && isAlias(m) && resolvedOf(m) === resolvedOf(fallback))
    : null;
  const pick = chosen === 'default' && defaultTwin ? defaultTwin.value : chosen;
  const out = [];
  for (const m of entries) {
    if (m === fallback && defaultTwin) continue;
    const resolved = resolvedOf(m);
    // The one reading of a row's levels, shared with the launch form's list (#878).
    const levels = require('../claude/models').effortLevelsOf(m).map((l) => ({ value: l, label: effortLabel(l) }));
    out.push({
      value: m.value,
      label: typeof m.displayName === 'string' && m.displayName ? m.displayName : m.value,
      description: oneLineDescription(m.description),
      current: pick != null ? m.value === pick : !!running && resolved === running,
      more: !isAlias(m),
      isDefault: m === defaultTwin,
      effortLevels: levels,
      fastMode: m.supportsFastMode === true,
    });
  }
  return out;
}

// Effort and fast mode of the running session (#872), measured on 2.1.323 without a model turn:
//   - `{ subtype: 'get_settings' }` answers `effective.effortLevel` (`low` … `max`, absent when nothing set one) and
//     `effective.fastMode` (`true`, absent otherwise).
//   - `{ subtype: 'apply_flag_settings', settings: { effortLevel } }` and `{ settings: { fastMode } }` answer success
//     and change the running session at once: the next `get_settings` reads the new value. They are flag settings,
//     held by the process like a `--settings` flag: `settings.json` is not written (checked by its contents and mtime).
const tuningCommand = (id) => control(id, { subtype: 'get_settings' });
function tuningFromResponse(response) {
  const d = response && response.success !== false && response.data && typeof response.data === 'object' ? response.data : null;
  if (!d || !d.effective || typeof d.effective !== 'object') return null;
  const e = d.effective;
  return {
    effort: typeof e.effortLevel === 'string' && e.effortLevel ? e.effortLevel : null,
    fast: e.fastMode === true,
  };
}
function setTuningCommand(id, { effort, fast } = {}) {
  const settings = {};
  if (typeof effort === 'string' && effort) settings.effortLevel = effort;
  if (typeof fast === 'boolean') settings.fastMode = fast;
  return control(id, { subtype: 'apply_flag_settings', settings });
}

// The mode a session starts in, before its first `system/init` names it (#730), measured on 2.1.286: no request
// names the running mode. `get_settings` answers `effective.permissions.defaultMode`, the mode the settings
// files name, which is blind to `--permission-mode` (asked only when none was sent) and to a mode the model
// refuses: `auto` from the settings started a Haiku session in `default`. So `auto` is answered as it is and
// `startModeFor` below decides what it becomes; any other configured mode was the mode the turn ran in. Settings
// that name no default answer null (#776): the CLI's own default is no longer `default` — Claude Code 2.1.284/285
// start an unconfigured session in auto mode, by provider, telemetry and model — so the first `system/init`
// names it rather than a guess.
const configuredModeCommand = (id) => control(id, { subtype: 'get_settings' });
function configuredModeFromResponse(response) {
  const d = response && response.success !== false && response.data && typeof response.data === 'object' ? response.data : null;
  if (!d || !d.effective || typeof d.effective !== 'object') return null;
  const perms = d.effective.permissions;
  return perms && typeof perms.defaultMode === 'string' && perms.defaultMode ? perms.defaultMode : null;
}

// What a start mode becomes on the session's model (#753). `auto` is the one mode a model can refuse, and a
// refused `auto` runs in `default` (measured on 2.1.292: from the settings and from `--permission-mode auto`
// alike, a Haiku session's first `system/init` said `default`; Sonnet and Opus ran in `auto`). The model is the
// id `get_context_usage` answered. A family not measured, or no model yet, answers null: the first `system/init`
// names the mode then.
const AUTO_BY_FAMILY = { opus: 'auto', sonnet: 'auto', haiku: 'default' };
function startModeFor(mode, context) {
  if (mode !== 'auto') return mode || null;
  const m = /^claude-([a-z]+)-/.exec(String((context && context.modelId) || ''));
  return (m && AUTO_BY_FAMILY[m[1]]) || null;
}

// `claude-opus-5-5`, `claude-haiku-4-5-20251001`, `claude-opus-5-5[1m]` → `Opus 5.5`, `Haiku 4.5`. An id of
// another shape is shown as it is.
function modelLabel(model) {
  const id = String(model || '').replace(/\[[^\]]*\]$/, '');
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!m) return id;
  const family = m[1].charAt(0).toUpperCase() + m[1].slice(1);
  return m[3] != null ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`;
}

// The breakdown of a `get_context_usage` answer in the neutral `context` shape (#758), measured on 2.1.318:
// `categories` is `{ id, name, tokens, kind }` with `kind` used, deferred, buffer or free; `memoryFiles`, `agents`,
// `skills.skillFrontmatter` and `mcpTools` each name their tokens per entry. MCP's categories and `mcpTools` stay
// empty until the servers have connected, so an answer right after the start lacks them (`serversSettled`).
//
// `slot` is the fixed colour place of a category: a category keeps its colour when another one comes or goes.
// A category this table does not know is drawn without one. The CLI's own `color` is a name from its TUI theme.
const CONTEXT_CATEGORY_SLOTS = {
  messages: 1, system_tools: 2, mcp_tools: 3, system_prompt: 4, memory_files: 5, skills: 6, mcp_instructions: 7, custom_agents: 8,
};
const CONTEXT_KIND_ORDER = { used: 0, buffer: 1, free: 2, deferred: 3 };
function contextBreakdown(d, window, compactAt) {
  if (!Array.isArray(d.categories) || !d.categories.length) return null;
  const count = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const categories = d.categories.filter((c) => c && typeof c.name === 'string').map((c) => {
    const kind = Object.hasOwn(CONTEXT_KIND_ORDER, c.kind) ? c.kind : 'used';
    const slot = Object.hasOwn(CONTEXT_CATEGORY_SLOTS, c.id) ? CONTEXT_CATEGORY_SLOTS[c.id] : null;
    return { label: c.name, tokens: count(c.tokens), kind, slot };
  });
  // The CLI's free space and buffer add up to its auto-compact window. Against the model's window (#957) the room up to the
  // compaction point stays free, and everything behind that point is never used.
  if (compactAt && window && window !== categories.reduce((n, c) => n + (c.kind === 'deferred' ? 0 : c.tokens), 0)) {
    const used = categories.reduce((n, c) => n + (c.kind === 'used' ? c.tokens : 0), 0);
    // A switch to a smaller model can leave more used than the window holds.
    const past = { label: 'Past the compaction point', tokens: Math.max(0, window - Math.max(compactAt, used)), kind: 'buffer', slot: null };
    for (const c of categories) if (c.kind === 'free') c.tokens = Math.max(0, compactAt - used);
    const at = categories.findIndex((c) => c.kind === 'buffer');
    if (at >= 0) categories[at] = past; else categories.push(past);
  }
  categories.sort((a, b) => (CONTEXT_KIND_ORDER[a.kind] - CONTEXT_KIND_ORDER[b.kind]) || ((a.slot ?? 99) - (b.slot ?? 99)));
  const list = (id, label, entries, toRow) => {
    const rows = (Array.isArray(entries) ? entries : []).filter(Boolean).map(toRow).filter((r) => r.name);
    return { id, label, rows: rows.sort((a, b) => (Number(!!a.deferred) - Number(!!b.deferred)) || (b.tokens - a.tokens)) };
  };
  const lists = [
    list('memory', 'Memory files', d.memoryFiles, (f) => ({
      name: String(f.path || '').split(/[\\/]/).pop(), tokens: count(f.tokens), title: String(f.path || ''), path: String(f.path || ''),
    })),
    list('skills', 'Skills', d.skills && d.skills.skillFrontmatter, (s) => ({ name: String(s.name || ''), tokens: count(s.tokens) })),
    list('agents', 'Custom agents', d.agents, (a) => ({ name: String(a.agentType || ''), tokens: count(a.tokens) })),
    list('mcp', 'MCP tools', d.mcpTools, (t) => {
      const tool = /^mcp__.+?__(.+)$/.exec(String(t.name || ''));
      return {
        name: t.serverName && tool ? `${t.serverName} · ${tool[1]}` : String(t.name || ''),
        tokens: count(t.tokens),
        deferred: t.isLoaded === false,
      };
    }),
  ].filter((l) => l.rows.length);
  return { categories, lists };
}

// Before the first turn the fill is a baseline (#758). Measured on 2.1.318: `apiUsage` is null and the message
// breakdown names no user or assistant tokens until the first turn has run, and both change with it. A resumed
// session also answers a null `apiUsage` but names those tokens, so the tokens are what tell the two apart. `/clear`
// answers the same way (a null `apiUsage`, 87 user tokens for its own line), so it is none either. An answer without
// these fields is not called one.
function contextIsBaseline(d) {
  const m = d.messageBreakdown;
  return d.apiUsage === null && !!m && typeof m === 'object' && !m.userMessageTokens && !m.assistantMessageTokens;
}

// `maxTokens` is the auto-compact window, not the model's (#957, measured on 2.1.357): 200 000 under `--autocompact 200k` on
// a 1M model, and 400 000 from the first turn on with nothing set. The answer names the model's window nowhere, so it comes
// from the measured table the health badge uses, and never below what the CLI says. Where no size is in force (`auto`,
// `model-default`), `maxTokens` IS the window.
function fullWindow(d, maxTokens, modelId) {
  if ((d.autocompactSource === 'auto' || d.autocompactSource === 'model-default') && !(d.autoWindow > 0)) return maxTokens;
  const spec = parseSpec(modelId);
  const known = spec ? windowFor(spec.model, spec.oneM) : null;
  return known && known > (maxTokens || 0) ? known : maxTokens;
}

// The token count the CLI compacts at, or null with auto-compact off. Before the first turn of a session with nothing set the
// answer still names the full window and announces the smaller one (`autoWindowAhead`), which holds from that turn on (measured).
function compactionOf(d) {
  const at = Number(d.autoCompactThreshold);
  if (d.isAutoCompactEnabled === false || !(at > 0)) return null;
  const ahead = Number(d.autoWindowAhead) - (Number(d.maxTokens) - at);
  return ahead > 0 ? Math.min(at, ahead) : at;
}

function contextFromResponse(response) {
  const d = response && response.success !== false && response.data && typeof response.data === 'object' ? response.data : null;
  if (!d) return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const tokens = num(d.totalTokens);
  const modelId = typeof d.model === 'string' ? d.model : '';
  const window = fullWindow(d, num(d.maxTokens), modelId);
  const percent = tokens != null && window ? Math.round((tokens / window) * 100) : num(d.percentage);
  const context = { percent, tokens, window, model: modelId ? modelLabel(modelId) : '', modelId };
  const compactAt = compactionOf(d);
  if (compactAt && window && compactAt < window) context.compactAtTokens = compactAt;
  const breakdown = contextBreakdown(d, window, context.compactAtTokens);
  if (breakdown) context.breakdown = breakdown;
  if (contextIsBaseline(d)) context.baseline = true;
  return context;
}

// A command the app answers instead of writing it as a turn (point 13): the op the core handles for it, or
// `null` for a line that goes to the CLI. Only a bare `/mcp` — with arguments it is the CLI's to answer.
//
// And a `!` line (point 14): the app runs it. The rule is the core's own reading of a composer line
// (`SHELL_LINE` in `src/app/agent-rpc.js`) — the command is what follows the `!`, trimmed, and `!!` is not one —
// because the core records the line by that reading and runs only a line it recorded.
const SHELL_LINE = /^\s*!\s*(?!\s*!)(.+)$/s;
function appCommandOp(text) {
  const s = String(text == null ? '' : text);
  if (/^\s*\/mcp\s*$/.test(s)) return { op: 'servers' };
  const shell = SHELL_LINE.exec(s);
  const command = shell ? shell[1].trim() : '';
  return command ? { op: 'shell', command } : null;
}

// --- a `!` line (point 14) ---

// How much of each stream goes to the model. Claude's own Bash tool cuts its output at 30 000 characters; a
// line the user ran is cut the same way, keeping both ends, because the end of a test run is where its verdict
// is and the start is where the command said what it was doing.
const SHELL_TEXT_CAP = 30000;
function clipMiddle(text) {
  const s = String(text == null ? '' : text);
  if (s.length <= SHELL_TEXT_CAP) return s;
  const half = SHELL_TEXT_CAP / 2;
  return `${s.slice(0, half)}\n[… ${s.length - SHELL_TEXT_CAP} characters cut …]\n${s.slice(-half)}`;
}

// What a finished line says, as the pieces the terminal interface writes: its output, and its errors with the
// ending noted after them. The model reads exactly this, and the view shows it joined (`shellOutputText`), so a
// line reads the same live, after a re-mount, and in the history viewer.
function shellParts(line) {
  const l = line || {};
  const notes = [];
  if (l.failed) notes.push('The shell could not be started.');
  else if (l.cancelled) notes.push('[cancelled]');
  else if (l.exitCode) notes.push(`Exit code ${l.exitCode}`);
  if (l.truncated) notes.push('[output truncated]');
  const stderr = [clipMiddle(l.stderr).replace(/\s+$/, ''), ...notes].filter(Boolean).join('\n');
  return { command: String(l.command == null ? '' : l.command), stdout: clipMiddle(l.stdout), stderr };
}

// The line's ending for the view (`{ status, output }`), from what `src/app/agent-shell.js` answered.
function shellLineResult(line) {
  const l = line || {};
  const p = shellParts(l);
  const status = l.cancelled ? 'cancelled' : (l.failed || l.exitCode) ? 'error' : 'done';
  return { status, output: shellOutputText(p.stdout, p.stderr) };
}

// What is left of a prompt once its shell lines are taken off, in the shape a prompt without them has: one text
// block is a plain string, as `sendCommand` writes a turn with nothing else in it.
function promptContent(rest) {
  return rest.length === 1 && rest[0] && rest[0].type === 'text' && typeof rest[0].text === 'string' ? rest[0].text : rest;
}

// A `/` line keeps its shell lines for the next prompt. Whether Claude still reads a command out of a turn whose
// content opens with other blocks was not measured, and a `/compact` sent to the model as text would cost a whole
// turn — so the lines wait rather than risk it.
function carriesShellLines(text) {
  return !/^\s*\//.test(String(text == null ? '' : text));
}

// The MCP servers (point 13): the request, and its answer as the rows the view draws — a server's name, where
// it is configured, its state in words and as one of three tones, its tool count and the error of a failed
// one. Never its `config`. `null` for an answer that holds no list.
const serversCommand = (id) => control(id, { subtype: 'mcp_status' });

const SERVER_STATES = {
  connected: { label: 'connected', tone: 'ok' },
  pending: { label: 'connecting', tone: 'waiting' },
  'needs-auth': { label: 'needs sign-in', tone: 'waiting' },
  disabled: { label: 'disabled', tone: 'waiting' },
  failed: { label: 'failed', tone: 'failed' },
};

// The groups the TUI's own `/mcp` sorts the servers into, in its order, under its headings (read from the
// binary, 2.1.285): the config scopes first, then the claude.ai connectors, then `dynamic` — plugins and the
// built-ins, "always available". A scope this table does not know is shown under its own name, after them.
const SERVER_GROUPS = [
  ['project', 'Project MCPs'], ['local', 'Local MCPs'], ['user', 'User MCPs'], ['enterprise', 'Enterprise MCPs'],
  ['managed', 'Managed MCPs'], ['agent', 'Active agent MCPs'], ['claudeai', 'claude.ai'], ['dynamic', 'Built-in MCPs'],
];
function serverGroup(scope) {
  const at = SERVER_GROUPS.findIndex(([s]) => s === scope);
  return at >= 0 ? { group: SERVER_GROUPS[at][1], groupOrder: at } : { group: scope || 'Other', groupOrder: SERVER_GROUPS.length };
}

// What a server can be asked to do (#728), as data the view offers in this order, from its state and its kind.
// The kind is read here from `config.type` and goes no further: `http`/`sse` are remote servers that sign in
// with OAuth and can be signed out of, `claudeai-proxy` is a claude.ai connector, which signs in through
// claude.ai and cannot be signed out of here (`mcp_clear_auth` refuses its type, measured). `tools` is the
// app's own view of the list below and sends nothing. Disable asks first, because the CLI does not scope it to
// the session: measured, `mcp_toggle` writes `disabledMcpServers` into the project's entry of Claude's user
// config, which a fresh process in that project reads, a terminal Claude session included.
function serverActions(s, status, toolCount) {
  const type = s.config && typeof s.config.type === 'string' ? s.config.type : '';
  const remote = type === 'http' || type === 'sse';
  const disable = {
    id: 'disable', label: 'Disable',
    confirm: 'Claude stores this for the whole project, so terminal Claude sessions in this project start without it too, until it is enabled again.',
  };
  if (status === 'disabled') return [{ id: 'enable', label: 'Enable' }];
  const out = [];
  if (status === 'needs-auth' && (remote || type === 'claudeai-proxy')) out.push({ id: 'authenticate', label: 'Authenticate' });
  if (status === 'connected' && toolCount > 0) out.push({ id: 'tools', label: 'View tools' });
  if (status !== 'needs-auth') out.push({ id: 'reconnect', label: 'Reconnect' });
  if (status === 'connected' && remote) out.push({ id: 'signOut', label: 'Sign out' });
  out.push(disable);
  return out;
}

// Whether the fill can be asked again for what the servers add (#758): true once none is `pending` and one has
// connected, false while one is pending, null without a connected one, as nothing would change.
function serversSettled(response) {
  const list = response && response.success !== false && response.data && response.data.mcpServers;
  if (!Array.isArray(list)) return null;
  if (list.some((s) => s && s.status === 'pending')) return false;
  return list.some((s) => s && s.status === 'connected') ? true : null;
}

function serverList(response) {
  const list = response && response.success !== false && response.data && response.data.mcpServers;
  if (!Array.isArray(list)) return null;
  const rows = [];
  for (const s of list) {
    if (!s || typeof s.name !== 'string' || !s.name) continue;
    const status = typeof s.status === 'string' ? s.status : '';
    const known = SERVER_STATES[status] || { label: status || 'unknown', tone: 'waiting' };
    const scope = typeof s.scope === 'string' ? s.scope : '';
    const tools = Array.isArray(s.tools) ? s.tools.filter(t => t && typeof t.name === 'string') : null;
    rows.push({
      name: s.name,
      scope,
      ...serverGroup(scope),
      state: known.label,
      tone: known.tone,
      // Waiting on a sign-in the user has to give: the view reconnects once it has been given (#728, O3).
      needsSignIn: status === 'needs-auth',
      // The one state that changes by itself, so the dialog asks again while a row is in it (spec 50, #910).
      settling: status === 'pending',
      tools: tools ? tools.length : null,
      // Names and the hints the CLI reads from them, never a description or a schema: `mcp_status` sends none.
      toolList: tools ? tools.map(t => ({
        name: t.name,
        readOnly: !!(t.annotations && t.annotations.readOnly),
        destructive: !!(t.annotations && t.annotations.destructive),
      })) : [],
      error: status === 'failed' && typeof s.error === 'string' ? safeError(s.error) : '',
      actions: serverActions(s, status, tools ? tools.length : 0),
    });
  }
  return { title: 'MCP servers', rows };
}

// One action on one server (#728, measured on 2.1.285): the control request for it, or `null` for an action this
// backend does not know. `extra.callbackUrl` is the redirect a browser could not deliver to the CLI's own
// localhost listener, pasted back by the user (`mcp_oauth_callback_url`).
function serverActionCommand(id, name, action, extra = {}) {
  const serverName = String(name);
  switch (action) {
    case 'reconnect': return control(id, { subtype: 'mcp_reconnect', serverName });
    case 'enable': return control(id, { subtype: 'mcp_toggle', serverName, enabled: true });
    case 'disable': return control(id, { subtype: 'mcp_toggle', serverName, enabled: false });
    case 'authenticate': return control(id, { subtype: 'mcp_authenticate', serverName });
    case 'signOut': return control(id, { subtype: 'mcp_clear_auth', serverName });
    case 'callback': {
      const callbackUrl = extra && typeof extra.callbackUrl === 'string' ? extra.callbackUrl.trim() : '';
      return callbackUrl ? control(id, { subtype: 'mcp_oauth_callback_url', serverName, callbackUrl }) : null;
    }
    default: return null;
  }
}

// Its answer in the app's words: `{ ok, error, authUrl }`. The CLI's refusals are already sentences ("Server not
// found: x", "MCP server x is disabled — enable it (mcp_toggle) before reconnecting") and are passed on through
// the same filter as a failed server's error, since a connection error can name the address it failed on. A
// sign-in answers the page to open (`authUrl`); only an http(s) address is handed on.
function serverActionResult(response) {
  if (!response || response.success === false) {
    const error = response && typeof response.error === 'string' && response.error ? safeError(response.error) : 'No answer from the session.';
    return { ok: false, error };
  }
  const data = response.data && typeof response.data === 'object' ? response.data : {};
  const authUrl = typeof data.authUrl === 'string' && /^https?:\/\//i.test(data.authUrl) ? data.authUrl : '';
  return { ok: true, error: '', authUrl };
}

// A live reload of the session's MCP servers (spec 50, #910). `rows` are the neutral rows the session should hold beyond
// what its launch gave (the core leaves the launch-given ones out: `mcp_set_servers` manages its own set only, `{}` removes
// what it added and nothing else, measured 2.1.330). They go in Claude's `--mcp-config` server shape through the one mapping
// the launch uses (`neutralToConfig`), so a secret is where the emitter puts it and nowhere else. `rows: null` is a reload
// of Claude's own configuration: `reload_plugins` re-reads `.mcp.json` and the plugins, and takes nothing under
// `--strict-mcp-config` (measured), where it is a harmless no-op. Pure: the core builds the line twice.
const mcpReloadCommand = (id, { rows } = {}) => {
  if (!Array.isArray(rows)) return control(id, { subtype: 'reload_plugins' });
  const config = neutralToConfig(rows, { warn() {} });
  return control(id, { subtype: 'mcp_set_servers', servers: config ? config.mcpServers : {} });
};

// Its answer: `{ ok, error, added, removed, failed }`; `failed` is `[{ name, error }]`, the servers the CLI could not start. `added` lists a server already running from `--mcp-config` too, so it is
// not "newly started". `errors` maps a name to the CLI's text for it, which goes through the credential filter.
function mcpReloadResult(response) {
  if (!response || response.success === false) {
    return { ok: false, error: response && typeof response.error === 'string' && response.error ? safeError(response.error) : 'No answer from the session.', added: [], removed: [], failed: [] };
  }
  const data = response.data && typeof response.data === 'object' ? response.data : {};
  const names = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === 'string') : []);
  const errors = data.errors && typeof data.errors === 'object' ? Object.entries(data.errors) : [];
  // A server that failed does not fail the rest: Claude applies the others, so the answer is a success that names them.
  const failed = errors.map(([name, text]) => ({ name, error: safeError(typeof text === 'string' ? text : 'could not be started') }));
  return { ok: true, error: '', added: names(data.added), removed: names(data.removed), failed };
}

// The commands a `/` can complete to. `initialize` answers them, and it may be sent again (measured: two in a
// row both answered, before and without a turn), so asking for the list is asking it once more. Nothing else
// in the protocol lists them with their descriptions.
const commandsCommand = (id) => control(id, { subtype: 'initialize' });

function commandsFromResponse(response) {
  const list = response && response.data && response.data.commands;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    if (!c || typeof c.name !== 'string' || !c.name) continue;
    out.push({
      name: c.name,
      description: oneLineDescription(c.description),
      kind: 'command',
      arguments: false,
    });
  }
  return out;
}

// The answer to an approval (`ask`). `answer` is the app's: `{ value }` with one of the card's answers, or
// `{ cancelled: true }` for a card dismissed without one, which refuses — a tool nobody allowed does not run.
//
// Per kind (point 9): a `questions` ask answers `{ answers: { <question>: <text> }, notes?, chat? }` (#704); a `plan` ask answers
// `{ value }` with approve or keep; an `approval` answers `{ value }` with one of its card's answers.
function answerCommand(requestId, answer = {}, ask = null) {
  const input = (ask && ask.input && typeof ask.input === 'object') ? ask.input : {};
  const reply = (response) => ({ type: 'control_response', response: { subtype: 'success', request_id: String(requestId), response } });
  const kind = ask && ask.kind;
  if (kind === 'questions') {
    const answers = {};
    const given = !answer.cancelled && answer.answers && typeof answer.answers === 'object' ? answer.answers : {};
    const notes = !answer.cancelled && answer.notes && typeof answer.notes === 'object' ? answer.notes : {};
    const questions = Array.isArray(ask.questions) ? ask.questions : [];
    for (const q of questions) {
      const text = given[q.question];
      if (typeof text === 'string' && text.trim()) answers[q.question] = text.trim();
    }
    // "Chat about this" (#704): the question is declined with what the user wrote instead. The CLI's own
    // decline is a deny whose feedback lists the questions and what was chosen so far (read from 2.1.283); the
    // text the user typed is added, since here they write it before the decline rather than after it.
    if (!answer.cancelled && typeof answer.chat === 'string' && answer.chat.trim()) {
      return reply({ behavior: 'deny', message: clarifyMessage(questions, answers, notes, answer.chat.trim()) });
    }
    if (!Object.keys(answers).length) return reply({ behavior: 'deny', message: UNANSWERED_MESSAGE });
    // What goes beside the answers, in the CLI's shape (`annotations: { <question>: { preview?, notes? } }`,
    // read from 2.1.283): the preview of the option picked, where the question gave its options one, and the
    // user's note on the choice.
    const annotations = {};
    const asked = Array.isArray(input.questions) ? input.questions : [];
    for (const q of questions) {
      const picked = answers[q.question];
      const raw = asked.find(x => x && x.question === q.question);
      const option = raw && Array.isArray(raw.options) ? raw.options.find(o => o && o.label === picked) : null;
      const preview = option && typeof option.preview === 'string' && option.preview ? option.preview : '';
      const note = typeof notes[q.question] === 'string' ? notes[q.question].trim() : '';
      if (preview || note) annotations[q.question] = { ...(preview ? { preview } : {}), ...(note ? { notes: note } : {}) };
    }
    return reply({ behavior: 'allow', updatedInput: { ...input, answers, ...(Object.keys(annotations).length ? { annotations } : {}) } });
  }
  if (kind === 'plan') {
    // Anything but an approval keeps planning — a plan nobody approved is not carried out.
    return !answer.cancelled && answer.value === APPROVE_PLAN
      ? reply({ behavior: 'allow', updatedInput: input })
      : reply({ behavior: 'deny', message: KEEP_PLANNING_MESSAGE, interrupt: true });
  }
  if (!answer.cancelled && answer.value === ALLOW_SESSION && ask && Array.isArray(ask.permissions) && ask.permissions.length) {
    return reply({ behavior: 'allow', updatedInput: input, updatedPermissions: ask.permissions });
  }
  // "In this project" hands back only the local-settings allow rules the card offered, re-filtered here so an
  // ask that somehow carries more can never write a shared or user settings file (#674).
  const project = ask ? projectPermissions(ask.projectPermissions) : [];
  if (!answer.cancelled && answer.value === ALLOW_PROJECT && project.length) {
    return reply({ behavior: 'allow', updatedInput: input, updatedPermissions: project });
  }
  return !answer.cancelled && answer.value === ALLOW
    ? reply({ behavior: 'allow', updatedInput: input })
    : reply({ behavior: 'deny', message: REFUSED_MESSAGE });
}

// Which line answers a request of the core's: a `control_response` under the `request_id` it was sent with.
// A refusal carries `subtype: 'error'` and the CLI's sentence.
function responseOf(msg) {
  if (!msg || msg.type !== 'control_response' || !msg.response || typeof msg.response !== 'object') return null;
  const r = msg.response;
  if (r.request_id == null) return null;
  return r.subtype === 'success'
    ? { id: String(r.request_id), payload: { success: true, data: r.response || {} } }
    : { id: String(r.request_id), payload: { success: false, error: typeof r.error === 'string' && r.error ? r.error : 'refused' } };
}

// What an attach draws from the transcript file: the lines of this conversation that the stream sends as
// entries too — user and assistant turns, and a local command's output in the shape the stream gives it
// (point 6), not a subagent's, not the CLI's own bookkeeping (`isMeta`). The
// file holds more kinds of line (attachments, queue operations, titles), which the history viewer shows and
// a live conversation never sends; keeping them out is what makes a mounted view read like a live one.
function conversationEntries(lines) {
  const out = [];
  // Which kind each call was, for the task notices below (#691): the notification names the call, not the tool.
  const toolKinds = new Map();
  // The `Skill` calls, with the one-line result each got, for the skill text that follows it (point 10).
  const skillResults = new Map();
  // The file each background shell call named for its output, for a notice that does not name one (#725).
  const shellOutputs = new Map();
  // The `Read` calls, for the document element their results carry (#755).
  const readCalls = new Map();
  for (const line of Array.isArray(lines) ? lines : []) {
    noteReadCalls(line, readCalls);
    const content = line && line.type === 'assistant' && line.message && Array.isArray(line.message.content) ? line.message.content : [];
    for (const b of content) {
      if (b && b.type === 'tool_use' && b.id) toolKinds.set(b.id, kindOfTool(b.name));
      if (b && b.type === 'tool_use' && b.id && b.name === 'Skill') skillResults.set(b.id, '');
    }
  }
  for (const line of Array.isArray(lines) ? lines : []) {
    const content = line && line.type === 'user' && line.message && Array.isArray(line.message.content) ? line.message.content : [];
    for (const b of content) {
      if (b && b.type === 'tool_result' && skillResults.has(b.tool_use_id)) skillResults.set(b.tool_use_id, textOf(b.content));
      const file = b && b.type === 'tool_result' && toolKinds.get(b.tool_use_id) === 'shell' ? OUTPUT_PATH.exec(textOf(b.content) || '') : null;
      if (file) shellOutputs.set(b.tool_use_id, file[1]);
    }
  }
  for (const line of Array.isArray(lines) ? lines : []) {
    // A compaction's summary (point 11): a note, not a message of the user's.
    if (line && line.type === 'user' && line.isCompactSummary && !line.isMeta && !line.isSidechain && typeof line.uuid === 'string') {
      const entry = compactSummaryEntry(line);
      if (entry) out.push(entry);
      continue;
    }
    // A skill's text, written with `isMeta` and the call it belongs to, so it is taken before the filter below.
    if (line && line.type === 'user' && line.isMeta && !line.isSidechain && typeof line.uuid === 'string'
      && skillResults.has(line.sourceToolUseID)) {
      const entry = skillTextEntry(line, line.sourceToolUseID, skillResults.get(line.sourceToolUseID));
      if (entry) out.push(entry);
      continue;
    }
    if (line && line.type === 'user' && !line.isSidechain && !line.isMeta && typeof line.uuid === 'string' && isTaskNotification(line)) {
      const entry = taskNoticeEntry(line, toolKinds);
      out.push(withOutputFile(entry, taskOutputFileOf(line) || shellOutputs.get(entry._task.toolUseId)));
      continue;
    }
    // A report is written with `isMeta: true`, so it is taken before the filter below drops that (#701).
    if (line && line.type === 'user' && !line.isSidechain && typeof line.uuid === 'string' && isPeerMessage(line)) {
      out.push(peerReportEntry(line));
      continue;
    }
    if (line && line.type === 'system' && line.subtype === 'local_command') {
      const entry = localCommandEntry(line);
      if (entry) out.push(entry);
      continue;
    }
    if (!line || (line.type !== 'user' && line.type !== 'assistant')) continue;
    if (line.isSidechain || line.isMeta || !line.message || typeof line.uuid !== 'string') continue;
    if (isNoResponseLine(line)) continue;   // the CLI's own line on a resume, not a reply (#987)
    // A prompt carrying shell lines (point 14): each line as the entry the view drew when it ran, under a key of
    // its own, then the prompt under the line's uuid — the key its live replay was drawn under.
    const preface = line.type === 'user' ? shellPreface(line.message.content) : null;
    if (preface) {
      preface.lines.forEach((l, i) => out.push({ type: 'local-command', uuid: `${line.uuid}:shell:${i}`, _localCmd: { cmd: l.cmd, output: l.output } }));
      if (!preface.rest.length) continue;
    }
    const shown = stampDocuments(displayedLine(preface ? { ...line, message: { ...line.message, content: promptContent(preface.rest) } } : line), readCalls);
    // The user's own line (#709), by the rule Claude's reader keeps for the transcript.
    if (shown) out.push(isUsersPrompt(line) ? { ...shown, prompt: true } : shown);
    // An answered question (#724), as the stream draws it.
    const answer = questionAnswerEntry(line);
    if (answer) out.push(answer);
  }
  return out;
}

// The key the core stamps on an `append` and an attach answers for its snapshot: the line's uuid, which the
// stream and the transcript share (point 4 above).
//
// A task's notice is keyed by the TASK (#691), not by a line: the live one is built from a system line that has
// no uuid of its own, and the one read back from the transcript comes from the injected user line, whose uuid
// the live stream never saw. One key for both is what lets an attach keep a live notice the file has not
// caught up with yet, and not draw it twice once the file has.
const entryKey = (entry) => {
  if (entry && entry.type === 'task-notice' && entry._task && entry._task.id) return `task-notice:${entry._task.id}`;
  // A report is keyed by its sender and its text (#701), for the same reason: it is an injected line, and nothing
  // measured says the stream and the file give it the same uuid. One sender can write several messages, so the
  // sender alone would merge them; its text tells them apart and is the same on both paths.
  if (entry && entry.type === 'agent-report' && entry._report) {
    const r = entry._report;
    const hash = crypto.createHash('sha1').update(String(r.text || '')).digest('hex').slice(0, 16);
    return `agent-report:${r.subagentId || r.from || ''}:${hash}`;
  }
  return entry && typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
};

// The text of an assistant entry, finished or streaming (a partial has the same shape), for a core observer (spec 39,
// the review runner): Claude's own transcript line
// `{ type: 'assistant', message: { content } }`, its text blocks joined. `null` for anything else, an assistant line
// that carries only tool calls included — one turn writes several assistant lines, and the observer keeps the last text.
// A failed model call (`_failed`, a lapsed login, an exhausted account) is not a reply and answers `null` too.
const assistantTextOf = (entry) => {
  if (!entry || entry.type !== 'assistant' || !entry.message || entry._failed) return null;
  const text = textOf(entry.message.content).trim();
  return text || null;
};

// Whether an assistant entry asks the user something: a call to the question tool or the plan-approval tool among its content
// blocks. Claude writes the call as a line of its own after the text. A maintenance turn holding one is taken over (spec 45, #855).
const asksUserOf = (entry) => !!(entry && entry.type === 'assistant' && entry.message && Array.isArray(entry.message.content)
  && entry.message.content.some(b => b && b.type === 'tool_use' && (b.name === QUESTION_TOOL || b.name === PLAN_TOOL)));

module.exports = {
  createDecoder,
  responseOf,
  assistantTextOf,
  asksUserOf,
  sendCommand,
  maintenanceCommand,
  promptTextOf,
  usageOf,
  abortCommand,
  withdrawSteerCommand,
  steerWithdrawn,
  stopTaskCommand,
  contextCommand,
  contextFromResponse,
  setModeCommand,
  modeInfo,
  modelsCommand,
  setModelCommand,
  modelsFromResponse,
  tuningCommand,
  tuningFromResponse,
  setTuningCommand,
  MODE_CYCLE,
  configuredModeCommand,
  configuredModeFromResponse,
  startModeFor,
  commandsCommand,
  commandsFromResponse,
  appCommandOp,
  shellLineResult,
  carriesShellLines,
  serversCommand,
  serverList,
  serversSettled,
  serverActionCommand,
  serverActionResult,
  mcpReloadCommand,
  mcpReloadResult,
  answerCommand,
  conversationEntries,
  entryKey,
  IMAGE_INPUT,
  ALLOW,
  ALLOW_SESSION,
  ALLOW_PROJECT,
  REFUSE,
  APPROVE_PLAN,
  KEEP_PLANNING,
};
