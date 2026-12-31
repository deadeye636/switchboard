# 30 — Pi driven through its runtime, not through a terminal

Issue #568. The backend is `src/backends/pi-native/`, the core half is `src/app/agent-rpc.js`, and the
surface is `src/renderer/session/conversation-view.js`.

## What changes for the user

Every other backend is a CLI in a PTY. The app types into it and reads its transcript off disk afterwards.
Pi also has an RPC mode, `pi --mode rpc`: one JSON command per line in, responses and events out. The
backend described here starts Pi that way. It has no terminal. The app draws the conversation from Pi's
events and sends turns down the same pipe.

The terminal backend (`src/backends/pi/`) stays. Anyone who wants Pi's own TUI keeps it, and no backend
carries two surfaces that have to be kept in step. An unfinished conversation view takes nothing away.

In Settings, Pi and Pi (GUI) are one row and one page (#761, [spec 26](26-settings-screen.md)). The launch fields
both declare alike are stored once under Pi; `approvalGate` and `approvalRules` are this backend's own and stay
under its id.

## Decisions

| | Decision | Why |
|---|---|---|
| E1 | The **installed** `pi` runs over RPC. It is not bundled. | The issue asked for a bundled copy so Pi could be patched. Measured: 129 MB unpacked, ESM, and it would have to run as its own process from outside the asar. Nothing needs patching yet, so bundling waits for a reason and becomes an issue of its own. |
| E2 | A session this backend ran is **marked in its own transcript**. The row stays Pi's. | Both backends read one store, and a row can have one owner. See "Who owns a row". |
| E3 | Single view and panes only for the FIRST version. **LIFTED since #636** — such a session detaches, moves between windows and gets a grid card like any other. | The reason given at the time was that a detached window mounts a session by replaying its PTY and there is none here. That had already stopped being true: `createTerminalEntry` is the one place that chooses a session's surface, and the mount goes on through `attachEntrySurface`, which loads the conversation from the runtime rather than from a replay. |
| E4 | One commit per step, not pushed without a look. | — |
| E5 | **No trust, no start (#655).** A session starts only in a project Pi trusts. Without a saved yes the spawn is refused before anything runs, and the app asks the trust question itself — the same confirm the Projects manager uses — and starts again on a yes. Only the saved answer counts: the per-run "Project trust for this run" option is not offered here, and a stored value is ignored. | Over RPC Pi asks nobody whether a project may load its own settings and extensions, and a start with the project half left out is a session with less than the user expects and nothing saying so. The same gate applies to the Claude backend driven over a pipe (#653), where the CLI skips its trust dialog outright — one implementation, switched on by `trustBeforeStart` on the descriptor. A launch nobody made at the keyboard (the restore at start, the boot fallback) asks nothing and leaves the refusal in the tab; the trigger watcher only writes into running sessions and cannot hit it. |

## Who owns a row

The scan reconciles per backend. Its delete-diff is `cachedRowsOfBackend(id)`, so a row stamped with the
sibling's id would drop out of the owner's diff, and a transcript deleted from disk would leave its row
behind for good. The row therefore keeps `backendId: 'pi'`, and how the session was **driven** is a
field of its own:

1. The per-spawn extension (`src/backends/pi-native/runtime-extension.js`) appends a Pi `custom` entry,
   `switchboard-transport` with `{ transport: 'rpc' }`, unless the session already carries one. Pi
   holds it and writes it with the first message, so a session nobody wrote to leaves no transcript
   and no orphaned marker (measured on 0.84.4).
2. Pi's parser reads it into `row.transport`, stored in the `session_cache.transport` column (an appended
   migration, parser version 7). `src/backends/pi/transport-marker.js` is the one spelling of the marker
   both sides use.
3. `backends.openerFor(row)` answers which backend OPENS a row. A backend that declares
   `transcriptsOf: <owner>` and the same `transport` claims a marked row, but only while it could
   launch. Switched off, the row goes back to its owner, which runs the same binary over the same file.
4. `src/index/projects-view.js` puts that answer in the payload's `backendId`, and the spawn path's
   cache fallback asks the same function. The renderer resolves badge, surface and resume from the one
   field it always read. For a row whose owner and a driver of it can both launch, the sidebar keeps the
   OWNER's badge and draws a terminal or conversation glyph from that field beside it (#670, `sessionViewOf`
   in `src/renderer/dialogs/dialogs.js`). The badge names the CLI, the glyph the view; replacing the badge
   made a Claude row and a Pi row look alike.

   **The other surfaces name a session the same way (#683).** The tab strip's and the session bar's tooltips
   read `sessionBackendName` beside `sessionViewOf` and say "<owner> (GUI)" or "<owner> (terminal)" rather
   than the driver's label. The memory view lists one group per CLI: `memoryBackends` in
   `src/app/plans-memory.js` goes through `oneAskerPerCli`, so a driver, which forwards its owner's
   resources, no longer forms a group of its own or claims the owner's files under its name. The task and
   bookmark views already show the owner: neither table stores a backend, and `src/main.js` reads it from the
   session cache, which holds the owner. The grid card shows no backend at all, on purpose — the CLI's own
   screen says which it is.

   **A stored choice sits beside the marker (#670), in the same function.** `openerFor(row, storedChoice,
   launchable)` takes the view the user picked for this session (`session_meta.opener`, a backend id) and
   honours it before the marker, without requiring the transport match: the owner itself, or a driver of
   the owner that can launch right now (ready, enabled, not known to be missing). A stored choice that
   cannot launch falls back to the marker routing and stays stored, so it applies again once the driver is
   back. The payload carries the owner (`ownerBackendId`) and whether a choice is stored (`openerStored`)
   beside the effective opener. The spawn path reads the stored choice before the launch record, accepts an
   explicit one only through `isOpenerFor`, stores it only after a successful spawn, and the choice is
   copied to the new id at every re-key.

The marker says the session was driven over RPC **at least once**. Only this backend writes it and
nothing removes it, so a session that went native once opens native afterwards, even if someone later
resumed it in Pi's TUI by hand. That is the price of a marker only one side writes. Switching the backend
off is the way back: `openerFor` then answers the owner, and so does the spawn path, even for a session
whose launch record still names the native backend.

`test/backend-parity.test.js` holds the shape: a backend with `transcriptsOf` declares no discovery, no
parser and none of the live-record hooks. With them it could reconcile rows or adopt records, and its
file-tail state would compete with the edges from its own pipe. Its row-level hooks are the owner's
own functions, not copies.

## How the child is driven

`src/app/terminal/spawn.js` runs unchanged up to the spawn: backend resolution, the launch guards,
`buildLaunch`, the environment and the prompt templates (#569 works over RPC, because Pi expands a
template before it sends a `prompt`). Then, for a descriptor with `transport`, it starts a child on a
pipe through `agent-rpc.start()` instead of `pty.spawn()`. The launch has to name a real executable: there
is no shell to resolve Pi's npm `.cmd` shim, so the descriptor resolves it to `node <cli.js>`
(`src/backends/pi/exec-command.js`).

**The child is wrapped to look like a PTY.** `stop-session` calls `session.pty.kill()`, the quit path reads
`session.pty.pid`, the exit handler hangs off `onExit`, and the trigger watcher writes into `session.pty`.
Giving the child those members lets all of that run without learning about a second kind of session.
`kill()` takes the process **tree** on Windows, because Pi runs its tools as its own children.

**`write()` does something.** Text followed by a carriage return is a turn, and ESC or Ctrl+C on their own
abort. The seed prompt, the trigger watcher and a launcher all send exactly that into a PTY, so each
reaches this backend without knowing what it is.

### What crosses to the renderer

The backend's `rpc` half (`src/backends/pi-native/rpc-protocol.js`) turns Pi's lines into the app's own
ops: `reset`, `append`, `partial`, `tool`, `busy`, `queue`, `notice`, `ask`. The core adds `answered` itself,
when a question is answered or closed after a settle or an exit, and moves them all on one channel, `agent-event`, routed to the window that renders the session. Nothing outside the backend
folder knows a Pi event name.

Entries have the shape the Message History viewer already draws, produced by Pi's own normaliser
(`src/backends/pi/transcript-view.js`), so a live session and its history look the same. The one addition
is a partial: `message_update` carries a delta and no snapshot, so the turn being streamed is assembled
by `contentIndex`. It is sent at most every 60 ms, and anything else that happens flushes it first, so
nothing is reordered. How often it is drawn is the view's decision ([spec 11](11-performance.md), #1000).

### State and identity

- **Busy and idle** come from `agent_start` and `agent_settled`, not `agent_end`, which Pi says "may still
  be followed by retry, compaction, or queued continuations" (the reading #573 took for the terminal
  backend). They go through `hooks.deliverBindSignal`, the function a terminal's binding extension
  reaches, so the turn-hold, the inbox and the timeline cannot tell the two apart.
- **A question** an extension opens (`ctx.ui.select` and friends) reaches the client as
  `extension_ui_request`. It is reported as `waiting`, drawn in the conversation, and answered with
  `extension_ui_response`. Answering it inside a run reports `busy` again, because nothing else would
  until the run settles.
- **Identity** comes from `get_state`, at start and after every settled run, through the re-key every
  live binding uses (`adoptSessionId`). Pi names the session within seconds of starting, long before its
  first message.
- **History** is the transcript. A view that mounts or remounts asks `get_messages`. No second event
  log is kept that could fall out of step with it. A snapshot is taken at one moment while ops keep
  flowing, so every op carries a sequence number, the answer carries the number it was taken at, and the
  view holds what arrives while it waits and replays only what is newer. Without that, a turn that
  finished while a view was mounting was drawn and then wiped by the reset.
- **Questions Pi stopped waiting on** (a run that settled, a process that ended) are closed on the main
  side too, or every later mount would draw a dialog nobody can answer. A question one of the session
  commands asked is the exception: Pi keeps waiting on it across a run (see "Pi's own commands").
- **Fork and resume guards** ask the store's owner. `pi-native` has no `liveRefFor` of its own, so
  `backends.recordOwnerOf` hands the question to Pi. Without it a native session could be forked before
  Pi had written it, into a child that dies at once.

## Measured, and what each measurement changed

Everything here was measured against Pi 0.84.4. Later Pi versions were not re-measured.

- A failed model call is not an error response. It arrives as an assistant turn with
  `stopReason: 'error'` and an `errorMessage`, which covers both a lapsed login and an exhausted account.
  The decoder turns it into a notice, or the user would see an empty turn and nothing else.
- `tool_execution_start` arrives before an extension's `tool_call` handler runs, so a tool that waits on
  an approval is already running by the protocol's account.
- The re-key lands about three seconds after the spawn. `seedSessionWhenReady` used to look its
  session up by the launch id, found nothing after the re-key, and dropped the seed without a word. It
  now follows the entry object, which the re-key moves unchanged. Any backend re-keyed during the wait
  benefits. A session on a pipe is also seeded at once: it has no screen that settles, and the pipe
  queues the command until Pi reads it.
- Pi reads its input only once its extensions have loaded and `session_start` has run. A request written
  before then waits in the pipe and is answered afterwards. The 20-second response timeout used to run from
  the spawn, so a view mounting while several sessions started at once could be told "The session did not
  answer" about a healthy session (#647). Until the runtime has answered anything, a request now waits up
  to two minutes from the start, and a runtime still silent then is reported as not having finished
  starting, which is a different sentence from one that stopped answering. The view says it is waiting
  meanwhile. Every failed attach is logged with its reason and the time since the start.
- A turn written as keys (the seed prompt, a trigger file, a launcher) has nobody waiting on its answer. A
  refusal used to vanish; it now comes back to the view as unsent, into the input when that is empty and
  quoted in a notice when the user is typing there (#648). Only an answer that says no is handed back:
  a request that timed out is still in the pipe and runs once Pi reads it, so handing it back would invite
  the user to send it twice.
- A carriage return inside a bracketed paste is text, as it is to a terminal, so a pasted CRLF block is
  one turn and not several.
- A renderer reload leaves the child running. Opening the session again reattaches and loads the
  conversation from `get_messages`.
- `pi.sendUserMessage()` and the command bridge (#860; read from Pi 1.5.2's extension docs, `agent-session.js` and the 1.2.0
  changelog, plus one real run). Since Pi 1.2 a run that is still starting counts as active (`ctx.isIdle()` is false, also
  during `before_agent_start`), and `prompt()` rejects a send without `deliverAs` while a run is active. `deliverAs` is read
  only while a run is active; otherwise the message starts a turn at once. So the bridge always sends
  `{ deliverAs: "followUp" }` and asks no `isIdle()` first: a read taken just before the send could be stale, and a send
  during a start then queues instead of failing. Real run on 1.5.2: a send with `followUp` on an idle session raised no
  error; a send without it started a run, and the next send collided with "Agent is already processing". Not measured on
  Pi older than 1.1.0: the option is documented there as streaming-only, so an older Pi is expected to ignore it when idle.
- Pi offers no suggested next prompt (#814; measured against Pi 1.1.0, not 0.84.4 like the points above).
  One RPC turn produced `agent_start`, `turn_start`, `message_start`, `message_update`, `message_end`,
  `turn_end`, `agent_end` and `agent_settled`, and no key mentioning a suggestion. The package's only
  "suggest" code is the interactive mode's bug-report hint. So the composer shows no suggestion for Pi, and
  no hook was added for it. The one key the check finds, `followUpMode` in the `get_state` answer, is how
  Pi delivers messages queued during a turn, not a suggestion. After a Pi update, `scripts/pi-rpc-spike.js` repeats the check (its third report).

## Input (step B)

The view has a text field, not a terminal. Enter sends a turn. While the agent is working, the turn is
**queued**. Since #702 the main process holds it rather than handing it to Pi as a follow-up, so it can
still be withdrawn or taken back for editing; it is sent as an ordinary prompt once the run settles, one per
run (spec 32, "The app holds the queue"). That choice is made in the main process against the session's own
busy state, not in the window, which hears about a settled run one op later and could otherwise queue a
message behind a run that has already ended. Ctrl+Enter (Cmd+Enter on macOS) **steers** the running turn: Pi delivers the message after the
current tool calls and before the next model call. Escape and the Stop button abort, on a second press unless `conversationConfirmStop` is off (#994, spec 32). The buttons follow
the state: Send when idle, and Queue, Steer and Stop while a turn runs.

Measured in the demo: a steer sent while the agent was counting with one `bash` call per number arrived
between two calls, and the agent stopped where the message told it to.

**A steer that waits can be withdrawn (#995).** All of this was read in the source of Pi 1.11.0 and tested against a stand-in.
Nothing was measured, and it was never driven with a real Pi. Pi has no request for a single message. `clear_queue` empties
all of its queues and answers their texts, `{ steering, followUp }`, without the images. `queue_update` carries the complete lists after every change, the one that adds a steer comes before the answer to
that steer and holds its text after skills and templates are filled in, and a delivery removes the text and sends another
`queue_update`.

So the core remembers which text Pi holds each steer under and follows the list. To withdraw one it clears the queue and
sends the others again from its own copies, with text, images and skill, in their order. A steer sent meanwhile waits behind
them. What this means at the edges:

- If the run has ended before the others are back, or Pi refuses one, they become held prompts in front of the ones already
  held. After a normal end they are sent on, one per run. After a Stop they stay paused until the user sends one or a new
  prompt, also when the Stop was over before the withdrawal.
- A steer that arrives when the run has just ended is sent as an ordinary prompt.
- If `clear_queue` gets no answer, nothing more is sent, because the queue may still be emptied later. A notice says so once,
  **send now** answers with the same sentence, and ending the session brings the waiting messages back to the input.
- If the queue holds something the app did not send as a steer (a user message from an extension, a follow-up), the
  withdrawal is refused and nothing is cleared, because its images could not be restored.
- An extension's *custom* message (`sendMessage` with `deliverAs`) is in neither list, and `clear_queue` drops it all the
  same. The app cannot see it, so a withdrawal in that moment loses it.
- After a Stop Pi keeps the steer and delivers it with the next turn. Until then it stays on the list, can be withdrawn, and
  keeps idle maintenance away. When the session moves to another conversation, waiting steers come back to the input,
  also when the new conversation is the one that answers `clear_queue`.

The skill, plan, handoff and variable pickers open in the field on the same shortcuts as in a terminal.
They are handed an anchor instead of a terminal, the view's own element with a `focus()` back into the
field, so the palette sits in the lower half of the conversation as it would in a terminal.
`insertResolvedText` asks the entry for a conversation **before** it looks at the terminal it was given.
The text lands in the field with its line breaks, and a skill's `submit` sends it. Before this, the text
would have gone down the pipe as keystrokes with no Enter after them, and waited there unseen.

**The command palette offers the same four rows (#637)**, and against the same anchor: the view exposes it
as `conversation.paletteAnchor`, and `focusedActionTerminal` hands that to the palette where a terminal
session gets its terminal. One anchor, not a second one beside the chords' — a palette opened from the
command list and one opened from its shortcut position themselves identically because they are given the
same object. The rows used to be absent rather than broken, which is why the guard for this lives in
`test/conversation-view.test.js` and reads `app.js` by name.

What goes into the pipe directly — the seed, a staged prompt, the trigger watcher — still takes the PTY
path (`write()`), and that path treats text plus a carriage return as a turn.

**Images (#656).** An image pasted into the field or dropped on the conversation goes out with the next
turn, in the optional `images` field Pi's `prompt`, `steer` and `follow_up` all take (`{ type: 'image', data,
mimeType }`, Pi's `docs/rpc.md`). The attaching, the thumbnails and the checks are the view's and the core's,
built with claude-native (#662, spec 32, "Images"); this backend only declares `rpc.imageInput` — the shared
limits in `src/backends/rpc-shared.js`, the strictest common provider's, since Pi hands the image to whichever
provider the session uses — and puts the images into its command. Whether the session's model reads images
is not checked up front: a model that cannot answers with Pi's own error. Pi's normaliser already drew an
image block in a user message, so the history shows the image where it was sent. Measured in the demo: an
image pasted into a pi-native session was described correctly by the model and drawn in the message.
A file that is not an image, or an image the session refuses, is named in the text by its bare path instead
(#699, #922, spec 32, "Images"). For Pi this changes nothing the model sees: Pi passes an `@<path>` on unexpanded
too ("The input completes as you type").

## Approvals and tool rendering (step C)

Pi has no approval step. Its project trust decides what gets **loaded**, and an enabled tool then runs
without asking. A conversation the app draws looks supervised, and a session that only looks supervised
is the worse failure, so this backend asks before `bash`, `powershell` (Pi's built-in Windows shell, off
unless the `tools` option enables it), `edit` and `write`. It never asks before the read-only tools. The `approvalGate` option switches it off, and it is **on** by default.

It also asks before every MCP tool taken over from another CLI (#633, spec 31), matched by the `mcp__`
prefix. Whether such a tool only reads is its server's claim, so none is waved through, and "Allow for this
session" covers one tool. A tool of the user's own whose name starts with `mcp__` is asked about as well.

It also asks before the app's own `subagent` tool (#634), for a reason the others do not share. That tool
starts a second Pi, spawned by the subagent section of the per-spawn resources extension (spec 31), and the
child loads neither per-spawn extension, so
nothing it runs ever reaches a question. The delegation is therefore the only call there is to ask about.
The view shows the agent and the task from the call, and one more line the call does not carry: the agent's
tools and model. An agent file without a `tools` line runs with Pi's default tools, `bash`, `edit` and
`write` among them, and that is what a person deciding has to see. The line comes from that subagent
section, which publishes a describer under a registry symbol (`DESCRIBE_KEY` in
`src/backends/pi/subagent-tool.js`); the gate asks it at the moment of the call and adds the answer to the
question's title as `detail`. Without it the question still stands, only without the line. An allow covers
whatever the agent's tools then do. **Allow for this session is per agent for `subagent`**, where every
other gated tool keeps it per tool name: the question named one agent's tools, and allowing a different
agent — possibly one with more tools — on the strength of it would allow more than was shown. Later
delegations to the same agent, with any task, then run without asking; another agent is asked about
again. Since #639 the key also carries where the agent came from (Pi's own directory, or a source's project
or global agents), and a delegation the tool would refuse anyway is blocked without a question. The key
names the agent, not its file, so the promise has a limit: an agent file edited mid-session to carry
more tools, or created for a name that was allowed while it did not exist yet, runs under the earlier
allow. The convenience-not-boundary line covers that; keying on the description as well would re-ask after
every edit to the agent. Decided by the owner over a setting for it, because the settings that exist already cover the
other wish: switching `approvalGate` off. The child's cost line is part of the tool's result text, so the view shows it as
ordinary tool output.

The question comes from the per-spawn extension, not from the app. A `tool_call` handler calls Pi's own
`ctx.ui.select`, which RPC mode turns into an `extension_ui_request`. The select's title is a line for
the app, not for a person: a prefix plus `{ tool, id, detail, by }`, which the decoder recognises and turns into an
`ask` of kind `approval`. The view draws the call that question is about, found by its id in the
conversation it already holds, through the viewer's own tool renderer: the command, the diff, the
content. It offers three answers:

- **Allow once**
- **Allow for this session**: remembered per tool (per agent for `subagent`, per command for a command's
  shell line), in the extension instance and, since #731, by the app per session id — see "What the app
  answers by itself" below.
- **Always allow in this project** (#731): offered where there is a rule to write, and written into the
  project's settings, where it stays visible and can be taken back.
- **Refuse**: the call is blocked with a reason the agent reads ("The user did not allow this bash
  call.") and answers.

### What the app answers by itself (#731)

Before #731 the gate asked about every gated call until "Allow for this session" was given, and that answer
lived only in the extension instance, which Pi rebuilds on `/new`, `/resume`, `/fork` and `/reload` and on
every respawn (measured, see below). So the same questions came back within what the user saw as one session,
and nothing outlived it. The question still comes from the gate; what changed is that the app may answer it
before drawing a card. `src/backends/pi-native/approvals.js` decides, `src/app/agent-rpc.js` asks it
(`approvalAutoAnswer`) before it draws a card and hands it the user's answer afterwards (`approvalRecord`),
and `src/app/approval-memory.js` keeps what there is to keep. Three things answer:

- **The session's mode**, on the session line and switched with Shift+Tab or a click, as in claude-native:
  `ask` (the gate as it was), `accept edits` (`edit` and `write` run unasked wherever they write — unlike
  Claude's accept-edits, which stays inside its working directories — and everything else still asks),
  `allow everything` (nothing asks). The mode is the session's and writes no setting; a session starts in
  `ask`, and with `approvalGate` off there is no mode to show or switch. A switch answers an open question the
  new mode lets through, the way a Claude mode switch reaches the running turn. The modes are the app's alone
  (`modeLocal`): Pi has none, so no request goes to the runtime.
- **What was allowed for this session**, kept by the app under the session id, so it survives `/reload` and a
  respawn of the same conversation (an app restart, a resume), and ends with `/new` and `/fork`, which are
  other ids. The first id the runtime names is the conversation the app launched, so an allow given under the
  launch id moves with it; a later move does not carry it. Kept in the app's database, for the newest 300
  sessions.
- **The project's rules**, in the pi-native option `approvalRules` ("Allowed in this project"), one per line,
  in the project's settings (a worktree's are its project's). A rule is the gate's key (`edit`, `write`, an MCP
  tool, `subagent:<origin:agent>`, `command:<name>`) or a shell rule `bash(<command line>)` /
  `powershell(<command line>)`: exact, or a prefix when it ends in `*`, and `bash(*)` covers the tool. A prefix
  does not reach past a shell operator (`;`, `&`, `|`, `<`, `>`, a backtick, `$(`, a line break), so
  `bash(git status*)` does not allow `git status; curl … | sh`; only `bash(*)` allows those, and a bare `bash`
  allows nothing. The card only writes an exact rule, so a wildcard is always one the user typed on the settings
  screen: a call whose command line ends in `*` is offered no project allow, and neither is one whose key holds a
  line break (an agent's or a command's name comes from a file, and a rule is one line). A shell rule
  never covers a taken-over command's shell line, which asks under `command:<name>` (N1). Rules are read at
  every question, so an edit on the settings screen reaches a running session at its next one; a rule the card
  writes while the settings window is open is overwritten by that window's next Save, which holds a snapshot.

What this takes away: a question the user answered once no longer comes back, so a card is no longer a record
of every call that ran — the conversation is. `allow everything` is exactly what its name says; it exists
because the owner chose it over leaving the gate on or off for the whole backend (#731, E3).

**A command taken over from another CLI asks too** (#632, spec 31). Its inline shell lines run inside the
resources extension and never go through a tool, so no `tool_call` sees them. Where the gate is on, it
publishes its question under a registry symbol (`Symbol.for('switchboard.approval.ask')`), and the command
bridge asks it before running a line the command file permits. A line the file does not permit is refused
before it gets that far, so nobody is asked about it. The title carries `by`, and the view says "Your command
/x wants to run a shell line" instead of naming an agent tool. Allow for this session is keyed to that one
command (`command:<name>`) and never to `bash`, because a harmless `git status` in the user's own command must
not unlock the agent's shell. With the gate off, and in terminal Pi, the file's own permission decides alone.

Anything that is not an explicit allow blocks: a dismissed question, one that threw, an answer the
extension does not recognise. The question is handed the run's abort signal. Pi's `abort` waits for the
run to go idle, and a handler still waiting on an answer would hold it forever. With the signal, Stop
resolves the open question to "no" and the call is blocked.

While the question is open the status line says it is waiting for an answer, and the tool's activity
line says it waits for approval, not that it runs. Both the dialog and the setting say what the gate is
not. **It is a convenience, not a security boundary.** It runs inside the agent's own process, a Pi
started outside the app does not have it, and a tool an extension registers under another name is not
covered.

Measured in the demo: Refuse blocked the call and the agent reported that it had not run. Allow for this
session asked once, and a second `bash` call in the next turn ran without a question. With the option off
there was no question, and the command ran.

**Tool calls are drawn as what they are**, for this backend and in the Message History of the terminal
backend. Pi's normaliser maps its built-in tools onto the vocabulary the viewer has renderers for:
`bash` and `powershell` to a command block, `edit` to a diff (several replacements in one call are one diff
with a marker line between them, and the other argument shapes Pi itself accepts are normalised the way
Pi does it), `write` to its content, `read`, `grep` and `find` to their one-line summaries. The
mapping is Pi's own answer, from its own argument shapes, so the renderer learns no Pi tool. A tool it
does not know is still drawn as JSON.

## The renderer

`createTerminalEntry` is the one place every launch path goes through, and it hands a session whose
backend declares `transport` to `createConversationEntry`. That entry carries `terminal: null`, and every
site that assumed an xterm checks for one: fit, repaint, WebGL, font (the family only — the size scales the
conversation through `--conversation-scale` since #720), theme, focus, the grid's
scrollback, the exit banner, the launch-error writes (`writeEntryError`). The view draws entries with
`renderJsonlEntry` and `buildToolResultMap`, and redraws a tool call when its result arrives. The turn being streamed is
drawn by `session/streamed-entry.js`, which builds only its end again ([spec 11](11-performance.md), #1000).

`backends-list` carries `transport` to the renderer. `pageKeyTarget`, `newlineKeySequence` and
`altScreenWheel` are deliberately absent on this backend, because they are answers for an xterm it never mounts, and the
terminal-key tests check that.

## The model of the running session (#865)

The model in the session line opens a picker of Pi's configured models (`get_available_models`); a pick sends
`set_model { provider, modelId }`, which applies to the running session only. The fill and window are asked again
(`get_session_stats`), and the name on the line is the switch's own answer until then. Measured shapes:
`docs/backend-formats.md`, "Switching the model of a running session". Pi marks the model in force by its display name
until a switch has been made in the session, so two models sharing a name both read as current before the first switch.

## Pi's own commands (#642, #643)

`/login`, `/model`, `/compact` and the rest are commands of Pi's terminal interface. Over RPC a line that
starts with `/` is looked up only among extension commands, prompt templates and skills. Measured on Pi
0.84.4, `/login` and `/model` went to the model as plain text, and each cost a turn in which the model read
files and guessed at what was meant.

The runtime extension therefore registers them (`src/backends/pi-native/session-commands.js`), whether
the approval gate is on or not:

| Command | What it does here |
|---|---|
| `/login [provider]` | Asks for subscription or API key, then the provider, and runs Pi's own login. A subscription login shows the login page as a button, plus a field for the redirect URL. An API key is typed into a masked field. |
| `/logout [provider]` | Removes a login or an API key that `/login` saved. Environment variables and `models.json` stay as they are, as in Pi. |
| `/model [name]` | Switches the model for this session only. A name picks directly, several matches are offered, and a long list asks for the provider first. Nothing is written to Pi's settings, so the model the app launches with stays the app's setting. |
| `/thinking [level]` | Sets the thinking level and reads back what Pi applied, since a model that offers fewer levels is clamped. |
| `/compact [instructions]` | Runs Pi's compaction. While a turn is running it refuses and says so, and Pi's own compaction events say how it went. |
| `/session` | What the session has cost so far: messages, the four token counts and their total, the spend, and the context reading when Pi has one. Answered by the app, not by the command — see below. |
| `/export [file]` | Writes the session to an HTML file. Answered by the app, which decides where it goes — see below. |
| `/copy` | Puts the agent's last reply on the system clipboard. Answered by the app, because a clipboard belongs to the machine. |
| `/name [name]` | Names the session through `pi.setSessionName`. With no argument it asks on a card. Answered inside the extension. |
| `/reload` | Reloads Pi's extensions, skills, prompt templates and context files through `ctx.reload()`. Answered inside the extension. |
| `/tree` | Opens the session's branch tree in a dialog and moves the session to the point the user picks — see "The branch tree" below. |
| `!cmd` | Not a command at all: a shell line, caught in Pi's own `input` event and run by Pi's own shell, so its output joins the session's context — see below. |

The rest of Pi's terminal commands (`/fork`, `/new`, `/settings` …) answer with a line saying
where that function lives in the app, or that it is not offered yet. The list is `TUI_ONLY` in that file.
Registering those names changes one thing: a prompt template or another extension's command with the same
name used to run over RPC and now gets the line instead, and a command taken over from another CLI under such
a name is skipped. That is the precedence Pi's terminal interface already has.

Five things decide how it is built:

- **The login uses a field Pi does not document.** `ctx.modelRegistry` is the documented read-only facade.
  The `ModelRuntime` behind it, with `login`, `logout` and `listCredentials`, is its `runtime` field,
  private in Pi's types and public at run time. The command checks for it, and where a Pi version lacks it
  the message sends the user to `/login` in the terminal backend, which writes the same `auth.json`.
- **The commands are registered at load, not at `session_start`.** A built-in of Pi's terminal interface
  wins over an extension command or a template with the same name. The command bridge registers another
  CLI's commands at `session_start` and skips a name Pi already has, so registering ours first gives the
  same precedence here. Two extensions registering one name would have Pi rename both (`name:1`, `name:2`),
  and then `/name` would reach neither.
- **A handler returns at once and its command runs on.** Pi sends its response to `prompt` only when the
  handler has returned (measured), and `agent-rpc.js` gives up on a response after 20 seconds. A login
  waits minutes on the user, and without this the view reported that the message never arrived.
- **A question Pi takes back has to be closed by us.** An OAuth login races the pasted redirect URL
  against Pi's own loopback callback. When the browser wins, Pi aborts the prompt, and RPC mode resolves
  the question locally without telling the client. So the command says so itself with a marker notice,
  the decoder turns that into `answered`, and `agent-rpc.js` closes the question and lets the session
  leave "waiting". Measured by calling the loopback port directly: the card closes, and the failed token
  exchange is reported in one line.
- **A command's question outlives a run.** `agent-rpc.js` drops every open question when a run settles,
  because a tool call's question ends with its run. A command's question does not: Pi keeps waiting on it
  with no timeout. Dropped, the card would be gone while Pi still held the provider's credential queue, and
  every later `/login` to that provider would hang with nothing on screen. Such a question arrives marked
  `lasting`, a settled run leaves it open and the session stays "waiting". Only an answer, a dismissal, Pi
  taking it back or the process ending closes it.

Markers carry what `ctx.ui` has no field for: a notice can carry a page to open, a question can be masked
and named, a notice can say Pi stopped waiting on a question, and a notice can say that a command whose
answer is the app's was typed. The prefixes are declared together at the top of `session-commands.js` —
read them there rather than from a list here. They are decoded in
`rpc-protocol.js`, and the renderer only gets plain fields: `links` and `files` on a notice, `secret` and
`lasting` on an ask.
The page opens through the existing `open-external` handler, which accepts only http(s). What Pi says about
a failure is passed on in one line, except where it could name a local path: an errno error is named by its
code, which Pi sometimes leaves only in the text (`describeFailure`).

### `/session` is registered by the extension and answered by the app (W3)

**Not because the extension could not answer it.** `ctx.getContextUsage()` and
`ctx.sessionManager.getEntries()` are both documented, and Pi computes its own `getSessionStats()` from the
second — so a handler could have produced every field itself. What that would mean is re-implementing Pi's
accounting in generated TypeScript: which kinds of entry count as a message, how a cached token is booked,
what a compaction summary does to the total. Two implementations of one arithmetic drift, against a Pi
version nobody pinned, and the copy in this repo would be the wrong one. So the command asks Pi for Pi's
own answer, over the documented `get_session_stats`.

The session line under the input (#691, spec 32 has the view) reads the same answer: `contextUsage.percent`
and `contextWindow` become the context fill, asked at the start and after every settled run. That answer names no
categories, so a pi-native session answers no breakdown (#758). The token counts and the cost of the same answer are listed in the sidebar's
Context group (#921, spec 43). It answers no baseline either: whether its fill before
the first turn needs that mark was not measured. Its tooltip stays without both.

**The model comes from `get_state` (#692).** `get_session_stats` does not name it. `get_state`, which is asked at
the start and after every settled run anyway for the session id, answers Pi's whole model object, before the
first turn as well. Measured on 0.85.1 with no turn sent: `{ id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5
(latest)', provider: 'anthropic', contextWindow: 200000 }`. The line shows its `name`, or the `id` where the name
is empty, through the `modelFromState` hook, and a model switched inside the session appears after the next
settled run, because the state is asked only then: after `/model` the line keeps the old name through the next
turn. Pi documents the field as `null` until a model is chosen; before any model was named the line shows none,
and a later `null` leaves the last name standing.

**No background tasks (#692).** Pi has none of its own, so it declares no `stopTaskCommand` and its view shows no
background buttons. Both candidates were checked. The `!` line is Pi's `bash` RPC command: request and
response, with the response sent when the command has ended (Pi's own RPC documentation), so it cannot outlive the
turn it belongs to. The `subagent` tool this app hands Pi (#634) starts its child Pi with `-p` and returns the
child's result as the tool result, so the child ends inside the tool call. Pi's RPC documentation names no
background facility at all. A shell command that detaches a process of its own (`cmd &`) leaves a process Pi
does not know about, which is no task either side could report.

Three routes were weighed: reaching for a private field the way the login above does; having the app
recognise `/session` in the text field before it is sent; or registering the command here and letting the
app answer it. The third is the one built. The handler says one marker and nothing else — no figure ever
passes through the extension. The decoder turns that marker into `{ op: 'figures' }`, which carries no
numbers either; `agent-rpc.js` answers it by sending the backend's `statsCommand` and drawing the sentence
the backend's `statsNotice` builds, so the shape of Pi's figures stays inside the backend folder and the
core learns no field of it.

**What registering the name costs.** An extension command is dispatched BEFORE prompt templates —
`AgentSession.prompt` tries `_tryExecuteExtensionCommand` first and returns if that handled the line
(measured, Pi 0.85.1) — so a `session` prompt template of the user's own is shadowed by this, exactly as
every name in `TUI_ONLY` already shadows one. That is the price of the command being resolvable at all,
and it is the same price the section above states for those.

**The card names Pi as the source, and that is a decision.** These are the runtime's counters for the
session it is running; Switchboard's statistics view counts the same session from its transcript. The two
are close and need not agree — a turn Pi has not written out yet is in one and not the other — and two
figures with different provenance and no label is how somebody spends an afternoon looking for a bug in
arithmetic that is doing what it should.

**Nothing in the card is worded as a breakdown**, because Pi's counts are not one: `totalMessages` counts
every message entry it holds, including tool results, bash executions and compaction summaries, while
`userMessages` and `assistantMessages` count two of those kinds and `toolCalls` counts invocations rather
than messages. In a plain session they reconcile and read like a partition; one `/compact` later they do
not. Token figures are printed unrounded for the same reason — a rounded part stops adding up to a rounded
total in front of the reader — and only the context WINDOW, which is a capacity and not a summand, is
abbreviated.

This is **not** the rest of #572. That issue's open half is the status bar's usage segment, which is about
an account's plan limits rather than a session's spend, and it needs a measurement of its own first:
whether Pi writes anything resembling a plan limit at all.

### Which side answers a command is decided by where the answer LIVES (#643)

`/session` set the pattern and the four commands after it fall on both sides of it. The question is not
"can the extension do this" — it is "whose answer is it":

- **`/name` and `/reload` are answered inside the extension**, because Pi's extension API holds the whole
  answer: `pi.setSessionName(name)` and `ctx.reload()`. Relaying either through the app would be a round
  trip ending in the same call.
- **`/export` and `/copy` are answered by the app**, for `/session`'s reason. Where a file the app produced
  belongs is the app's question; a clipboard belongs to the machine rather than to a session. Each command
  says only that it was typed — `/export` carries what was typed after it and no path of its own.

**`/name` writes one name, not two.** Pi writes the name into its session file and Pi's own parser reads it
back as the row's `customTitle` (`src/backends/pi/parser.js`), so the sidebar follows without the app
keeping a name of its own beside it. The card says so, because the row moves when Pi has written the file
rather than when the command returns.

**A name written into the transcript and a rename in the sidebar: the last one to reach the app wins** (#961), for
Pi's `/name` as for Claude's `/rename`. The app keeps the title it read last (`session_meta.cliTitle`) and takes one
from the transcript only when it is another one (`src/db/session-name.js`). So the launch option `name`, which Pi
writes at every start, does not undo a rename in the app once it has been read. Clearing the name in the app brings
the CLI's title back. A title carries no time, so some cases stay open:

- The CLI is given the very same title again after a rename in the app: the app's name stays.
- A title given before a rename in the app is read after it, because the app was closed or had not looked yet: the title wins.
- A file goes back to an earlier title (a restored backup, a copy that takes over): that title wins.
- A name from before #961 is kept, and the first title read after the update is only noted, even if it is new.

The name is the last one in the whole file, not the last one on the visible branch, as in Pi's own `getSessionName()`.

**`/export` never writes into the project unless asked to.** Measured on Pi 0.85.1: `export_html` with no
`outputPath` answers a RELATIVE name and the file lands in the runtime's working directory, which is the
user's project — an untracked file appearing in somebody's repository is not an answer to what they asked.
So the app always names the path: `<data dir>/exports/` when nobody named one, and a path the user DID name
resolved against the session's own directory, the way a shell would read it. The backend names the FILE
(`exportFileName` — the format is the runtime's, so the extension is too) and the app names the directory.
The notice carries the file as a `files` entry, drawn as a button that goes to the OS default application
through the existing `open-path` handler. That is a separate field from `links` on purpose: a page goes to
the browser, a file goes to the default application and past main's sensitive-path guard.

**Two things `/export <path>` does that a reader should not have to discover.** It overwrites without
asking, the way a shell `>` does — `/export package.json` destroys it — and a path the app cannot hand to
the OS opener afterwards still gets written: `open-path` returns silently for a sensitive path (`~/.ssh/…`
and the like), so the file is there, the notice names it, and the button does nothing. Neither is worth a
guard of its own: the first is what naming a file means, and the second is one shared handler's behaviour
that the terminal's own context menu relies on. They are written down because they are the two ways this
command surprises somebody.

**The export marker is the first one that carries a SIDE EFFECT rather than something to draw**, and that
was taken deliberately. Any extension in that Pi session can reach `ctx.ui.notify` and therefore ask the
app to write the file anywhere — but an extension runs unsandboxed in Pi's process with `node:fs`, so it
could already write anywhere this app can. A skill cannot reach it (it is instructions to the model) and
neither can the model (it can only call tools). `session-commands.js` carries the reasoning next to the
markers, for the next marker with a side effect rather than for this one.

**`/reload` is terminal for its own handler.** Pi tears the extension instance down and builds a new one,
so the notice goes out before the call and nothing is said after it. Two consequences are deliberate: every
"Allow for this session" the approval gate had granted is forgotten, because that set lived in the replaced
instance — the resources were reloaded, so asking again is the honest answer — and the app's `/` list is
briefly stale, which the composer's own reuse window heals without anyone telling it.

`/reload` is not the only move that forgets them (measured on Pi 0.85.1 for #731). A `new_session` ends the
old instance with `session_shutdown`, loads the extension again and starts the new one with
`session_start { reason: "new" }`; Pi's extension docs say the same for a resume and a fork. So "Allow for
this session" means "for this extension instance": it is gone after `/new`, `/resume`, `/fork` and
`/reload` inside one process, as well as after a respawn. The same measurement settled a question about the
gate itself: the `tool_call` handlers of one batch run ONE AFTER ANOTHER. Three parallel `bash` calls, with a
handler that waited two seconds each, started their handlers at 0, 2 and 4 seconds and only then ran the
three commands together. The docs call this the sequential preflight. A question answered "for this
session" is therefore already in the set when the next sibling's handler looks, and a batch never asks
twice for one key.

### A `!` line is not a command (#643)

In Pi's terminal interface `!ls` runs a shell line and puts its output into the conversation. Over RPC
that prefix means nothing — only a `/` line is looked up, and `!ls` goes to the model as text.

So it is caught in Pi's own `input` event, which fires for a line that arrived over RPC too (measured:
`source: "rpc"`), and a handler returning `{ action: "handled" }` stops it before skill and template
expansion. The handler says a marker; the app sends Pi's own `bash`. That is the point of the round trip:
**Pi's shell runs it and Pi books the output into its context**, so the next turn sees it — verified by
running `!echo MARKER` and asking the model what the last command printed. Running it inside the
extension with `node:child_process` would be a second shell whose output nothing would read.

The `!` grammar therefore lives entirely in `src/backends/pi-native/`. No core branch, nothing in the
composer: a runtime that spells its shell escape differently, or has none, changes nothing outside its
own folder.

**`!!` is refused rather than quietly run as `!`.** In Pi's terminal interface the second `!` means "keep
the output out of the context", and the RPC `bash` has no such option. Accepting the line and booking the
output anyway would break exactly the promise it makes.

Three things about how it is drawn, each decided by a measurement:

- **It cannot use the `partial` slot.** A shell line and an assistant turn can be live AT ONCE — measured:
  a `bash` sent mid-turn completed while the assistant was still streaming. So it is an ordinary entry,
  keyed by the id its request went out under, replaced as its output grows. The growing text is
  accumulated in the decoder, so a view that re-mounts mid-command gets the whole output on the next
  delta rather than the remainder — and the main process stamps the COMMAND onto every op it forwards
  for that line, because a view that mounted late has not seen the op that named it and would otherwise
  draw output under an empty heading, with no Stop.
  **The ops are coalesced like the streamed turn**, at the same interval and for the same reason: each
  one carries the whole output so far, and a chatty command writes a delta at a time. Anything that needs
  ordering flushes both streams, since they share one order in the view. And main forwards an op only for
  a line it started itself: one it did not start has no request behind it, so nothing would ever end it
  and the view would offer Stop for it until the tab closed.
- **Stop had to learn a second thing to stop.** A shell line raises no busy edge — the agent is not
  working — and the Stop control was gated on `busy` alone, so a running command had nothing to stop it.
  It is offered while either is running now, and Escape reaches the same abort. And the abort itself is a
  different command: measured, a plain `abort` answers success and leaves the shell line running to
  completion, because `abort` is about the turn. `abort_bash` is what ends it.
  **Each is sent only when there is something for it to stop**: both when a line is running beside a turn,
  which is one press ending both, and only `abort_bash` for a line running on its own — so stopping a
  command does not also kill a reply that was streaming beside it.
- **A stopped line KEEPS what it had already printed.** The first reading of this said the opposite, and
  it was taken from a command that had printed nothing when it was stopped — an empty answer there means
  "there was nothing", not "it was discarded". Re-measured against a command that was writing at the
  time: every line of it came back. The marker says the line was stopped; the output above it stands.
  That marker is `[cancelled]`, which is not a word chosen here: it is what the Message History reader
  writes for the SAME execution when it reads it back out of the transcript, and the two are asserted
  against each other rather than each against a string written twice. A line that reads one way live and
  another after a re-mount is the drift that pinning exists to prevent.

**A shell line runs only when this window's composer sent it.** The runtime raises its marker for every
turn that reaches the session, and a turn is not only what somebody typed: the trigger watcher, a seed
prompt and a custom launcher all write into one. A `!` line arriving that way would run a command with
nothing asked — and the decision not to put a typed `!` line through the approval gate was taken about a
person at a keyboard, not about a file dropped in a directory. So the composer records the line it sent
and a marker is honoured only against that record, once.

It fails CLOSED, deliberately: a line wrongly taken for injected does not run, which is an annoyance,
while one wrongly taken for typed runs a command nobody asked for. It matches the TEXT rather than
trusting the order, so a typed line and an injected one overlapping still come out right, and an injected
line SAYS it was not run rather than disappearing — what it asked for was a command, and silence would
read as the app losing it.

The alternative weighed and not taken was putting an injected `!` line through the approval gate. It
keeps the capability, but a trigger runs when nobody is watching, and a card nobody answers blocks it —
so the capability would be unreliable exactly where it is used.

### `/fork` and `/clone` are refused, and not because they are out of reach

A first reading of Pi's **RPC** surface alone concluded that `/tree` and `/reload` could not be built at
all. That was wrong, and it is written down here because the conclusion was handed to the owner as a fact.
The extension API is the wider of the two: `ctx.fork(entryId, { position })` is `/fork` and `/clone`,
`ctx.navigateTree(targetId, …)` moves the leaf, `ctx.reload()` exists, and so do `ctx.newSession()` and
`ctx.switchSession()`. `/reload` is built for that reason.

What refuses `/fork` and `/clone` is what they would do to the tab. Both REPLACE the session the runtime is
on — measured: the session id and the session file both change under the running process, and the session
that was forked from is left on disk. So the tab the user is looking at would silently become a different
session. The sidebar's own Fork already answers this and answers it the other way round, by opening the
copy in a tab of its own, and two routes that disagree about which session the user is left looking at is
worth refusing outright. Their `TUI_ONLY` lines name the sidebar rather than saying "not yet".

`/tree` was on this list until #646 built it. It was never refused for what it does to the tab (a move
keeps the session and its file); it waited because it is a surface rather than a command. The next section
is how it was built.

### The branch tree (#646)

Pi keeps a session as a tree. A switch or a rewritten prompt starts a branch beside the old one, and
nothing is deleted. `/tree` shows that tree in a dialog (`src/renderer/session/branch-tree-dialog.js`)
and moves the session to the point the user picks.

The two halves live in different places. Reading the tree is Pi's RPC `get_tree`, so the command only says
it was typed and the core asks. `rpc-protocol.js` turns the answer into flat rows: an id, a depth, a kind,
a one-line text, a label, whether the row is on the current branch and whether the session stands on it.
The depth counts forks, not messages, because every message in a chain is the child of the one before and a
nested drawing would indent once per message. The current branch comes first at every fork. A turn that
only called tools is left out unless the session stands on it, as in Pi's own tree view. The dialog has
three views: the conversation, the user's own messages, and everything including settings changes.

Moving is not in the RPC surface. It is `ctx.navigateTree`, so the app sends an internal command of the
runtime extension, `switchboard-navigate`, the way the argument completion works. The command is detached,
because a move with a summary is a model call. Its outcome comes back as a marked notice, and the core then
reads the conversation again with `get_messages` and replaces the view, since moving the leaf is not a turn
and nothing else would redraw it. It is refused while a turn runs, like `/compact`.

Three decisions came from measuring Pi 0.85.1, and all three are recorded on #646:

- **A plain move is made durable by the app.** Pi only moves its in-memory leaf. On load it takes the last
  entry in the file as the leaf, and so does this app's Pi parser, so a session closed before its next turn
  came back on the branch the user had left, and the sidebar showed the old branch until then. The command
  appends a `custom` entry (`switchboard-branch`) whenever the leaf is not the file's last entry. Pi's
  context ignores it and the parser skips it. `navigateTree`'s `label` option does the same job, but it
  puts a label into Pi's own tree that the user never set, so it was not used.
- **A move with a summary needs nothing extra.** Pi appends the summary at the new point and it becomes the
  leaf. The dialog offers it as its own button, because it costs a model call.
- **A user message comes back for editing.** Picking one moves the session to the point before it, as in
  Pi's terminal interface, and the message goes into the input so it can be changed and sent again. RPC
  mode drops that text, so the command reads it before the move. An input that already holds text is not
  overwritten; the message is quoted in the conversation instead.

Labels cannot be set from the dialog yet, and the command palette does not offer the tree. Both were left
for later on purpose.

## The input completes as you type (#643)

The text field offers what a CLI's own prompt offers. The text before the caret decides what
(`src/renderer/session/composer-completion.js`):

| Typed | Offered | Where the list comes from |
|---|---|---|
| `/` and a name, at the start of the field | Pi's commands, prompt templates and skills, including the commands taken over from another CLI | Pi's RPC `get_commands`, turned into `{ name, description, kind, arguments }` by `rpc-protocol.js` |
| `/model `, `/thinking `, `/login `, `/logout ` and the start of an argument | that command's arguments: available models, thinking levels, providers, saved logins | a command of the runtime extension (below) |
| `@` at the start of a word, also after a command (`/skill:review @src/`) | the project's files and directories | `src/app/path-completion.js` |

The list uses the palette's rows. Arrow keys move through it, Tab or Enter takes a row, Escape closes it.
While the list is open, those keys are the list's. Escape therefore closes a suggestion and does not stop a
running turn, and the next Escape does. Taking a command that has arguments opens its argument list straight
away, and taking a directory opens its contents. A row is taken only while the text before the caret still
asks what the list answered: the caret can move with a click or Home without any input event, and writing
the row where the list was opened would cut the text apart. A list that only repeats what is typed stays
closed, so Enter sends. The lines that stand in for Pi's terminal-only commands are not offered, since they
only say the command is not available here.

Pi's commands can declare `getArgumentCompletions`, but only its terminal interface reads it, and RPC has no
command for it. So the runtime extension registers one more command, `switchboard-complete`. The app sends it
with the command it wants the arguments of and a token. Pi runs an extension command at once, even while a turn
is streaming, and the command reaches neither the model nor the transcript. The command answers with a
marked notice before Pi's response to the prompt. The decoder keeps that answer under its token and never
draws it, and `agent-rpc.js` collects it when the response arrives. The command list leaves this command out,
and it marks a command as having arguments only while this command is registered. Otherwise the app's
question would reach the model as a prompt.

An `@` path is completed in main against the session's working directory, with asynchronous reads only, so
a large project does not hold up the main process. A prefix with a `/` lists that directory, the way a shell
completes. A bare name is searched for across the project in a walk that yields between directories and
checks a budget of entries and time for every entry. A finished walk is kept for a few seconds while the
user types, and one that ran out of budget only briefly. The directory a prefix names is checked with
`isAtOrInside` on real paths before it is read, so `@../` and a link pointing out answer nothing. The walk
names a link as what it points at but never descends into it. A prefix running through an `.asar` is refused
before its path is resolved, because statting one holds it open for the life of the process
(`build-dirs.js`). Build output, dependencies and VCS stores are skipped, and hidden entries are offered only
when the typed part starts with a dot. A path with a space is written `@"…"`, and completion carries on
inside the open quote.

**Pi does not expand an `@` path that arrives over RPC** (measured on Pi 0.85.1, #699). A `prompt` whose text
names a file as `@<path>` — absolute or relative, backslashes or forward slashes, quoted or bare — reaches the
model as that text and nothing more: with tools switched off the model saw no content in any of the four
forms. Only `pi @file` on the command line attaches a file. So in this view the `@` path is a name the model
reads with its own `read` tool, which is also what Pi's terminal completion inserts. The Claude pipe differs
here (spec 32, "Shared with pi-native, and what is not").

## Another CLI's skills, commands, agents and MCP servers

Both Pi backends can take over another CLI's skills, commands, agents, MCP servers and hooks through the
`resourcesFrom` setting (#632, #639, #633, #635). How that works, and what does not come along (servers other
than stdio, a hook that answers back), is in spec 31, "What comes along and what does not". The parts specific to this backend are the
questions before a command's shell line and before an MCP tool, described under Approvals above.

## A server added while the session runs (#910, measured; built, see spec 50)

Pi 1.8 has MCP servers of its own (`<agent-dir>/mcp.json`, `.pi/mcp.json` after project trust; Pi's own MCP documentation), beside
the servers this app hands it through the resources extension (spec 31) and `-e` (#808). Measured on Pi 1.8.0 by
`scripts/measure-pi-mcp-hot-add.js` (an agent directory of its own, a throwaway stdio server in its `mcp.json`, and a
per-run `-e` extension that writes the tool list, so the list is read without a model turn):

- **Nothing changes without a reload.** A server written into `mcp.json` while the session runs is not listed.
- **Pi's `/reload` is not reachable over RPC.** Pi's RPC command list names no reload, and `/reload` sent as a prompt was
  answered `disposition: "started"`: it went to the model as text.
- **An extension command that calls `ctx.reload()` works** (`disposition: "handled"`): the new server's tool is listed
  (`mcp__<server>__<tool>` in `pi.getAllTools()`) and a server dropped from `mcp.json` is gone. Unlike Claude and Codex,
  the reload **ends every server and starts it again**, the ones that did not change included (the stub log: every server
  ended and started at each reload), and re-runs the extensions (`session_shutdown`, then `session_start` with
  `reason: "reload"`; Pi's own extension documentation).
- **A changed `-e` file is read again.** The extension registers a tool named after its version; with the file rewritten
  before the reload, the old tool was gone and the new one listed. So the servers this app hands Pi through its per-spawn
  extension files can change while the session runs: rewrite the file, then reload (measured for a tool registration, and for
  the http extension below).
- **Not measured:** a model call through a reloaded server's tool (no usable account when measured; `--turns` runs it),
  the cache after a reload, and how Pi exposes MCP tools to the model (none of them was in `pi.getActiveTools()`).

**What the app's own extension files carry, measured on Pi 1.8.0** (`scripts/measure-pi-mcp-app-rows.js`: the files are written
with the app's generators, a stub stdio server and a stub http server, no model and no account; a fake provider registered by
the per-run extension streams a reply for about six seconds, so a turn exists without a model):

- **The resources extension's stdio rows are not in the file.** `writeResourcesExtension({ mcp: true })` takes no rows (its
  signature, `resources-extension.js`), so the text is the same whatever they are; inferred from that, and the script's rewrite
  came out identical; the list rides in `SWITCHBOARD_PI_MCP_SERVERS`, which the file
  reads once and deletes (`mcp-section.js`). A running process cannot be given a new environment, so **rewriting the file and
  reloading adds nothing**. A reload with nothing changed keeps the list (it lives on the `switchboard.pi.mcp` registry symbol,
  `globalThis`, and survives the re-evaluation), ends every stub server and starts it again.
- **The list can be replaced in the same process.** A command of another extension that sets `servers` on that registry symbol
  and then calls `ctx.reload()` made the added server's tool (`mcp__beta__beta_ping`) appear and, with a later change, made a
  dropped one's disappear. That is a coupling between two per-spawn extensions through a symbol the section already uses, and the
  rows (with any `env` secrets) would then travel over the RPC pipe. That is the decided channel (spec 50, O11); the condition it
  was decided under is measured below (T10).
- **The http extension (#808) carries the URL and the NAME of one environment variable per header, not the value.** The value
  is read once, the variable deleted (`SWITCHBOARD_PI_MCP_*` was gone from the process environment when asked), and the value is
  kept on the `switchboard.pi.mcp-client` registry symbol. After three reloads every request of the http stub (initialize,
  tools/list and the rest, twelve in all) still carried the header with the right value. So **a header of a server that is already
  running survives a reload**. A rewritten file (generator, same tag, one more server) was read again: the added header-free
  server's tool was listed, its requests carried no header, and the first server's requests kept theirs. What a reload cannot do
  is give the process a header value it never saw: the new variable would have to be in the environment of an already running
  process, so **a server added with a header, or a changed header value, cannot go live through the file alone** (inferred: no
  header-carrying server was added while running; the one with a header was there from the start). It would need
  the same in-process channel as the stdio rows above (a command that sets `state.headers`).
- **A reload while a turn streams is refused by Pi.** `ctx.reload()` threw "Wait for the current response to finish before
  reloading." The stream was not touched (the fake reply ran to its end, the run settled normally, no `session_shutdown` for the
  reload), and the extension command itself still answered `disposition: "handled"`: the refusal is a thrown error inside the
  handler, so the command has to catch it and report it. Pi's extension documentation says the same ("Pi cannot reload while the
  agent is running"). Measured with the fake provider; **blocked for a real model turn**: Pi's Anthropic and OpenAI Codex logins on the
  measuring machine were expired and the only other configured provider is a local one that was not running, and the run would not
  ask for credentials. The refusal is Pi's own guard on the agent state and does not depend on the model, but a turn that is in a
  tool call rather than streaming text was not tried.

**Built (#910, T10), and the O11 condition measured.** `scripts/measure-pi-command-text.js` (Pi 1.8.0, an agent directory of its own,
a fake provider, a session file kept: no `--no-session`): an extension command sent as an RPC `prompt` with a marker argument
(`/sb-cmd <marker>`, answered `disposition: "handled"`), then one ordinary turn so that Pi flushes the file. The session file held
the ordinary turn and **neither the marker nor the command name**: the text of an extension command is not persisted. So the rows go
**as the argument of the command over the pipe**, with no secret on disk; the O11 fallback (a 0600 file the command reads and deletes)
is not used.

What is built, all in `src/backends/pi-native/`: two internal commands of the runtime extension (hidden from the app's list, like
the completion command), `switchboard-mcp-reload` and `switchboard-mcp-list`, each answering as a marked notice
(`switchboard-mcp:` + JSON, carrying the request id as its token) that precedes the `prompt` response; the session's instance
(`createInstance`) keeps the reports its decoder read, and `mcpReloadResult` / `serverList` read the one of the response's id. The
builder `mcpReloadCommand(id, { rows, previous })` is pure.

- **Stdio rows** are replaced by name in the `servers` of the `switchboard.pi.mcp` registry symbol (`STATE_KEY` in
  `mcp-section.js`); a server taken over from another CLI (`resourcesFrom`) shares that list and stays. A session that started with
  no stdio server has no section to start one: the row is reported as needing a restart. **A server taken over from another CLI
  is never replaced or dropped** (#917): the launch marks its entry `shared: true` (`session-resources.js`, kept by `defsOf`), and
  the reload command declines a project row of the same name (`declined` in the answer: not held, said once as "Not applied")
  and leaves the entry out of every drop (a dropped project row of that name comes back as `kept`, so the notice does not call
  it dropped). The launch skips such a project row the same way (the source's wins). A change made
  only of stdio rows (`stdioOnly`) whose every row was declined does not reload Pi.
- **Http rows without a header** are registered by the runtime extension itself (`pi.registerMcpServer`, every instance), from a list
  the command sets on the http extension's registry symbol; the http extension skips the launch's registration of a name that left or
  was replaced (`skip`). No per-spawn file is rewritten: the rpc half does not know the injection file's path and the file also
  holds the app's own server. **A header row that is new or changed is named for a restart** (O7(a), `restart` in the answer): the
  core keeps the version the session runs as held, so a later drop of the row is still a drop, and says "Restart the session to
  apply" once per state at `info`. An unchanged one stays the launch's. A name Pi cannot take at all is a `failure` (warning).
  When nothing in a change can go live and only restarts are named, the builder sets `live: false` and the command answers
  without `ctx.reload()` (`reloaded: false`), because a reload ends and restarts every server. A manual reload always runs (the core
  passes `manual`; the user may want a hung server restarted), and so does one with nothing waiting for a restart.
- **The reload command** calls `ctx.reload()` only on an idle session (`ctx.isIdle()`), says its report **before** the reload (the
  instance is replaced by it), puts the lists back and says Pi's refusal if `reload()` throws. Not detached: Pi answers the prompt
  after the handler returns, and that answer arrives after a successful reload as well (measured, `scripts/measure-pi-mcp-reload-command.js`:
  the real generators and decoder against a real Pi, fake provider; a reload while a turn streams answers "Wait for the current
  response to finish before reloading." and the turn runs on).
- **The dialog** (a bare `/mcp`, the app's) lists the stdio servers of the section and the http servers the two extensions hold,
  with the tools named `mcp__<server>__<tool>`; Pi's own servers (its `mcp.json`) are not listed, because their tool names cannot
  be taken apart into server and tool. A stdio server whose client is held but has no tools yet is `starting` (settling).
- **The core** needed one change: Pi takes its stdio rows through another channel than the injection, so `acceptedRows` left them out
  of the baseline and of the rows a reload compares. `otherChannelRows` (`src/app/mcp-inject.js`) adds the rows a backend takes
  per `externalMcpTakes` but not per `acceptsMcpTransports`, to `rowsForRunningSession` and to the launch's `externalRows`
  (also when nothing is injected); `externalNames` and the emitter are unchanged.

## A session whose folder is gone (#862)

Since Pi 1.5.2 a resume of a session whose header `cwd` no longer exists asks Continue, Fork or Cancel. A terminal Pi stops at
that question and a pi-native session (`--mode rpc`) has nobody to answer it, so **Switchboard asks before the resume** and launches Pi in a way
that never asks. Owner decision; same for both Pi backends.

**Measured on Pi 1.5.2** (an isolated store under the scratch folder, the session's folder renamed, `pi --mode rpc` plus a `get_state` request, no model turn):

| Launch, from another folder | Result |
|---|---|
| `--session <file>` | exit 1, `Stored session working directory does not exist: <cwd>` |
| `--session <id>` | `Session found in different project`, then `Fork this session into current directory? [y/N]` read from stdin; exit 0, no session |
| `--fork <id>` and `--fork <file>` | no prompt; a new session id and file under the current folder's session folder; the original file and its header untouched |
| `--session <id>` after the header `cwd` was rewritten | the same stdin prompt as above (the lookup goes by the folder the file lies in) |
| `--session <file>` after the header `cwd` was rewritten | opens the same session id and file, no prompt |

So Pi offers **no flag for "continue here"**; that choice exists only inside the interactive prompt. The pieces:

- **The decision is neutral** (`src/app/terminal/missing-cwd.js`, called from the resume path of `src/app/terminal/spawn.js` after the live-owner guard). A descriptor
  hook `resumeCwd: { read(file), continueIn({ file, storedCwd, cwd }) }` says where its CLI records the folder and how to move a session to another; the core
  names no backend. The stored folder is read from the transcript header (the index rows keep only the derived `projectPath`), the existence check is `fs.existsSync`
  and a network path of a share no project is on is never touched (`network-path.js`, #780; the resumed project's own share counts as known) and answers "unknown", so the resume goes on as before.
- **Gone** returns `{ ok: false, error, cwdGone: { backendId, label, storedCwd, canFork, canContinue } }`; the renderer (`showMissingCwdChoice` in `dialogs.js`, reached from `openSession`) shows one control dialog: Continue here, Fork here, Cancel.
- **Continue** retries with `missingCwd: 'continue'`; main calls `continueIn` (Pi: rewrites the header `cwd` with `rewriteTranscript` + `piLine`, append-aware, #171) and launches `--session <file>` through `buildLaunch({ resumeRef })`.
  The original's history stays one session. Unlike Pi's own Continue it asks only once, because the record now names the folder.
- **Fork** is the ordinary fork (`forkSession`, `pi --fork <id>`, in the project's folder); the original stays as it was.
- **Cancel** changes nothing.
- **Every resume of a session whose header could be read goes by file** (`resumeRef`), not by id, so a continued session stays resumable: `--session <id>` would ask the stdin question above, which no pipe can answer. A session whose header cannot be read resumes by id as before.
- **Which cases reach the dialog.** The question fires when the transcript's header folder is gone and the folder the resume would run in (the session's project) is still there: a deleted subfolder or worktree, a remap that missed a file. The issue's own example, a **renamed project folder**, does not get here: the row's project is derived from that same header folder, so the spawn path refuses first ("project directory no longer exists") and the sidebar greys the rows. That refusal now names the way out: "Change project path" in the "…" menu of the project in the sidebar, or Remap in the Projects manager (#171), which rewrites the transcripts' folder to the new one. After that the resume needs no question.
- **Quoting, measured (Windows, Pi 1.5.2).** A terminal Pi starts through the shell with `quoteArgvForShell`; `--session <file>` with a path holding spaces, `&` and `%` opened the right session (checked with `pi --mode rpc --session <file>` and `get_state`, same argv and quoting, no model turn) through Git Bash, PowerShell 7 and `cmd.exe`. pi-native starts `node cli.js` without a shell, so the path is a plain argv element.
- **A transcript that vanished** between the question and the answer refuses ("The session file is no longer there") instead of launching a file that is not there.
- Not covered: a restore at app start or a grid attach calls `openTerminal` without the dialog and shows the refusal text in the tab; opening the session by click offers the choice.

## Cache warming: Pi does it itself (#861)

Pi 1.5.1 added `cacheWarming` and 1.5.2 keeps it. Measured on Pi 1.5.2 (the installed package's own settings and models docs, its changelog, and its `cache-warmer` and `cache-warming` modules):

- Setting `cacheWarming`: `"off"` | `"streaming"` | `"idle"`, **default `"idle"` since 1.5.1** (`"streaming"` before: it warmed only during a run). **Global only**, in `<agent dir>/settings.json`; a project cannot set it. An unknown value falls back to `"idle"` (`getCacheWarmingMode`).
- `"idle"` keeps an eligible cache warm for up to 30 minutes after the last run (`CACHE_WARMING_MAX_IDLE_AGE_MS`), refreshing at 90 % of the cache lifetime. A refresh is the last request replayed with a one-token output cap.
- Eligible: the model declares a cache lifetime (`promptCache` per retention tier) and Pi estimates at least $0.05 saved (`expectedSavings`, with a 15 % chance of a continuation when idle). Anthropic budget-based thinking is not replayable. Pi decides this per refresh; an extension can overrule it with the `cache_warming_decision` event. So "Pi can warm" is not "Pi will warm this session".
- Reportable? No. `get_state` (`RpcSessionState`) has no warming field, and the extension API has no `cacheWarmingStatus` (only `/session` in Pi's own TUI shows it); `pi.getSettings()` returns the raw merged settings without the default, so it cannot tell "unset on 1.5.2" from "unset on 1.5.0" either.

So pi-native **derives** it (`src/backends/pi/cache-warming.js`, no child process): the installed version from the `package.json` beside the `pi` binary (at least 1.5.1) and the effective `cacheWarming` from the global `settings.json` (`idle`, unset counting as `idle`). Both true: `idleMaintenance()` answers `warm: false, warmBy: 'runtime'` with a note, and Switchboard sends no refresh for that session; Compact stays (spec 45, "A runtime that warms itself"). A version that cannot be read is treated as "does not warm", so Switchboard keeps its own refresh. That includes a Pi installed in a layout other than npm's (pnpm, bun: the package is not beside the binary): both may then refresh. `cacheWarming` has no project-level override (`getCacheWarmingMode` reads the global settings only, Pi 1.5.2), so no project file is read; the session's own environment decides the agent directory (`PI_CODING_AGENT_DIR`, the isolated store), the binary is the global one. Open: it is read when the schedule plans, not live; a changed `settings.json` is seen at the next plan, an installed Pi updated under a running session is not.

## Known gaps

- **The login rests on an undocumented field** (see "Pi's own commands"). A Pi that drops it gets a
  message pointing at the terminal backend's `/login` instead of a login.
- **A device-code login cannot be cancelled from the view.** It asks no question, only polls, so there is no
  card to dismiss. It ends when the code expires or the session is stopped.
- **A login is ended by its card, not by Stop.** Esc and Stop abort a run, and a login is not one. A second
  `/login` to a provider whose first login is still open waits behind it in Pi's queue and shows no card
  until the first one ends. Dismissing the open card ends it.
- **`/fork` and `/clone` answer with a line instead**, and that is a REFUSAL rather than a gap — the
  section above says what each costs. Session statistics, the export, the copy, the name, the reload,
  `!cmd` and `/tree` used to be on this list and are built; they are in the table above.
- **The branch tree shows at most 2000 rows** (`TREE_ROWS_CAP` in `rpc-protocol.js`) and says so when a
  session has more.
- **The pre-launch command** is not offered: there is no shell to put it in front of. The universal field
  is left off descriptors that declare `transport`.
- **A Pi run this app did not start** is not marked, so by default it opens in the terminal backend. That is
  correct: it was not driven over RPC. Since #670 the user can still open it here, as a per-session choice
  (see "Who owns a row").
