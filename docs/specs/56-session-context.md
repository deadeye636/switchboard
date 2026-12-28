# 56 — A session reads its own context and can ask for a compaction

Issue #963. Status: **built**. Clicked on the demo with Claude (GUI) and Claude in a terminal, both on Haiku. Codex (GUI) and Pi (GUI)
were tested against the stand-ins only.

An agent does not know how full its context is, so it cannot tell whether a large step still fits. Two tools of the app's own MCP
server answer that: `contextStatus` gives the figures the session sidebar shows, and `requestCompaction` has the session compacted after
the running turn, with a prompt the agent leaves for itself.

## Decisions

F1 to F3 are the owner's (2026-12-28), the others were made during the build.

| ID | Decision | Why |
|---|---|---|
| F1 | A request needs at least half of the point where the CLI compacts by itself, or half of the window where that point is not known. An unknown fill is refused. | Below that a compaction costs a turn and frees little. |
| F2 | The figure has to be newer than the last compaction, and there are at most 5 compactions without a prompt from the user in between. | A fixed base (system prompt, tools) can keep a small session above the minimum: in the click test a session held 48 676 tokens before and 49 912 after the second one. |
| F3 | "Ask" without an answer is refused after 45 seconds. | The app's other questions do the same (`consent.js`), because a tool call may end at 60 seconds. |
| B1 | A separate tool group, `context`, behind the launch option `contextTools`, off by default. agy does not declare it. | Each offered tool costs context on every turn. agy's fill is never known. |
| B2 | The age of a stored figure comes from the usage record itself (`session_cache.lastInputAt`). | The session's last entry is often much younger, for example after a long tool run. |
| B3 | A session on a pipe answers its live fill, any other one the stored figures, as in the sidebar (`sidebarContextFigures`). Where the stored figure is the newer reading, it counts. | Pi (GUI) reports its fill only between turns. In a long turn the live figure would be the one from before it, and the agent would be told to go on working. |
| B4 | The compaction waits until nothing of the user's is queued. | Input from the user comes first. |
| B5 | A Stop, a new conversation (`/clear`) or the setting switched off drops a scheduled compaction. A Stop also drops a follow-up prompt that is still waiting; it does not only hold it, as it does the app's own messages (#941). | Nothing starts by itself after a Stop (#702), and this prompt tells the agent to go on with what the user has just stopped. Until the user writes again a new request is refused, because a turn can start by itself after a Stop. |
| B6 | The follow-up prompt says in its own text that the agent wrote it. | The model reads it in the user's role. Without the note an agent could give itself the user's consent. |
| B7 | `agentCompaction` is `off`, `ask` or `auto`, global and per project. The setting and the figures are read again right before the compaction. | A prompt of the user's may have run since the request, and the CLI may have compacted in it. A change to `ask` counts for a request nobody was asked about. |
| B8 | A session that a review or a task started gets no tools of the app's server. | Depth 1, spec 39. |

Since #970 (2026-12-28) a global switch per tool group (Settings → Switchboard tools, off by default) lies under the backend's own value; `contextTools` (B1) follows that order.

## The parts

| Module | What it does |
|---|---|
| `src/servers/context-tools.js` | The `context` tool group: schemas, argument checks, the wording of "unknown". |
| `src/app/session-context.js` | One object per registration: the figures, the refusals, the question. Beside it the scheduled compaction per session, on the edges `agent-rpc.js` reports. |
| `src/index/projects-view.js` | `contextFiguresOf(row)`: the sidebar's calculation for one row, each value `null` where it is not known. |
| `src/app/agent-rpc.js` | `liveContextOf`, the quiet compaction (`maintain({ action: 'compact', by: 'agent' })`) and the agent's follow-up prompt in the app's message queue. |

## What `contextStatus` answers

`usedTokens`, `windowTokens`, `percent`, `compactsAtTokens`, `measuredAt`, `ageSeconds`, `compactedSinceMeasured`,
`canRequestCompaction` and `compactionNote`. A value that is not known is the word `unknown`, never 0. A session with a fill and no
known window keeps its tokens and answers `unknown` for the rest.

After a compaction Claude (GUI) and Codex (GUI) report a new figure themselves. Until a session has one, `compactedSinceMeasured`
is true and a warning says that the context is smaller now.

## How a request goes

1. The tool checks the kind of session, the setting, the count, the figure and the minimum. A refusal says why, and for a session that
   cannot be compacted it suggests a handoff.
2. With `ask`, the user sees the question with the session's name, the fill and the follow-up prompt.
3. The answer to the agent is "scheduled, not done". The conversation gets a notice.
4. When the turn ends, prompts the user queued run first. Then the compaction goes out through the gate of idle maintenance (spec 45).
   A draft in the input does not hold it back. If the session is not free, it tries again every 3 seconds and gives up after 10 minutes.
5. Only a confirmed compaction counts: the runtime's `compacted` for Claude and Codex, the answer to the request for Pi.
6. The follow-up prompt then waits in the app's message queue, behind the user's prompts and a draft. It is sent once.
7. If the compaction fails, is refused or cannot be confirmed (a message steered into it takes the turn over), the prompt is dropped and
   a warning in the conversation says why.

The compaction itself raises no attention, the same as one of idle maintenance. The end of the follow-up turn does.

## What the conversation shows

The compaction's line reads "Compaction requested by the agent" and the prompt "Follow-up prompt written by the agent, sent after its
compaction", both folded. They are recognised again after a restart by records in `maintenance_turn`, kinds `agent-compact` and
`agent-prompt`. A record claims no line that is older than itself, so a `/compact` the user typed before stays the user's. The timeline
has an entry for the request, the user's answer and the result.

## Known limits

- The CLI's own approval comes first. In a mode that asks, `requestCompaction` waits for that card before Switchboard's question,
  so a run without the user needs the tool allowed there and the setting on `auto`.
- Codex and Pi write no line for a compaction, so after a restart only the tool call and the timeline show who asked for it.
- The figures of a terminal session, and those of Pi (GUI) during a turn, are as new as the last index pass.
- In a long turn on Pi (GUI) the tool can therefore be ahead of the session line, which moves only when the turn ends.
- A subagent that calls the tools gets the main conversation's figures.
- Idle maintenance does not know about a compaction the agent asked for and can compact again after its own idle time.
