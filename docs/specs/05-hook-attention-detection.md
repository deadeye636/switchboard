# Spec 05 — Reliable attention detection via Claude Code hooks

> Read `docs/specs/README.md` first.

**Status:** Implemented · **Roadmap:** Opportunity #5 (Phase 4) · **Independent:** Yes

> **As built:** in addition to the `Notification` and `Stop` hooks below, `UserPromptSubmit`, `SubagentStart` and `SubagentStop` hooks are also registered. The HTTP ingest server lives in **`src/app/hooks.js`** — it was in `src/main.js` (never near the OSC parsing region, despite Step 1 below) until #213 split it out. That module requires no Electron on purpose, which is what lets `test/hook-ingest.test.js` drive the token check and the settings.json rewrite for real; before the split neither was asserted by anything.
>
> **Where the code is now** — everything under "Current state" below names `main.js` with line numbers from the day it was written; both moved. The OSC-9 / OSC-0 parsing is in **`src/app/terminal/spawn.js`**'s PTY `onData` handler, and the busy/idle it derives is **Claude's alone** (#120): the idle half is the literal `✳`, so running it against another CLI that spins in its title latches "working" forever. Every other backend reports state through `liveState` — see **`src/watch/adopt.js`**. The dev/installed hook-sentinel clash is **#219**.
>
> **A `Stop` is not proof the session is idle (#495).** The hooks fire in an order the contract below does not describe, and the section "A turn that announces nothing" at the end of this file is the part to read before reasoning about busy/ready. Short version: `UserPromptSubmit` fires when a prompt is **enqueued**, so a `Stop` can arrive while the CLI still owes a turn, and the turn it then runs announces nothing at all.
>
> **Moved (#228):** the renderer funnel described below split out of `src/renderer/app.js`. The `onTerminalNotification` / `onAttentionSignal` IPC listeners are in **`src/renderer/shell/session-ipc.js`**; `applyAttention` (the single funnel both feed) is in **`src/renderer/shell/attention-engine.js`**; `classifyAttentionSignal` is the pure **`src/shared/attention-source.js`**. app.js line numbers below are pre-#228.

## Problem & goal

Attention detection is a **heuristic**: `src/main.js` parses iTerm2 OSC-9 escape sequences from the PTY and the renderer regex-matches the payload (`/attention|approval|permission|needs your|wants to enter/i`, `app.js:409`). This can miss states it wasn't tuned for (e.g. certain MCP/tool permission prompts, plan-mode approvals) and can mis-classify.

**Goal:** Add a more reliable, structured attention signal sourced from **Claude Code hooks** (events Claude Code can fire on tool use / permission / notification), feeding the same `attentionSessions` state — while keeping the OSC-9 heuristic as a fallback.

## Current state (grounded)

- OSC-9 parse + emit: `main.js:1285–1308` → `webContents.send('terminal-notification', sessionId, payload)`.
- Renderer consumes via `onTerminalNotification` (`preload.js:57`) → handler at `app.js:401–415` which regex-matches and does `attentionSessions.add(sessionId)`.
- Busy/idle is independently tracked via OSC-0 title spinner + OSC-9;4 progress (`main.js:1262–1301`) → `cli-busy-state`.
- The app already understands Claude Code's project layout: sessions are JSONL files under `~/.claude/projects/<folder>/`; scheduling read `.claude/commands/` (`src/servers/schedule-runner.js`, removed in #246 — spec 14). So writing/reading Claude config is an established pattern.

## Scope

**In:** investigate Claude Code hook capabilities; if viable, register hook(s) that notify Switchboard on permission/attention events and map them to `attentionSessions` with a precise reason; keep OSC-9 as fallback; surface the richer reason in the timeline/inbox.
**Out:** removing the OSC-9 path (keep as fallback); changing the status model.

## Design

### Step 0 — Spike (required first)
Confirm the current Claude Code hooks contract (events, payload shape, how a hook delivers data back to a local app). Options to evaluate:
- **Hooks → local IPC:** a hook command that POSTs to a tiny local HTTP/Unix-socket endpoint Switchboard runs in `src/main.js`, including the session id and event type. (Switchboard already runs an MCP server per session — `src/servers/mcp-bridge.js`, `startMcpServer` in `main.js:1211` — so a local listener is architecturally consistent.)
- **Hooks → file:** a hook appends structured events to a known file Switchboard watches (it already watches files via `watch-file`/`chokidar`-style handlers, `main.js:475`).
- Map the hook's working dir / session to a Switchboard `sessionId` (use the JSONL/`cwd` correlation in `src/db/db.js` `getAllFolderMeta` (it was also in the scheduler's `readProjectPathFromJsonl`, removed in #246)).

Document findings in this spec's "Spike notes" before building.

### Step 1 — Ingest channel (`src/main.js`)
- Stand up the chosen channel (local endpoint or watched file). Normalize each event to `{ sessionId, kind, reason }` where `kind ∈ {needs-attention, busy, idle, ready}`.
  Two more kinds joined them with #119 and carry extra fields: `subagent-live-start` and
  `subagent-live-stop`, both with `agentId` (and the first with `agentType`). `SubagentStop` must NOT
  map to `ready` — that would flip the parent to "finished" while it is still generating.
- Emit to renderer via a **new** structured event `attention-signal` (don't overload `terminal-notification`): `mainWindow.webContents.send('attention-signal', { sessionId, kind, reason, source: 'hook' })`.

### Step 2 — Pure mapping helper `src/shared/attention-source.js` (UMD, tested)
```js
// classifyAttentionSignal({ source, payload }) -> { kind, reason } | null
//   source: 'osc9' | 'hook' | 'bind'
//   for osc9: two regexes — the attention one -> needs-attention, and a "waiting for your input"
//              one -> ready. An OSC-9 payload is not attention-only.
//   for hook: trust the structured kind/reason
//   for bind: a terminal-bound extension's own lifecycle edge (#529). busy/idle pass through; a
//             `waiting` edge — the CLI blocked on its own prompt — is needs-attention AND carries the
//             busy edge separately as `busy: false`, because it is both at once.
// Single place that decides attention, used by every path so behavior is consistent + testable.
```
Move the inline regex from `app.js:409` into this helper (keeps one source of truth; reduces drift).

### Step 3 — Renderer wiring (`app.js`, `src/preload.js`)
- `src/preload.js`: add `onAttentionSignal(cb)`.
- `app.js`: both `onTerminalNotification` (→ `classifyAttentionSignal({source:'osc9', payload})`) and `onAttentionSignal` (→ `classifyAttentionSignal({source:'hook', payload})`) funnel into one `applyAttention(sessionId, {kind, reason})` that updates `attentionSessions`/`responseReadySessions` and records a timeline event with the richer `reason`. **A structured signal wins over OSC-9** when both are present — written as "is it osc9" rather than as a list of the structured sources, so one added later cannot lose to a spinner frame on the day it appears (#529).

### Step 4 — Settings
- Add a Global Setting "Use Claude Code hooks for attention (recommended)" (default on if the spike shows it's reliable; otherwise opt-in). When off, OSC-9-only.
- If the integration requires writing a hook into the user's Claude config, do it explicitly and reversibly, with a settings toggle and clear messaging (follow the established pattern of touching `~/.claude` carefully).

## Files to touch
- **New:** `src/shared/attention-source.js`, `test/attention-source.test.js`. *(As built the ingest channel is its own module too — `src/app/hooks.js` + `test/hook-ingest.test.js`, since #213.)*
- **Modified:** `src/main.js` (ingest channel near OSC parsing region; new `attention-signal` send), `src/preload.js` (append `onAttentionSignal`), `src/renderer/app.js` (funnel both sources via `applyAttention`; remove inline regex now living in the helper, ~401–415), `src/renderer/panels/settings-panel.js` (toggle), `src/renderer/index.html` (script tag).

  **The toggle moved with #212.** It is no longer a hand-placed control in `settings-panel.js`: Claude's
  descriptor declares it (`integrations.fields`, id `attentionHooks`, in `src/backends/claude/index.js`)
  and `src/renderer/panels/backends-panel.js` renders it under Settings → Backends → Claude →
  Integrations. The renderer names no backend for it; `test/backend-integrations.test.js` ties the
  descriptor's `domId` to the save path.

## Tests (`test/attention-source.test.js`)
- OSC-9 payloads that previously matched still classify as needs-attention; non-matching payloads return null.
- Hook structured events map straight through to their kind/reason.
- Hook signal takes precedence over a conflicting OSC-9 signal for the same session (test the precedence rule if you put it in the helper, else in a small pure reducer).

## Acceptance criteria
- A permission/tool-approval prompt that the OSC-9 regex misses is reliably caught via the hook path and shows in the attention inbox with a descriptive reason.
- OSC-9 still works with hooks disabled (no regression).
- Toggle persists; any change to `~/.claude` is explicit and reversible.
- `npm test`, `ReadLints`, Electron smoke run pass.

## Risks / notes
- **Spike-gated:** if the current hooks contract can't deliver session-correlated events cleanly, descope to "improve the OSC-9 regex + move it into the tested `attention-source.js` helper" — still a net win (one tested source of truth) and unblocks the others.
- Correlating hook events to Switchboard sessions is the main complexity; lean on existing `cwd`→session mapping.

## Spike notes (Step 0 — findings)

**Date:** 2026-06-17 · **Conclusion: FULL build is feasible — implemented.**

### Hooks contract (verified against `code.claude.com/docs/en/hooks.md`)
- Hooks are configured in `~/.claude/settings.json` (user scope) under a top-level `hooks` key. Project (`.claude/settings.json`) and local (`.claude/settings.local.json`) scopes also exist; we use **user scope** so it applies to every Switchboard-launched session.
- Each hook event maps to an array of *matcher groups*; each group has `{ matcher, hooks: [handler, ...] }`.
- Handlers can be `type: "command"` (event JSON on **stdin**) **or `type: "http"` (event JSON as the POST request body)**. HTTP handlers take `{ type: "http", url, timeout? }` and are **deduplicated by URL**. This is the cleanest fit — no `curl`/`jq`/shell dependency, no temp scripts.
- Relevant events:
  - `Notification` — fires when Claude needs the user (matcher = notification type: `permission_prompt`, `idle_prompt`, `elicitation_dialog`, …). This is the signal the OSC-9 regex misses for some tool/MCP permission prompts.
  - `Stop` — fires when Claude finishes the turn it was running (→ "ready"). No matcher support (matcher silently ignored). **It does not say the session is idle**, only that one turn ended; see #495 below.
  - `UserPromptSubmit` — fires when a prompt is **enqueued**, not when it is sent (→ "busy"). Measured, and the whole of #495: type while the agent is working and this arrives at once, while the prompt itself waits.
  - (`PermissionRequest` also exists and maps to needs-attention; covered by `Notification`'s `permission_prompt`, so we register the smaller set.)

### Session correlation — direct, no cwd mapping needed
Every hook payload includes `session_id`, and `transcript_path` points at `~/.claude/projects/<folder>/<session_id>.jsonl`. **`session_id` is the Claude session UUID, which is exactly Switchboard's `realSessionId`** (the JSONL filename the app already keys `openSessions`/`activeSessions` on after `src/session/session-transitions.js` rekeys temp→real). So a hook event maps to a Switchboard session with **zero** extra correlation logic. (Edge case: a brand-new session still on its temp id won't match until the real id is detected — the OSC-9 fallback covers that early window.)

### Chosen design
- **Ingest = local HTTP server** in `src/app/hooks.js` (`src/main.js` as originally built), bound to `127.0.0.1` on an OS-assigned port (consistent with the existing per-session WS MCP servers in `src/servers/mcp-bridge.js`). It parses the hook JSON, normalizes via the shared `src/shared/attention-source.js` helper, and pushes a new `attention-signal` IPC event. It replies `200 {}` (empty decision = no-op, never blocks Claude).
- **`~/.claude/settings.json` is touched only when the setting is ON, and reversibly:** our handlers are tagged by a sentinel URL path (`/switchboard-attention-hook`). Enable strips any stale Switchboard handlers then writes fresh `Notification` + `Stop` HTTP hooks for the live port; disable strips them and leaves all other user hooks untouched. The port is re-stamped on each app start while enabled (URLs dedup, stale ones are pruned first).
- **Default OFF (opt-in)** — touching the user's real `~/.claude/settings.json` should be a deliberate choice; the OSC-9 heuristic remains the default and the fallback.

### Validation caveat
A *live* end-to-end hook round-trip can't be exercised from the automated smoke run (it needs a real Claude Code process firing a permission prompt). The classification/precedence logic is fully unit-tested in `test/attention-source.test.js`; the smoke run verifies the app boots, the HTTP ingest server binds, and the IPC wiring loads without runtime errors.

---

## A turn that announces nothing (#495)

The two hooks above describe the start and the end of a turn, and nothing guarantees they arrive in
that order. `UserPromptSubmit` fires when a prompt is **enqueued**. Type while the agent is working
and the busy edge arrives at once, which is fine as long as the queue drains before the turn ends.
When the agent finishes first, the order measured on a real session is this:

```
19:19:54.369  enqueue                → UserPromptSubmit → busy
19:20:35.093  Stop (the OLD turn)    → ready            ← wins, 72 ms too early
19:20:35.131  dequeue                → no hook fires
19:20:35.165  the queued prompt runs, and announces nothing
```

That session then worked for another fifteen minutes with its row on "Ready". Nothing later could
heal it: the event that would have announced the new turn had already fired 41 seconds earlier and
been overwritten by the previous turn's `Stop`. Getting whose turn it is wrong is the one thing the
attention inbox may not do, so a `Stop` is now checked before it is believed.

### The transcript is the second source

Claude records the queue in the transcript, one line per movement, and it is regular enough to
count — `docs/backend-formats.md` has the shape and the numbers behind that claim. A `Stop` arriving
with a depth above zero is a `Stop` with another turn behind it, and it is held rather than
delivered.

**A hold that nothing can release would be worse than the bug**, so there are three ways out of one:

| What happens | What the hold does |
|---|---|
| The queued prompt starts its turn — an entry newer than the `Stop` that is a turn, not a tool result | dropped, never delivered. The busy state was right, and that turn ends with its own `Stop` |
| The queue empties without running — the user changed their mind, and no hook will ever say so | delivered late, because the session really is idle |
| Neither, for a minute | delivered anyway, with a line in the log. An unresolvable hold has to end in the honest answer rather than in a session stuck on "Working" |

Any other signal for that session releases a held one too: whatever it described has moved on.

### What belongs to whom

`src/app/turn-hold.js` holds the signal and knows no CLI's format. Whether a turn is still owed is a
question about one CLI's own state, so it is the `readTurnQueue` descriptor hook, and each backend
answers it out of whatever it actually has — declining through the `queuedTurn` capability row when it
has nothing. **A declined answer means exactly the behaviour that shipped before this**, which is what
lets a backend that cannot tell stay out of it entirely.

Two backends answer today, and they answer from different places (#530): Claude reads its own transcript
(`src/backends/claude/turn-queue.js`), Pi is TOLD by its per-spawn binding extension and remembers the
report (`src/backends/pi/turn-queue.js`). The second shape matters for anyone adding a third: a push
remembered for a pull can only be as fresh as the last event, it answers `null` — never `{queued: 0}` —
for a session it has not heard from, and only a real turn START may count as the queued prompt having
run. A busy edge is not that: the same binding posts one when a UI prompt ends (#529).

`src/app/hooks.js` delivers a signal through one closure, so a held one does what an immediate one
would have done. **Both routes that can announce the end of a turn go through it** — the attention hook's
`ready`, and the terminal binding's `idle` — because a route that delivers straight through is a route
where the descriptor's answer is never asked for.

### Two things the first implementation got wrong

Both were found by review and both were settled by measurement rather than argument, which is why
the numbers are written down in `docs/backend-formats.md` rather than recalled:

- **A tail cannot answer this.** The reader started by counting the queue in the last 128 KB of the
  transcript. The depth is enqueues minus closures over the whole history, and a window cuts that
  history in two places that each mislead: an enqueue that is still open gets pushed out of view by
  the very turn that is still running, and, the queue being FIFO, a closure inside the window takes
  the oldest queued prompt rather than the one beside it. Either way a queued prompt reads as none,
  no hold is taken, and this bug is back with no timeout behind it. A partial read is not trusted.
- **Injected entries are not turns.** A skill's body and a system reminder are written as `user`
  entries with an ordinary text block, and counting one as a turn start releases the held signal
  *without* delivering it — taking the timeout that would otherwise have rescued the session along
  with it. `isMeta` is the flag that tells them apart.

`test/turn-hold.test.js` carries the measured order above as a fixture, including the 72 ms.

---

**On Windows this did nothing for a terminal from #660 until #937.** `stateFor` in `agent-rpc.js` took node-pty's own `_agent` for the state of a
pipe session, the question threw, and `turn-hold.js` swallowed it. A failure is logged once now. With the hold back in use, the transcript is
read in full once per file and then only from where it had grown to. An `enqueue` that was never closed, because the CLI was killed with a
prompt waiting, still delays each "Ready" of the resumed session by up to 60 s.

## Two latches, and a turn that ends in only one of them (#549)

An end-of-turn signal is written as `response-ready` only when something saw the turn begin. That guard
is right — an idle report about a session that was already idle is not the end of a turn, and recording
one puts an event in the recap that never happened. What was wrong is that the two halves of the app
answered "did it begin" separately.

`src/app/timeline.js` keeps the record's own latch. `src/renderer/shell/attention-engine.js` keeps
`sessionBusyState`, and the row the user sees is drawn from that one. The producers of a busy edge do not
all reach both, so a turn start that lands in one of them and not the other makes a finished turn turn the
row blue while the recap has nothing behind it. The table of who reaches which is in the record's own
header comment, beside the latch it describes.

Two things closed the gap, and neither of them weakens the guard:

- **An edge a signal CARRIES is applied whatever its kind says.** A terminal binding's `waiting` report is
  needs-attention and the end of being busy at once (#529); only that producer knows the second half. The
  renderer had honoured it from the day it shipped and the record had not, so a session blocked on its own
  prompt showed a blue row and left the record latched on a turn that was over.
- **When the record's latch has no view, main's own busy facts are asked** — the same two the row is drawn
  from. The answer is used once per turn: those facts are latches somebody else owns, and one of them can
  be stale (#120), so reading it per report would write a "ready for review" per notification.

A session nothing ever saw working still records nothing. That is the half worth keeping.

## A turn the user stopped (#937)

Esc ends a Claude turn without a `Stop`. With the attention hook on, nothing else ended it either: `9;4` is left to the hooks then, and
the title no longer opens the busy latch, because Claude Code 2.1.357 spins with `◐ ◑` where `spawn.js` looks for Braille characters. So the
session stayed on "Working" until the next turn. With the hook off, `9;4;0` ended the turn, and a session the user had just stopped
went to the inbox as "Ready".

Claude Code 2.1.335 added the hook `Interrupt`, with `source` (`user`, `session` or `system`), `reason` and `via`. It came 0.2 to 1.2 s
after the key (`scripts/measure-claude-interrupt.js`).

- **It is registered in the terminal's own binding file** (`live-binding.js`), beside `Stop`, so it needs no opt-in and the user's settings are
  not touched.
- **Only for a CLI known to have it.** 2.1.330 opens every session with a "Settings Warning" dialog that waits for a key when the file
  names a hook it does not know (measured). The version is read from the `claude` on PATH, once per installed binary; a launch waits
  2 s for it at most, and without an answer the hook is left out. A shell that finds another, older `claude` than the app does would still
  show the dialog.
- **The backend puts it into the binding's words** (`readBindSignal`): `{ kind: 'interrupted', by }`. `classifyBindEvent` decides the rest.
- **By the user:** the turn ends, no "Ready", and a flag, a question or a "Ready" the terminal's own idle signal had just set goes away. The
  timeline gets "Interrupted". Where the terminal's idle signal came first, it also keeps the "Ready for review" that signal wrote; the
  recap leaves that one out.
- **A prompt queued behind the stopped turn** starts at once and announces nothing (measured). The session is still working then, so the
  interrupt is not reported and that turn's own end is. The transcript tells it (`dequeue`), but its lines reach the disk some 80 ms after the
  hook, an `enqueue` up to 400 ms after it was made. So the signal waits 400 ms before it is judged (`settleInterrupt` in `turn-hold.js`);
  where the prompt is still queued then, it is held like a `Stop` is ("A turn that announces nothing"). A prompt the running turn had already
  taken in (`remove`) is stopped with it, and so is a queued prompt that is stopped itself: its interrupt line is more than 300 ms newer than
  the `dequeue`. With the attention hook off, `9;4;0` ends the turn in the row all the same, as it did before.
- **By another session or the system:** idle and an inbox entry that says who, because the user may not know. Only `user` was measured.

**The new spinner is left alone on purpose.** Teaching the title check `◐ ◑` was tried and taken back. With the hook off, `9;4` says the same
at the same moment. With it on, the title's `✳` would be new, and it also shows while a permission question is open in the middle of a turn:
the session would get a "Ready" beside the question, and its further work would not show.

On Windows an npm install puts a `claude.cmd` on PATH, which cannot be asked without a shell; its package names the version.

A turn ended by a second message sent with Ctrl+Enter fires no `Interrupt`, according to Claude's documentation; the next turn's
own start covers it.

## A session driven over a pipe is not announced by the hooks (#659)

The hooks the app writes into the CLI's global settings also reach a process of that CLI this app drives over
a pipe instead of a terminal (#653). Measured on Claude Code 2.1.283 in `-p --input-format stream-json` mode:
a user-level `SessionStart` command hook from the global settings ran in the piped child (`system/hook_started`
and `hook_response` in the stream). That the app's own entries — HTTP hooks on `Stop`, `UserPromptSubmit` and
`Notification` in the same file — fire there too is inferred from it, not measured: hooks load per settings
source, not per event or type. A launch with `--setting-sources` narrowed or `--bare` would change that. Such a session already reports its own state — `src/app/agent-rpc.js`
reads the turn's start and end off the stream and delivers them through `deliverBindSignal`, the same path a
terminal's binding takes. Left alone, the hook would announce the same turn a second time, from a producer
that need not agree with the stream on when the turn ended.

So `src/app/hooks.js` drops the hook's attention delivery for a session whose active entry carries
`transport` — no `attention-signal`, no turn-hold, no timeline echo — and keeps its transcript refresh, so a
rename still shows the moment the turn ends. The key is how the session is driven, never which backend
drives it. A terminal session is untouched.

## The caption on a session with no terminal (#666)

The attention caption (#615, `src/renderer/terminal/terminal-attention-notice.js`) is painted on the
session's `.terminal-container`, and a session driven over a pipe has one too: its conversation view sits in
a container of that class. In a terminal the caption comes down on the first write into the session, because
every writer passes `sendSessionInput`. The conversation view does not write there. Its turns, its Stop and
its answers go to main over `window.api.agent.*`, so the caption stayed until something unrelated cleared it.

The view now clears it itself (`settleAttentionCaption` in `src/renderer/session/conversation-view.js`), at
the places the user acts:

- a turn that main accepted (a refused send reached nothing, and the caption stays);
- a Stop that main accepted;
- an `answered` op that closes the last open question. That covers an answer, a dismissal, an allow and a
  refusal, and also a question the runtime closed by itself or a stopped run dropped.

While any question is still open in the view, the caption stays. That is the one difference from a terminal.
A terminal cannot tell whether the question is still on its screen, so any keystroke clears it. The view
holds the open questions, so a Stop with an approval open clears the caption only when the settled run drops
that approval. The key is the surface: only a session whose backend declares `transport` gets this view, and
the view names no backend.

This does not touch the attention inbox or the "Needs You" status. Those live in `attentionSessions`, which
is set only for a session the user is not looking at and is settled by focusing it or dismissing the row
(`clearNotifications`, `dismissAttentionItem` in `app.js`), never by input. That holds for a terminal session
too.

## OSC 7501, the Program Status Protocol: Hermes reports, Claude and Pi stay silent under ConPTY (#774, #936)

**Hermes 1.0 and later sends its state unasked**, so ConPTY has nothing to drop (measured on 1.1.1, classic CLI, Windows, 2026-12-25):
`state=idle:app=hermes` at the start, `working`, `blocked` with `kind=permission` or `question` and the question as a base64 `msg`,
`done`, `error` with the message, and `idle` for a turn the user stopped with Ctrl+C. Read in its source, not run: `kind=auth` (a password or a
sign-in) and the TUI, which has the same code. macOS and Linux were not measured. `display.program_status: false` in its `config.yaml` switches it off.

How it is used (`src/app/terminal/program-status.js`): a backend declares `programStatus: { app }`, and only reports naming that
program count, without an `id`. `working` is busy, `blocked` is waiting, `done` and `error` are idle, and they go through `deliverBindSignal` like the
reports of a terminal binding, so the attention rules are the same. From the first report on, the store is not asked for that
session's state (`src/watch/adopt.js`); a version that reports nothing stays with the store, with no version check. An idle that
ends no turn (at the start, after an answered `/new`) is not delivered, because it would read as "the agent finished". The message is
dropped: it is the command or the question and can hold a secret. Such a session also gets no "no store record" notice, because its tab does show a state. What it brings is the open question, which Hermes' store
does not show: until then a session waiting for an approval read as running.

- **The end of a turn waits 400 ms.** Hermes says `done` before it takes a prompt queued with Tab or sent into the running turn, and `working`
  110 to 197 ms later (`scripts/measure-hermes-session.js --case=queue`). Told at once, that would be a "Ready" for a session that works on. A report within the wait
  drops the end. The wait is in `program-status.js` and not in `turn-hold.js`, because Hermes has no `readTurnQueue`, and the id is looked up
  after the wait, when the session may have moved to another record. It does not cover a `/goal` run: Hermes asks a judge between two of its turns,
  and where that takes longer, a background tab shows "Ready" and then "Working" again (read, not run).
- **A turn that ends in `idle` was stopped by the user** and is told like Claude's `Interrupt` (above): no "Ready", "Interrupted" in the timeline.
  Hermes also says `idle` for a turn whose result it lost or that never got set up (read, not run). Those read as interrupted too, and that is
  accepted: the protocol does not tell them apart.

**Claude Code and Pi** were measured in #774:

Claude Code (2.1.295 and later) and Pi (1.1.0) can report working, idle, blocked, done and error through OSC
7501. Measured on Windows on 2026-10-13 with Claude Code 2.1.296 (Haiku) and Pi 1.1.0, each started in
node-pty the way the app starts a terminal, with the system ConPTY and the bundled `conpty.dll`
(`scripts/probe-program-status.js`):

- **Both CLIs report only after the terminal answers their detection query.** At start each sends
  `OSC 7501 ; ? ST` and nothing else. Claude sends it in one batch with its other capability probes and
  counts it as unsupported when the reply to the batch's closing query arrives first; without a reply it
  never reports a state. Pi does the same unless `PI_PROGRAM_STATUS=1` forces it on. The earlier reading in
  #774 that both emit without a reply had seen the query itself, not a report.
- **ConPTY drops an OSC sequence written to the child's input.** `OSC 7501 ; ? BEL` and `OSC 7501 ; ? ST`
  written into the PTY never reach the program; an ordinary key written after them does. So on Windows the
  app cannot answer the query at all, neither from main's PTY data path nor from xterm's parser, and Claude
  stays silent. A reply written before the query is dropped the same way.
- **Pi forced on reports as specified:** `state=idle` at start, `state=working` when a turn begins, and
  `state=error` with a base64 `msg` when the turn fails (in the measurement an expired login). `app=pi` rides
  on every report.

Consequences, for whoever picks #774 up again:

- On Windows neither of the two can report but Pi, and only when the launch sets `PI_PROGRAM_STATUS=1`. A Pi
  terminal already reports busy and idle exactly through its binding extension, so that adds little.
- On macOS and Linux the PTY passes input through, so an answer from xterm's parser (an OSC 7501 handler that
  writes the reply before xterm answers the batch's closing query) would let Claude report. Not built and not
  measured there.
- The heuristics above (OSC 0 title, OSC 9;4, OSC 9) and the attention hook stay the sources for a terminal of these two.
