# 58 — Messages between sessions

Issue #962 (it took over #810). Status: **planned**, nothing is built. The working plan is `docs/plans/962-session-messages/PLAN.md` (local).

Read first: spec 34 (the MCP server and its tool groups), 35 (what a session may see of its project), 39 and 41 (a session starts another
one), 51 (grants between projects). What was measured on the way into a session is in `docs/backend-formats.md`, "A message from
outside". Requirements and acceptance are in the issue and are not repeated here.

## What changes for the user

- A new option at the start of a session, "Offer the message tools", off by default like the other tool groups. **A session takes part only
  when it was started with it.** Without it, it can neither send nor be written to, and the others see that it does not take part.
- An agent can then see which other sessions of its project are working, write to one of them or to all, and answer.
- The session sidebar gets a group **Messages**: what came in and went out, from whom, and what became of it. A message that needs the
  user's approval waits there with **Deliver** and **Reject**, and the session's row shows that it needs attention.
- In a GUI session the message is drawn in the conversation with its sender. A terminal draws what its CLI draws, and Claude does not show
  a text that came by a hook. There the group is the only place to see it.
- A project setting switches messages off for all sessions of the project, also for those already running.

## Decisions

E1 to E14 are the owner's, in the issue. The owner settled F1 to F3 on 2026-12-28, after the measurements.

| ID | Decision | Why |
|---|---|---|
| F1 | A Claude session that takes part gets a fixed explanation with `--append-system-prompt`: what these messages are and what the user wants done with them: act on an instruction; on a request answer, pause or leave files alone, and ask the user before anything more (E4). | Without one Haiku acted on 13 of 25 harmless requests, with one on 12 of 12. The text for requests is new and has to be measured (M5). |
| F2 | Hermes is not part of the first version. | Its steer hands the text to the model as the user's own word, and all sessions share one MCP connection, so the sender is not known. |
| F3 | Three classes of freedom: **asks**, **partly**, **free**. A message is held when the receiver is freer than the sender, or when one of the two classes is not known. | The CLIs' modes have no common order. |

The following come from the code and the measurements. P1, P7, P9 and P12 change what the user sees; see "Decided by the owner".

| ID | Decision | Why |
|---|---|---|
| P1 | A tool group `messages` with a launch toggle `messageTools`, per backend, off by default. The toggle covers receiving as well. | Hooks and the explanation are fixed at the launch. A session whose user never asked for this must not be written into. |
| P2 | One module holds the mailbox, the rules and the states. Each way in is an adapter; the tools and the backends know no rule. | One place decides, as with the grants (spec 51, P6). |
| P3 | The mailbox is in memory and keyed on the terminal's tag. It ends with the receiver's session, with a new conversation (`/clear`) and with the app. The sender then reads `not delivered`. | Only live sessions can be written to (#806 is about ended ones). A tag survives a re-key. |
| P4 | Whether a message is an **instruction** or a **request** is worked out by the app from who writes to whom. The sender cannot choose it. | E4, E7 and E9 depend on the relation. A sender that could say "instruction" would. |
| P5 | The app writes the frame around the text: id, sender, project, that it is not from the user, what the receiver may do with it, how to answer. Every line of the text itself is quoted with `> `. | The text may contain something that looks like a frame. |
| P6 | A command line never carries the text. Terminal Codex gets a short notice by `codex queue` and fetches the message. | The process list is readable by others. #912 does the same. |
| P7 | A started **task** gets the group in a small form: it can write to the session that started it, read and answer. A **review** gets nothing. | The issue wants a started session to ask back. A review is one read-only turn that refuses every question. A task that is resumed later is the user's own session and gets the group by the toggle alone. |
| P8 | `readMessages` can wait up to 45 seconds. A message from a task ends its starter's waiting `taskResult` call. | A task ends with its turn, so a question to its starter only makes sense if it can wait for the answer inside the turn. Without the second half the two would wait for each other. |
| P9 | Held messages are answered in the session sidebar, not in a box over the window. | "Held until the user agrees" has no deadline, and a box closes after 45 seconds. The sidebar exists for terminal sessions too. |
| P10 | After the user pressed Stop, nothing is pushed into that session until they write again. Messages wait. | Nothing starts by itself after a Stop (#702). |
| P11 | Terminal Codex gets no hook in the first version. | Codex stops at the start of the session with "Hooks need review" and writes the trust into the user's own configuration. |
| P12 | The setting `sessionMessages` is `on` or `off`, global and per project, `on` by default, and is read on every call and before every delivery. | The launch toggle is the consent. The setting is the way to stop messages without restarting sessions. |
| P13 | Only the **first answer** by the receiver of a message is free of the grant and the hold, and only that one may wake across projects. Whatever follows in the exchange is a new message with all checks. | An answer is itself a message that could be answered. The two would then have an open line past "Allow once", a revoked grant and the hold. |
| P14 | "Allow once" is used up by one message. Calls that wait on the same question do not share a "once". One given for the list of live sessions covers one message to that project within 5 minutes. | E10. Without the second part the user would be asked twice for one message. |
| P15 | A message goes to a working terminal Codex by `codex queue` only with `wake: true`. | The CLI takes it as a turn of its own, after the running one or in an idle session. |

## The tools

| Tool | What it does |
|---|---|
| `listLiveSessions({ project? })` | The sessions that are running: id, title, backend, `state` (`working`, `waiting` for its user, `idle`, `unknown`), `reach` (`push`, `fetch`, `none`), whether it can be woken, `self`. For another project it needs the message grant and shows no content. |
| `sendMessage({ to, text, wake?, project? })` | One receiver. The answer has the message id and its state. |
| `sendToAll({ text, wake? })` | All others of the own project that take part. The answer lists the state per receiver, and the running sessions it could not reach because they do not take part. It has no `project`. |
| `readMessages({ waitSeconds? })` | The messages not handed over yet, each in its frame. A held message is not among them. |
| `answerMessage({ id, text, wake? })` | An answer to a message this session received. It goes to its sender only (P13). |
| `messageStatus({ id })` | The state per receiver of a message this session sent, and the answers. |

A tool of its own for all sessions, because a CLI's approval rules work per tool. An unknown id and an id of another session give the same
sentence. A CLI does not say whether a subagent calls, so a subagent that calls `readMessages` takes the main session's messages; the
description tells it not to.

**States:** `delivered`, `waiting` (with the reason: next prompt, running turn, after a Stop), `held` (the user has to agree),
`rejected`, `to be fetched`, `not delivered` (the session ended, a new conversation began, messages were switched off). "Delivered" means that the
session's CLI took the text. It does not mean that the model acted on it, and the tool's description says so. A message that a task's
CLI took at the moment its turn ended is reported as `not delivered`, because the task is over.

## Who may write to whom

| From, to | Grant | Kind | `wake` | Can be held |
|---|---|---|---|---|
| The session that started a task, to that task (also in another project) | the start grant | instruction | yes | no |
| A task, to the session that started it | none | request | yes | no |
| One session of the project, to one other | none | instruction | yes | yes |
| One session, to all others of the project | none | request | yes | yes, per receiver |
| A session, to one of another project it did not start | the message grant | request | no | yes |
| The first answer to a message, to its sender | none | information | yes | no |
| Any other session, to a running task | as above for one session | request | as above | yes |

`sendToAll` leaves tasks out: a task works in a worktree of its own and answers to its starter.

- Worktrees belong to their project (`settingsOwnerPath`).
- **The message grant** is a third kind beside `read` and `start` in the target's `mcpAccess`, checked by `src/app/project-access.js` on
  every call. Its question has four buttons: Allow once (P14), Allow for this session, Allow always, Deny. Listing the live sessions of
  the other project asks for the same grant.
- `listProjects` also shows projects with only the message grant.
- The question and the settings text say that an answer can carry content of the target project to the asking session and its vendor (E14).
- The kind is a sentence in the frame. The receiving model is asked to respect it; the app cannot enforce it. What the app enforces is the
  grant, the hold, `wake`, the limits and the receiver's own approval questions, which run as always.

## The three classes

A descriptor hook `autonomyOf({ options, reported })` answers `asks`, `partly`, `free` or `null`. **`reported` decides**, because the mode can be
switched during a session and because the launch option "Default" of Claude only means that no flag was sent. The launch options count
alone in one case: when they already say `free`.

| Session | Where `reported` comes from | Known from |
|---|---|---|
| Claude, Codex (GUI) | the pipe | the first turn |
| Claude (terminal) | the hook that is about to hand the message over (M7), else the last `permissionMode` in the transcript | the first prompt |
| Codex (terminal) | the last `turn_context` in the rollout | the first turn |
| Pi | the launch: a terminal has no approval step, a GUI session has the gate or not | the launch |
| agy | nothing | never, except `free` by the launch |

| Class | Claude, as reported | Codex, as reported | Pi | agy |
|---|---|---|---|---|
| asks | the mode `default`, `plan`, `dontAsk` | `untrusted`; or the sandbox `read-only` | GUI with the approval gate | |
| partly | `acceptEdits`, `auto` | `workspace-write` with `on-request` or `never` | | |
| free | `bypassPermissions`, Dangerous Skip | `danger-full-access` with `on-request` or `never` | terminal; GUI without the gate | permission prompts skipped |
| not known | no mode reported yet | the same | | everything else |

With the reviewer `auto_review`, Codex' `asks` becomes `partly`: no person answers. The class is looked at when the message is sent and again
right before it is handed over; a receiver that became freer meanwhile makes it held.

What this means in daily use: two Claude sessions in `auto` write to each other without a question, once each has had its first prompt.
Any message to a terminal Pi is held unless the sender is `free` too. A message to agy is always held, unless both are `free`.

Known limit: a broad list of allowed commands makes a session freer than its class (Claude's allow rules, `bash(*)` in Pi's gate). The
class does not see that.

## The ways in

| Receiver | Working | Idle, no `wake` | Idle, `wake: true` |
|---|---|---|---|
| Claude, Codex, Pi (GUI) | `steer` | `steer` right after the user's next prompt has started its turn | the app's message queue (`queueAppTurn`, #941) |
| Claude (terminal) | `PostToolUse` hook | `UserPromptSubmit` hook | `Stop` hook with `asyncRewake` |
| Codex (terminal) | fetched only; with `wake: true` a notice by `codex queue`, taken as a turn after the running one | fetched only | notice by `codex queue`, then `readMessages` |
| Pi (terminal) | the binding extension, `deliverAs: "steer"`, once measured; else fetched | `deliverAs: "nextTurn"` | `triggerTurn: true` |
| agy | fetched only | fetched only | not possible; the sender is told |
| Hermes | not part | not part | not part |

- **Fetched only** gets help: the answer of any Switchboard tool that session calls ends with one line saying how many messages wait, held
  ones not counted. A session that calls none of the tools does not notice a message, also not with its next prompt.
- **Nothing goes in while the session waits for its user** (an open approval or question), or while the user's own queued prompts wait. The
  user comes first, also for a `wake`, which stands behind a draft as every message of the app does.
- **A steer goes in only while a turn of the session's own work runs.** Idle maintenance, a restore and a reload count as idle, because a
  line written into them turns them into a real turn. Codex refuses a steer that comes too late, and the message goes back to `waiting`.
  Claude (GUI) does not say so, and a written line cannot be taken back (M4). Until that is measured, it gets one only while a tool call is
  open.
- **Claude's hooks** are in the per-spawn settings file, only with the toggle on, because `PostToolUse` costs one loopback request per tool
  call. The payload of a subagent's tool call is answered empty, so a subagent does not swallow the main session's message. Several
  parallel tool calls ask at the same moment; a message is taken out of the mailbox once.
- **Claude's wake** also fires `UserPromptSubmit`. The app must not count that as a prompt of the user. The waiting command gets its
  address from a file and not as an argument, with a secret of its own per terminal, or whoever reads the process list could fetch
  messages. A new `Stop` ends the command of the one before.
- **Read back**, a message's line in a GUI session is known by a record of the kind `session-message` in `maintenance_turn`, as the app's other
  lines are. The table takes a new kind without a migration, but `stampWithRecords` has to learn it: a kind it does not know is folded
  like idle maintenance. An older version of the app on the same database would do that.

## Limits

| What | Limit | Why |
|---|---|---|
| Length of a text | 8,000 characters | More belongs in a file; the message names it. |
| Waiting per receiver | 20, of which 5 held | The next one is refused with the reason. A sender whose messages are all held cannot fill the mailbox. |
| Sent per session without a prompt of its user in between | 20, a message to all counts once | Two agents must not keep each other busy. |
| Turns started by `wake` in one session without a prompt of its user in between | 5 | Each one costs a turn. As in spec 56. |

Where the app cannot tell the user's prompt from another one (all terminals except Claude), the limits count per hour. A task has no user;
its limit is for its whole life. The app never answers on its own.

## The parts

| Module | What it does |
|---|---|
| `session-messages.js` (new, in `src/app/`) | The mailbox, who may write to whom, the hold, the states, the limits. One object per registration, released with it. Electron-free, db-free, names no backend. |
| `message-tools.js` (new, in `src/servers/`) | The tool group: schemas, argument checks, a pure `run`. |
| `src/app/project-access.js` | The kind `message`, "Allow once", the settings door. |
| `src/app/agent-rpc.js` | A steer of the app's own that is marked with its sender and recorded, the new kind in `stampWithRecords`, and a word from `queueAppTurn` when a message was taken or dropped (today it only answers that it was queued). |
| `src/app/terminal/spawn.js` | The group and its object per registration, and the small form for a task: a started session gets no group at all today. |
| `src/app/child-runner.js` | A task's message ends its starter's waiting call. |
| `src/app/hooks.js`, `src/backends/claude/live-binding.js` | The hook route that hands a message to a terminal Claude, and the waiting call for the wake. |
| Descriptors | `messageTools`, `autonomyOf`, what a session can take (`messageReach`), the launch text of F1. |
| Session sidebar | The group Messages with Deliver and Reject. |

## To be measured in the build

| ID | Question | If the answer is no |
|---|---|---|
| M1 | What runs the waiting command of Claude's `Stop` hook without a `node` on `PATH`, on Windows, macOS and Linux? How long may it wait? | A terminal Claude is not woken; the sender is told. |
| M2 | Can a resumed Claude be woken before its first `Stop` (by a `SessionStart` command hook)? | It can be woken from its first turn on. |
| M3 | Terminal Pi: do the three ways of its documentation work, against a stand-in model? | Pi is fetched only. |
| M4 | GUI sessions: does each runtime take a steer in a turn without a tool call, and what does one do that comes too late? | A steer only while a tool call is open. |
| M5 | Does the explanation of F1 also hold for a request that changes a file, and for a larger model? One run on a larger model is needed, because the question is about the model. | The text is improved, or the limit is written down. |
| M7 | Does the payload of Claude's `PostToolUse` and `UserPromptSubmit` hooks carry the permission mode of that moment? | The transcript's last mode counts, which misses a switch made since the last prompt. |
| M6 | Do Codex and Pi follow a framed message without an explanation of their own? | They get one through the channel they have. |

## Not part of this

- Hermes (F2), and a hook for terminal Codex (P11).
- Continuing a session that has ended (#806) and attention for a started session (#807).
- Messages the user writes to several sessions.
- Keeping messages over a restart of the app.

## Decided by the owner

These points change what the user sees. The owner took the recommendation in all six on 2026-12-28.

| ID | Question | Decision | Other ways |
|---|---|---|---|
| O1 | Where is a held message answered? | In the session sidebar, with attention on the row (P9). It works for terminals and has no deadline. A user who keeps the sidebar closed only sees the mark on the row. | A box over the window: cannot be missed, but it interrupts and closes after 45 seconds. Both: the box first, then the sidebar. |
| O2 | Is the setting `sessionMessages` on by default? | On, because nothing happens without the launch toggle (P12). | Off: two switches before the first message, safer against a toggle set for all projects. |
| O3 | Terminal Codex by a hook? | Not in the first version (P11). A message then arrives after the turn. | As an option of its own: during the turn, for one trust question by Codex and an entry in the user's Codex configuration. |
| O4 | Does a task get the small form of the tools by itself? | Yes, when its starter takes part (P7). | Only with a toggle of its own: one more switch, and "the started session can ask back" fails without it. |
| O5 | Can a session that was not started with the option be reached at all? | No (P1). In the first weeks many running sessions will not take part; `listLiveSessions` and `sendToAll` name them. | GUI sessions could be written to without the option. More are reached, but a session is then changed whose user never asked for it. |
| O6 | Do reviews take part? | No, in neither direction (P7). The issue says "a started session can write to the session that started it", which then holds for tasks only. | The small form for reviews too: a reviewer could ask back, but its turn gets longer and it reads text from a session it should judge. |
