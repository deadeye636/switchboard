---
paths:
  - "src/backends/claude-native/**"
  - "src/backends/codex-native/**"
  - "src/backends/pi-native/**"
  - "src/backends/rpc-shared.js"
  - "src/app/agent-rpc.js"
---

# Pipe-Driven Native Backends

Architectural invariants for backends driven directly over stdin/stdout pipes without terminal emulation (`claude-native`, `codex-native`, `pi-native`). Specs: `docs/specs/30-pi-native.md`, `docs/specs/32-claude-native.md`, `docs/specs/49-codex-native.md`.

## Core Principles

1. **Protocol Rigor:** Communications adhere strictly to measured RPC protocols (`src/backends/claude-native/rpc-protocol.js`). Read messages line-by-line using streaming JSON parsers.
2. **Approval & Interactive Cards:** Decisions, tool approvals, questions, and plans must be rendered onto dedicated conversation cards rather than falling back to pseudo-terminal inputs. The one exception is an ask a core observer answers first (`agentRpc.observe`): a review session's asks are refused by the review runner and draw no card (spec 39, "Read-only enforcement").
3. **Session Ownership & Forwarding:** Native drivers must cleanly delegate descriptor hooks (such as `skillInvocation`) to their underlying CLI counterpart while preserving pipe session identity.
4. **Clean Process Teardown:** Ensure child processes receive graceful termination signals before killing streams to avoid orphaned background agent processes.

## What the `rpc` half declares

**What the `rpc` half declares, because runtimes differ (#657).** The core used to assume Pi's shape in each
of the places below; each is a declaration of the half now, and a second runtime-driven backend states its
answers instead of the core learning its format:

- `responseOf(msg)` → `{ id, payload } | null` — REQUIRED (`start` refuses a half without it). Which line
  answers a request of the core's, and under which id; `payload` is what the caller gets, with
  `success: false` + `error` for a refusal. Everything else goes to the decoder.
- `stateCommand` + `sessionIdFromState` — optional, a pair. A runtime that can be ASKED which session it
  is on is asked at start and after every settled run; one that cannot announces a move with an
  `{ op: 'identity', sessionId }` op instead. Both paths re-key through the one shared re-key.
- `sendAcknowledged: false` — a runtime that answers no turn line. The write is the send, and the write
  of a turn to an idle session is its busy edge, because nothing in such a stream says a turn began.
  A turn line written while one runs (anything but a steer) is counted as OWED until a turn starts, and
  the turn-hold asks `agentRpc.turnQueueOf` before the row's `readTurnQueue` (#660): Claude Code keeps a
  `priority: 'later'` line in memory and writes its `enqueue` only as the turn before it ends (measured),
  so the transcript cannot hold the idle between the two turns.
- `messagesCommand` + `entriesFromMessages`, or `entriesFromTranscript({ sessionId, cwd, forkFrom })` with an
  optional `entryKey(entry)` — where an attach gets the conversation so far: asked of the runtime, or
  read from the transcript the backend knows how to find. The file can be behind the pipe or ahead of it,
  so the core adds the recently sent entries the file lacks and stamps each `append` op with its key, and
  the view skips an op for an entry its snapshot already holds (the sequence contract in
  `attachFromTranscript`). **An `entryKey` must be unique for the life of a conversation**: the view skips
  an op by its key, so a key used twice hides the second entry. `forkFrom` is the session a fork was
  started from: Claude writes a fork's file only with its first turn (measured), so until then
  claude-native reads the parent's, which holds the same lines under the same uuids.
- `imageInput: { types, maxBytes }` — the images a turn may carry (#662). `sendCommand` then receives
  `images: [{ mimeType, data }]` beside the text and puts them into its own protocol's shape. The core refuses
  anything outside the declaration before it writes, and `backends-list` carries it to the conversation view,
  which refuses it before it attaches. A half that declares nothing takes no images. All three runtime-driven
  backends declare it, with the one `IMAGE_INPUT` in `src/backends/rpc-shared.js` (#656): claude-native
  sends image content blocks, pi-native Pi's `images` field, codex-native `data:` URLs.
- `createInstance(spawn)` — optional (#734, spec 49). A half that keeps state per session — a runtime that hands out
  turn and request ids, so a stop has to name the turn that runs — answers an object per start, and the core lays it
  over the half (`instanceOf` in `agent-rpc.js`): the instance's members win, every other key still reads the half.
  That object is the session's `rpc`, so its `createDecoder` and its commands share whatever state it closes over.
  `spawn` is `{ cwd, env, options, appliedOptions, forkFrom, init, link }`: `init` is what `buildLaunch` put on the
  launch for it, passed through spawn.js untouched; `link` is `{ write, request }`, the core's own, which answers "not
  running" until the session runs. The answer must be a PLAIN object (own members, copied once; a getter is read once):
  a class instance keeps its methods where the copy does not reach, so it is refused, as is a non-object, before the
  child runs. Capability keys the view reads off the declared half (`imageInput`, `shellLines`, …) stay the half's and
  are not overridden by an instance. codex-native and pi-native declare one (pi-native keeps the reports of its two internal MCP
  commands there, #910); claude-native none.
- `bootstrap(link)` — optional (#734, spec 49), a Promise: the handshake of a runtime that takes nothing before it. Every
  request of the core waits for it, its line built only then; the handshake's own go through `link`, which does not wait.
  It answers `{ sessionId, notices, context }` (each optional) or `{ error }`, a sentence for the user. A refusal, a throw (worded
  by the core, never shown) or the startup bound puts up an error notice and ends the child through the ordinary `kill`.
- `loadEntries(link, { cwd })` — optional (#734), a Promise of the conversation so far, for a runtime that answers it in
  several requests. It wins over `messagesCommand` and `entriesFromTranscript` and is merged like a transcript read, so
  declare `entryKey` beside it. A throw refuses the attach; a partial answer must throw, not return.
- A request the RUNTIME makes that the half does not support is answered through `link.write`, from the decoder.
- `gracefulStopMs` — a runtime that still writes on the way out: stdin closes first, the tree is killed
  after that long, and nothing more is written to it meanwhile. Pi declares none (#653 E14: a wait only
  where the CLI needs one). Its session manager writes each entry synchronously once the session has an
  assistant reply, and keeps the entries before that in memory without flushing them on exit — so a wait
  would save nothing, and a pi-native attach reads `get_messages`, not the file.
- Not a declaration, but part of the same contract: an attach also answers `notices`, what the spawn path said
  through the process's `notice` ("resumed on <model>", "started a new one instead"), because the attach's reset
  clears every notice the view holds (#654). They are kept only until the first turn starts, so a later attach does
  not draw the start under turns it no longer belongs to (#754).
- `contextCommand` + `contextFromResponse` — optional, a pair (#691). The session line's context fill and
  model, answered as `{ percent, tokens, window, model }`; asked at the start and after every settled run. A runtime that
  announces its fill instead sends it as a `context` op, with no pair (#734). `window` is the model's full window, never the
  size the runtime compacts at; that goes into `compactAtTokens` where the runtime names it (#957, spec 28). An answer
  may add `baseline: true` (nothing has been sent yet) and `breakdown: { categories: [{ label, tokens, kind, slot }],
  lists: [{ id, label, rows: [{ name, tokens, title?, deferred? }] }] }` (#758); `kind` is `used`, `buffer`, `free` or
  `deferred`, and `slot` a fixed colour place or null. A list with the id `memory` also feeds the session line's tooltip.
  claude-native answers both, pi-native neither. `serversSettled(response)` is optional, beside `serversCommand` (#758):
  true once the servers have settled, false while one is connecting, null with nothing to wait for or no answer. The core
  asks the fill once more when they have settled, or anyway after about a minute; it does not look while a turn runs, and
  a turn that ends after they settled has already asked, so then it asks nothing more.
  claude-native asks `get_context_usage`, pi-native reads its `get_session_stats`. A runtime whose fill answer
  names no model but whose state does declares `modelFromState(response)` (#692): the core reads it from the
  `stateCommand` answer it asks anyway and puts it into the context (pi-native: `get_state`'s `model.name`, else
  its `id`). `contextDuringTurn: true`
  asks it inside a turn too, once per burst of finished entries (#697) — only for a runtime MEASURED to answer
  mid-turn; claude-native declares it, pi-native does not.
- `modelsCommand` + `modelsFromResponse` + `setModelCommand` — optional, together (#865): the running session's model, picked
  from the line; `modelFromSwitch` names it where the fill does not. `setTuningCommand` beside `tuningCommand` +
  `tuningFromResponse` (#872), or beside `tuningNow()` for a runtime that announces its settings (#909, codex-native), is its
  effort and fast mode.
- `modeCycle` + `setModeCommand(id, mode)` + `modeInfo(mode)` — optional, together (#696). The session's
  permission mode, switched from the view: `agentRpc.cycleMode` walks `modeCycle` from the mode last named and
  SKIPS a mode the runtime refuses, so what the session can enter is the runtime's answer. The decoder names the
  current mode as a `mode` op (`modeInfo`'s `{ id, label, symbol, tone }`), which the core keeps for a later
  attach. The switch is the session's; nothing writes the backend's stored option. pi-native declares none.
  **The mode before the runtime names one** (#730) is two more optional answers: `launchMode(options)` — the
  mode `buildLaunch` put on the command line for those options, or `null` (an instance may answer what its handshake
  learned: codex-native, since it is asked after the bootstrap) — and `configuredModeCommand` +
  `configuredModeFromResponse` (a pair), asked only when the launch named none. Each answers a mode id; the
  core draws it through `modeInfo` and drops it once a mode is known otherwise — named by the runtime or
  switched by the user. A backend answers `null` where its answer would be a guess, and the line then stays
  empty. Where the answer depends on the model, the backend declares `startModeFor(id, context)` (#753): the
  core asks it with the first `contextFromResponse` answer and draws what it returns, or nothing for `null`.
  claude-native turns `auto` into `auto` or `default` by the model's family, because a model can refuse it.
  **Modes the app owns** (#731): `modeLocal: true` means a switch sends nothing to the runtime and sets the mode
  in the core alone (pi-native's gate, whose answers are the app's); `setModeCommand` is then not needed.
  `modesOffered(options)` says whether a launch has modes at all (pi-native: only with the gate on). After a
  local switch the core answers any open approval the new mode lets through.
- `approvalAutoAnswer(ask, memory)` + `approvalRecord(ask, answer)` + `approvalRulesOption` — optional (#731).
  For a backend whose approvals are the app's rather than the CLI's. Before drawing an approval card the core
  asks `approvalAutoAnswer` with `{ mode, sessionKeys, projectRules }` and, on an answer, writes it and draws
  nothing; after the user answers a card it asks `approvalRecord`, which may return `{ session: key }` and/or
  `{ project: rule }`. `src/app/approval-memory.js` keeps both — a session's keys under its id, a project's rules
  as lines of the option `approvalRulesOption` names — and reads them for the next question. What a key or a
  rule MEANS is the backend's alone; the core stores strings. claude-native declares none: Claude's own rules
  decide there, and its "in this project" is a rule Claude writes itself (#674).
- `stopTaskCommand(id, taskId)` — optional (#691). Stops ONE background task and leaves the turn alone; a
  half without it offers no Stop in the Background list. The running list itself is a `tasks` op the decoder
  sends (`{ id, kind: 'shell'|'agent'|'task', description, detail, toolUseId, subagentId, startedAt }` — `subagentId` is
  the `agentId` of the subagent row an agent task is, or `null`; #695) — what runs beside the turn, which for
  claude-native includes a foreground agent while the turn waits for it (#768) — and a `subagent` op
  (`{ agentId, live }`, #769) is a subagent's exact start or end, which the core delivers as a binding's
  `subagent-start` / `subagent-stop` and closes on exit; a decoder sends one only for edges its runtime states
  for every agent, a stopped one included — and a finished
  task is a neutral `task-notice` entry — the renderer reads neither CLI's markup. The decoder may declare
  `taskOutputFile(taskId)`: the file its runtime named for that task, which the core reads by task id so the
  view never names a path. A `task-notice` entry may carry the same file as `_task.outputFile` — live and read
  back from a transcript (#725). The core takes it off before the entry leaves main, stats it, and stamps
  `_task.hasOutput`: true only for a local absolute `.output` file that is not empty (a network path is
  refused before any stat). The core strips it on an `append` op and on an attach from the transcript — those
  are the two places a notice arrives today; a backend that starts sending one through `entriesFromMessages`
  or a `reset` adds the same split there first. The view offers Output on that
  field alone, and `taskOutput` reads the file the notice named by task id, so a card read back after a
  restart still opens its output.
- **A tool result may carry a neutral `document` element (#755).** A backend that knows a result is the file a
  `Read` named stamps `{ type: 'document', path, kind, name, pages, range? }` first in that result's content
  array, built only through `src/backends/document-ref.js` (`documentElement` answers `null` without a usable
  path or a preview kind, so there is no element for an image with no file behind it). It never changes the input
  line, so `entryKey` does not move. **A `document` element that arrives with a path is foreign and is dropped**;
  Claude's own `document` block (the base64 PDF) has no path and passes through. The call is the only source of
  the path, so a decoder keeps a call-id map beside its tool kinds. The core notes the element's path in the
  session's registry at the same op sites as the task output (an `append`, a `reset`, both attaches) and
  `src/app/documents.js` opens only a path its session's backend reported. Two contract additions come with it:
  the core passes its session's working directory to `createDecoder({ cwd })` and to
  `entriesFromMessages(res, { cwd })`, because Pi names a file relative to it and its normaliser sees one message
  at a time; a half that does not need it ignores it. Codex (GUI) stamps only a picture Codex generated and saved (`imageGeneration`, #932). A backend that does not stamp (Hermes, agy) keeps
  its images inline. Spec 33 has the rest.
- **A steer that is not delivered yet, taken back** (#995) — optional, one of two pairs, because runtimes differ:
  - by id, `withdrawSteerCommand(id, steerId)` + `steerWithdrawn(response)` → `true` (taken back) / `false` (too late) /
    `null` (not said). `sendCommand` gets the steer's id as `id` and puts it on the line. The decoder tells the end of the wait as
    `{ op: 'steer-settled', id, withdrawn? }` (`withdrawn: true` when the runtime dropped it undelivered), and an `append` whose
    `entryKey` is that id settles it too, before it is drawn. claude-native.
  - by clearing, `clearQueueCommand(id)` + `clearedQueue(response)` → `{ steering, followUp }` (texts) or `null`, for a runtime
    that can only empty its whole queue. Its `queue` op must carry the complete lists, and the one that adds a steer must come before
    the answer to that steer. The core follows the list, sends the others again from its own copies and refuses when the queue
    holds anything it did not send as a steer. pi-native.

  codex-native declares neither, and a steer there gets no id. The core keeps the waiting steers (`state.steers`) and answers them as
  `steers: [{ id, text, images }]` beside the held prompts (`held` op, attach). `agent-send` answers `steer: <id>` and `agent-held`
  `withdraw` takes that id. `held-back` carries a `reason` while the session runs: `withdrawn` (confirmed after the caller was
  answered) or `replaced` (the runtime moved to another conversation).
- `answerCommand(id, answer, ask)` gets the question it answers, for a runtime that wants part of its own
  request back.
- `assistantTextOf(entry)` — optional (spec 39). The text of an assistant entry, finished or still streaming (a partial has the same shape), in the backend's own shape,
  `null` for anything else (a user line, a tool result, an assistant line holding only tool calls). The core hands it to
  a session's observer (`agentRpc.observe`, the review runner's way of following a session without a view); one turn
  yields several assistant entries and the observer keeps the last text. Every runtime-driven backend declares it.
  Beside it, the decoder may put an `outcome` on a `busy: false` op — `'stopped'` for a turn a Stop ended, `'failed'`
  for one that ended in an error, absent otherwise — and the core hands it to the observer's `onBusy(false, outcome)`.
  A plan the user (or the review runner) declined interrupts the turn too and is neither.
- `asksUserOf(entry)` — optional (spec 45). Whether an entry is a question to the user or a plan approval (Claude: a line holding an `AskUserQuestion` or `ExitPlanMode` call, which follows the text line). A maintenance turn holding one is taken over: the core draws its reply text, live (an `unfold` op) and on read-back. The turn's prompt stays folded.
- The decoder may declare `noteSent(line)`: the core hands it every line it wrote, in the backend's own
  format, for an answer that means something only against what was asked. Claude ends a turn it was told to
  stop with the same `error_during_execution` result a failed turn gets (measured), so claude-native's
  decoder draws that result as "Stopped." only when a Stop went out before it. It also keeps the turn lines
  written, because Claude never plays a local command back (#718): the decoder draws such a line itself.
- `appCommandOp(text)` — optional (#719). A line the APP answers instead of writing it as a turn: the op the
  core handles for it, or `null`. `sendTurn` asks it first, draws the line as the user's entry and hands the
  op to `handleOp` — no turn, no busy edge, never held. claude-native names `servers` for a bare `/mcp`, and
  the core answers that op through `serversCommand` + `serverList` (a pair, like the figures): the backend's
  rows in words — `{ name, scope, group, groupOrder, state, tone, needsSignIn, settling, tools, toolList, error,
  actions }`, `tone` one of `ok` / `waiting` / `failed`, `settling` true while a row is in a state that changes by itself (the view asks again then, #910) — handed to the view as a `servers` op, which opens
  them as a manager (#728); nothing is appended to the conversation. `actions` is `[{ id, label, confirm? }]`
  in the backend's own words, decided from the server's state and kind; the core runs one through
  `serverActionCommand(id, name, action, extra)` + `serverActionResult(response)` → `{ ok, error, authUrl }`
  (a pair, both or neither) and refuses an action that builds no request. `tools` is the view's own page and
  sends nothing. A server's config never leaves the backend. A backend that already holds the answer declares `serversNow()` on its
  instance (codex-native: the thread's `mcpServer/startupStatus/updated` states; asking would read the config and start a copy of
  every stdio server) and the core answers from it without a request, in place of `serversCommand` (either one, beside `serverList`). pi-native
  names `servers` for a bare `/mcp` too and answers through an internal list command of its runtime extension (#910).
  `mcpReloadCommand(id, { rows, previous, manual })` + `mcpReloadResult(response)` → `{ ok, error, added, removed, failed?, restart?, declined?, kept?, reloaded? }` (a pair, both or neither;
  `failed` rows are not held, `restart` names rows left as the session runs them (kept as held, told once, #910 T10), `declined` rows the session will not take at all (not held, told once, #917), `kept` dropped names whose running server is not the list's (not announced as dropped), `reloaded: false` says nothing was reloaded;
  spec 50, #910) is the live reload of the servers: `rows` are neutral (the core leaves the launch-given ones out), `null` is a
  reload of the runtime's own configuration; the builder is pure (the core calls it twice, probe and real), and the error text
  goes through `safeError` in `rpc-shared.js`. The descriptor's `mcpReload()` answer says what the core may do with it.
- `restorePointOf(entry)` + `restoreFilesCommand(id, { point, dryRun })` + `restoreFilesResult(response)` →
  `{ ok, files, insertions, deletions, skipped } | { ok: false, error, detail }` + `restoreContext({ sessionId, cwd, forkFrom, point })` →
  `{ found, forkAt, forkFrom, forkBlocked, edits: [{ path, at }] }` — optional, all four or none (#924, spec 55). The files a session edited, back to
  before one of its prompts, by the CLI's own means. The core stamps `restorePoint` on such a prompt; the undo is the app's. `forkAt` is
  the last message a fork that ends before the prompt keeps, handed to `buildLaunch` and `entriesFromTranscript`; `forkFrom` the session to
  copy when it is not this one. `files` goes out as the CLI answered it: the core refuses a list it cannot read whole. claude-native only.
- A `!` shell line, two ways (#643, #786). A runtime with a shell command of its own declares `shellCommand` +
  `shellResult` (+ `shellAbortCommand`): the decoder raises a `shell` op and the runtime runs the line and books
  its output (pi-native). One without declares `shellLineResult(line)` instead, and its `appCommandOp` answers
  `shell` for a composer line: the core runs the line itself (`src/app/agent-shell.js`, in the project's terminal
  shell), stops it on Stop and on exit, and hands the finished line to the next turn as `sendCommand`'s
  `shellLines` (`[{ command, stdout, stderr, exitCode, cancelled, truncated, failed }]`). `carriesShellLines(text)`
  may hold them back for a line that must not carry them. A finished line no prompt took goes out as a turn of its
  own once the session is idle: `sendCommand` then gets an empty `text` beside `shellLines` (#788). The format the
  model reads is the backend's; claude-native puts the terminal interface's own markup in front of the prompt
  (spec 32, "Shell lines"). Either way `backends-list` says `shellLines: true`, and the composer shows its shell
  mode only there.
