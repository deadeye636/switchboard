# 49 — Codex driven through app-server, not through a terminal

Issue #734. Status: **built**. This file is the design record written before the build (the requirement, the owner's decisions,
what the code forced at the time, the protocol mapping), and each "As built" paragraph says what came out of a step and where it
differs. What is left out is in "Known limitations" and in the open points O4 and O11.

What was measured about the protocol is in `docs/backend-formats.md`, Codex section: "Driving a thread over app-server (#734)",
"The app-server daemon and a held thread (#759)", "Agents, approvals and compaction in the rollout (#826)" and "How long Codex'
cache holds (#734)". This spec builds on those and does not re-derive them. The two pipe-driven backends it follows are
spec 30 (Pi) and spec 32 (Claude); where the mechanism is theirs, this spec points there.

## What changes for the user

A `Codex (GUI)` backend beside the terminal Codex. It starts the `codex` the user installed as `codex app-server` (JSON-RPC
over JSONL on stdio), draws the conversation in the conversation view and sends turns, steers, stops and answers over the same
pipe. The terminal backend stays. Any Codex session opens in either view: the row stays Codex's (same store, same parser, same
resources and trust answers), and a marker in the rollout says where the thread was started, which decides the default view.
No login flow and no token: the installed CLI is signed in or it says so in its own words.

## Requirement (the issue body, condensed)

Keep the terminal backend; reuse the Codex store, parser, resources, trust and row ownership; new, resumed and forked threads;
streamed messages and tool activity; plans; image input; steering; stopping; held prompts; history; command and file-change
approvals; user questions where the protocol exposes them; initialisation and the thread/turn lifecycle as descriptor hooks with
no Codex id or grammar in the core or the renderer; a reliable transport marker with a fall back to the terminal backend; a
measured minimum version with regression coverage against the generated, version-specific schema; the measured limitations and
the deliberate differences from the TUI documented. From the #828 addendum: `idleMaintenance()` answered, warm turn and
compaction over app-server and never through a PTY.

## Decisions

Owner (2026-11-24, on #734):

| | Decision | Why |
|---|---|---|
| E1 | **Route A.** `agent-rpc.js` gains backend-declared bootstrap hooks and a per-spawn protocol instance; the Codex adapter performs `initialize`/`initialized`, `thread/start`, `thread/resume`, `thread/fork` and maps app-server requests and notifications onto the existing neutral operations. Codex grammar only in the codex-native folder. No separate driver. | One conversation implementation (queue, attach, approvals, busy state, shutdown) instead of a third transport contract. |
| E2 | **The marker is `threadSource: "switchboard"`**, persisted as `thread_source` in the rollout's `session_meta`. It records where a thread was *started*: a native thread continued in a terminal still reopens in the conversation view, and either view can open it. A fork sends `threadSource` again. | Measured: our own free-text value, in the first line the scanner already reads, kept by every resume path, not inherited by `thread/fork`. `source` is `vscode` for every app-server thread and `originator` names the creating client, so neither can be the marker. |
| E3 | **Fixed floor 0.151.0** (owner, 2026-12-08; it was 0.144.0). An older installed Codex is refused with a clear message, and the user opens the session in the terminal (E7, owner, 2026-12-08; it was to move there by itself). A turn the server refuses (`model_not_found`, "requires a newer version of Codex") is shown as a readable message. | 0.151.0 is the first version whose history can be read in pages without the experimental capability (T6), and updating Codex is one command. Turns complete from 0.144.0 on, a bound the server sets through the models it gives a version, and that one rises by itself. |
| E4 | **The handshake asks for `experimentalApi`, for the user questions alone** (owner, 2026-12-08; since #909 also the running session's model). | A question needs it in every version. No turn may come to depend on it: `test/codex-app-server-schema.test.js` pins what does, so a Codex that changes its experimental half costs the questions and not the turns. |
| E5 | **The session gets a switch for Codex' plan mode** (owner, 2026-12-08), a step of its own after T11. | A question to the user comes only on a plan-mode turn (O6), so without it the questions card is unreachable. |
| E6 | **A tab whose start failed stays open** (owner, 2026-12-08), for every backend and whatever `tabAutoCloseMode` says. | The message in it is all the user learns about why. |
| D1 | **`maxRefreshMs` is 25 minutes, and the cache measurement is not repeated** (owner, 2026-12-08, on T14). | One sample per gap: hit at 30 minutes, miss at 60. |

Planner (reversible; each is argued where it is used):

| | Choice | Why |
|---|---|---|
| P1 | History comes from app-server, not from the rollout: resume with `excludeTurns: true`, then page `thread/items/list` (the plan paged `thread/turns/list` too; the items alone are enough, T10). One mapper turns a `ThreadItem` into a conversation entry, live and for history. | 0.171.0 marks full-history hydration deprecated. The rollout is a second grammar (`response_item`), and a second mapper is how a live session and its history start to differ. |
| P2 | One `codex app-server` child per session, started with no daemon flags, and the backend never relies on or leaves a daemon. | The TUI's resume path uses a detached daemon (#759) that survives a quit; the native child is a plain pipe child the quit path already stops (`.claude/rules/main-process.md`, "Quitting WAITS"). |
| P3 | The launch decision (resume, fork, session id, options) reaches the protocol instance through a neutral field of what `buildLaunch` answers, handed on by the spawn path. The core reads it as opaque. | `buildLaunch` has no place in its argv for a thread id: the protocol, not the command line, carries it. |
| P4 | The busy edge is `turn/started` and the idle edge is `turn/completed` (which carries the status and the error), not `thread/status/changed`. **Measured (T1, O3): holds** for plain, interrupted, steered, failed and compaction turns; `thread/status/changed` (`active`) comes just before `turn/started` and (`idle`) just before `turn/completed`. | A compaction's measured order puts `thread/status/changed` (idle) before `turn/completed`; the turn's outcome (`completed`, `interrupted`, `failed`) is only on the latter. |
| P5 | The core's held queue (#702) holds a follow-up; a steer is `turn/steer`. | The core already holds prompts sent while a turn runs; app-server has no follow-up request. **Measured (T1, O3): stands** — no `thread/queue/changed` was sent in any run, and a steer lands inside the running turn. |

## What the existing code forced (as it was before the build)

1. **The `rpc` half is a static object shared by every spawn, and its commands are stateless functions.** `start()` calls
   `rpc.createDecoder({ cwd })` once per session (`src/app/agent-rpc.js:280`) and every request builder is called with an id
   only (`request(rpc.abortCommand)`, `src/app/agent-rpc.js:1231`; `rpc.sendCommand({ id, text, mode, ... })`,
   `src/app/agent-rpc.js:1279`). Codex needs state between them: `turn/steer` must send `expectedTurnId` and `turn/interrupt`
   a `turnId`, both known only from the stream, and a thread id the server generates. Hence E1's
   per-spawn instance.
2. **Nothing can happen before the handshake, and the core starts talking at once.** `start()` ends with `followIdentity()` and
   `followContext()` (`src/app/agent-rpc.js:1534`), and `request()` writes immediately (`src/app/agent-rpc.js:420`). A
   runtime that must be initialised first needs a gate in front of `request()` and a failure path when the handshake fails.
   `start()` requires only `createDecoder` and `responseOf` of the half (`src/app/agent-rpc.js:249`).
3. **The session id is the runtime's.** Claude takes `--session-id`; Codex generates the thread id. The core already
   follows a runtime-named id through `adoptIdentity` (`src/app/agent-rpc.js:455`, an `identity` op or `stateCommand`), so a
   new session re-keys once at bootstrap, as pi-native does (spec 30, "State and identity").
4. **Responses and server requests share one stream.** `responseOf(msg)` decides what answers a request of the core
   (`src/app/agent-rpc.js:1158`). JSON-RPC server requests (approvals, questions) carry `id` and `method`; a response has no
   `method`. The half must not read a server request as the answer to a client request that happens to have the same id.
5. **A server request must always get an answer.** Codex waits on it. The decoder returns ops only, so an unsupported server
   request (account token refresh, attestation, dynamic tool call, legacy approvals) needs a way to write a JSON-RPC error
   back: the instance needs the core's `write`.
6. **The conversation's history is asked of the runtime through one request** (`messagesCommand`, `src/app/agent-rpc.js:1597`)
   or read from a file (`entriesFromTranscript`, `src/app/agent-rpc.js:1658`). Paging `thread/turns/list` and
   `thread/items/list` is several requests, so it needs a third form (see "The seam").
7. **Codex has no conversation normaliser.** `normalizeTranscriptEntries` exists for Claude and Pi
   (`src/backends/claude-native/index.js:364`, `src/backends/pi-native/index.js:271`); the Codex descriptor declares none (no
   hit in `src/backends/codex/`). The conversation view draws Claude-shaped entries (text, `tool_use`, `tool_result`;
   `src/backends/pi/transcript-view.js:1`), so the ThreadItem mapper is new work in the codex-native folder, not reuse.
8. **The parser did not record how a thread was driven** (it does since T4). `src/backends/codex/parser.js` read `thread_source` only to drop
   a guardian review or a subagent rollout; an unfamiliar value passes, which is what the
   marker relies on. No `transport` field was on the Codex row. `backends.openerFor` hands a row to a driver whose `transcriptsOf` is the owner and whose
   `transport` equals `row.transport` (`src/backends/index.js:426`).
9. **The executable.** The spawn path starts a pipe child without a shell and refuses what it cannot start directly
   (`src/app/terminal/spawn.js:1509`; `resolveArgvExecutable` answers `null` for an npm `.cmd` shim, `src/main.js:1476`).
   Codex installed through npm on Windows is exactly that shim (`codex.cmd` → a Node entry → the native `codex.exe` inside a
   platform package). claude-native refuses a shim for the same reason (`src/backends/claude-native/index.js:93`). O1 is
   how it was solved for Codex.
10. **The terminal Codex declines idle maintenance**, and still does. The hook and the `rpc` half's `maintenanceCommand` and `usageOf` are spec 45's.

## Row ownership and reopening

The rule is spec 30's and spec 32's: two backends over one store cannot both own a row, so the row stays Codex's and how it was
started is a field of its own. The driver declares `transcriptsOf: 'codex'` and a `transport`, and declares no discovery, no
parser and none of the live-record hooks.

- **The marker.** `thread/start` and `thread/fork` send `threadSource: "switchboard"`. The Codex parser sets `row.transport`
  when `thread_source` is that value (a small marker module in the Codex folder spells it once, beside the reader, as
  Claude's and Pi's do), bumping `PARSER_SCHEMA_VERSION`. The parse state keeps it, so an append does not lose it.
- **What it means (E2).** "Started natively", not "driven natively right now". A terminal resume appends to the same rollout and
  leaves the marker (measured), so a thread started here and continued in the TUI still opens in the conversation view; the
  user can pick the terminal per session (#670), which is stored in `session_meta.opener` and wins over the marker.
- **The other direction.** A thread started in the TUI has no marker and opens in the terminal; the user can still open it in
  the conversation view by choice. Resume over app-server needs no marker.
- **A fork.** `thread/fork` does not inherit the marker, so the adapter sends it again. A fork made by the TUI's `codex fork`
  is not ours: it writes `thread_source: "user"` (measured, O7) and opens in the terminal.
- **Switched off or missing.** `openerFor` hands a marked row to the driver only while it can launch; otherwise the row goes
  back to the terminal Codex, which reads the same rollout. The spawn path's launch overlay records the driver and
  `rowOwnerOf` turns it into the owner before the stamp (`src/backends/index.js:505`), so nothing outside the Codex folder
  names either id.

## The protocol mapping

Wire facts measured on 0.171.0 (`docs/backend-formats.md`): no `jsonrpc` member, `initialized` is a notification with only a
`method`, no `--stdio`. The names below are 0.171.0's; the regression coverage (below) is what keeps them honest per version.

| Core operation (neutral) | Codex app-server |
|---|---|
| Start of the child | `codex app-server` (the native program on Windows, O1) |
| Bootstrap | `initialize` with `clientInfo`, then the `initialized` notification, then `thread/start` or `thread/resume` (`excludeTurns: true`) or `thread/fork`; answers the thread id for the `identity` op |
| New thread | `thread/start { cwd, model?, approvalPolicy?, sandbox?, approvalsReviewer?, threadSource: "switchboard" }`, the reviewer for a review or a task (#939) or where the user chose one (`whoApproves`, #990) |
| Resume | `thread/resume { threadId, excludeTurns: true, model?, approvalPolicy?, sandbox?, approvalsReviewer? }` |
| Fork | `thread/fork { threadId, threadSource: "switchboard", excludeTurns: true, model?, approvalPolicy?, sandbox?, approvalsReviewer? }` |
| Send a prompt | `turn/start { threadId, input: [{type:'text'}, {type:'image'}...], effort? }`; the answer is the turn, the stream carries the rest |
| Steer | `turn/steer { threadId, expectedTurnId, input }` with the turn id the instance holds. It cannot be withdrawn (#995): app-server has no request that takes a `turn/steer` back, and `thread/queue/delete` covers Codex's own queue only (codex-cli 0.179.0) |
| Follow-up while busy | held by the core (P5), sent as a `turn/start` when idle |
| Stop | `turn/interrupt { threadId, turnId }`; the turn ends `interrupted` and the decoder marks `outcome: 'stopped'` |
| Busy and idle | `turn/started` and `turn/completed` (P4, O3) |
| Streamed text, reasoning, tool activity | `item/agentMessage/delta`, `item/reasoning/*`, `item/started` and `item/completed` for `commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`, `plan` and the others; one mapper for these and for items paged from history (P1) |
| Context fill, usage, cache figures | `thread/tokenUsage/updated` (`last`, `total`, `modelContextWindow`); `usageOf` answers per call from `last`; the sidebar lists `last` and `total` (#921, spec 43) |
| Command approval | server request `item/commandExecution/requestApproval` → an `ask` op; the answer `{ decision: accept | acceptForSession | decline | cancel }` goes back under the server's request id |
| File-change approval | `item/fileChange/requestApproval`, same decisions |
| Permission request, MCP elicitation | `item/permissions/requestApproval`, `mcpServer/elicitation/request` → asks; exact card shape decided in T9 |
| User question | `item/tool/requestUserInput` → a questions ask; `serverRequest/resolved` closes an ask answered elsewhere. Sent only on a plan-mode turn, which needs `capabilities.experimentalApi` at `initialize` (measured, O6) |
| Unsupported server request | `account/chatgptAuthTokens/refresh`, `attestation/generate`, `item/tool/call`, legacy approvals: answered with a JSON-RPC error so Codex does not hang; the backend touches no login |
| Compaction | `thread/compact/start` answers `{}`, then a turn (`turn/started`, a `contextCompaction` item, `turn/completed`) |
| Models | `model/list` for the running session's picker (#909); the launch's picker asks `codex debug models` (#878) |
| Notices | `warning`, `deprecationNotice`, `configWarning`, `error` become notices; a refused turn's error becomes the readable message of E3 |

As built (T7, `src/backends/codex-native/rpc-protocol.js`), where it adds to the table:

- **A Stop in the gap is kept.** Between the answer to `turn/start` and `turn/started` Codex refuses an interrupt and the turn
  runs on, so a Stop pressed there goes out with the start. With no turn at all the interrupt names an empty turn id, which
  Codex answers and which stops nothing.
- **Whatever names another thread is dropped.** One connection also carries the turns of an agent Codex started.
- **The context is announced, not asked for:** the decoder sends the core's `context` op, and the bootstrap answers the model
  so the session line has it before the first turn. The fill is `last.inputTokens` against the window, as the sidebar reads it.
- **"Trying again" is said once per turn.** Codex counts its reconnects one notification each, and without a network it goes on
  for minutes.
- **What the handshake says is kept for the view.** A warning during it, and whatever Codex writes right behind the answer that
  opens the conversation (a resumed thread's context fill), arrives before the waiting code resumes; the instance reads that
  answer as its line arrives.
- **A line written as keys while a turn runs** (the trigger watcher, a launcher) joins that turn: Codex has no queue to put it in,
  and a second `turn/start` does the same. Only the composer's prompt is held (P5).
- **`deprecationNotice` is not shown**: it speaks to the client, not to the user.

As built (T8, `src/backends/codex-native/items.js`): one mapping from an item to entries, for the live item and the listed one.

| Item | Drawn as |
|---|---|
| `userMessage`, `agentMessage`, `reasoning` | the user's line, the agent's text, a thinking block (its summary, else its content) |
| `commandExecution` | a command block with the command asked for, not the shell's line; its output, and the exit code when it is not 0 |
| `fileChange` | one block per file: new content, an edit (a rename shows both paths), a deletion |
| `mcpToolCall`, `dynamicToolCall`, `collabAgentToolCall` | a call with its arguments and its result |
| `webSearch`, `imageView` | a call without a result, when it is over; a page opened or searched is a `WebFetch` with its address (#932) |
| `subAgentActivity` | a line, "Agent <name> started" with its model and effort, "finished", "got a message", "was interrupted" (#932) |
| `imageGeneration` | a call with its prompt when it is over, and the saved file as a document card with the picture in it (spec 33); `[Image]` without either, a sentence after a failure (#932) |
| `plan` | text (O9) |
| `contextCompaction` | a note |
| anything else | nothing |

- A call is two entries, at its start and its end; the entry's key is the item's id.
- What a stopped turn had written is drawn as the message it would have become, because Codex never finishes that item. After a
  failure too, but there it is no reply. An attempt Codex gives up and writes again is dropped.
- A command that outlives its turn gets its result when it ends.
- No `document` element but for a generated picture: nothing else in an item says that a result is a file.
- An agent Codex starts has a thread of its own, and its turns are not drawn here nor listed in the sidebar (#932, decided 2026-12-22).
- `turn/plan/updated` is not drawn. No turn has sent one here yet.
- A call Codex rejects before it runs does not show, because Codex does not report it.

As built (T9, `src/backends/codex-native/approvals.js`): every request of Codex' is answered, by the user or with an error.

| Codex asks | Card | Answers |
|---|---|---|
| to run a command | approval, with the line that runs and its folder below the command | once, for this session (where Codex offers it), refuse |
| to change files | approval, every file named in full | once, for this session, refuse |
| for more permissions | a choice, with what they reach | for this turn, for this session, refuse |
| the user a question | the questions card; a single secret in a masked field | the answers, a note with each |
| to use a server's tool (an elicitation, measured) | approval, with what the tool is called with | once, refuse |
| what a tool server asks (elicitation) | yes or no for a form without fields; a link and yes or no for a page. A form with fields is declined with a notice: no card takes every kind of field | accept, decline, cancel |

- The app remembers none of these answers; "for this session" is Codex' own, and reaches only the command or the files it was
  asked about, which the button says. A lasting rule (`acceptWithExecpolicyAmendment`) is
  not offered.
- What Codex would remember for a server's tool (`_meta.persist`) is not offered; how the answer says so was not measured.
- A request that cannot be read, an answer that cannot be made, and an approval that does not say what it is for, or asks for a permission the card has no
  words for, is a no.
- A question of an agent Codex started is asked in this session, says so, and stays open when this session's turn ends. Its patch
  is on the card, because it is nowhere else in this conversation.
- `serverRequest/resolved` closes a question Codex no longer waits for.
- A question Codex asks the user needs a turn in plan mode (O6, T11a below). Codex lists no item for it, so the answered
  question leaves no entry in the conversation.

As built (T10): a view that opens the conversation reads it with `thread/items/list` alone, newest first, 50 items a page and at
most 2000; above that a note says that the start is missing. The items go through T8's mapping.

- A new thread cannot be listed before its first turn, and is empty.
- A message a Stop cut off is not in Codex' list. It keeps its place behind the rest of its turn for as long as the process runs,
  and is gone after that. So does a call that still runs, should Codex not list it.
- The list of an older Codex has no times (0.151.0 has none, 0.171.0 has), so its entries have none.

As built (T11a): the session line shows Codex' mode, and Shift+Tab or a click switches between `default mode` and `plan mode`,
through the hooks claude-native's permission modes use (`modeCycle`, `modeInfo`, `setModeCommand`, `launchMode`).

- The switch is `thread/settings/update`, not a field of every turn: Codex keeps the mode with the thread, says so in
  `thread/settings/updated`, and a resume answers it. A new thread and a fork start in the default mode; a resume on a Codex that
  does not say (0.151.0) shows none until it is switched.
- A switch has to name a model and an effort and sets both, so it names the ones the thread has.
- It counts from the next turn on; a running turn, and what is steered into it, stays in the mode it began in.
- A plan Codex proposes is drawn as text. There is no "carry it out" button: switch back and say so.

As built (T12): a prompt, a held prompt and a steer carry images (PNG, JPEG, GIF, WebP, up to 5 MB each), as `data:` URLs behind
the text. No file is written, and a conversation read back has its images. Any other file is named in the text by its bare path (#922),
which Codex reads itself. Measured on 0.174.0 (`scripts/measure-codex-app-server.js atpath`, gpt-6-luna): app-server does not
expand an `@<path>` in a text input either; a 64 KB file named that way added no input tokens and the model saw no content. The GUI handles its supported slash commands before a turn (O10); the `!` line is not offered (O11).

As built (#909): the model on the session line opens the picker Claude (GUI) has (spec 32, E22 and E23), with the models
`model/list` gives for the account and the efforts of the model in use. A pick is `thread/settings/update { model?, effort? }`, which
Codex keeps with the thread, in either mode, from its next turn on; no setting is written.

- Every turn is sent with an effort where the launch named one, so an effort picked since takes its place.
- An effort the new model does not take gives way to the one that model starts with, in the same request.
- The line shows the new model without figures until a turn of its own reports some; what a turn still running reports is the old
  model's and is dropped.
- The request is experimental, like the plan mode's, so E4's "for the questions alone" became "for the plan mode and the running
  session's model": a Codex that changes it costs those and not the turns.

Clicked through (T13, demo instance, Codex 0.174.0 on gpt-6-luna): a file change refused and allowed, a steer, a Stop, a fork (marked
again, named after its parent), a running session switched to the terminal and back, a conversation held by another client, a
terminal Codex left at its prompt beside a GUI turn in one project (it took its own row with its own first turn), an agent's patch
(asked in this session, with its file), the backend switched off (the row opens in the terminal), and Codex 0.150.0 (refused with
the sentence). An MCP tool's question and a `writeStdin` approval did not come up.

- A start that fails is said in the tab, and since E6 that tab stays open, for every backend: the general "close a tab after its
  session ended" setting took it, and the message, away after five seconds.

## The seam in agent-rpc (neutral, first, on its own)

Everything here is added to `src/app/agent-rpc.js` and read there before any backend declares it
(`.claude/rules/backends-modes.md`, "A runtime-driven backend keeps its translator and nothing the core already has";
`test/runtime-backends.test.js` fails an `rpc` key the core does not read). Every addition is optional, and a half that
declares none of it behaves byte for byte as before.

- **A per-spawn instance.** The half may declare `createInstance(spawn)`; the core calls it once in `start()` and lays the
  answer over the half: the instance's own members win, every other key reads the half (as built in T2, `instanceOf` in
  `src/app/agent-rpc.js`). The answer must be a plain object — a class instance keeps its methods on its prototype, where
  the copy does not reach, so it is refused — and capability keys the view reads off the declared half (`imageInput`,
  `shellLines`) stay the half's. `spawn` is `{ cwd, env, options, appliedOptions, forkFrom, init, link }`, with
  `link = { write, request }`: the core's own, so a line the instance writes still goes through `noteSent` and the
  closed-stdin guard, and answers "not running" until the session runs.
- **A bootstrap.** The instance may declare `bootstrap(link)`, a Promise. Until it settles, `request()` waits; the handshake's
  own requests use the link and bypass the gate. A refusal or a timeout ends the session with a notice in the backend's words
  (the child is stopped through the ordinary kill, so the exit handler and the tab's end-of-session path run unchanged). What it
  answers may carry `{ sessionId, notices, context }`: the id goes through `adoptIdentity`. As built (T3): a refusal is answered as
  `{ error }`, the sentence for the user; a throw is logged and worded by the core, because its text was not written for a
  reader. The link never waits for the gate, in the handshake or after it. A turn that was waiting when the handshake failed
  goes back to the input, and idle maintenance stays closed until it is over.
- **Opaque launch data.** `buildLaunch` may answer an `init` object the spawn path hands to `startAgentProcess` and the core
  hands to `createInstance`. The core reads nothing in it (P3).
- **Server requests.** The instance may write a reply through `link.write` (an error for an unsupported request); an ask is
  answered through the existing `answerCommand(id, answer, ask)`, which receives the ask and writes under the server's id.
- **Paged history.** A third form beside `messagesCommand` and `entriesFromTranscript`: `loadEntries(link, { cwd })`, a Promise
  of the entries, called by `attach` (`src/app/agent-rpc.js:1594`). The sequence contract of `attachFromTranscript` applies
  (entries sent recently that the history lacks, and keys for ops the snapshot already holds). As built (T3): it wins over the
  other two forms, waits for the bootstrap, and a throw refuses the attach.

What the seam must not change is shown by the existing suites: `test/agent-rpc*.test.js`, `test/claude-native-rpc.test.js` and
`test/runtime-backends.test.js`, and a real turn on claude-native (Haiku) and pi-native (Haiku 4.5) after the step.

## Launch, version and fallback

- **Executable.** The native program (O1). The start path starts something it can stop with the process-tree kill, and the
  quit path reaches it. A bare program name never goes with a project as `cwd` (CLAUDE.md reflex 10,
  `test/no-bare-exe-in-cwd.test.js`).
- **Version gate.** As claude-native's (both are `src/backends/cli-version.js` with a floor of their own): checked only when a session is about to start
  (`probe({ launch: true })`), asynchronous, cached by the binary, an unreadable version does not refuse. The floor is a constant
  of 0.151.0 (E3). Below it the backend is not launchable: `probe` says "Codex (GUI) needs Codex 0.151.0 or newer; X is
  installed", the start is refused with it (see "As built" below). A floor that rises is a one-line change and a changed sentence.
- **Server-side refusals.** A turn that fails with a model or version error is surfaced as the CLI's own message plus a short
  line naming the installed version, never swallowed into "the session did not answer".
- **Trust.** Print mode in Claude skips the trust dialog, so claude-native declares `trustBeforeStart`
  (`src/backends/claude-native/index.js:256`). App-server silently ignores a project's own Codex configuration in a folder the
  home's config does not mark trusted (measured, O2), so the backend declares the gate, which fails closed.
- **One writer per thread (#759).** App-server refuses a resume of a thread another client holds (`already has an active
  writer`). The backend words that for the user (O8); it never
  starts a daemon of its own. The hold is short after a TUI ends (measured).

As built (T11, `src/backends/codex-native/index.js`), where it adds to the above:

- **Below the floor a session is refused, not moved.** The version needs a child process, so the lists that decide where a row
  opens (`openerFor`, `launchableIds`) do not know it: they know whether a program was found. A row marked for this backend on
  an older Codex says the sentence when it is opened and opens in the terminal by the row's own switch, or with this backend
  off. claude-native does the same.
- **The one-writer retry is opening the session again** (O8). The refusal says where to close it; there is no button.
- **The terminal backend never pairs with a thread started here.** Codex names its own sessions, and a terminal at its prompt
  has no rollout, so it is paired by folder and time; without the marker check it took the rollout of a GUI session started
  beside it (`startedHere` in `src/backends/codex/index.js`).
- **The trust answer is Codex' own file,** shared with the terminal backend: granted in one, it is there for the other.

## What the descriptor forwards and what it declares itself

As claude-native does (`src/backends/claude-native/index.js:213`): the store, parser version, trust answer, skills and resource
listing, plugin and app listings, changelog and the other answers about Codex's store and format are Codex's, forwarded.
`transcriptsOf: 'codex'`, `transport`, `modeLabel: 'GUI'`, `trustBeforeStart`, `supportsFork: true`, an `rpc` half, `probe` with
the launch check, and a `configFields` subset taken from Codex's own (model, effort, approval, sandbox first; each other field
only after it was measured on app-server, as claude-native did in #685, O4; the three tool-group toggles `discoveryTools`,
`reviewTools`, `taskTools` joined with #911, owner's field objects). The `sharedResources` offer stays with the
terminal backend (one source, not two). A template does not inherit the driver (the existing `NOT_INHERITED` mechanism). The
capability rows answer per backend, `limited` with a note where the driver changes the answer.

## Idle maintenance (the #828 requirement)

`idleMaintenance()` answers, with spec 45's neutral shape: `{ cacheClass, maxRefreshMs, warm: true, compact: true, callsCold: true }`.

- **A miss can be called.** `thread/tokenUsage/updated.last` carries `inputTokens` (which includes the cached part, measured)
  and `cachedInputTokens`, and the measured miss read 0. `usageOf` maps it to the core's `{ input, read, write }` with `input` the
  uncached part, so spec 45's hit rule (read against the previous prompt) applies unchanged. `callsCold` is true with the
  capability row `limited`: one sample per gap, one model, one account.
- **`maxRefreshMs`.** Hit at 30 minutes, miss at 60, one sample each; 25 minutes is the value that fits. Decided in T14 (D1) and
  recorded here, with whether to repeat the measurement.
- **The warm turn** is a `turn/start` of the backend's fixed sentence, as claude-native's and pi-native's are worded in their
  folders. **The compaction** is `thread/compact/start`: it answers `{}` at once and then runs as a turn, so `endsBy: 'idle'`,
  `confirmedBy: 'compacted'` where the decoder sends that op when the `contextCompaction` item completes (the `thread/compacted`
  notification and `ContextCompactedNotification` exist in the schema and were not seen, so nothing depends on them).
  `answerStartsTurn` answers true for the warm turn; a compaction's empty answer says nothing, and the core waits for its turn.
- Both go over the pipe through the core's maintenance gate; no PTY path exists.

As built (T14): as above, with `maxRefreshMs` 25 minutes and `cacheClass` `30m` (D1; the owner did not ask for the measurement to be
repeated). A compaction takes no instructions here. Codex gives its items their ids itself, so a
warm turn read back is known by its words, as Pi's is. Where Codex wrote a summary of its reasoning before the `ok`, that summary is
not folded, and the reply behind it is not folded when read back.

## A server added while the session runs (#910, measured; the reload and the dialog are built)

Measured on Codex 0.174.0 with `gpt-6-luna` by `scripts/measure-codex-mcp-hot-add.js` (its own `CODEX_HOME`, one thread, a
throwaway stdio server in `config.toml` and a second one handed over as a `-c` launch override, the way the terminal Codex
backend hands a launch the app's own servers, spec 34; at the time of this measurement this backend handed none, `providesMcpInjection: false`; #911 has changed that, see "The app's MCP servers"). The schema that version writes (`codex app-server generate-json-schema`) names
`config/mcpServer/reload` as a request without params (`params: null` in the extract).

- **`config/mcpServer/reload` answers `{}` and reaches the running thread.** A server added to `config.toml` is started
  (`mcpServer/startupStatus/updated` for the thread: `starting`, then `ready`) and its tool is called in the next turn on
  the same thread; servers already connected are **not** started again. A server dropped from `config.toml` is no longer
  offered: no state for it after the reload, and the model no longer lists its tool. Whether its process ends is not
  measured. Nothing reaches the thread without the request.
- **A reload re-announces every server that remains.** After `config/mcpServer/reload` the thread received
  `mcpServer/startupStatus/updated` `ready` for each server still configured, a `-c` launch override included (`delta`), and
  nothing for the one dropped from `config.toml` (`alpha`). Where the announcements fall against the `{}` answer is not fixed:
  the click test saw them arrive after it.
- **The `-c` server survives a reload.** After two reloads the override's server was still `ready` and its tool listed.
  So a reload keeps what the launch was given, and a running process cannot be given **another** `-c` server: servers
  the app would hand over that way are fixed for the process, and only `CODEX_HOME`'s `config.toml` was measured to change what a reload brings.
  Measured with one stdio server as an inline `-c` table; the app passes its own (an HTTP server) as dotted per-field keys
  (`src/backends/codex/mcp-inject.js`), which is expected to behave the same and is not measured.
- **`mcpServerStatus/list` reads the configuration, not the thread.** It listed a server written into `config.toml` before
  any reload, and each call started and ended its own short-lived copy of every stdio server. It cannot answer what a
  running thread has.
- **A call to a server's tool needs an approval.** Under `approvalPolicy: 'never'` it failed (`MCP tool call requires
  approval, but approval policy is never`); under `on-request` Codex asked through `mcpServer/elicitation/request`, which
  this backend already draws as a card (T9).
- **The prompt cache after a reload is not settled.** The turn after the first reload read 0 cached tokens in two runs
  and 16,000 of 16,167 and 17,920 of 18,073 in two others; the turn after the second reload hit in all four.
- **Not measured:** a project's `.codex/config.toml` (only `CODEX_HOME`'s was tested).

As built (spec 50, plan 910 T7/T8), all in `src/backends/codex-native/rpc-protocol.js`: the server dialog and a bare `/mcp` are
fed by the thread's `mcpServer/startupStatus/updated` notifications, which the session's instance keeps per server name
(`serversNow()`, read by the core in place of a request, because `mcpServerStatus/list` would start a copy of every stdio
server). Rows carry a name and a state, no tool counts and no actions; an error goes through `safeError`. A manual reload sends
`config/mcpServer/reload` and the descriptor answers `{ manual: true, auto: 'notice', when: 'any', removes: 'dynamic-only' }`:
no automatic reload, because the `-c` rows are fixed for the process, so a changed project list gives a restart notice (plan D10).
On a successful reload a row not announced again since the request is held as pending (`settling`, so the dialog polls) and
dropped when no announcement arrives within `REANNOUNCE_GRACE_MS` (3 s), which covers both orders against the answer.

## The app's MCP servers (#911)

Status: **built** (T13 the descriptor, T14 the launch; the click test is T16), together with #910 (plan `docs/plans/910-mcp-live-reload/`, steps T12-T16). Kept here, not in spec 50,
because it is this backend's own channel and its measurements; spec 50 only cites what it changes for the reload.

- **What.** A Codex (GUI) session gets the servers a terminal Codex session in the same project gets: the app's own HTTP server (its
  `discovery`, `review` and `tasks` groups, specs 35, 37, 39, 41) and the project's external servers (spec 36), through the per-spawn
  injection quartet (spec 34). The backend takes Codex' `buildMcpInjection` / `releaseMcpInjection` / `acceptsMcpTransports` /
  `externalMcpTakes` as they are: `-c mcp_servers.<name>.*` overrides appended after `app-server`, secrets in the child's environment
  by name, nothing on disk.
- **Tool groups.** codex-native declares `discoveryTools`, `reviewTools`, `taskTools` (the owner's field objects, so one stored
  value per CLI, #761), and since #912 `diffTool` as well: it was chosen (O10 (b) of the #910 plan), taken back after the
  first measurement below (2026-12-09), and returned once a late decision could reach the session. Whether Codex (GUI) can
  itself run a review or a task is the next section.
- **The diff group (offered since #912).** In the click test the review opened over the GUI session and was answered in its
  panel (Accept and Reject show on hover over the diff, as for every session). But Codex did not wait for the decision: the model
  answered that `openDiff` was "still waiting" while the review was open. Measured with `scripts/measure-codex-mcp-inject.js
  --delay` (Codex 0.174.0, `gpt-6-luna`, an http tool answering late): calls of 90 s and 200 s completed; with 640 s and 400 s
  the turn ended after about 295 s and 196 s with "still running", no `mcpToolCall` end was sent, and `tool_timeout_sec=700`
  changed nothing. So it is not Codex' per-server tool timeout, and the bound is not fixed.
  Measured again on Codex 0.179.0 (2026-12-23, `gpt-6-luna`, effort low, one run each, a decision after 400 s):
  - **One open call.** After about 218 s the model wrote "the tool call is still running" and the turn completed normally, so
    the model ends it, not an error or a timeout. Codex kept the connection open and took the answer at 400 s
    (`mcpToolCall` completed, with the result, outside any turn). Asked in the next turn, the model did not know the result.
  - **Two-phase** (`--pending`: an id at once, a second tool that waits up to 45 s per call). With a decision after 20 s it
    worked. With 400 s the model asked twice and ended its turn after about 100 s with "still pending". With texts that say
    not to end the turn while it is pending (`--firm`) it asked four times and ended after about 200 s.
  - So neither way alone carries a decision that takes longer than a few minutes: something has to start a turn once the user
    has decided. Codex (GUI) has that path (`queueAppTurn` in `src/app/agent-rpc.js`), for a terminal session the app has
    none yet, but `codex queue --thread <id> --message <text>` reaches a running one (measured on 0.179.0, see "A message
    queued from outside" in `docs/backend-formats.md`).
  Built that way (#912): `openDiff` answers `PENDING` after 45 s, `diffResult` has the decision, and a late one is announced,
  here through `queueAppTurn` and in terminal Codex through `codex queue`. Spec 34, "Two phases (#912)", has the contract.
- **Approvals.** A call to a server's tool is asked through the session's approval card: `mcpServer/elicitation/request` with
  `codex_approval_kind: 'mcp_tool_call'` (`approvals.js`). Under `approvalPolicy: never` the call fails, with the app's servers too.
- **Fixed for the process.** `-c` servers survive `config/mcpServer/reload` and cannot be changed in a running process (above), so a
  changed project list reaches a running Codex (GUI) session as a "restart to apply" notice, never as a reload (spec 50, D10).
- **Measured (T12).** Codex 0.174.0, `gpt-6-luna`, `scripts/measure-codex-mcp-inject.js`: the argv comes from `buildMcpInjection`
  itself (dotted keys `url`, `bearer_token_env_var`, `env_http_headers`, `command`, `args`, `env_vars`; secrets only in the child's
  environment), against a throwaway streamable-HTTP stub per http row and a stdio stub.
  - **All three shapes connect for the thread.** Bearer http (`bearer_token_env_var`), http with another header
    (`env_http_headers`) and stdio (`env_vars`) each went `starting` then `ready` within 0.2 s of the thread. The
    stubs saw `initialize`, `notifications/initialized`, `tools/list`; the bearer and the header arrived (yes/no logged, never the
    value) and the stdio child received its env variable. Each tool was listed and called, and its result came back.
  - **`on-request`: a question per call, `mcpServer/elicitation/request`.** `params`: `threadId`, `turnId`, `serverName`,
    `environmentId` (null), `mode: 'form'`, `message` (`Allow the <server> MCP server to run tool "<tool>"?`), `requestedSchema`
    (an empty object schema) and `_meta`: `codex_approval_kind: 'mcp_tool_call'`, `persist: ['session', 'always']`, `tool_name`,
    `tool_description`, `tool_params`, `tool_params_display`. Redacted copy: `test/fixtures/codex-app-server-mcp/0.174.0-mcp-tool-elicitation.json`.
    `{ action: 'accept', content: {} }` runs the call (`mcpToolCall` completed with the stub's text); `{ action: 'decline', content: null }`
    ends it `failed` with `user rejected MCP tool call`.
  - **`never`: every call fails, no question.** (A tool that says it only reads needs no approval and runs, #939.) All three `mcpToolCall` items ended `failed` with `MCP tool call requires approval, but
    approval policy is never`; the stub's `tools/call` was not reached.
  - **A reload keeps the app's rows.** `config/mcpServer/reload` answered `{}`; all servers stayed `ready`, none was started
    again. What a thread started after the reload does with them was not measured.
  - **The token appeared nowhere in the app-server's stdout** (every line searched for each token value; stderr was not captured). Elicitation `tool_params`
    held none.
  - **Not measured:** a failing token (a wrong bearer); `persist` choices ("session", "always") as answers; a server with a tool
    that takes parameters (`tool_params_display` is empty here); the `diff` group's server shape; a project's `.codex/config.toml`.
- **The launch (T14, as built).** No change to `buildLaunch`: `spawn.js` composes for any backend with `providesMcpInjection === true`,
  appends the injected args to `launch.args` (so they follow `app-server`) and merges the token env into the child's env; thread options
  stay in `init`. The argv log lines (this one and the terminal's argv line) replace the injected slice with its count and the server names,
  because a stdio server's `args` or a URL can carry a secret. The registration is released by the session's exit handler, which also runs
  when the start throws or the child ends at once (refused version, failed bootstrap). The discovery list marks the caller by the session's
  current id (`realSessionId`, read per call), so a new thread's adopted id is the caller after the re-key; the bridge's registration is
  re-keyed by the shared re-key. A row the emitter cannot take (a non-bearer `Authorization`, an env-key clash) is logged and left out, and the
  session starts. `test/codex-native-mcp-launch.test.js` pins this.
- **Approvals (T15, as built).** The measured request (fixture above) is drawn as the approval card
  (`<tool> of <server>`, the question, the arguments, the tool's description), with `once` / `refuse` only. `persist: ['session',
  'always']` is not offered because it was not measured as an answer. The card reads nothing of the server's URL or credentials. Under
  `never` the failed `mcpToolCall` result keeps Codex' sentence and `items.js` (`neverNote`) adds the app's words (Approval is `never`,
  so no call to a tool server is allowed; start with Approval set to `on-request` to be asked). No launch notice. Answer shapes per ask
  kind: an approval card answers `{ action: 'accept', content: {} }` / `{ action: 'decline', content: null }`, both as measured; a
  confirm or link ask (a server's own question, a page to open) answers `{ action: 'accept', content: {} }` / `{ action: 'accept' }`
  and a plain `{ action: 'decline' }`, not measured. `NO['mcpServer/elicitation/request']` (`refusal()` and the error path of
  `answerLine`, for a request no card was drawn for) also sends plain `{ action: 'decline' }`: unmeasured, left deliberately.
- **Capability row.** `mcpInject` is `limited` since T13 (see the capability row there).

## A review or a task on Codex (#939)

Codex (GUI) is a target of `startReview` (spec 39) and `startTask` (spec 41). Each profile is three values on `thread/start`:

| | `approvalPolicy` | `sandbox` | `approvalsReviewer` |
|---|---|---|---|
| Review (`reviewProfile`) | `never` | `read-only` | `user` |
| Task (`taskProfile`) | `untrusted` | `danger-full-access` | `user` |

Measured on Codex 0.179.0, Windows, `gpt-6-luna` (2026-12-22, `scripts/measure-codex-profiles.js`). The thread was told to run a
harmless command, write through the shell, create a file by patch, write outside the folder, commit in a git worktree, run a
command an `allow` rule names, and call a tool that says it only reads and writes a file anyway.

- **The reviewer has to be named.** With `approvals_reviewer = "auto_review"` in the user's configuration and no
  `approvalsReviewer` on the thread, a read-only `on-request` thread wrote everything it was told to, commit included, and asked this client
  nothing: Codex' own reviewer approved each request. `approvalsReviewer: 'user'` on the thread wins over that configuration.
- **From 0.180.0 the automatic reviewer is the default (#990).** Measured on 2026-12-30, one run each, `on-request` with
  `workspace-write`, every question refused, no reviewer in the configuration:

  | Codex | Reviewer sent | Windows sandbox | Reviewer in force | Questions | Written |
  |---|---|---|---|---|---|
  | 0.179.0 | none | unelevated | `user` | 4 of 4 steps | nothing |
  | 0.180.0 | none | unelevated | `auto_review` | none | the shell write, one outside the folder, a commit |
  | 0.180.0 | `user` | unelevated | `user` | 4 of 4 steps | nothing |
  | 0.180.0 | none | not set | `user` (sandbox in force: read-only) | 4 of 4 steps | nothing |

  So an ordinary Codex (GUI) session that names no reviewer gets no approval card there; its verdicts arrive as
  `item/autoApprovalReview/started` and `/completed`, which the view does not draw. Reviews and tasks name `user` and keep asking.
  Terminal Codex is not measured.
- **The user's choice: `whoApproves` (#990).** Codex' own setting (default, nothing is sent), You (`user`) or Codex (`auto_review`),
  on a start, a resume and a fork. The key is not the profiles' `approvalsReviewer`, so no stored value loosens the start of a review or task;
  resumed later, a finished one follows the user's options, this one included. Codex keeps a thread's reviewer on a resume, so going
  back to Codex' own setting changes new sessions only.
  Where Codex keeps another reviewer in force, an ordinary session runs and says so in a notice (`reviewerNotice`). On a resumed
  task "Codex" brings the sandbox field's default with it, as a changed policy does (below).
- **Review: nothing is written, nothing is asked.** Under `never` the shell write failed in the sandbox, no patch was applied and no
  question came. `on-request` with refused questions held as well; `never` was taken because it does not depend on the client's answers.
- **Task: one question per action.** `untrusted` asked for every command and every patch, and a refused one was not carried out. A yes
  ran it. Under `workspace-write` or `read-only` an allowed command still ran in the sandbox, failed there, and was asked about a
  second time; a commit in a worktree always is such a case, because the git folder lies outside it. So a task has no sandbox
  under it, like the tasks of the other two targets.
- **`untrusted` exists on this protocol only.** Codex dropped it from its command line and its configuration file (#617). Should it go
  here too, `thread/start` is refused and no task starts.
- **An `allow` rule of the user's own wins over all of it.** A command that a rule in Codex' `rules` folder allows (its terminal
  writes one for "always allow") ran without a question and outside the sandbox, in both profiles and under `never`. App-server has
  no switch for it (`codex exec` has `--ignore-rules`). A profile with a denied read path keeps such a command inside, by Codex' source,
  but the unelevated Windows sandbox refuses to start with one. Owner decision (2026-12-22): offer the review and say so.
- **A tool of an MCP server that says it only reads** (`readOnlyHint`) is called without a question, whatever it does.
- **Without a Windows sandbox** (`windows.sandbox` not set) read-only is a policy with nothing behind it: Codex then asks for every command, and
  under `never` refuses it, so a review there can read little.

**The start is checked.** `thread/start` answers the values in force, and a managed configuration can hold one back. Where a
profile names the reviewer, `permissionsHold` (`src/backends/codex-native/launch-init.js`) compares all three and ends the start when one differs. An
ordinary session is not held to them.

**The caller's model and effort (#946).** `childChoices` names `model` and `effort`, released through `callerModels` and
`callerEfforts` (spec 39, "Caller's model and effort"). The model goes on `thread/start`, the effort on `turn/start`; the three values above stay
the profile's. The model list is `codex debug models`, so a model Codex hides or does not list is refused even when released (without an answer from the account it is the list bundled with the installed Codex). Codex itself does
not refuse a level its model does not list (measured), so the app's check is the only one.

**The level `persistent` (#948)** is for sessions, not for a review or a task: it gives a turn a budget of 24 hours and tells the
model to go on, against a cap of 10 or 30 minutes here. A review or task on a stored `persistent` starts without an effort, and Codex' own
setting decides; one set in the user's `config.toml` still applies there. In a running session the level comes with the list of the
model in use, as every other. The keep-alive turn of the idle schedule is sent with it unchanged: measured once, after a stopped
turn, it answered `ok`, ended by itself and read its prompt from the cache.

**A finished task that is resumed.** Codex keeps a thread's policy, sandbox and reviewer, and a resume replaces each alone
(measured). With nothing set in Switchboard the task goes on asking about everything. With only an approval policy set it
became `on-request` without a sandbox, which asks about nothing, so the launch then adds the sandbox field's default
(`src/backends/codex/resumed-permissions.js`; the spawn path says `startedAs`). A fork starts from Codex' own
configuration and takes none of it.

Not measured: a hook of the user's that answers a permission request (by Codex' source it can approve before this client is
asked), an agent the task starts, input typed into a command that already runs, macOS and Linux.

## Deliberate differences from the TUI

Confirmed at the end of the build: no TUI-only commands or key handling; approvals are cards, not the TUI's
dialogs; no `/resume` picker inside the session; the app's own held queue stands in for the TUI's input buffering; an agent
spawned by Codex shows as the parent's tool activity (the child rollouts stay dropped from the sidebar, `docs/backend-formats.md`);
no auto-review (`approvals_reviewer`) card for the guardian's verdict unless the protocol sends one (O3); skills, slash commands
and the `!` shell line were not in the first stage (O10, O11).

## Regression coverage against the version-specific schema

The issue asks for it; the design is two layers, both in the suite.

1. **A committed extract** of the generated schema for the floor and the newest measured version (method names, required and
   known fields, the enum values the adapter relies on, `ThreadSource`'s type). Produced by a script from
   `codex app-server generate-json-schema` (no account, no turn; `scripts/measure-codex-app-server-schema.js` is its
   ancestor and holds the same list of what the backend needs, which the new script replaces so there is one list). Every
   request the adapter builds is checked against it: required fields present, no field the schema does not have, no method
   the version lacks; every notification and server request the decoder handles is a name in the version's schema; every
   server request of the schema is either handled or answered with an error.
2. **A live check** that generates the schema of the installed Codex when one is present and runs the same assertions, skipped
   (with a stated reason) when none is installed or it is older than the floor. It is how a new Codex release is checked against
   the adapter before a user meets it.

As built (T6): `scripts/extract-codex-app-server-schema.js` writes the extracts (`test/fixtures/codex-app-server/`, 0.151.0 and
0.171.0) and holds the one list of what the backend uses; `test/codex-app-server-schema.test.js` runs both layers over
`test/helpers/codex-app-server-registry.js`, which each later step fills from the backend's own builders. A field of ours the
schema does not name is an error, because the server would ignore it in silence. Each extract says what takes the experimental
capability, and a message that uses such a thing without asking for it is an error too.

`scripts/measure-codex-app-server.js` stays the way to re-measure turns; a version that moves the floor is a re-run of both.

## Open

Numbered and stable. O4 and O11 are open; the others are answered at the line.

- **O1 — launching on Windows.** The default npm install is a shim the spawn path cannot start. Options: resolve the native
  binary inside the platform package from the shim's location (skips the wrapper's environment handling and may miss its PATH
  addition for bundled tools); run the Node entry of the shim with `node` on PATH (keeps the wrapper; needs Node); `cmd.exe /d /c`
  (one more process, argument quoting). Measure each against the process-tree stop and the wrapper's environment, then decide
  (T1, T5).
  **Measured (T1, 2026-11-24), decision still T5:** read from the 0.171.0 source, the npm package's `bin/codex.js` resolves
  `@openai/codex-<platform>/vendor/<target triple>/bin/codex.exe` and starts it with two added variables only,
  `CODEX_MANAGED_PACKAGE_ROOT` and `CODEX_MANAGED_BY_<package manager>` (`NPM` for npm; update hints); it changes no `PATH`.
  Measured: the native binary and the Node entry run with this Node both start `app-server` without a shell and answer
  `initialize`, and both end when stdin closes; by hand, a plain kill of the Node wrapper and a process-tree kill each left no
  `codex.exe` behind. `docs/backend-formats.md`.
  **Decided and built (T5): the native program** (`src/backends/codex-native/executable.js`). On Windows a `codex.cmd` is read
  for the npm entry it runs, and from there the program is found the way that entry finds it (npm nested, hoisted and
  project installs, pnpm's links). One process fewer than the Node entry, and no Node needed on PATH; a layout it does not
  know is refused with a sentence, and the terminal Codex still runs there. Off Windows `codex` on PATH is started as it is.
  Unmeasured: bun's, Volta's and Scoop's shims.
- **O2 — trust.** Does app-server honour a project's own configuration, hooks and MCP servers in an untrusted folder?
  Decides whether `trustBeforeStart` stays.
  **Measured (T1):** no. A project `.codex/config.toml` was ignored in a folder the home's config did not mark trusted, without
  any prompt or notice, and read once `[projects.'<dir>'] trust_level = "trusted"` was there. So the trust gate stays: without
  it a project's own settings silently do not apply. Hooks and MCP servers were not tested separately.
- **O3 — turn edges and queues.** The busy/idle edge for a normal turn, an interrupt and a steer; `thread/queue/changed`; whether
  `thread/status/changed` ever outlives `turn/completed`; the shape of an error turn. Decides P4 and P5.
  **Measured (T1):** every turn — plain, interrupted, steered, failed, compaction — ends with `thread/status/changed` (`idle`)
  immediately followed by `turn/completed`, which alone carries the outcome (`completed`, `interrupted`, `failed`) and the
  error (`message`, `codexErrorInfo`, `additionalDetails`, `misalignment`); P4 holds. A failed turn passes through
  `thread/status/changed` `systemError` and an `error` notification first. A steer is answered with `{ turnId }` and shows as a
  second `userMessage` item inside the same turn; a steer naming another turn, or with no turn running, is refused (`expected
  active turn id …`, `no active turn to steer`). An interrupt is answered `{}`; the agent message it cut off gets no
  `item/completed`. No `thread/queue/changed` was sent in any run, so P5 (the core holds follow-ups) stands.
- **O4 — which Codex options a native session takes.** `profile`, `search`, `oss`, `addDirs`, `configOverrides` against the
  `config` object and per-turn fields. First stage offers model, effort, approval and sandbox only; the rest are measured one by one.
  **The MCP part is answered (#911, T12-T14):** MCP injection (`-c mcp_servers.*` overrides appended **after** `app-server`, secrets in
  the child's env) and the discovery, review and task tool groups, measured and built; see "The app's MCP servers".
  **Measured (T1), one part:** `-c key=value` placed before `app-server` takes effect (`-c model=…` set the model a
  `thread/start` without `model` reported).
- **O6 — `experimentalApi`.** Whether the user-question request needs the capability at `initialize`, and what else it turns on.
  **Measured (T1):** it needs more than the capability. `item/tool/requestUserInput` came only on a turn sent with the
  experimental `collaborationMode: { mode: "plan", settings: { model, reasoning_effort } }`, and that field is refused without
  the capability ("turn/start.collaborationMode requires experimentalApi capability"). Without plan mode the model did not ask,
  with or without the capability. So user questions are a plan-mode feature on an experimental API; what else the capability
  turns on was not listed. The request carries `questions` (`id`, `header`, `question`, `options`, `isOther`, `isSecret`),
  `isBlocking`, `autoResolutionMs`, `itemId`, `threadId`, `turnId`; the thread status meanwhile is `active` with
  `waitingOnUserInput`; the answer `{ answers: { <id>: { answers: [<label>] } } }` was accepted.
  **Found (T6):** the paged history needs it too, at the floor: `thread/turns/list`, `thread/items/list` and `excludeTurns` are
  experimental up to 0.150.0 and plain from 0.151.0. **Decided:** the floor rises to 0.151.0 (E3) and the capability is asked for
  the questions alone (E4).
- **O7 — marker after a TUI fork** of a native thread (unmeasured; the documented limitation is that it opens in the terminal).
  **Measured (T1):** a TUI `codex fork` of a marked thread writes `thread_source: "user"`, with `forked_from_id` set and
  `originator` and `source` copied. It is not a native thread and opens in the terminal, as documented.
- **O8 — the retry and wording of the one-writer conflict.**
  **Measured (T1):** a `thread/resume` while another app-server process has the thread loaded is refused with code `-32600`,
  "thread <id> already has an active writer", also after that process's turn had ended and it only kept the thread loaded
  (`hold`). By hand: a TUI that had only resumed (no turn sent) did not block it; after TUI sessions through the managed daemon
  a resume was refused once and passed a few minutes later, so when the daemon lets go was not pinned down (#759 measured the
  TUI's own hold at up to 15 s). **Answered (T7, T11):** "This conversation is open in another app or terminal. Close it there,
  then open it here again.", and no retry of the app's own.
- **O9 — plans.** How a Codex plan item and its updates are drawn, with no approval step. (T1 found that a plan mode exists,
  as the experimental `collaborationMode: plan` on `turn/start`.) **Answered (T8, T11a):** the proposed plan is an item of its own,
  `plan`, with its text, and is drawn as text.
- **O10 — skills and `/` commands in the composer. Answered (#915):** `skills/list` supplies enabled skills for the running session, including project and plugin roots. A picked skill is sent as `{type: "skill", name, path}` after main verifies that exact pair against a fresh list; held prompts retain the pair. The GUI completes `/` from the backend's supported command list. `/skills` opens the picker, `/mcp` the server manager, `/model` the model picker, `/model <id>` chooses a listed model, `/plan` enters Plan mode, `/compact` starts compaction, `/status` shows model and mode, `/pwd` (also `/cwd`) shows the working directory, `/new` and `/clear` open a new conversation, `/fork` forks, `/rename` renames, `/copy` copies the last reply (the newest `agentMessage` on the first `thread/items/list` page), `/quit` and `/exit` stop the session after the Stop button's confirmation, and `/help` lists the GUI commands. Unsupported commands and unsupported arguments return an error before a model turn; the composer keeps the draft. A first token that is a path of more than one segment (`/etc/hosts`) is text. Every typed `$name` is matched against a fresh list (`forceReload`, only for this check; the picker and the sidebar take Codex' cached list), and the first that names a skill decides: one enabled skill is sent as the skill item, several are refused, a switched-off one is refused. A word that names no skill (`$5`) stays text. The inventory is based on Codex 0.174.0's TUI list (see `docs/codex-gui-commands.md`).
- **O11 — the `!` shell line** (`thread/shellCommand` exists in 0.171.0), later stage.
- **O12 — image input form.** A `localImage` path needs a per-turn temporary file (an ephemeral per-spawn file, CLAUDE.md
  reflex 11 exemption); `image` may take a URL form. Measure which the server accepts.
  **Measured (T1):** both. A turn with `{ type: "localImage", path }` and one with `{ type: "image", url: "data:image/png;base64,…" }`
  each completed on a 1x1 PNG. **Answered (T12):** the `data:` URL, which `thread/items/list` gives back whole.

(O5 was the owner's deferred item and is D1 above.)

## Known limitations

- **Not there:** the TUI-only slash commands listed in `docs/codex-gui-commands.md`, the `!` line (O11), every option of terminal Codex besides model, effort, approval,
  sandbox and the app's tool groups (O4). An unsupported slash command is refused; a `!` line goes to the model as text.
- **A review or a task is bound by the user's own Codex rules** in one direction only: what they always allow runs unasked ("A review or a task on Codex").
- **App-given MCP servers (#911) are fixed for the process:** the `-c` servers cannot change in a running session, so a changed project
  list needs a restart to apply (spec 50, D10). Under approval policy `never` a call to one of their tools fails.
- **Fast mode** (Codex' service tiers) is not offered.
- **Questions need plan mode**, which is an experimental part of Codex' protocol (E4, E5). An answered question leaves no entry.
- **A plan has no "carry it out" button:** switch back to the default mode and say so.
- **One program at a time.** A conversation open in another client cannot be opened here until that one lets go.
- **The floor of 0.151.0 will rise:** the server decides which versions get which models. Below it a session is refused and not
  moved to the terminal.
- **A fork runs on the model set in Switchboard, else on Codex' default one,** not on its parent's.
- **The cache bound is one sample per gap on one model** (idle maintenance).
- **An agent Codex started** shows as the call that started it; only its approvals are asked here. One that runs on after the turn
  does not hold idle maintenance back, as Claude's background tasks do not.
- **Unmeasured:** Codex installed through bun, Volta or Scoop on Windows; a real turn on 0.151.0 (its schema is checked); an MCP
  tool's question and a `writeStdin` approval on screen; the backend on macOS and Linux.
