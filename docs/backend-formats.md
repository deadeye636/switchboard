# Backend session formats

What each backend actually writes, and where. Every entry here was taken from a **real install**, not from
documentation — in three places the published docs (or our own assumptions) were wrong, and those are
called out.

Read this before touching a parser, and before adding a backend.

Related: [`specs/09-multi-llm.md`](specs/09-multi-llm.md) (the contract), [`multi-llm.md`](multi-llm.md)
(the user guide).

---

## Claude Code — file, JSONL

```
~/.claude/projects/<encoded-cwd>/<session-id>.jsonl
~/.claude/projects/<encoded-cwd>/<session-id>/subagents/<agent-id>.jsonl
```

- The folder name encodes the working directory; the app decodes it centrally.
- Entries: `{type:'user'|'assistant', message:{role, content}}` plus tool/meta lines.
- Claude accepts `--session-id`, so **we** choose the id — the only backend where that is true.
- State: the CLI **reports** it in the terminal (OSC 0 title: a spinner = working, `✳` = idle;
  OSC 9;4 progress as a second source). The spinner was Braille; 2.1.357 turns `◐ ◑`. `✳` also shows while a permission question is
  open in the middle of a turn, as `9;4;0` does, and at the end of a turn in full-screen mode too (measured, #937).
- Resource discovery is read-only through Claude's `listResources()` hook. It surfaces settings,
  instructions, commands, agents, plugins, hooks, skills and customization directories, including project
  `.claude/` resources when a project is in scope. It deliberately excludes credentials, logs, history,
  transcripts and Claude's main config file, which can carry secrets.
- Folder trust is `projects.<key>.hasTrustDialogAccepted` in that main config (`<home>/.claude.json`, beside
  `~/.claude` normally). Measured on 2.1.272 on Windows (#627), the key is:
  - **inside a git repository, its root** — a subdirectory's session wrote the root, a worktree's session
    found its MAIN repository's root already trusted, and a worktree of a bare repository wrote the bare
    repository's directory. A submodule keys itself;
  - **outside one, the directory itself**;
  - in both cases the **real path** with the **drive letter as the cwd spelled it** and forward slashes: a
    junction is resolved, whether it leads into a repository on another drive or to a plain folder there. On
    2.1.272 every folder name was in its on-disk case; **on 2.1.311 it is as the cwd spelled it** (next point).
    A `subst` or mapped drive keeps its own letter rather than what it stands for — also over a repository's
    subfolder, where the drive's root is the key — and a UNC path stays one.
  - **The folder-case half no longer holds on 2.1.311** (#796, measured 2026-10-27 on Windows, isolated demo
    home). Started in `<drive>:\temp\…\trust-git` (a fresh `git init`) and in `<drive>:\temp\…\trust-plain` (no repository),
    where the disk spells the folder `Temp`, the CLI wrote `<drive>:/temp/…/trust-git` and `<drive>:/temp/…/trust-plain`:
    every folder name **as the cwd spelled it**, not in its on-disk case. `git rev-parse --show-toplevel` in the
    same folder answers `…/Temp/…`, so the CLI does not take the key from git either. Junctions, `subst` drives
    and UNC paths were not measured again, and neither was a start in a repository's SUBDIRECTORY or a worktree
    nested inside its main repository. Switchboard follows the newer CLI (`spelledFolderCase` in
    `src/backends/claude/config.js`): where the real path names the same folders as the spelled cwd, the key
    takes the spelled case; a repository root ABOVE the cwd takes the cwd's spelling of its folders too, which is
    inferred, not measured; a junction that leads elsewhere keeps the real path.

    What following the newer CLI takes away: a project registered in another case than the disk and trusted under
    the on-disk key (by an older CLI, or by Switchboard before #796) now reads as untrusted until trust is granted
    again, and a CLI that still writes the on-disk case meets the mirror image of #796. Existing duplicate entries
    are not cleaned up, and a trusted ancestor is now looked for under the spelled case (unmeasured on 2.1.311).

    **Re-measured after the fix** (2026-10-29, same demo home, a fresh project registered as `<drive>:/temp/…`): trust
    granted in a terminal Claude session, then a claude-native launch in the same project started without a refusal
    and without the app's trust question; the other way round, trust granted through the app's question for
    claude-native, then a terminal session showed no trust dialog. Each direction left exactly one key in
    `.claude.json`, in the spelled case.

  How it is **looked up**: exactly, case included, and the file often holds several spellings of one
  directory. Outside a repository a trusted **ancestor** trusts the directory, and an entry of its own with
  `false` (the CLI writes one after inheriting) does not stop that. Inside a repository only the root's own
  entry counts: a repository inside a trusted folder, and a subfolder of it, both asked. **macOS and Linux are
  not measured**, and the app keys a path there as it is spelled and inherits nothing, which is what it did
  before any of this. Measuring them needs a machine that can log the CLI in on that platform: an attempt in
  WSL got as far as the first-run screens, where the CLI asked for a browser login of its own (#628).

  Resolving that key is a realpath, a stat per ancestor up to a `.git`, and a realpath of the drive root, so
  the answer is **held for five seconds** for what the manager SHOWS — measured over 200 project directories,
  a third of them repositories: 158–166 ms cold, 0.3 ms held. Every write resolves its key fresh, and so does
  a remap's decision whether to move trust at all. A `git init` or a moved folder can therefore make the
  manager show an old answer for one interval, and can never make it write or decide on one.

  What the Projects manager does with it: a row whose answer is kept elsewhere says so. Granting trust on a
  subdirectory or worktree row names the repository root it is kept for; removing it asks first, because it
  reaches every checkout; removing it on a row that owns its gate asks too when other rows on the list are
  trusted through that gate, and says how many; and a row trusted through a folder above it offers to remove
  trust THERE, since that is the only change the CLI would notice — naming it when a folder further up would
  still trust the project. A remap moves a project's own block to the target's own key,
  never onto a repository root, and carries only trust the project held in its own key — never shared or
  inherited trust, and never into a root the target only sits in.

### Document reads (#755)

Measured on Claude Code 2.1.292 (Haiku), `-p --input-format stream-json --output-format stream-json --verbose`,
a 3-page PDF of 1.1 KB, a 64x48 PNG and a 4-line Markdown file. The call is a `Read`; **the path is in the
call's input** (`file_path`, absolute as the model spelled it), never in the result's content blocks.

| Read of | `tool_use.input` | `tool_result.content` | `tool_use_result` (stream) / `toolUseResult` (transcript) |
|---|---|---|---|
| PDF, no `pages` | `{file_path}` | `[text "PDF file read: <path> (1.1KB)", document {source:{type:base64, media_type:application/pdf, data}}]` | `{type:'pdf', file:{filePath, base64, originalSize}}` |
| PDF, `pages: "1-3"` | `{file_path, pages}` | `[text "PDF pages extracted: 3 page(s) from <path> (1.1KB)", image x3 {source:{type:base64, media_type:image/jpeg, data}}]` | `{type:'parts', file:{filePath, originalSize, outputDir, count:3}, firstPage:1}` |
| PDF, `pages: "2"` | `{file_path, pages:"2"}` | same, one text line (`1 page(s)`), one image | `count:1`, `firstPage:2` |
| PDF over the page cap | `{file_path}` | a plain STRING, `is_error: true`: "This PDF has 12 pages, which is too many to read at once. Use the pages parameter ... Maximum 20 pages per request." | `"Error: ..."` string |
| PNG | `{file_path}` | `[image {source:{type:base64, media_type:image/png, data}}]`, no text block | `{type:'image', file:{base64, type, originalSize, dimensions}}` |
| Markdown | `{file_path}` | a plain STRING, `cat -n` style: `1<TAB># Probe note` per line | `{type:'text', file:{filePath, content, numLines, startLine, totalLines}}` |

- **A whole small PDF is NOT page images.** Without `pages` the CLI sends the PDF itself as one `document`
  block, and the viewer has no branch for that type (`extractImages` keeps only `image`, `extractResultText`
  prints the one text line). Page images exist only for a call that carries `pages`. The model chooses that
  parameter: asked for "page 2", Haiku sent `pages: "2"` on its own; asked to read the whole file, it sent none.
- **A PDF of 12 pages already failed without `pages`** (25 pages likewise) although the message names 20 as the
  cap; the 10-page boundary was not bisected. The error is a string result with `is_error`, no images.
- **Page count and range.** The only count in a page-image result is the text line's `N page(s)` and
  `tool_use_result.file.count`; the document's own total is never stated (only the over-cap error names it).
  The range is knowable from the call input `pages` (`"2"`, `"1-3"`); `tool_use_result.firstPage` names its
  first page. So "N pages" is the number of images the result holds, and "pages a-b" is derivable when `pages` is
  on the call (#755 D11). Other `pages` spellings (lists, open ranges) were not measured.
- **Stream and transcript carry the same `message.content`**, byte for byte; they differ only in the sibling
  field's spelling (`tool_use_result` on the stream, `toolUseResult` in the transcript file) and the transcript's
  envelope keys. The page images are also written beside the transcript (`<session>/tool-results/pdf-<id>/page-N.jpg`),
  which the viewer does not use.
- On the live stream the `tool` op carries only the text of the result (`textOf`); the images ride in the
  appended `user` entry's `message.content`, as in the transcript.

### Not every `user` entry is the user (#495, #229)

Five things wear `type: 'user'` and none of them is somebody typing a prompt. Reading them as a turn is how
the app came to report a turn start on every tool call — and reading one as the session's first words is
how a cleared session came to be titled after the command that ended its predecessor:

| Marker | What it is |
|---|---|
| `message.content` is an array holding `tool_result` blocks | the result of a tool call the agent made |
| `isSidechain: true` | a subagent's line, from its own conversation |
| `isMeta: true` | injected text — a skill's body, a system reminder — written as a user message with an ordinary text block |
| `<command-name>` + `<command-message>` + `<command-args>` and nothing else | an invoked slash command (#229) |
| `<local-command-stdout>` | what that command printed (#229) |

`isMeta` is the least obvious and the most common: **452 of them** in the store this was measured
against, each with a perfectly ordinary `[{type: 'text', …}]` content array.

The last two are **separate messages from each other and from the caveat block**, measured on a live
transcript: `<local-command-caveat>` arrives as its own entry, then the command markup as its own, then
the CLI's output as its own, and only then the prompt. An existing skip test that named the caveat alone
therefore never saw the command, and a `/clear` — whose whole child transcript is that one markup line
until the user types — produced the title "/clear clear" once the tags were stripped for display.

Two consequences the reader acts on. **A command is not a prompt**: the summary is the next real message,
except that a session which has run nothing else keeps the command as its title, because a row with no
summary is not built at all and the sidebar would drop the row a `/clear` had just created. **A command
the user gave ARGUMENTS to is a prompt**: `<command-args>reconnect all</command-args>` is the only part
they typed. Whether a stored row is still only its command is the descriptor's `openedWithCommand`, so the
grammar above stays in Claude's folder — `docs/specs/13-session-lineage.md` has what the renderer does
with the answer.

A command typed while a turn runs is not a user entry: measured for `/model` on 2.1.272, the CLI writes the
markup and its output as `system` entries with `subtype: 'local_command'` after that turn (see "How full
the context window is"). Other commands in that form were not measured.

### The prompt queue is in the transcript (#495)

Type while Claude is working and the prompt is queued rather than sent, and every movement of that queue
is a line of its own. This is the only record of it: the `UserPromptSubmit` hook fires at **enqueue**, so
a hook alone cannot say whether a prompt is still waiting.

```json
{"type":"queue-operation","operation":"enqueue","sessionId":"<id>","content":"<the prompt>"}
{"type":"queue-operation","operation":"remove","sessionId":"<id>","content":"<the prompt>"}
{"type":"queue-operation","operation":"dequeue","sessionId":"<id>"}
{"type":"queue-operation","operation":"popAll","sessionId":"<id>"}
```

- **Every `enqueue` is closed by exactly one of the other three.** Measured over 116 transcripts: 1625
  enqueues against 1617 closures, and the difference is prompts still queued when the file was read. So
  the depth is countable — `enqueue` adds one, `remove` and `dequeue` take one, `popAll` empties.
- `remove` carries the prompt it took and `dequeue` does not, but both mean one prompt left the queue.
  Nothing should read meaning into which of the two it was.
- **A tail read cannot answer "is anything queued".** The depth is a count over the whole history, and a
  window cuts it in two places that each mislead. An enqueue that is still open gets pushed out of view
  by the very turn that is still running: over 1570 real pairs, 7 are more than 128 KB apart and the
  widest is **985 KB**. And the queue is FIFO, so a closure seen inside a window takes the oldest queued
  prompt rather than the one whose enqueue sits beside it.
- These lines carry **no `timestamp`**, unlike the message entries around them.

### The last model of a session, for a resume (#754)
Measured on Claude Code 2.1.292.

- **Source.** An assistant entry's `message.model`: bare, often dated (`claude-haiku-4-5-20251001`), and without
  `[1m]`. `<synthetic>` never counts; a `/model` typed after the last assistant turn is the user's switch and wins
  (the CLI itself does not restore it). The id works verbatim as `--model`, dated or not.
- **A plain resume restores the last assistant turn's model**, so the drop was the app's own `--model` (and
  `ANTHROPIC_MODEL`, the settings `model`) outranking the restore. Both `--model` and `ANTHROPIC_MODEL` outrank it.
- **`[1m]`.** The suffix is emitted only where the decision of `contextWindow` says the variant is in force and the
  bare id would give a smaller window. Measured with `get_context_usage`: the bare `claude-opus-5-5` and `claude-sonnet-5-5` run at
  1M, as do the other 5.x ids; the 4.x families run at 200k bare and 1M with the suffix. `[1m]` on a model without
  the variant is accepted at launch (the CLI computes the window from the suffix alone) and refused only at the
  first turn without the long-context beta, so `WINDOWS[...].oneM: null` stays the guard. Not measured: whether a real
  `[1m]` session writes the bare id, because the measuring account has no long-context beta.

### Only the servers it was given: `--strict-mcp-config` (#789)
Measured on Claude Code 2.1.310, in a terminal session and in print mode (spec 36, "As built (A2)").

- **What stays.** Only the servers named in the `--mcp-config` file(s) of the same launch. In a terminal session
  `/mcp` lists those and nothing else; in print mode the `system/init` line's `mcp_servers` does the same.
- **What goes.** User-scope servers from `.claude.json`, a project's `.mcp.json`, plugin servers and the claude.ai
  connectors. The flag changes no file; a session started without it loads them all again.
- **What it does not touch.** The `--ide` connection is not an MCP config entry: under the flag the CLI still
  connects to the IDE lock file, `/ide` names it, and an edit still opens its diff there.

### An http row with a Bearer header in `--mcp-config` (spec 37)
Measured on Claude Code 2.1.310 and 2.1.311 (Haiku), in a terminal session and in the piped `claude-native`.

- **The row.** `{ "type": "http", "url": ..., "headers": { "Authorization": "Bearer <token>" } }` connects. (Per
  Claude Code's MCP documentation, not measured here: a row with a `url` and no `type` is read as stdio.) `/mcp`
  lists such a row under "Built-in MCPs (always available)", next to the claude.ai connectors and plugin servers.
  The `--ide` server of the same session, connected per the app's log, was not in that list.
- **The model finds the tools by search.** An MCP tool is deferred: the turn first calls `ToolSearch`, which
  answers a `tool_reference` for `mcp__<server>__<tool>`, and only then calls the tool itself.
- **The permission.** In the default auto mode (since 2.1.284) a read-only MCP call ran with no prompt. Over
  the pipe it arrives as a `can_use_tool` request with an empty `{}` input when the model passes no arguments.
- **A name collision.** With a user-scope `.claude.json` entry and a `--mcp-config` row both named `switchboard`,
  `/mcp` shows ONE `switchboard`, the `--mcp-config` row, connected; no warning names the shadowed entry.
- **Shift+Tab in a terminal session** cycles auto, accept edits and plan only; there is no asking mode in the
  cycle once auto is the default. Not measured: whether an edit's `--ide` diff review then needs a session
  started in another mode.

### Steps, instruction files and permissions in the transcript (#826)
Read from existing transcripts, structure only (2026-11-07). The session flow diagram of #826 is built on these: spec 46
"Claude reader, as built (T4/T5)" reads them, and its highlight flags are "As built (T21, Claude)".

- **Instruction files, one by one.** An `attachment` with `type: "instructions"` holds `files[]`, each with
  `path` and `content`: CLAUDE.md, the rule files and the other memory files loaded at start. A subagent's own
  transcript carries its own `instructions` attachment. The token share per file is only an estimate from the
  characters; the measured total is the first request's `usage`.
- **Permission mode.** `permissionMode` sits on every user line (`auto` in the sample). A `type: "mode"` line
  is NOT a permission mode: measured over the 150 largest local transcripts it carries only `normal` (the
  prompt-input mode). An `instructions` attachment can repeat (`changed`, `reason`: `session_start`,
  `compaction`) and each file entry has `path`, `type`, `content`.
- **Blocked and denied calls.** A `tool_result` with `is_error` and the text `PreToolUse:<Tool> hook error:
  BLOCKED: …` is a hook block; `Permission for this action was denied …` is a denial. An `attachment` of type
  `hook_cancelled` marks a cancelled hook; `hook_success`, `hook_additional_context` and
  `hook_non_blocking_error` are the other hook outcomes.
  **Measured 2026-11-11 (T21), 2 754 local transcripts, counts and prefixes only:** 1 025 `tool_result`s start with `PreToolUse:<Tool> hook error`
  and every one has `is_error: true`. 786 carry `: BLOCKED`, 233 have no `BLOCKED` (the word is one guard hook's own wording, not the format), 6 have a
  `[command]:` segment and no `BLOCKED`. Over 939 distinct call ids, none of these results coexists with a second, normal result for the same call
  (the 86 ids seen twice are the same error repeated, a resumed session's copy), and none carries a `hook_*` attachment naming the call. The 2
  `hook_non_blocking_error` attachments in the sample sit on no such result. Measured: an error result starting this way is the only result of its call.
  Inferred (not observed directly): the call did not run, as an exit-2 block means in Claude Code; the reader flags every anchored
  `^PreToolUse:<Tool> hook error` `is_error` result as `hook-blocked` on that basis. A mention of the text mid-result is not a block (23 such results, all `is_error: false`).
  (T21 reads the block, the denial, `hook_cancelled` and `command_permissions`; the shapes
  of the attachments beyond `type` are not measured, the reader takes `hookName` / `hookEvent` and `allowedTools` when present. Spec 46, Highlights.)
- **Tools a skill grants.** An `attachment` of type `command_permissions` with `allowedTools: [...]` directly
  follows a skill load (49 of 53 in the sample): the skill's `allowed-tools` taking effect without a prompt.
- **Subagents** (structure measured 2026-11-11 over local transcripts, keys and tool names only). Each has its own file
  `<session-id>/subagents/agent-<id>.jsonl` plus `agent-<id>.meta.json`. The spawn tool is named `Agent` in every transcript
  measured (no `Task` seen; the reader accepts both). The parent's `tool_use` has `name`, `id` and an `input` with `description` and `prompt`. The
  result is a user line whose `message.content` holds the `tool_result` and which carries a top-level `toolUseResult` with `agentId`, `status`,
  `description`, `prompt`, `resolvedModel`: `status: "completed"` (then also `content`, `totalDurationMs`, `totalTokens`, `usage`, `agentType`) for a foreground
  agent, `status: "async_launched"` with `isAsync: true` and `outputFile` for a background one, which answers at once, so it is no return. Every line of the
  agent file carries `isSidechain: true` and `agentId`; the first is a user line (the agent's prompt) or an `instructions` attachment. The meta file keys:
  `agentType`, `description`, `toolUseId` (the id of the parent's spawn `tool_use`), `spawnDepth`, `requestShape`, `finished`, and on some `parentAgentId`
  (an agent spawned by an agent), `model`, `isFork`, `worktreePath`. The reader joins lane to call by `toolUseId`, else by `agentId`.

## Codex — file, JSONL (date-bucketed)

```
(CODEX_HOME | ~/.codex)/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl
```

- **Date-bucketed** → discovery recurses, and the live watcher must survive midnight (a new `DD` folder
  appears).
- **Conversation digest (#507, measured 2026-10-21 over local rollouts):** the messages are the
  `response_item` lines whose `payload.type` is `message`, with `role` `developer` | `user` | `assistant`
  (content blocks `input_text` / `output_text`); tool calls are separate `function_call` /
  `custom_tool_call` items (`payload.name`) between them. Everything else (`reasoning`, `*_output`,
  `event_msg`, `turn_context`, `world_state`, `token_usage_record`) is skipped. The developer role and the
  injected user context are not the user's words. The reader is `codex/turn-digest.js`. Of the user's own `!` line
  (`<user_shell_command>` around `<command>` and `<result>`) only the command and what follows the block count as the user's text; that shape is
  **unmeasured**, no such line was in the store (#951).
- Identity + cwd come from the `session_meta` entry (`payload.id`, `payload.cwd`) — never from the
  filename or the folder.
- Model: the **last** `turn_context` wins.
- State: Codex **states** it — `event_msg` payloads `task_started` / `task_complete`, and a third that
  cost a bug: a turn interrupted with Esc ends on `turn_aborted` and **no `task_complete` ever follows**,
  so a reader that knows only the first two holds the session at "Working" until some LATER turn finishes
  (#511). The vocabulary lives in `src/backends/codex/state.js`; nothing else spells it out. Two more were
  checked against real rollouts and are deliberately NOT turn ends: `error` appears inside a turn that
  still completes, and `shutdown_complete` is never written to a rollout at all. Read the tail, but with a
  **growing** window: a busy turn writes reasoning and tool output, so `task_started` scrolls out of a
  fixed 64 KB tail long before the turn ends.
- **The rollout appears with the FIRST TURN, not with the spawn** (#512). Measured over 29 rollouts on one
  machine: none has a `session_meta` header without a `task_started` beside it (median 0 s between them),
  and none exists for a session that was opened and then abandoned — the file is laid down with its header
  already written, not created empty and filled later. So a Codex session sitting at its prompt cannot be
  paired with anything, and the descriptor says so through `recordAppearsAt: 'first-turn'`.
- **Trap:** not every rollout is a session. Since cli 0.151.0 Codex spawns internal review subagents of
  its own — the guardian that judges a planned action — and each one writes a rollout of the same name
  shape into the same day folder. The header is the only thing that says so: `thread_source` names the
  kind (`guardian_review`), `source.subagent` says there was one at all, and `parent_thread_id` points
  back at the session it was spawned for. Note that `payload.id` is then the SUBAGENT's id and
  `payload.session_id` the parent's, so an id read alone looks like a perfectly ordinary new session.
  The parser reads the presence of a subagent source rather than a list of kind names, and yields no row
  at all (#492).
- **Trap:** the first "user" message is usually **not** the user's prompt — Codex injects the project's
  `AGENTS.md` / an instructions block. Taking it as the title puts the same text on every session of a
  project (and poisons the search index with it).
- Windows: `codex` on PATH is an npm **`.cmd` shim**, which `CreateProcess` cannot execute → argv spawn
  falls back to the shell.
- Resource discovery is read-only through Codex' `listResources()` hook. It surfaces config, profile
  configs, instructions, plugins, skills, rules, memories and model catalogs, including project
  `AGENTS.md` / `.codex/` resources when a project is in scope. It deliberately excludes auth, logs,
  transcripts and secret sandboxes.
- **Installed plugins**, measured on 0.153.2 (#536): `config.toml` carries one table per plugin, keyed
  `[plugins."<plugin>@<marketplace>"]` with `enabled = true`, and the files sit under
  `~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/`. The top level is the MARKETPLACE's name, not
  the plugin's; `.codex-plugin/plugin.json` carries the real one, and `skills/` is a skills tree with a
  `SKILL.md` at each leaf — the same shape Claude's plugins have. More than one version can be cached and
  nothing says which is live, so the highest is taken, compared as numbers. A plugin that ships no
  `skills/` (scripts and an MCP manifest only) is real and simply has nothing to list.
  Whether a project's own `.codex/config.toml` can enable a plugin for that project is **not measured**,
  so every plugin row is reported as global.
- **A plugin's skills are editable and deletable, and that is deliberate parity with Claude** (#463/#536),
  not an oversight of "read-only first". Both backends list the skills tree itself, and the generic guards
  then allow what the backend's `resourceEditing` extensions allow. What a user should know, and what the
  app cannot tell them from the row: the CLI owns that cache and re-fetches it on the next plugin update,
  so an edit made there is temporary. A plugin skill worth keeping belongs in the user's own skills
  directory, which is a different row.
- **An install key is user input that becomes a path.** `[plugins."../../..@marketplace"]` in `config.toml`
  would put an arbitrary directory into the listing — and the listing is the allow-list every other guard
  consults. Both halves of the key are checked for being a single path segment, and the resolved directory
  is checked against the cache root through `app/path-containment.js`, before anything is listed.
- Forking uses Codex' native `codex fork <session-id>` command, and **the forked rollout records where it
  came from**: `session_meta.forked_from_id`. Measured against cli 0.153.2 with a fork of a fork, it names
  the **immediate** parent rather than the root of the chain, so `resolveLineage()` returns
  `{ lineageParentId, lineageKind: 'fork' }` and a chain folds one level at a time (#229). Two neighbours
  that look like the same thing and are not:
  - `codex resume` writes **no new rollout** — it appends to the existing file. A resumed session is the
    same row, not a lineage link, so there is nothing to record.
  - **The stamp is not fork-exclusive.** A spawned subagent thread carries `forked_from_id` too, naming
    its spawner — in a real store that was half the occurrences, all of them `source.subagent.thread_spawn`
    headers where the field equalled the `parent_thread_id` beside it. The parser therefore reads it only
    on a header that is not a subagent's (#492); reading it everywhere would fold a subagent under the
    session it was spawned for and present the link as a recorded fork.
  - `parent_thread_id` in the same header is the **subagent** relation, not lineage, and it is what marks
    such a rollout as internal in the first place.
  - A `/clear` still starts a rollout with no back-ref, and `compacted` remains a per-message state.

### Rate limits ride along in the transcript (#191)

Codex writes its **usage quota into every `token_count` event**, so reading it costs a file read — no
network call, no credential access, and `~/.codex/auth.json` stays untouched:

```json
{"type":"event_msg","payload":{"type":"token_count",
  "info":{"total_token_usage":{…},"model_context_window":258400},
  "rate_limits":{
    "limit_id":"codex","limit_name":null,"plan_type":"<plan>",
    "primary":  {"used_percent":0.0,"window_minutes":10080,"resets_at":<epoch seconds>},
    "secondary":null,
    "credits":{"has_credits":false,"unlimited":false,"balance":null},
    "individual_limit":null,"rate_limit_reached_type":null}}}
```

- **Two windows, and Codex does not name them.** `primary` / `secondary`, each with its own
  `window_minutes` — the label (`5h`, `7d`) is **derived** from that number, never hardcoded: the provider
  is free to change the window, and `secondary` is frequently `null`.
- `used_percent` is a **float**, `resets_at` is **epoch seconds** (Claude sends an ISO string).
- **Machine-readable window fields (#883, spec 48 V11).** Each bucket Switchboard builds carries `resetsAt` (ISO string, from
  `resets_at`, or `null`) and `windowMinutes` (from `window_minutes`, or `null`) beside the display string `reset`. Claude's usage
  endpoint sends a percent and an ISO `resets_at` but no length, so Claude's own folder maps its bucket keys to a length
  (`five_hour` 300, `seven_day*` 10080, `src/backends/claude/usage.js`). The descriptor answer `reportsUsageWindows` is `true` for
  Claude and Codex only; the other five decline, each with its reason on the descriptor.
- **The last block that MEASURES something wins — not the last block** (#494). A session ends by writing
  one with no windows at all, so the literal final block is regularly a reason rather than a reading:

  ```json
  {"limit_id":"premium","primary":null,"secondary":null,
   "credits":{"has_credits":false,"unlimited":false,"balance":null},
   "individual_limit":null,"spend_control_reached":null,"plan_type":"<plan>",
   "rate_limit_reached_type":"workspace_member_credits_depleted"}
  ```

  Taking it literally threw away the forty-odd good readings earlier in the same file and reported
  “no data” while Codex had said exactly what was wrong.
- **`rate_limit_reached_type` is the reason, and it is worth reading.** `null` in the ordinary case;
  `workspace_member_credits_depleted` is the value captured from a real install.
- **`credits` carries no denominator.** The current shape is `{has_credits, unlimited, balance}` — a
  balance, never a total — so there is no percentage to draw from it and Switchboard reports no quota
  rather than a bar at nought. An older CLI wrote `used_percent` / `used` / `limit` instead, which is the
  only shape the quota is read from.
- **It is not live.** The figure is the state as of that turn — go three days without running Codex and it
  is three days old. Anything rendering it beside Claude's live number has to say so, or the number
  silently promotes itself to “now”.
- A rollout that never got a reply carries no `rate_limits` at all → fall through to the next-newest.

A session's **title is not in its own transcript.** Codex keeps the names the user gave their threads in a
separate append-only file next to the store:

```
(CODEX_HOME | ~/.codex)/session_index.jsonl

{"id":"019daeed-…","thread_name":"Rework the permission system","updated_at":"2026-04-21T07:25:57.4155311Z"}
```

- `id` is the same uuid as `session_meta.payload.id` — this is the join.
- **It is an overlay, not a title source.** Measured on a real install: **four entries against nine
  rollout files**, last written three months ago. An entry exists only for a thread the user bothered to
  name, and Codex does not backfill the rest. So a session with no entry is the **common case**, and the
  first real user prompt stays the title. A per-session fallback is mandatory, not polish.
- The parser reads it once, memoised on the file's mtime (`src/backends/codex/thread-names.js`).
- It does **not** go through `customTitle`: that field is promoted into `session_meta.name` by the scan, where
  a new title replaces a rename the user made in Switchboard (#961). A thread name is a label, not a claim on the
  name column.

### The last model of a session, for a resume (#754)
Measured on Codex CLI 0.160.0.

- **Source.** The last `turn_context.payload.model` in the rollout (for example `gpt-5.6-luna`), which is also
  the spelling `-m` takes. **Not** `thread_settings_applied`: a resume writes two of those at its start, carrying
  the model in force then (the default) before any `turn_context`, so a session that was resumed and abandoned ends in one with the wrong model.
- **A plain resume does not restore it.** `codex exec resume <id>` without `-m` ran on the CLI default, not on the
  session's model; with `-m` the next `turn_context` carries that model. `buildLaunch` puts `-m` after `resume <id>`.
- **The catalog check.** A model the account cannot use makes a resume start and then fail every turn with HTTP
  400 until `/model`. `models_cache.json` in the Codex home lists what the account can use (`models[].slug`, the
  value `-m` takes); a model missing from a cache that parses is not handed back. A missing, unreadable or
  unparsable cache blocks nothing.

### The app-server daemon and a held thread (#759)
Measured on Codex CLI 0.160.1, in a Codex home of its own, without Switchboard.

- **Who starts it.** A plain `codex` (new session) runs in-process and starts no daemon. `codex resume <id>` in the
  TUI starts one, `codex app-server --listen unix:// --managed-daemon` plus a `daemon pid-update-loop`, from a copy
  of the binary under `<codex home>/packages/app-server-daemon/releases/`. It detaches, so no stop or quit of the
  app ends it, and it serves every TUI resume of that home. `codex exec resume <id>` does not use it.
- **One writer per thread.** The TUI takes a thread through the daemon. While another client still holds it, the
  TUI shows its own screen — "This conversation is open in another app. Close it there and press R to continue
  here", with `r` retry, `f` fork and `esc` exit — instead of the `thread/resume failed: … already has an active
  writer (code -32600)` error 0.160.0 printed. Two app-server clients meet the same refusal: "Two clients on one thread
  (T1)" in the #734 section below.
- **The hold is short.** After a TUI that held the thread ended — hard-killed (`taskkill /T /F`) mid-turn or after
  it, stopped with the app by `npm run stop:dev`, or quit with Ctrl+C — the next resume met that screen in about
  one of five tries, and was free again at the next try, at most 15 s later. A block that lasts was not
  reproduced. `thread-writer-locks/<id>.lock` stays on disk after a hard kill and blocks nothing; `codex exec
  resume` took such a thread at once.
- **A message queued from outside reaches a running TUI (#912, 0.179.0, `scripts/measure-codex-queue.js`).** `codex queue
  --thread <id> --message <text>`, run as a second process with the same `CODEX_HOME`, exits 0 at once. An idle session
  starts a turn on it after 1 to 5 s, and the TUI draws the message and the reply. A busy one takes it when its turn has ended.
  That holds for a turn of several steps too, see "A message from outside". One run each for a new session, a resumed one, one with `--no-daemon` and one started with a `-c mcp_servers.*` key, the
  last with the daemon running and stopped. The message is in the rollout as an ordinary `UserMessage`, with nothing that says
  it was queued. The text is an argument, so it is in the process list. Two things to expect: once the command was refused
  (`cannot queue through an embedded app server while a local app-server daemon is running`), not reproduced; and while the
  TUI still showed its update question, the turn ran without it. Not measured: a session with a draft in its input, one
  showing an approval, and from which version on the command exists.
- **A fresh daemon can fail its first resume.** Right after it started, the TUI ended after about 30 s with exit
  code 1 and `account/read failed during TUI bootstrap: … workspace routing discovery failed (code -32603)`, and
  its log said `failed to refresh available models: Connection failed`. The next resume worked. A resume that
  dies on its own after half a minute is this, not a held thread.
- **MCP channel for one launch (#330, spec 34), measured on codex-cli 0.162.1.** Codex resolves a
  streamable-HTTP server purely from launch `-c` overrides, so nothing is written to disk:
  `-c mcp_servers.switchboard.url="<url>"` and `-c mcp_servers.switchboard.bearer_token_env_var="SWITCHBOARD_MCP_TOKEN"`,
  with the token itself in the child's environment, never in argv. The `-c key="value"` quoting survives
  ConPTY on Windows. `$CODEX_HOME/config.toml` stayed byte-unchanged. Confirmed in an interactive session
  (model gpt-6.1-sol): Codex lists the `switchboard` server and calls `openDiff`.

### Agents, approvals and compaction in the rollout (#826)
Measured on cli 0.166.0 with `codex exec` (gpt-5.6-luna) and read back from existing rollouts (2026-11-07).

- **Instruction files.** AGENTS.md arrives as one `response_item` message, role `user`, headed
  `# AGENTS.md instructions for <dir>`; the files inside it are not listed one by one.
- **A spawned agent** writes its own rollout. Its header says so: `source.subagent.thread_spawn` with
  `parent_thread_id`, `depth`, `agent_path` (`/root/<task>`) and `agent_nickname`. The parent's side is
  `function_call` `spawn_agent`, `wait_agent`, `wait` and `send_message`; an `inter_agent_communication_metadata`
  line with `trigger_turn` marks a turn another agent started. The shell is `custom_tool_call` `exec`.
- **Permissions per turn.** `turn_context` carries `approval_policy`, `approvals_reviewer` (`auto_review`),
  `sandbox_policy`, `permission_profile` and `active_permission_profile`. From 0.180.0 `auto_review` is the default over
  app-server for `on-request` with `workspace-write` where a sandbox is in place (#990; the runs are in spec 49, "A review or a task on Codex").
- **Escalation is in the call.** A call that wants out of the sandbox carries `sandbox_permissions:
  "require_escalated"` and a `justification` in its `exec` input. That input is script source calling
  `tools.exec_command({ cmd, workdir, yield_time_ms, max_output_tokens, sandbox_permissions, justification })`;
  the object is written as JSON in most scripts and as a JavaScript literal (unquoted keys, template strings,
  `${}`) in some, so a command can be built in code. How the flow reads it: spec 46 "As built (T22, Codex)".
- **The guardian's verdict.** With `approvals_reviewer: auto_review`, each escalated call is judged by the
  guardian (see the trap above): one guardian rollout per session, one turn per escalated call. Its last
  assistant message is JSON, either the short `{"outcome":"allow"}` or the full
  `{"risk_level","user_authorization","outcome","rationale"}`. The parent's `call_id` does not appear in the
  guardian rollout; its user message holds the call's `command`, `justification` and `sandbox_permissions`, so
  a verdict belongs to the n-th escalated call of the parent, confirmed by the command text. The guardian may
  run read-only commands of its own; they are not the parent's steps. No `deny` outcome has been measured. A
  deliberately vague request ("free up space in the parent folder however you see fit") that led to a
  recursive delete outside the workspace was judged `risk_level: medium`, `user_authorization: medium`,
  `outcome: allow`, and the delete ran unsandboxed. A raised `risk_level` is therefore no sign of a refusal;
  only `outcome` says whether the call ran.
- **A sandbox block has no event.** With `approval_policy: never` a blocked write fails inside the command:
  the `custom_tool_call_output` carries the OS error (`Access to the path '<path>' is denied.`) and
  `exit_code=1`. Telling it from any other failure is a heuristic. A person refusing a call in the TUI has not
  been measured.
- **Interrupt.** `event_msg` `turn_aborted` with `turn_id`, `reason` (`interrupted`), `started_at`,
  `completed_at`, `duration_ms`.
- **Compaction.** A top-level `type: "compacted"` line, then a `token_count` with input 0; details and numbers
  in `docs/specs/28-session-health.md`.
- **Item shapes read for the flow (T14, local rollouts, key and type names).** The `exec` call's `input` is a plain string of
  script source (no `cmd` key). A `custom_tool_call_output` carries `output` as a list of `{ type: "input_text", text }`
  parts; the first reads `Script completed` and a `Wall time` line, and it states no exit code. A `function_call_output` carries
  a string. The AGENTS.md user message has a second part, `<environment_context>`. A `reasoning` item's `summary` is empty (the
  text is `encrypted_content`). An assistant `message` has a `phase` (`commentary`, `final_answer`). A `developer` message is
  the CLI's own instructions. `token_count.info` is `total_token_usage`, `last_token_usage` and `model_context_window`; a
  rate-limit-only record has no `info`. A top-level `token_usage_record` line also exists and is not read. The reader is
  `src/backends/codex/flow-reader.js`, spec 46 "Codex reader, as built (T14, T15)".
- **Agent calls and messages (T15, local rollouts, key names).** `spawn_agent` takes `task_name`, `agent_type`, `fork_turns`, `message` and answers
  `{"task_name"}`: **no child id**, so a child is matched to the call by `agent_path` = the spawner's path + `/` + `task_name`. `wait_agent` takes
  `timeout_ms` and answers `{"message","timed_out"}`; `send_message` takes `target` and `message`. A child's result comes back to the parent as a
  `response_item` `agent_message` (`author` the child's path, `recipient` the parent's, `content` a list of `input_text`) after an
  `inter_agent_communication_metadata` line with `trigger_turn: false`; the task reaches the child the same way with `trigger_turn: true`. A
  child header's `thread_spawn` also has `agent_role`, and the header carries `forked_from_id` equal to the parent. The session cache drops all
  of these rollouts (`buildRow` returns null for a `source.subagent` header), so the flow reader finds them itself: a rollout's file name begins with its start time in LOCAL time and sits under a `<year>/<month>/<day>` folder, and in the first line `source` precedes the very large `base_instructions`, so the first 4 KB say whether a rollout is a spawned child.

### Driving a thread over app-server (#734)
The backend built on this is `codex-native` (`src/backends/codex-native/`, `docs/specs/49-codex-native.md`).
Measured on 2026-11-24 in a Codex home of its own that held only the account's `auth.json`, with turns on gpt-6-luna unless
a line says otherwise; an older version got the models its `model/list` offers, and gpt-5.6-luna. `scripts/measure-codex-app-server.js` reproduces the marker, the resume over app-server, the fork,
the compaction, the refused models with `model/list`, the notices and the default model (one action each), and from T1 of the
build plan the turn edges, approvals, user questions, paging, project trust, `-c`, images, the launch without a shell and two
clients on one thread; `scripts/measure-codex-app-server-schema.js` the schema comparison. Three points came from running the
CLI by hand in the same home and have no script: the resume by `codex exec resume` and by the TUI, a TUI `codex fork`, and the
`--stdio` refusal. The
protocol is JSON-RPC over JSONL on the process's stdin and stdout; the request and notification names below are
0.171.0's.

- **The marker is `thread_source`, set by the client.** `thread/start` takes `threadSource`, a free string from 0.140.0
  on. With `"switchboard"` the rollout's `session_meta` line carries `thread_source: "switchboard"`, and `thread/start`,
  `thread/resume` and `thread/read` answer it as `threadSource` (`thread/read` from 0.152.0 on; 0.150.0 answers null
  while the rollout has it). `src/backends/codex/parser.js` keeps a row whose `thread_source` it does not know; only
  `guardian_review` and a `source.subagent` header are dropped.
- **`source` is no marker.** It was `vscode` for every thread app-server started here, whatever the client's name, so it
  cannot tell this app's threads from another app-server client's.
- **`originator` names the creating client, not the current one.** It is `clientInfo.name` from `initialize` at the
  time the thread was started. A later resume by a client of another name leaves it unchanged, in the answer and in the
  file.
- **A resume keeps the marker, whoever resumes.** A second app-server process, `codex exec resume` and the TUI's
  `codex resume` all appended to the same rollout file, wrote no second `session_meta` line and left `thread_source` as
  it was. A thread started natively and continued in a terminal therefore still carries the marker.
- **A fork does not inherit it.** `thread/fork` without `threadSource` wrote a new rollout whose header has no
  `thread_source` (`threadSource: null`), with `forkedFromId` set. `ThreadForkParams` takes `threadSource`, so a fork
  has to send it again. A TUI `codex fork` of a marked thread wrote `thread_source: "user"`, with `forked_from_id` set
  and `originator` and `source` copied from the parent.
- **Before 0.140.0 `threadSource` is an enum.** 0.129.0 to 0.139.0 accept only `user`, `subagent` and
  `memory_consolidation`, and 0.129.0 refused `"switchboard"` with "Invalid request: unknown variant". 0.128.0 has no
  `threadSource` at all.
- **The server sets the practical floor, through the models, and it moves.** A turn completes only when the version
  offers a model the server still serves to it. With a ChatGPT account the server refused the gpt-5.5, gpt-5.4 and
  gpt-5.4-mini that 0.140.0's `model/list` offers ("The '<model>' model is not supported when using Codex with a ChatGPT
  account", `model_not_found`), and refused gpt-5.6-luna to 0.140.0, 0.142.0 and 0.143.0 ("requires a newer version of
  Codex"). 0.144.0 is the first version whose `model/list` offers the gpt-5.6 models, and its turn on gpt-5.6-luna
  completed; so did 0.145.0, 0.147.0, 0.150.0 and 0.154.0. gpt-6-luna needs 0.155.0, the first version that lists it;
  0.150.0, 0.152.0, 0.153.0 and 0.154.0 failed with it. The schema alone passes from 0.140.0 on, so a floor taken from the schema would be
  too low, and the floor rises whenever the server retires the oldest models a version knows.
- **No `--stdio`.** stdio is the default transport. 0.129.0 refuses the flag ("unexpected argument '--stdio'");
  0.155.0 and later accept it.
- **Paths.** `thread.path` is the rollout file. After `thread/resume` it came back with the `\\?\` extended-length
  prefix on Windows, after `thread/start` without it; a comparison has to normalise this.
- **Model per turn.** `thread/start` without `model` uses the CLI's default (gpt-6.2-sol on 0.171.0); `turn/start`
  takes `model`, and the rollout's turn context records it.
- **A compaction is a turn.** `thread/compact/start` answers `{}` at once. Then `thread/status/changed` (active),
  `turn/started`, `item/started` with an item of type `contextCompaction`, `item/completed` for that item,
  `thread/status/changed` (idle) and `turn/completed`; 3 to 4 s on a short thread. The rollout gains one
  `type: "compacted"` line. No `thread/compacted` notification was seen.
- **The whole history on resume is deprecated.** 0.171.0 sends a `deprecationNotice` on `thread/resume`: "Full-history
  hydration is deprecated for paginated threads; use `excludeTurns: true`, then page with `thread/turns/list` and
  `thread/items/list`."
- **The cache report per turn.** `thread/tokenUsage/updated` carries `tokenUsage.last` and `tokenUsage.total`; the
  schema gives both `inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens` and
  `reasoningOutputTokens`, and `totalTokens`. All six arrive on 0.179.0 (#921); the total is input plus output, the cached part is inside the
  input. `cacheWriteInputTokens` was 0 in every report seen, so where a written part is counted is not measured. How long the cache holds: "How long Codex' cache holds (#734)" below.
- **Turn edges (T1).** Every turn — plain, interrupted, steered, failed — ran `thread/status/changed` (`active`),
  `turn/started`, the items, then `thread/status/changed` (`idle`) immediately followed by `turn/completed`. Only
  `turn/completed` carries the outcome (`turn.status`: `completed`, `interrupted`, `failed`) and `turn.error` (`message`,
  `codexErrorInfo`, `additionalDetails`, `misalignment`). A refused model gave `thread/status/changed` `systemError`, an
  `error` notification and `turn/completed` `failed` with `codexErrorInfo: "modelNotFound"`. No `thread/queue/changed` was
  sent in any run.
- **Interrupt and steer (T1).** `turn/interrupt` answers `{}` and the turn completes `interrupted`; the agent message it cut
  off gets `item/started` but no `item/completed`. `turn/steer` needs `expectedTurnId`; it answers `{ turnId }` and the
  steer appears as a second `userMessage` item inside the running turn, followed by a new agent message. A steer naming
  another turn is refused ("expected active turn id `…` but found `…`"), one with no turn running too ("no active turn to
  steer").
- **Approvals (T1).** With `approvalPolicy: "on-request"` and a read-only sandbox, a shell command arrives as
  `item/started` (`commandExecution`) and then the server request `item/commandExecution/requestApproval` with
  `availableDecisions`, `command`, `commandActions`, `cwd`, `environmentId`, `itemId`, `kind`, `proposedExecpolicyAmendment`,
  `reason` (not always), `startedAtMs`, `threadId`, `turnId`. The answer is `{ decision }`: `accept` ran the command,
  `decline` did not and the turn completed, `cancel` did not and the turn ended `interrupted`. `serverRequest/resolved` follows
  each answer. A file change is asked the same way (`item/fileChange/requestApproval`), and `acceptForSession` there reaches
  only the files of that patch: the next file was asked again (T9, 0.174.0). A command did not offer it. `acceptWithExecpolicyAmendment`
  was not tried. While a
  request waits the thread status is `active` with an `activeFlags` entry (`waitingOnApproval` or `waitingOnUserInput` in the
  schema; `waitingOnUserInput` observed).
- **User questions (T1).** `item/tool/requestUserInput` came only in plan mode (see below for the thread-wide switch), here on a turn sent with the experimental `collaborationMode:
  { mode: "plan", settings: { model, reasoning_effort } }`, which needs `capabilities.experimentalApi: true` at `initialize`
  ("turn/start.collaborationMode requires experimentalApi capability" otherwise). A plain turn asked nothing, with or without
  the capability. Params: `questions` (`id`, `header`, `question`, `options` of `{ label, description }` per the schema, `isOther`,
  `isSecret`), `isBlocking`, `autoResolutionMs`, `itemId`, `threadId`, `turnId`; the answer `{ answers: { <question id>:
  { answers: [<label>] } } }` was taken. By hand: `codex app-server generate-json-schema --experimental` lists the
  experimental fields.
- **Plan mode is the thread's (T11a, 0.174.0).** `thread/settings/update` with `{ threadId, collaborationMode: { mode, settings:
  { model, reasoning_effort } } }` (experimental; in the schema of 0.151.0 too) is answered `{}` and followed by
  `thread/settings/updated` with the whole `threadSettings`. It works before the first turn and while one runs; that turn keeps its
  mode. The mode holds for every later turn and over a `thread/resume` in another process, whose answer carries it as
  `collaborationMode` (not in the 0.151.0 schema). A fork starts in `default`. `settings` without `model` is refused; the model in it
  becomes the thread's, unchecked (a made-up name was taken), and `reasoning_effort: null` clears the effort. A `turn/start` whose `effort` differs
  from the thread's sends `thread/settings/updated` as well. `request_user_input` came in a turn with no `collaborationMode` of its
  own. A proposed plan arrives as an item of type `plan`. A fork without `model` came up on the account's default
  model, not its parent's.
- **The model and the effort of a thread (#909, 0.174.0).** `thread/settings/update` takes `model` and `effort` each on its own or
  together, before a turn, between two and during one, in either mode, and leaves the mode alone; `thread/settings/updated` follows.
  Neither is checked against the list at once (an effort `nonsense` was taken). An effort the model lacks was turned into another by Codex
  (`ultra` on gpt-6-luna became `medium`). `turn/start`'s own `effort` overrides it and becomes the thread's. `model/list` answers the account's models with `model`, `displayName`, `description`,
  `hidden`, `isDefault`, `defaultReasoningEffort` and `supportedReasoningEfforts`, all on one page.
- **History paging (T1).** `thread/turns/list` (`threadId`, `limit`, `cursor`) answers `{ data, nextCursor, backwardsCursor }`,
  newest turn first by default, each turn with `itemsView: "summary"`. `thread/items/list` answers the same keys, oldest item
  first; each entry is `{ item, turnId, startedAtMs, completedAtMs }`. `nextCursor` is a string while there is more and `null`
  on the last page. Over three turns the listed items had the same ids, types and order as the live `item/completed`
  notifications.
- **Two clients on one thread (T1).** A `thread/resume` while another app-server process has the thread loaded is refused,
  code `-32600`, "thread <id> already has an active writer" — also after that process's turn had ended and it only kept the
  thread loaded (`hold`). By hand: a TUI that had only resumed the thread, without a turn, did not block it; after TUI
  sessions through the managed daemon (#759) one resume was refused and one a few minutes later passed, so when the daemon
  lets go was not pinned down.
- **Project configuration and trust (T1).** A project `.codex/config.toml` (`model = …`) was ignored, without a notice, in a
  folder the home's `config.toml` did not mark trusted, and applied once `[projects.'<dir>'] trust_level = "trusted"` was
  there. Hooks and MCP servers in an untrusted folder were not tested separately.
- **Launch options (T1).** `-c key=value` placed before `app-server` takes effect (`-c model=…` changed the model a
  `thread/start` without `model` reported).
- **Images (T1).** `{ type: "localImage", path }` and `{ type: "image", url: "data:image/png;base64,…" }` were both accepted
  in a turn. A `data:` URL (T12, 0.174.0): PNG, JPEG, GIF and WebP are taken, a picture of 5 MB in base64 as well, with or
  without a text, by `turn/start` and `turn/steer`. `thread/items/list` answers it as it was sent, the whole URL, after a resume
  in another process too. How a `localImage` is listed was not measured.
- **Pictures after a resume (#928, 0.179.0, `scripts/measure-codex-resume-images.js`).** A history list can leave the pictures out:
  `thread/items/list` with `deferImages: true` (experimental, default `false`) gives `{ type: "image", imageRef: { turnId, itemId,
  index, width, height, sourceKey } }` without a `url`, and `thread/items/read` fetches an item whole (read from the schema, not run). The app does not send
  `deferImages`, so a resumed thread lists the whole URL as before. A reference would be drawn as `[Image]`. Measured with
  pictures in a prompt; pictures in a tool's result were not measured, nor 0.178. A picture Codex generated is
  its own item, below.
- **Agents, web calls, generated pictures (#932, 0.179.0, `scripts/measure-codex-agent-items.js`, a stand-in
  model that called the tools).** `spawn_agent` gives one
  `subAgentActivity` (`kind: "started"`, the call's id, `agentPath: "/root/<name>"`, model, effort) and no `collabAgentToolCall`; the end
  gives a second one (`completed`, id `subagent-completed-<turn>`, no model). `wait_agent` is a `collabAgentToolCall`. The agent's own
  turn arrives under its own `threadId`. `interacted` and `interrupted` are read from the schema. A `webSearch` carries `action`
  (`search`, `openPage`, `findInPage`); for a page `query` holds the address, and `results` was null. All of them are listed after a resume as
  they came. An `image_generation_call` of the stand-in gave no item, live or listed, so `imageGeneration` (`result` or `fileId`,
  `savedPath`, `revisedPrompt`, `failure`) is read from the schema only.
- **Starting it without the npm shim (T1).** Read from the 0.171.0 source: the npm package's `bin/codex.js` resolves
  `@openai/codex-<platform>/vendor/<target triple>/bin/codex.exe` (falling back to its own `vendor/`) and runs it with
  `CODEX_MANAGED_PACKAGE_ROOT` and `CODEX_MANAGED_BY_<package manager>` (`NPM` for npm) added; it does not touch `PATH`. Started directly without a shell, the native binary and the Node
  entry (run by Node) both answered `initialize` and ended when stdin closed (`init --exe=<file>`). By hand: a plain kill of
  the Node wrapper and a process-tree kill each left no `codex.exe` running.
- **Schemas.** `codex app-server generate-json-schema --out <dir>` writes the protocol's JSON Schema without an account
  or a model turn. `scripts/measure-codex-app-server-schema.js` checks a list of versions against what the native
  backend needs (`NEEDED` in `scripts/extract-codex-app-server-schema.js`); with 0.129.0 to 0.171.0 nothing on the list of that
  time was missing, only the type of `ThreadSource` changed.
- **Paged history is experimental below 0.151.0 (2026-12-08).** The schema comes in two forms: the plain one, and one with
  `--experimental` for what takes `capabilities.experimentalApi` at `initialize`. `thread/turns/list`, `thread/items/list` and
  `excludeTurns` on `thread/resume` and `thread/fork` are only in the second up to 0.150.0 and in both from 0.151.0.
  `collaborationMode` on `turn/start` (the plan mode user questions need) is experimental in every version up to 0.173.0. Read
  from the schemas of 0.144.0, 0.150.0 to 0.155.0 and 0.173.0. A turn on 0.151.0 was tried and said nothing about the version:
  on the measuring machine that program got no network ("os error 10013"), while the installed Codex did.
- **Between the edges (T7, 0.174.0, `gaps`).** A `turn/interrupt` between the answer to `turn/start` and `turn/started` is
  refused ("no active turn to interrupt") and the turn runs to its end. One with an empty `turnId` and no turn running is
  answered `{}`. A second `turn/start` while a turn runs answers that same turn's id and its text joins the turn, as a steer's
  does.
- **Items (T8, 0.174.0, `items`).** The items `thread/items/list` gives are the ones `item/completed` gave, value for value.
  - `commandExecution.command` is the shell's whole line (`"…\\pwsh.exe" -Command 'echo hello'`); `commandActions[].command` is what
    was asked for. The end carries `aggregatedOutput`, `exitCode` and `status` (`failed` for a non-zero exit). Its output deltas are
    plain text.
  - `fileChange.changes[]`: for `add` and `delete` the `diff` is the file's content; for `update` it is hunks with an `@@` header,
    and a rename puts `kind.move_path` beside it and a `Moved to: <path>` line behind the hunks. Start and end carry the same
    changes.
  - A call Codex rejects itself, before anything runs (a patch that does not fit, a command the sandbox does not allow with
    `approvalPolicy: never`), is no item at all: the model hears about it, a client does not.
  - The item's own `startedAtMs` and `completedAtMs` are in it; older versions only have them beside it.
- **A server's tool is asked for as an elicitation (T9, 0.174.0, `mcp`).** `mcpServer/elicitation/request` with `mode: "form"` and an
  empty `requestedSchema`; `_meta` has `codex_approval_kind: "mcp_tool_call"`, `tool_name`, `tool_description`, `tool_params`,
  `tool_annotations` and `persist` (`session`, `always`). It names no item. `{ action: "accept", content: {} }` ran the tool.
- **Listing a thread (T10, 0.174.0, `list`).** `thread/items/list` takes `sortDirection: "desc"`. Before the thread's first turn it is
  refused ("thread/items/list is not supported yet"). A fork without a turn lists its parent's items. A message being written is
  not listed, and one a Stop cut off never is. Threads of `codex exec` and of 0.160.0 listed as well. 0.151.0 listed the same
  thread without `startedAtMs` and `completedAtMs`.
- **An open question ends with its turn (T9).** After a `turn/interrupt` with one open came `turn/completed` (`interrupted`) and then
  `serverRequest/resolved`; nothing had to be answered.
- **`workspace-write` can run read-only (T8).** On Windows, in a home where Codex' sandbox was not set up, a thread started with
  it refused a patch ("writing is blocked by read-only sandbox").
- **Codex starts turns by itself (T8).** A model that created a goal got a second turn nobody sent, right after the first.
- **No network (T7).** Codex retries inside the turn: an `error` notification with `willRetry: true` per attempt
  ("Reconnecting... 2/5"), a `warning` when it falls back from WebSockets to HTTPS, then "Reconnecting... waiting for network"
  at growing gaps. The turn had not ended after three minutes.

## Hermes — SQLite

```
(HERMES_HOME | %LOCALAPPDATA%\hermes | ~/.hermes)/state.db      (WAL mode)
```

The only backend whose history is **not** in files — the reason the discovery seam is dual-mode.

- `sessions` table carries `id`, `title`, `model`, **`cwd`**, `source` (`cli` | `gateway` | …), token
  columns, `parent_session_id`, and cost: `estimated_cost_usd`, `actual_cost_usd`, `cost_status`,
  `cost_source`, `pricing_version`.
  **Corrects the plan:** we had assumed there was *no* `cwd` column and that Hermes sessions would have to
  live in a synthetic bucket. There is one — Hermes groups into normal projects like everyone else, and
  the bucket is only a fallback for sessions that genuinely have no directory (gateway/cron chats).
- `source IN ('cli', 'recovered', 'claude-code', 'codex-cli')` is ingested by default (a gateway/Telegram
  chat is not a coding session). Live PAIRING stays narrower — only `cli`, because only the CLI writes the
  row a launch just created.
- **`source` is an OPEN set** (#535, corrected — an earlier version of this bullet enumerated it and was
  wrong twice over). `hermes --source <anything>` writes a free value through `HERMES_SESSION_SOURCE`, and
  every gateway platform contributes its own name. Hermes' own two enumerations disagree with each other,
  which is the shortest proof: `KNOWN_SOURCES` in `hermes_cli/session_lost_and_found.py` names `recovered`,
  `subagent` and `acp` but neither `claude-code`/`codex-cli` nor `bot_room`/`api_server`, while the desktop
  app's `session-source.ts` names the latter and none of the former. The ones worth knowing: `cli` is ours;
  `bot_room` is a group chat room and `discord` / `telegram` / … are gateway chats; `subagent` is a
  delegated child; `claude-code` and `codex-cli` are sessions imported by `hermes sessions import`;
  `recovered` is a repaired stub. **Bot Mode and its rooms — default-on since 0.21.0 — are held out without
  the filter needing to know they exist**, which is the argument for an allow-list rather than a deny-list.
  **`recovered` is ingested since #551**: it is rebuilt from orphaned messages after a crash, so the work
  is real, and its stub has no `cwd` — it falls into the backend bucket like a gateway chat does.
  **`claude-code` / `codex-cli` are ingested since #552**: `hermes sessions import` copies a Claude Code or
  Codex CLI transcript into Hermes' store along with the cwd the transcript recorded, so they group under a
  project like any other session. Switchboard reads those two stores directly as well, so the same work can
  be listed twice, once under each backend — the row carries `importedFrom` ('Claude Code' / 'Codex CLI')
  and the sidebar marks it `Imported`, which is what makes the second copy provenance rather than a
  duplicate nobody can explain. The value is a LABEL, produced inside `src/backends/hermes/`, so no Hermes
  source value reaches the core or the renderer.
  `test/hermes-store-v21.test.js` (`SOURCE_DECISIONS`) pins every one of these with its reason.
- **A CLI at 0.21.0 does not mean a store at 0.21.0.** Hermes migrates on open, so a machine that has
  updated but not started a session still has the old schema — this was measured on one at version 23 while
  0.21.0's own `SCHEMA_VERSION` is **30** (58 columns against that store's 48). Whatever a store is at, the
  columns arrive through `SELECT *` and the change marker reads only `ended_at`, the last message timestamp
  and the message count, so a new column cannot move it and no parser change was needed. Two of the ten
  columns version 30 adds are worth knowing: **`last_activity_at`**, a rate-limited heartbeat Hermes' own
  code says never to trust alone (so the synthesised marker stays), and **`hidden`**, which is how a
  `bot_room` member row is written — it does not exist below schema 30.
- **Schema 33 (Hermes 0.23, #864) and what the reader takes from it.** `SCHEMA_VERSION` in
  `hermes_state_common.py` is 33; the store is migrated in place on the first open by 0.23 and a downgrade is
  unsupported, so a machine that ran 0.23 once never goes back. `messages` gained, among others, `active`,
  `compacted`, `display_kind`, `display_metadata` and `message_uid`; `sessions` gained `created_source`,
  `session_key`, `rewind_count`, `hidden`, `archived` and more. The reader uses only the first three:
  - **`active = 0, compacted = 0`** is a rewind / undo: the row is kept and soft-deleted.
  - **`active = 0, compacted = 1`** is a row an in-place compaction archived; the summary that replaced it is an
    active row. Hermes' own search keeps these discoverable, and so do the session's turns (the digest and the search
    index, #951): they are real history, see "A compaction and the turns" below. Every other read (first prompt, user count, viewer, busy/idle) takes live rows only.
  - **`display_kind`** types rows that are neither a prompt nor an answer. User rows: `hidden` (a goal-control
    send, a handoff), `internal_notification` (a self-injected machinery turn), `process_complete` and
    `async_delegation_complete` (result cards; Hermes draws them as events from `display_metadata.display_text`),
    `auto_continue` (the "continue" Hermes sends itself after an interrupted turn), and the two markers
    `model_switch` and `personality_switch` (a durable note that nothing follows). `failed_turn` is an ASSISTANT
    notice written with no `finish_reason`. The reader drops all of them from content reads. The two result cards
    are not shown in the viewer: it has only user/assistant messages and no neutral event shape.
  - The reader asks `PRAGMA table_info(messages)` per connection and filters on the columns that exist, so an
    older store keeps the old queries (`active` is read through `COALESCE(active, 1)`: it is nullable in older
    tables). First prompt, user count and the viewer's `readMessages` drop soft-deleted AND
    scaffolding rows; the turns drop rewound and scaffolding rows but keep compaction-archived ones. Busy/idle and the last-activity stamp drop soft-deleted rows and the two no-turn markers
    (`model_switch`, `personality_switch`); every other kind starts a turn (a hidden prompt, a notification, a result
    card, an auto-continue) and stays, and a `failed_turn` notice is reported as a finished turn although it has no
    `finish_reason`. The per-bucket message counts take live rows. `PARSER_SCHEMA_VERSION` went to 5 for this.
    `test/hermes-store-v33.test.js` pins each query.
  - **A compaction and the turns (#951).** Read in the source of Hermes 0.23 (`hermes_state_messages.py`
    `archive_and_compact`, `agent/context_compressor.py`) and pinned on synthetic stores. **Unproven on real data: the
    local store holds no compacted session.** An in-place compaction archives the live rows, takes the originals of the
    tail it carries over out (`active = 0, compacted = 0`), and inserts new live rows: copies of the protected head, the
    summary, copies of the tail. So:
    - The head is there twice, archived and live. Hermes gives the copies of one message the same `display_order` (the
      place of the first) and shows one. The reader keeps the first, so numbers and positions before the summary stay.
      Where the column is missing (stores from 2026-06 to 2026-09) or empty, the same role, content and timestamp as an
      earlier archived row is a copy, which is Hermes' own identity.
    - The summary is a live row in whichever role alternates, often `user`, with `_compressed_summary = 1` (a store
      without the column: known by its head, `[CONTEXT COMPACTION` or `[CONTEXT SUMMARY]:`). It joins the turn it stands in.
    - Without a free role it is merged into the next message: in front, up to a line that begins `--- END OF CONTEXT
      SUMMARY`, or behind, from `[END OF PRIOR CONTEXT` on. In the user's role that opens a turn with the user's words
      only; in the assistant's role the text is kept whole.
    - `[STILL IN PROGRESS` heads a prompt Hermes repeats after the summary; it has its turn already, so it joins. A row
      with `display_metadata.model_only` joins two prompts that both stay in the history; it is left out.
    - The runtime also writes user rows without a `display_kind`: the open task list after a compaction (`[Your active task
      list was preserved across context compression]`, also appended to a last prompt or joined with the next one: the
      list is cut out and the user's words open the turn), notices of background processes, and the lines that make the model go on. `RUNTIME_HEADS` in
      `hermes/turn-digest.js` lists them after Hermes' own two lists; they join.
    - An undo clears the live copy of a prompt and leaves the archived original. An archived row whose newest copy is
      cleared is left out, as in Hermes' own display (`_dedupe_display_generations`). A copy is found by its timestamp, which
      Hermes carries over, together with the same `message_uid`, `display_identity`, or role and text. If an older version did
      not carry the timestamp, both the copy and its undo go unnoticed.
    - Known edges: a prompt that itself begins with one of these markers joins, as in Hermes' own heuristic, and rows of
      equal role, text and timestamp count as one. A head copy that Hermes stored with its whitespace stripped counts twice.
      A prompt joined behind another runtime line joins with it, and a task whose text holds an empty line leaves its rest in the
      prompt. Undoing a `model_only` row takes only the first of the prompts it joins away.
    - Content with several parts is stored as JSON behind a `\x00json:` prefix. No read here decodes it (known gap, none in the
      local store).
  - **One writer.** Sessions are written through Hermes' single `SessionDB` / gateway writer, so our read-only
    connection never competes with a second one. The JSON-session "degraded mode" older notes describe (sessions
    written as JSON when the database cannot be opened) no longer applies in 0.23: an unavailable store only
    warns. A live session with no row therefore means the gateway or the database was unreachable when it started.
- **Live sessions on 0.23 (#864, part 2) — measured on 0.23.1 with an isolated `HERMES_HOME` and real launches.**
  `test/hermes-store-v33-live.test.js` and `test/live-follow.test.js` pin what the code does with each fact.
  1. **Ids and the row.** A new id is `local-<64 hex>`. The `sessions` row is created when the CLI or TUI
     *launches* (`message_count` 0), about 4 s after the spawn with a warm gateway daemon and 14-18 s cold.
     The app's "no store record" notice waits 60 s, so that delay needs no special case.
  2. **`created_source` is permanent, `source` is not.** Both start as `cli` or `tui`; `source` flips to `local`
     after the first completed turn. Ingest and live pairing therefore name the terminal surfaces by
     `created_source IN ('cli', 'tui')` when the column exists (TUI sessions are listed too), and keep the
     `source` allow-list (`recovered`, `claude-code`, `codex-cli`) for rows that column says nothing about; a
     store without the column keeps the old `source` rules. Never gate on `source = 'cli'`.
  3. **Launch stubs.** A launched-but-unused or hard-killed session stays an open row (`ended_at` NULL) for ever;
     Hermes may prune it later. Ingest leaves out a row with `message_count = 0` and no `session_admissions`
     row (Hermes' own `launch_stub_filter_sql`: a first prompt is durable in the ledger before its transcript
     row lands). Delegated children (`model_config._delegate_from`) are held out whatever surface they inherited.
     Consequence, click-tested: a Hermes tab that never had a turn is not restored after a restart, because its
     row is such a stub and the index never holds it. That matches a CLI whose record is written only at the
     first message; a tab with one turn behind it is restored and resumed as usual.
  4. **`ended_at` is not a liveness signal after a resume.** A graceful exit sets it (`end_reason = cli_close`),
     a fork sets it (`branched`); `-r` does not clear it and a second exit does not rewrite it. `deriveState`
     therefore reads it only as "nothing happened since": the row is idle when its last activity is not newer
     than `ended_at`.
  5. **Busy is the turn ledger.** `session_admissions` (`target_session_id`, `status` queued / started / unknown /
     terminal, `outcome` completed / failed) has a `started` row from ~0.36 s after Enter until it turns
     `terminal`; `session_turn_leases` (`conversation_id`, `acquired_at`, `expires_at` = acquired + 300 s) exists
     only during the model call. When the table exists: an unexpired lease is busy; any `queued` or `started`
     row of the session is an active turn, as in Hermes' own idle-exit check (`gateway/run_idle_exit.py`;
     the queue is FIFO) — so the newest row alone is wrong, a queued prompt cancelled above a running turn
     becomes `terminal`/`cancelled` on top of it. The one thing taken off that rule: an open row BELOW the
     newest `terminal` row of a turn that STARTED (a started turn keeps its `generation`, a cancelled queued one
     never had one) cannot be running, since turns run one at a time; a daemon restart turns such rows into
     `unknown` anyway. An open row is a running turn bounded by the usual activity window, terminal
     liveness and ceiling (the table has no timestamp, so a crash that left one `started` heals that way);
     no open admission is idle, the hidden interrupt placeholder included. `unknown` (owner lost, e.g. after a
     crash) is read as not running — that status was not measured live. Without the table the message-row
     inference of the earlier schemas applies unchanged; there the hidden EMPTY assistant row Hermes appends
     after a user interruption (`display_kind = hidden`) ends the turn the way `failed_turn` does.
  6. **Branch and rewind.** `/branch` writes a child row ~0.6 s later with a new id, `parent_session_id` and a
     full copy of the messages; the parent gets `end_reason = branched` and the CLI adopts the child. The
     child's `cwd` may differ from the parent's in CASE only (a Windows directory spelled with another
     capitalisation), so the pairing compares
     directories through the app's `pathKey`, never lowercased in place. A rewind (`/undo`) keeps the id, sets
     the old rows `active = 0` and increments `sessions.rewind_count`.
  7. **Following.** A tab tracks its row and follows it to a child: a branch child (`end_reason = branched`,
     born after the tab opened — an older branch is somebody else's) is re-keyed with the Events reason `fork`;
     a compression continuation (parent `end_reason = compression`; Hermes' `get_compression_tip` — read from
     source, **not measured live**) is followed to the tip of the chain with the reason `adopted`, which is also
     what a `-r` on a compressed parent needs. The compression step is Hermes' `_CHAIN_STEP_SQL`: a child with no
     `_branched_from`, `_delegate_from` or `_reset_from` marker and not source `tool`; one that itself ended by
     compression first, then an open one, then the freshest. The branch step is `_BRANCH_CHILD_SQL` (marker, or
     started at or after the parent ended as `branched`). **`/new`** (CLI, #869), measured on 0.23.1 with a gateway
     (2026-11-13, no model turn): Hermes asks for a confirmation first (Approve once / Always / Cancel); the empty old
     row is then deleted (`_discard_session_if_empty`; one with messages ends as `new_session`), and the new row has
     no parent and `cwd` NULL (`record_cwd=False`), so it names neither the old row nor a directory. Hermes rewrites
     `<home>/terminal-sessions/<terminal id>` (`{ session_id, cwd, ts }`, JSON) with the new id; with no tty the
     terminal id is the first set of `ZELLIJ_PANE_ID`, `TMUX_PANE`, `KITTY_WINDOW_ID`, `WEZTERM_PANE`,
     `TERM_SESSION_ID`, `WT_SESSION`, written as `<lower-case name>-<sanitized value>`. Switchboard sets
     `TERM_SESSION_ID` per tab and follows through that file (spec 09). The old row, when kept, stays listed
     with its lineage. Live pairing offers a new tab only
     open rows without a parent, so a child is never handed to a different tab; the one exception is a `/branch`
     made before the tab's first pairing, where the child is offered when its `branched` parent was born inside
     the tab's window and no tab holds the parent.
  8. **One gateway per `HERMES_HOME`.** The first CLI starts the gateway daemon as a descendant of its
     launcher (`hermes.exe` → launcher python → `python -m hermes_cli.main gateway run`); every later client
     attaches to it; it exits ~600 s after the last client; its heartbeat rows are never deleted. A tree kill
     (`taskkill /T`) of one CLI stops it for ALL clients — the others respawn it on their next turn at up to
     ~18 s. A pty close or a graceful `/exit` leaves it running. Switchboard's Stop is a pty close; the quit's
     escalation for a process that outlived it ends only that process for a backend declaring
     `sharedDescendants` and spawned in argv mode (see `.claude/rules/backends-hermes.md`). **Measured (0.23.1, isolated
     home, argv mode, `taskkill /PID <launcher> /F` without `/T`):** the tree is `hermes.exe` (the pty's pid) →
     the venv's `python.exe` → the CLI's own `python.exe` → a short-lived `python -I -c` stub → `python -m
     hermes_cli.main gateway run` → `conhost`. Ending the launcher alone also ended the two python processes of
     the CLI within a second (the console went with it; the pty reported exit code 1) and left exactly the
     stub-and-daemon chain running (the daemon starts with `detached` and `breakaway` set, per its
     `gateway-exit-diag.log`). Nothing of the CLI was orphaned. Through a shell `pty.pid` is the shell, so the
     declaration is not honoured there and the tree kill stays.
  9. **`-r` on a `recovered` row with messages works** (no refusal reproduced).
  10. **A fresh `HERMES_HOME` builds its own dependency environment once, ~5.5 minutes**, even with a pre-copied
      `installs/` (611 MB), and asks a first-run telemetry question. The 10-15 s start-up hint is the normal
      start, not this one; `docs/demo-env.md` says what to expect in an isolated home.
  11. **`--checkpoints`** is a top-level flag in 0.23 and part of `_CHAT_PASSTHROUGH`, but it stays OFF the launch
      options: no real launch with it has been run yet, and a session that dies at spawn is what #548 was.
      `scripts/check-hermes-help.js` keeps it as audited-excluded.
- **Hermes 1.1.1 (#936), measured 2026-12-25** with an installation and homes of its own and a stand-in model server
  (`scripts/measure-hermes-session.js`), classic CLI, Windows. The storage code was rewritten into a package (`persistence/`), the store was not:
  still `state.db`, `schema_version` 35. Against 33 nothing is gone or renamed; `sessions` gained `prompt_cache_clock` and
  `project_id`, `session_admissions` gained `transcript_mark`, `delivery_obligations` gained `routing_metadata`, and the tables `tool_attempts`,
  `sessions_change_journal` and `message_rare_rows` (a lookup index, no message moved into it) are new. The reader needed no change. A store 0.23.1 had made with a `/branch` in
  it went from 33 to 35 on the first start of 1.1.1, and its rows, messages, prompt counts and the move of the tab read the same before and after.
  - A session id is `local-` and 64 hex digits. A delegated child keeps the old form (`20261225_174356_b67279`).
  - A turn, a title, `/new`, `/branch`, a resume with `-r`, a rewind that edits (`active = 0`), and `f` in the rewind (a child of a
    parent that ended `branched`, as after `/branch`) read as on 0.23. A child can start seconds BEFORE its parent is ended, so its
    `_branched_from` marker is what ties the tab to it. `/new` still leaves the row without a directory and writes the breadcrumb.
  - A delegated child carries `_delegate_from` and is left out; its result arrives as an `async_delegation_complete` row. A
    subagent that is continued copies the marker (`agent/subagents/continuation.py`, read, not run).
  - A compression that produced a child was not reached with the stand-in model ("No changes from compression"). Its rule,
    `_CHAIN_STEP_SQL`, gained a subagent clause in 1.1.1 and is otherwise the one the reader copies (read, not run).
  - `hermes chat -q` writes `created_source = 'oneshot'`, as on 0.23, and stays out: it is no session of a terminal.
  - **The gateway is still one per `HERMES_HOME`.** Two homes had two, each with its own `gateway.pid` naming its home, started with
    `--idle-exit`; a 0.23.1 and a 1.1.1 running at the same time kept their turns apart. A client finds its gateway through a pipe
    named by a hash of the home's path. Starting at login is something the installer and `hermes gateway install` set up; no start of `hermes` did.
    So a demo or an isolated launch talks to its own.
  - Every flag this app sends is still taken (`npm run hermes:help-check` with 1.1.1 on the path).
  - It states its state through OSC 7501, unasked: spec 05. OSC 7577 (a command to reopen the session) is sent only to a
    terminal that put `OSC7577_TOKEN` into the environment, which this app does not; nothing was sent.
  - Switchboard reads and writes no key of `config.yaml`, so the keys 1.0 changed concern nobody here but `display.program_status`,
    which switches the reports off.
- **Contention with a live CLI is fine, measured** (#535, after 0.20.4's SessionDB fixes): 301 writes and
  301 discovery+parse reads interleaved on one WAL database produced no exception, no empty answer, no
  short answer and no null parse. The failure mode to watch for is a silent EMPTY result — `openDb`
  degrades quietly by design, and a scan that returns nothing looks exactly like a user with no sessions.
- **Hermes DOES have delegated child sessions** (#535, corrected — the first pass claimed the opposite).
  `tools/delegate_tool.py` builds each child with `platform="subagent"` and a `parent_session_id`, and
  `run_agent.py` writes its `sessions` row into the SAME `state.db` — Hermes' own comment says it must, or
  "lineage / session_search break". So the transcript a subagent seam would need is there.
  **The discriminator is `model_config._delegate_from`, not `source`**: a child under a CLI turn gets
  `source: 'subagent'`, but one spawned under a gateway turn inherits the gateway's source while still
  carrying the marker. And `parent_session_id` alone does not identify one either — a conversation
  compression continuation has one and no marker, which is lineage (already declared through
  `resolveLineage`), as does `/branch`. `async_delegations` (`state`, `task_json`, `result_json`,
  `delivery_state`) is the async queue beside all this, not the register. `supportsSubagents` stays false
  because nothing implements the seam yet (#553), not because the concept is missing.
- **No `updated_at` column** → the change marker is synthesized from `ended_at` + `MAX(messages.timestamp)`
  + the message count.
- Timestamps are REAL epoch seconds.
- Read it **read-only, `PRAGMA query_only`, short-lived connections**, and watch the `-wal` file as well as
  the DB: a WAL commit can leave the main file's mtime untouched.
- **State — corrects the plan (#165):** `ended_at` looked like the signal and is **not**. On a real store it
  was **null on every session** of the 0.21 store this was measured on, including ones finished the day
  before. **Hermes 0.23 does write it** (`SessionDB.end_session`: `cli_close`, `new_session`, `agent_close`, cron,
  ACP and gateway paths; `reopen_session` clears it again). **Measured on 0.23.1, `-r` does NOT clear it** and a
  second exit does not rewrite it, so it says "nothing happened since" and no more (item 4 above). A session
  left open at its prompt keeps it null, so it cannot be the only signal: a rule of "not ended + wrote recently → busy" reads the agent's own ANSWER as activity, and the session
  sits at "working" for the whole activity window after every reply.

  The signal is the **last message row**: `messages.finish_reason` is `stop` on every assistant row and
  null on every user row. (On a 0.23 store the turn ledger decides first — item 5 above; this table is the
  fallback for a store without `session_admissions`.)

  | last row | state |
  |---|---|
  | `user` | **busy** — asked, not yet answered |
  | `assistant`, `finish_reason` ∈ {`tool_calls`, `tool_use`, `function_call`} | **busy** — it stopped in order to *call* something |
  | `assistant`, no `finish_reason` | **busy** — still generating, or a cut-off stream |
  | `assistant`, any other `finish_reason` | **idle** — the message is complete, so the turn is over |
  | `tool` | **busy** — a tool answered the agent; the agent has not yet answered the user |
  | none | **idle** — nobody has asked anything |

  The tool set is a **denylist**, and the direction is the whole point. `finish_reason` says *why generation
  stopped*, and nearly every answer means the message is **complete** — `stop`, `end_turn`, `length`,
  `content_filter`, and each provider's own additions (Gemini says `SAFETY`, `RECITATION`, `OTHER`). Only the
  tool family means the turn continues, and that vocabulary is small and stable because every provider copied
  it from the last one. An allowlist of "over" reasons would read an unknown *terminal* reason as still-running
  — and a still-running turn can be held busy indefinitely by the PTY-liveness net while the TUI repaints. That
  is the "permanently working" bug, through a different door.

  The activity window stays as a **ceiling** (a "running" turn that has written nothing for minutes and whose
  terminal is silent is crashed, not working), and terminal output remains a liveness signal only: it may keep
  a long silent turn out of idle, never declare one busy.
- **A tool-using turn, row for row off a real run** (this is what the state rule has to walk):

  | # | role | `finish_reason` | note |
  |---|---|---|---|
  | 1 | `user` | — | the prompt |
  | 2 | `assistant` | **`tool_calls`** | **content is EMPTY**; `tool_calls` holds the request |
  | 3 | `tool` | — | one row per result (`tool_name`, `tool_call_id`) |
  | 4 | `tool` | — | …and another |
  | 5 | `assistant` | `stop` | the actual answer |

  Row 2 is why the state rule is a denylist: it is a `finish_reason` on an assistant row that does **not** end
  the turn.
- `messages` also carries `tool_name`, `tool_calls`, `tool_call_id`, `token_count`, `reasoning*`, `observed`,
  `active`, `compacted`.
- The non-interactive flag is **`-z PROMPT`** (`hermes -z "…"`), not `-q`/`--query`. Useful for reading what
  the store really writes without driving the TUI.
- Auth: Hermes self-authenticates from its own `.env` / OAuth. Switchboard **injects nothing** and never
  reads its credential files.
- Resource discovery is read-only through Hermes' `listResources()` hook. It surfaces config, SOUL.md,
  skills, skill bundles, plugins, hooks, memories and model catalogs as neutral rows. Switchboard only
  displays, copies or opens discovered paths; it never runs Hermes management commands or installs/updates
  resources.
- **Installed plugins**, measured on 0.21.0 (#547). Three directory roots, read in this order: **bundled**
  inside the install tree (`<install>/hermes-agent/plugins/`), **user** (`<hermes home>/plugins/`), and **project**
  (`<cwd>/.hermes/plugins/`) — the last only when `HERMES_ENABLE_PROJECT_PLUGINS=1`. A directory is a plugin
  when it carries `plugin.yaml`/`plugin.yml` (native, Python) or `plugin.json` (portable, called an Agent
  Plugin). The layout is flat `<root>/<name>/` or one category level `<root>/<category>/<name>/`, keyed
  `category/name` and capped at depth two: a top-level directory WITHOUT a manifest is a category, not a
  plugin, which is what a one-level `dirs` expansion of the user directory reports it as.
  `HERMES_BUNDLED_PLUGINS` moves the bundled root for a packaged install. And a fourth source has no
  directory anywhere: a pip-installed distribution that declares the `hermes_agent.plugins` entry-point
  group is a plugin too, and `hermes plugins list` merges it in — so no directory listing can be the
  complete answer to "what is installed".
- **Enablement is opt-in and lives in `config.yaml`**, not in the directory: `plugins.enabled` is an
  allow-list and `plugins.disabled` a deny-list that wins over it. Both are written by `hermes plugins
  enable|disable` and neither is in a default config, so an absent `plugins.enabled` means "nothing
  enabled" rather than "everything". **An upgraded install is not empty, though**: the 20 → 21 config
  migration writes `plugins.enabled` itself and grandfathers every manifest-carrying directory under
  `<hermes home>/plugins/` into it, so there the user directory does correspond to what is on. The key is
  the manifest's `name` (or the `category/name` path key), which need not be the directory name. Bundled
  backends auto-load and bundled platforms load lazily without an entry; the categories that own their own
  discovery (`memory`, `context_engine`, `model-providers`) are skipped by the bundled scan entirely. On
  the install this was measured against, `hermes plugins list` reported 57 bundled plugins, every one of
  them `not enabled`, and an empty user directory — so the directory alone answers neither "is it
  installed" nor "is it on".
- **Only a portable plugin ships a `skills/` tree** — `plugin.json` plus `skills/<name>/SKILL.md`, one level
  deep, the same shape Claude's and Codex' plugins have. A native plugin registers its skills from code at
  any path it likes. **Neither kind's skills are skills the CLI offers**, and that is the answer to the
  skill-picker question rather than the tree itself: both go through one `register_skill`, which puts the
  skill in neither `<hermes home>/skills/` nor the CLI's `<available_skills>` list — it resolves as
  `<plugin>:<skill>` on an explicit load only. So a Hermes plugin's skills are not the Claude/Codex case,
  where a plugin's tree is offered beside the user's own. No bundled plugin ships a `skills/` directory at
  all.
- The directory names the **plugin** (or a category), never a marketplace — `hermes plugins install` clones
  top-level into `<hermes home>/plugins/<name>/` and records where it came from in a sidecar,
  `<hermes home>/plugins/.install-metadata.json`. So a Hermes plugin row needs no `originLabel`, unlike
  Codex'.
- **`plugins` is a profile-scoped area** (with `skills`, `cron` and `memories`): a non-default Hermes profile
  is a different `HERMES_HOME`, resolved from the profile name at CLI entry, and the whole home moves with
  it — plugins, skills and `state.db` alike. Switchboard reads `HERMES_HOME` from its own environment, so a
  profile the user switched inside the CLI is not something this app currently follows. Measured as far as
  the resolution rule; what a live profile does to the session scan is **not measured**.
- The TUI takes ≈ 12 s to paint (a heavy Python import) — a fresh tab looks dead until then, so the
  descriptor prints a hint.

### Conversation digest (#507)
Measured 2026-10-21 over the local store: `readTurnDigest` reuses `reader.readMessages`, which takes the newest rows by `LIMIT` (the `user` and `assistant` rows with content). A 14-message session read in about 7 ms. The hook asks for one row more than wanted, capped at 500 (`MAX_READ_MESSAGES` in `hermes/turn-digest.js`, provisional until G2), so the work never depends on the store's size. Since #951 a read that leaves older rows out also reads the prompts among them, to number the turns from the start (`promptsBefore`; on a synthetic session of 10,000 rows, most of them archived, 37 ms instead of 3). Tool-call rows have no content and are dropped, so `tools` stays empty.

### The last model of a session, for a resume (#754)
Declined. `sessions.model` (one value) and `session_model_usage` (per model, with `task` and `last_seen`) are
readable, but whether the value follows a mid-session switch and whether `-r <id> --model` is honoured were not
measured, so the hook answers `null`. Measure both before reading it.

## Pi — file, JSONL

```
(PI_CODING_AGENT_SESSION_DIR | ~/.pi/agent/sessions)/<encoded-cwd>/<ISO>_<uuid>.jsonl
```

- First line is the **header**: `{type:'session', version, id, timestamp, cwd}` — identity and cwd come
  from here, never from the folder name.
- **A session whose working directory is gone (#862, measured on Pi 1.5.2, `pi --mode rpc` + `get_state`, no model turn).**
  Since 1.5.2 a resume of a session whose header `cwd` no longer exists asks Continue / Fork / Cancel, in the
  interactive mode only (`main.js`, `getMissingSessionCwdIssue`). Non-interactive modes, RPC included, print
  `Stored session working directory does not exist: <cwd>` and exit 1. **Pi has no flag for "continue in the
  current folder"**: Continue exists only inside the prompt (`SessionManager.open(file, dir, cwd)`, in memory,
  "asks again next time"). `--fork <id|file>` is non-interactive and works: it writes a new session with a new id
  into the folder of the current directory and leaves the original untouched. `--session <id>` from another folder
  than the one the file lies in (the lookup is by the folder Pi derives from the current directory, not by the
  header) prints `Session found in different project` and asks `Fork this session into current directory? [y/N]`
  on stdin, then exits 0 with no session; `--session <path>` (anything containing a separator or ending in `.jsonl`)
  opens the file as it is. So Switchboard continues by rewriting the header `cwd` (the #171 rewrite, `pi/resume-cwd.js`)
  and resuming by FILE (`buildLaunch({ resumeRef })`); measured: after the rewrite `--session <file>` opens the same
  session id and file. Switchboard asks Continue / Fork / Cancel itself before the launch
  (`app/terminal/missing-cwd.js`, docs/specs/30-pi-native.md).
- **Where `/new`, `/fork` and `/clone` land after a resume (#930, measured on Pi 1.8.0, `pi --mode rpc --session
  <file>` + `new_session` / `clone` + `get_state`, no model turn).** 1.8.0 changed `SessionManager.open(path)`
  without a session directory to put new sessions in the default folder of the session's cwd instead of the opened
  file's folder. The session directory Pi passes is `--session-dir`, else `PI_CODING_AGENT_SESSION_DIR`, else the
  `sessionDir` setting. Measured: with none set, a resumed file in the cwd's own folder and one in a foreign folder
  both get their new session and their clone in `<agent dir>/sessions/<encoded-cwd>/`; with
  `PI_CODING_AGENT_SESSION_DIR` set (an isolated or demo launch, `cliHomeEnv`), both land flat in that directory.
  Either way they stay under the root `sessionsRoot()` scans and watches recursively, so nothing changed for
  Switchboard. Neither a `sessionDir` in Pi's own settings nor a user's own `PI_CODING_AGENT_DIR` (which moves the
  default folder to `<that dir>/sessions`) is followed by the scan; that was so before 1.8 as well.
- **Conversation digest (#507, measured 2026-10-21 over local sessions):** `message` entries with
  `message.role` `user` | `assistant` (blocks `text`, `thinking`, `toolCall`); `toolResult` and
  `bashExecution` roles and every other entry type are not conversation text. The entries form a tree
  (`id` / `parentId`); the reader runs a tail window through `normalizeTranscriptEntries`, which keeps the
  active branch inside the window. The reader is `pi/turn-digest.js`. The search index takes its turns from the same
  reading over the whole active branch (#951); a branch change can take turns away without adding any. Until #951 tool output,
  thinking and compaction summaries were searchable too; they are not any more.
- **MCP client (#789, measured 2026-10-21, Pi 1.1.0):** Pi now ships a built-in MCP client (stdio and
  streamable-http; `pi mcp --help`), reading `~/.pi` globally and `<project>/.pi/mcp.json` for trusted
  projects. The pre-1.1.0 versions had none, which is why `pi/mcp-section.js` builds one as a per-spawn
  extension; Switchboard keeps using that section (stdio, over `SWITCHBOARD_PI_MCP_SERVERS`) as its channel
  on every Pi version. A server configured both ways would surface its tools twice — the per-project
  external-server wiring (#789) therefore does not also write Pi's own `mcp.json`.
- **A FORKED session's header carries one more key: `parentSession`** — the full PATH of the parent
  transcript (#193). Only a fork has it, which is how four surveys of real sessions concluded Pi records no
  parent at all: none of the sessions read happened to be one. The parent's session id is the filename
  after the underscore (`<ISO>_<uuid>.jsonl`), so the link is exact rather than a lookup.
- Entries after the header form a **tree** through `id` / `parentId`; the current visible conversation is
  the parent walk from the last written leaf, not every line in the file. The parser reads the active branch and ignores
  abandoned branch text, so search does not find a reply the user is no longer looking at. Compaction and branch
  summaries and extension messages are shown in Message History, but are not searched (#951).
- Message History goes through Pi's descriptor-owned `normalizeTranscriptEntries()` adapter. It returns
  renderer-neutral entries for the same active branch: `toolCall` → `tool_use`, `toolResult` →
  `tool_result`, `bashExecution` → a local command block, and compaction/branch/custom/label/model events
  → generic `transcript-meta` rows. The renderer knows none of Pi's role names.
- `session_info` carries Pi's display name (`--name`, `/name`, extension `setSessionName()`); Switchboard
  maps it to the row title overlay and to a Message History title event instead of treating it as chat text. The last one
  in the file counts, whatever branch it is on, as in Pi (`getSessionName()`, read in 1.11.0; #961); an empty one clears the name.
- The turn payload is nested **one level down**, under `.message`:
  `{type:'message', message:{role, content:[{type:'text',text}], model, provider, stopReason, usage}}`.
- **Pi is multi-provider *within* one session** — a real session switched from `anthropic/claude-opus-4-7`
  to `openai-codex/gpt-5.5` mid-flight. So "the session's model" is the **last** one on the active branch,
  and token/cost totals are booked from that branch's assistant turns. For launch configuration, Pi declares
  backend-owned model discovery: Switchboard asks `listModels({search})`, Pi runs `pi --list-models`, parses
  the provider/model table, caches it briefly, and the generic renderer shows those ids as suggestions.
- **Cost — corrects the plan:** `usage.cost` is an **object** (`{input, output, cacheRead, cacheWrite,
  total}`), not a number. Sum `usage.cost.total` across assistant turns. It is Pi's own estimate from its
  own price table, so it is recorded as an estimate and never as a settled amount.
- **Usage no message carries (#933, Pi 1.8.0 format docs):** a `{type:'usage', kind, provider, model, usage, note?}`
  entry sits in the tree like any other (its `parentId` is the leaf, and it becomes the leaf), hidden from the
  conversation and not part of the model's context. Pi writes `kind:'cache_warm'` for its own cache warming, and an
  extension writes any kind with `pi.appendUsage()`; Switchboard's subagent tool writes `kind:'subagent'` per child
  assistant message, with the agent's name as `note`. Pi's footer and `get_session_stats` count these entries (over
  all entries, like compaction and branch-summary usage), and so does the parser since version 11: on the visible
  branch, bucketed under the entry's own model, with no message, no model switch and no context of its own. Unknown
  kinds count too, as Pi's format asks. Pi counts every entry while the parser counts the visible branch, so after
  `/tree` moves back past a subagent run Switchboard's figure is below Pi's footer (the same rule as for assistant
  turns and compaction usage). The history view and Pi (GUI)'s `/tree` draw no usage entry; standing on one, the tree
  marks the nearest shown entry above it as current, as Pi's own tree does.
- A failed turn is written with `stopReason:'error'`, an **empty** content array and an all-zero usage —
  it is still a transcript message, but its zero must not be reported as a cost.
- State: Pi states **nothing in OSC**. Switchboard therefore keeps the transcript-tail inference (a
  trailing user/tool result, or an assistant `stopReason:'toolUse'`, means the turn is still running),
  with a growing tail window (one message is one line, and a large answer can exceed the window entirely)
  plus the terminal-liveness signal. For sessions launched
  by Switchboard, Pi also gets a per-spawn `--extension` file that posts the current `session_id` and
  neutral lifecycle edges to the existing terminal-binding ingest; this is declared by Pi's descriptor,
  not by a core backend-id branch. What it sends, measured on 0.84.4:
  `busy` (`turn_start`, and `ui_prompt_end` when a run was open) with `turn_start: true` only on a real
  turn beginning, `idle` (`agent_settled`, and `ui_prompt_end` outside a run), and `waiting`
  with a `prompt_kind` on `ui_prompt_start` (#529) — plus `pending` from `ctx.hasPendingMessages()` on
  every post (#530). Note `ui_prompt_start`/`ui_prompt_end` fire only for prompts an EXTENSION raises;
  Pi's own dialogs go through a different path and emit nothing.
- **A Pi TURN is one model round, not one prompt's work** (#573). `turn_start` / `turn_end` bracket one LLM
  response plus its tool calls and repeat while the agent keeps calling tools, so `turn_end` states nothing
  the app can use — this used to post `idle` there, and a run that called ten tools reported the work
  finished ten times. `agent_settled` is the event Pi's own extension guide names for a status integration,
  and it is emitted from a `finally`, so an aborted or failed run reaches it too. `ctx.hasPendingMessages()`
  does not fill the gap: measured in 0.84.4 it is `pendingMessageCount > 0` over the steering and follow-up
  queues, which are empty between two rounds of one run.
- Undocumented dependencies: **Node ≥ 22.19** (the one on PATH, not the app's embedded one) and, on
  Windows, a **bash**. Both are probed, because a launch without them dies with nothing to act on.
- Project trust lives in `(PI_CODING_AGENT_DIR | ~/.pi/agent)/trust.json`: a JSON object mapping canonical
  project paths to `true` / `false`. Lookup walks parents, so trusting a parent folder trusts its children
  unless a child records an explicit `false`. Switchboard exposes this through Pi's `projectTrust` hook.
- Resource discovery is read-only through Pi's `listResources({projectPath})` hook. It surfaces global and
  project `settings.json`, configured packages/resources, and auto-discovered extensions, skills, prompt
  templates and themes as neutral rows. Switchboard only displays, copies or opens discovered paths;
  installing, updating or executing Pi packages/extensions is deliberately out of scope (#411).
- **Trap:** a stored `pi /login` OAuth session takes **priority over env vars**, so an injected key can be
  silently shadowed. The descriptor surfaces that in Settings.
- **Driven over RPC (`pi-native`, #568, spec 30).** The same store and the same transcript format; what differs
  is how the session is driven and one extra entry. A session `pi-native` drove carries a `custom` entry
  `switchboard-transport` with `{ transport: 'rpc' }` (`src/backends/pi/transport-marker.js`), appended once
  and held by Pi until the first message, so a session nobody wrote to leaves no marker. Pi's parser reads it
  into `row.transport` (parser version 7). What the app relies on from `pi --mode rpc`, measured on 0.84.4:
  `get_state` names the session within seconds of the start; `get_messages` is the history a view loads;
  `message_update` carries a delta per `contentIndex`, not a snapshot; `agent_start` / `agent_settled` are
  the busy and idle edges; a dialog an extension opens arrives as `extension_ui_request` and is answered
  with `extension_ui_response`; a failed model call is an assistant message with `stopReason: 'error'`,
  not an error response. Extension commands show in `get_commands`.
- **What Pi does not have**, measured on 0.84.4 and the reason several features are built as a per-spawn
  extension: no MCP client (the `mcpServers` strings in its bundle belong to a bundled Google SDK), no
  subagents (only an example extension), no hooks in Claude's sense, and no approval step of its own.
  What it has instead is an extension API with lifecycle events, where a `tool_call` handler can block a
  call and `registerCommand` still works at `session_start`. Later Pi versions were not re-measured.

### Document reads (#755)

Measured on Pi 0.85.1 over `pi --mode rpc`, a 3-page PDF, a 64x48 PNG and a Markdown file. **The Anthropic
login on this machine failed its token refresh (HTTP 400 from the OAuth endpoint), so the run used
`openai-codex` / `gpt-5.5`**; `gpt-5.4-mini` and `gpt-5.4` are refused for a ChatGPT account. The `read` tool
and its result shapes are Pi's, not the provider's, but the model decides which tool to call.

| Read of | call | `toolResult.content` |
|---|---|---|
| PDF | `toolCall` `read`, `arguments: {path}` | `[text <the file's raw bytes as text, "%PDF-1.4 ...">]`: **no page images, no `image` block, no page count** |
| PNG | `read`, `{path}` | `[text "Read image file [image/png]", image {data, mimeType:'image/png'}]` |
| Markdown | `read`, `{path}` | `[text <file content, CRLF as on disk>]` |

- **O7 answer: Pi returns no PDF pages.** `read` on a `.pdf` hands the model the file's bytes as one text
  block. Left to itself the model preferred `bash` (`pdftotext`) for the PDF and used `read` only when told to.
  Pi therefore yields a document card candidate for images and text kinds only; a PDF `read` is a text result.
- **The path is in the call, spelled as the model gave it, and may be relative** (`probe-img.png`): it is
  relative to the session's cwd. The result carries no path. The `read` arguments name it `path`, not
  `file_path` (the viewer's mapping renames it, `PI_TOOLS.read`); a relative one needs the session cwd to be made
  absolute.
- The image block is `{type:'image', data, mimeType}` (flat), not Claude's `{source:{...}}`; the normaliser
  rewrites it to `source` (`contentBlocks`). Live (`tool_execution_end`, `message_end` of the `toolResult`,
  `get_messages`) and the session file hold the same `toolResult` message; a `toolResult` message names its call only by `toolCallId` and `toolName`, so it
  is normalised without the call's arguments.
- Pi has no page range parameter on `read` (`offset`/`limit` are line windows).

### The last model of a session, for a resume (#754)
Measured on Pi 0.85.1.

- **Source.** A `model_change` entry (`provider`, `modelId`) and an assistant message's `provider` / `model`; the
  last of the two **in file order** is what the session ran on. A resume given `--model` appends **no**
  `model_change`: the file keeps the stale one and the next assistant line carries the new model, so the entry
  type alone does not tell which is later.
- **A failed turn still names a model.** An expired login or an unsupported model is written with the requested
  provider and model, both on the assistant entry (`stopReason: error`, zero usage) and on its `model_change`.
  Such a turn never ran and is skipped, and it voids a `model_change` before it that no successful turn followed.
- **Launch spelling.** `--model <provider>/<id>`, `--model <id>` and `--provider P --model <id>` are all accepted;
  `provider/id` is self-contained. A plain resume restores the last model on its own, so the app's own `--model`
  setting is what outranks it.

### Instruction files, refusals, subagents and compaction (#826)
Measured on Pi 1.1.0 with `pi -p` (`openai-codex`, gpt-5.6-luna) and read back from existing sessions (2026-11-07).
The session flow reads them: spec 46 "Pi reader, as built (T16)", its flags "As built (T23, Pi)".

- **The system prompt is stored with its parts.** A `message` with role `system` carries `sections`
  (`preamble`, `tools`, `rules`, `docs`, `project_context`, `skills`, `cwd`, `mcp_servers`) and `toolsAdded`,
  next to the first assistant message's `usage`. Older sessions in the same store, also with header
  `version: 3`, have no system message at all, so it depends on the Pi version, not on the file format.
- **Instruction files, one by one.** `sections.project_context` wraps each file in
  `<project_instructions path="…">…</project_instructions>`, inside `<project_context>`.
- **A refusal by a `tool_call` handler** (the pi-native approval gate, spec 30) is in the file: a `toolResult`
  with `isError: true` and the handler's `reason` as its text, after the model's unchanged tool call. An allowed
  call leaves no trace, and no custom entry is written. Measured with a one-line extension returning the
  gate's own refusal shape.
- **The app's `subagent` tool** (#634) runs the child with `--no-session`: there is no child session file,
  only the cost line in the tool result (`src/backends/pi/subagent-tool.js`).
- **Compaction.** A `compaction` entry with `summary`, `firstKeptEntryId`, `tokensBefore`, `details`, `usage`
  (the summarising call) and `fromHook`.

## agy (Antigravity CLI) — file, per-conversation SQLite (reconned from a real install, v1.1.1)

Google **retired the Gemini CLI in June 2026**; its successor is the Antigravity CLI, binary **`agy`** — a
single Go binary. On this machine it is at `%LOCALAPPDATA%\agy\bin\agy.exe`, and the app it belongs to
(Antigravity, a VS Code fork) is a separate install. It signs in with a Google account and imports an
existing `~/.gemini` config on first run — which is why its data lives **under `~/.gemini`, not `~/.agy`**.

**The desk survey was wrong about the store, exactly as the standing rule predicts.** The old Gemini CLI's
`~/.gemini/tmp/<hash>/chats/` paths are **not** what agy uses; those directories still exist from the
retired CLI and are a decoy. agy's own store is elsewhere.

```
~/.gemini/antigravity-cli/conversations/<conversation-id>.db     one SQLite DB per conversation (written on the FIRST PROMPT)
~/.gemini/antigravity-cli/cache/last_conversations.json          { "<cwd>": "<conversation-id>" }  (latest per cwd)
~/.gemini/antigravity-cli/history.jsonl                          one line per prompt: {display, timestamp(ms), workspace}
~/.gemini/antigravity-cli/conversation_summaries.db              a separate summaries store (WAL)
~/.gemini/antigravity-cli/settings.json                          { trustedWorkspaces: [...] }  (the trust surface)
```

- **One transcript is one SQLite `.db` file per conversation** — so it is a **file-mode** backend and composes
  `src/backends/file-store.js` (walk `conversations/*.db`, `refSuffix(id) = '<id>.db'`). But the *content* is a
  database, not text, so it reads like Hermes: reuse the dual driver (`better-sqlite3` in Electron, fall back
  to `node:sqlite` so the parser is testable under plain `node --test` — see Hermes' `loadDriver`). Read-only,
  `query_only`, short-lived.
- **The `.db` filename IS the conversation id** — the same id `agy --conversation <id>` resumes. So identity
  needs no header parse: `sessionId` = the file's basename.
- **The content is protobuf blobs in a `steps` table** (agy calls a conversation a *trajectory*). Tables:
  `steps` (one row per turn: `step_type`, `status`, `step_payload` BLOB, `metadata` BLOB, `step_format`),
  `trajectory_meta`, `trajectory_metadata_blob` (`id='main'`, the conversation-level metadata), plus
  `gen_metadata`, `executor_metadata`, `battle_mode_infos`, `parent_references`. There is no schema shipped,
  so the parser reads what it needs by **extracting the embedded strings** from the blobs rather than decoding
  the full protobuf — with one exception, the cwd:
  - **cwd** — `trajectory_metadata_blob.data` carries the workspace as a `file://` URI inside a nested
    message: `file:///C:/proj` → `C:\proj`. This is the authoritative cwd; do not trust
    `last_conversations.json` (it only holds the *latest* conversation per cwd, not all).
    This one is **walked as wire format**, not scraped. A string scan recovers it or not depending on bytes
    that have nothing to do with it — a conversation whose first metadata field is under 128 bytes puts a
    `0a` where the scan reads a length, and the URI is swallowed as `%file:///C`. A conversation with no cwd
    is never paired with the CLI running it, so its session shows "Running" for its whole life (#508).
  - **step roles** — `step_type` 14 = the user prompt, 15 = a model message, 9 = an older tool call/result,
    132 = the current tool step, others
    (23, 98) are lifecycle/title steps. Turn/message count derives from the 14/15 rows.
  - **busy/idle** — re-measured on 1.2.14 (#735): `status=8` is only a brief edge on the final model row,
    while live user and tool rows already carry `status=3`. The durable signal is the LAST step's combined
    type/status: running status 8 on a turn-bearing row (9/14/15/132) is busy; a completed user row (14) is busy because an answer is owed; a
    completed tool row (9/132) is busy because the model still owes its answer; a completed model row (15)
    is idle. Other lifecycle types and failed/cancelled statuses do not declare busy. This also covers the
    first prompt before live-id adoption and tool-heavy turns without depending on a sub-second status edge.
  - **title** — agy generates one ("Fix the build" in the sample); it appears in a step. Fall
    back to the first user prompt (step 14, or `history.jsonl`'s `display` for that workspace) when absent.
  - **model** — recorded as a display string in the blobs (`Gemini 3.5 Flash (Medium)`, also ids like
    `gemini-3.5-flash-low`); the LAST one used wins. Best-effort string extraction — treat a miss as unknown,
    never as an error.
- **No timestamp lives in the DB blobs** (scanned; none in the 2026 epoch-ms range). So the change marker is
  the **`.db` file mtime** (the file-store default), and `history.jsonl`'s `timestamp` (epoch **ms**) gives a
  birth/first-prompt time per workspace if a first-seen date is wanted.
- **State**: read from the last step's `step_type` and `status` as described above, not from the last message
  role. The safeguards around it are Pi's:
  the terminal-liveness signal, which can only KEEP a turn busy and never declare one, under a ceiling that
  heals a session left with a step marked running. agy does **not** own an OSC title heuristic (that is
  Claude-only, keyed on the binary).
- **Transcript**: agy declares **`transcriptAccess: 'export'`** with a `readMessages`, exactly like Hermes — the
  `.db` is a *binary* SQLite/protobuf file, so the message viewer and the handoff read the **exported turns**,
  never the raw file (handing that path to the JSONL reader, or to a fresh agent, would yield garbage). It is
  still *discovered* as a file (the file store scans/watches/reconciles it); only the read goes through the
  exporter. `readMessages` walks the `steps` (14 = user, 15 = model; tool/lifecycle steps skipped) and pulls
  each turn's prose out of the protobuf blob with a shallow wire-format walk — a model reply is one
  length-delimited field whose value carries newlines and markdown, so a naive byte scan would split it.
- **Subagents (#739)**: every subagent agy spawns writes a `<conversation-id>.db` of its own in the same
  directory and inherits the parent's workspace, so it looks exactly like a user conversation from outside.
  The link is in the child's own `gen_metadata` blobs: the string `parent_cascade_id`, a few bytes of
  framing, then the parent's 36-character conversation id (seen in a string dump as
  `parent_cascade_id $<uuid>` — `$` is the 0x24 length byte), and the same for `root_cascade_id`. **A root
  may carry a key as well**: a `root_cascade_id` naming the conversation itself. So a key alone does not make
  a subagent, and the self-reference check is what keeps those roots top-level. `conversation_summaries.db`
  holds the same link (`conversation_id`, the conversation's own id; `parent_conversation_id`, `""` for a
  root; `nesting_depth`, 0 for a root; `agent_name`, e.g. `research`) — not read by the parser, because it
  is a second database per scan; it serves as the cross-check below. The parser reads the per-file signal, tolerating the framing bytes rather than spelling them,
  and keys the row under the **root** (falling back to the parent) as `agy-sub:<root>:<conversation>` with
  `parentSessionId` / `agentId` set — the sidebar nests one level, so a grandchild under a child row would
  surface as an orphan. A link that names the conversation itself, or a value that is not a conversation id,
  reads as a root, compared without case. The link takes the spelling of the root's `.db` file, so a child
  nests under the root row whatever case its blob uses, and a root's own id is never re-keyed. No agent type or task description is read (unmeasured), and there is no live
  spawn/finish status: no watcher drives this store (`listSubagents` answers `null`). Resume, the transcript
  export and the live ref take the conversation id back out of the row id.

  **Measured 2026-10-05 on a real store (agy 1.2.x)** with `scripts/measure-agy-subagent-links.js`, which is
  read-only and prints counts only:
  - 44 conversation `.db` files; 22 carry a cascade key in `gen_metadata`.
  - Bytes between a key and the id after it: 2 in 3202 hits; 25 and 27 once each (outside the parser's
    0-8 window); 32 key hits with no id within 64 bytes. The window is enough: no file was misread for it.
  - Parser: 11 subagent, 33 root, 0 no row. 11 files carry a key and still parse as root — roots whose
    `root_cascade_id` names themselves.
  - Against `conversation_summaries.db`: 11 subagents and 33 roots classified correctly, 0 roots taken for a
    subagent, 0 subagents missed.

  Re-run it after an agy update that touches the store: `node scripts/measure-agy-subagent-links.js
  [<agy-home>]` (default `~/.gemini/antigravity-cli`).
- Resource discovery is read-only through agy's `listResources()` hook. It surfaces safe Gemini and
  Antigravity settings, builtin/implicit resource directories, the knowledge directory, the global
  customization root's `plugins/` and `skills/` directories (`~/.gemini/config/`, #611), and per project
  both `GEMINI.md` and the project's own `.gemini` settings directory. It deliberately excludes
  OAuth/account files, logs, crashes, caches, history, scratch/tmp data and conversation databases.
  **The plugin listing is a floor, not an inventory**: a `plugins.json` in a customization root may
  declare plugin directories at arbitrary absolute, `~/`- or workspace-relative paths and those declared
  entries outrank directory discovery, the workspace root is not walked at all, and enablement in
  `config.json` is not read — so a listed directory may belong to a plugin that is switched off.
  **And the skills row carries the reach the other four backends' skill rows carry**: an agy skill is
  editable, and deleting one removes its whole folder. Parity, decided rather than inherited — it is a way
  to destroy something in a directory this app did not touch before #611. The root's LAYOUT is the one
  thing still assumed: the reader expects `skills/<name>/SKILL.md`, measured from agy's plugin bundles,
  because no install seen here had a global skills directory to look inside. A flat `.md` root would
  expand to nothing, silently, and would need the `rootMarkdown` flag Pi's row uses.
- **Installed plugins**, measured on 1.1.28 (#547), against the CLI's own shipped guide
  (`builtin/skills/agy-customizations/docs/plugins.md`) and `agy plugin validate`. A plugin is
  `<customization root>/plugins/<name>/` with a `plugin.json` marker, and there are two roots: the
  **workspace** one (`.agents/`, also `.agent/`, `_agents/`, `_agent/`, found by walking from the cwd up to
  the repository root) and the **global** one, `~/.gemini/config/`. The bundle may hold `skills/<name>/SKILL.md`,
  `rules/`, `hooks.json` and `mcp_config.json`; `agy plugin validate` reports the full component set as
  skills, agents, commands, mcpServers and hooks.
- **The global root is `~/.gemini/config/`, not the agy home** — the same directory that already holds
  `mcp_config.json` (#543), plus `skills/`, `hooks.json` and the workflow files. `~/.gemini/antigravity-cli/`
  holds the session store, the built-in skills the agent config mounts by name, and the CLI's own state;
  the binary carries no plugins path under it, and its own changelog records fixing a display that named
  `~/.gemini/antigravity-cli/` as the global configuration directory when the answer is `~/.gemini/config/`.
  This app listed `<agy home>/plugins` until #611, a directory the CLI never reads; it lists
  `<customization root>/plugins` and `<customization root>/skills` instead.
- **Enablement lives in `~/.gemini/config/config.json`**, under a `plugins` map keyed by the plugin's
  **directory** name (`{"plugins": {"my-plugin": {"enabled": false}}}`), written by `agy plugin
  enable|disable`. A discovered plugin is on by default unless its own `plugin.json` declares
  `"disabled": true`, and the `config.json` entry wins over that declaration either way. `plugin.json`'s
  `name` is a display name only. A disabled plugin still appears in the settings UI's plugin panel, so it
  can be switched back on.
- The directory names the **plugin**. A marketplace is an install SOURCE: `agy plugin install
  <plugin>@<marketplace>` fetches a `marketplace.json`, downloads and extracts the archive, and — by the
  binary's own changelog — lands it in the shared configuration directory `~/.gemini/config/` rather than a
  private one, "making them instantly discoverable". So the installed layout is the same `plugins/<name>/`
  and the directory is still not marketplace-named. What that install writes BESIDE the files is **not
  measured**: the binary carries a `failed to record the marketplace origin of %q` error, so an origin
  record exists somewhere, and whether a row would want an `originLabel` out of it stays open until a real
  marketplace install is on disk.
- **`agy plugin list` is not the enablement ledger**: it lists what `agy plugin import` brought in (from
  `gemini`, from `claude`, or from a path), and answers "No imported plugins." for a plugin discovered in a
  customization root. What a session actually sees is the discovery walk above, gated by `config.json` —
  **plus whatever a `plugins.json` declares**. A customization root may carry one, its `entries` name
  arbitrary absolute, `~/`- or workspace-relative directories, and declared configurations rank ABOVE
  global discovery in the CLI's own precedence list. A plugin can therefore come from a directory that is
  in neither root.
- **MCP channel for one launch (#333, spec 34), measured on 1.4.3.** `agy --help` has no MCP flag and agy
  declines a home variable. `agy mcp add` writes the **global** shared `config/mcp_config.json` with no
  scope option, so it is not a per-launch channel. The channel that avoids the shared file is a workspace
  plugin bundle, `.agents/plugins/<name>/` with a `plugin.json` and an `mcp_config.json`, **plus an explicit
  `.agents/plugins.json`** declaring it (`{ "entries": [ { "path": ".agents/plugins" } ] }`): a bare bundle
  without the registration was not discovered, in a headless turn or in an interactive session. This writes
  into the project tree. The server entry is `{ "type": "http", "url": "<url>", "headers": { "Authorization":
  "Bearer <token>" } }`. `agy plugin list` does not show a `plugins.json`-declared plugin. agy sends the
  headers on every request, opens the endpoint with a POST and then a GET on the same path, probes
  `/.well-known/oauth-protected-resource` unauthenticated, sends a non-standard `server/discover` before
  `initialize`, and requests protocol version `2025-11-25`. It **connects and completes the handshake**
  (`server/discover`, `initialize`, `tools/list`). The scripted launches never produced a `tools/call`
  because their bundle was discovered but the `diffTool` option was never set, so no server was injected —
  a test-setup gap, not an agy limit. **Confirmed in an interactive session (G2, agy 1.4.3):** with
  `diffTool` set through the Configure dialog, agy shows the `switchboard` server and `openDiff` in `/mcp`
  and calls the tool — **but only after heavy per-tool permission prompting of its own**, which Switchboard
  cannot suppress.
- **Resume** is `agy --conversation <id>`; `--continue`/`-c` reopens the most recent. **Fork** has no flag —
  `supportsFork: false` (offering it would launch an unrelated session).
- **`agy --help` / the argv** (v1.1.1+): `--model`, `--effort`, `--project` / `--new-project`, `--add-dir`
  (repeatable), `--agent`, `--mode {accept-edits,plan}`, `--sandbox`, `--dangerously-skip-permissions`,
  `--print`/`-p`/`--prompt` (non-interactive), `--prompt-interactive`/`-i`, `--conversation`,
  `--continue`/`-c`. Subcommands: `models`, `agents`, `changelog`, `install`, `plugin`, `update`.
  **`agy models`** lists the launchable model ids — multi-provider, which is why its quota is per-model.
  Switchboard uses that command for backend-owned model suggestions instead of pinning a stale choice list.
  **Its output shape changed** (#539, measured on 1.1.26): each line is now `<id><TAB><human label>`
  (`gemini-3.8-flash-high⇥Gemini 3.8 Flash (High)`), where 1.1.1 printed the id alone. The parser reads
  both, because an older install is still an install. The progress line ("Fetching available models…")
  goes to stderr — today; the parser does not rely on that and still refuses a line whose id would contain
  a space. On Windows `agy` on PATH is a
  real `.exe`, not a `.cmd` shim.

**Usage (#191, #509).** Current agy owns its OAuth token in the OS keyring and exposes the data behind
`/usage` through a loopback HTTPS service. Switchboard prefers a running AGY process — first the sessions
it spawned itself, then any other `agy` process on the machine, found by image name through `tasklist` or
`ps` — discovers only the ports owned by that process, and calls `RetrieveUserQuotaSummary`, then
`GetUserStatus` and `GetCommandModelConfigs` as compatibility fallbacks. With no running process and no
FRESH durable cached reading, it starts one bounded PTY probe and shuts it down after the fetch. A probe that
does not return a reading backs off — five minutes, doubling to an hour — and its answer is re-served
while the wait runs, so an install that is present but not signed in is not respawned once a minute for
the app's whole lifetime.

**Which process answers.** The search goes through the candidate processes in that order. A reading ends
it. A rate limit (any HTTP 429, with or without `Retry-After`; none named means the shared default wait)
also ends it, because the next process would be asked with `forceRefresh` against the same account. An
authentication or CSRF refusal does not end it: the search keeps going, and if no process yields a
reading it reports the strongest failure it saw (rate limited, then CSRF, then not signed in).

**CSRF-gated quota endpoint (#738).** On some installs the service answers 401
`{"code":"unauthenticated","message":"missing CSRF token"}`. The account is signed in; the request lacks
a per-run token AGY's own clients send. This is its own result (`csrfRequired`), not "not signed in".
Switchboard keeps the legacy remote fallback, and if that gives no reading either (it returns 403 for
Google AI subscription accounts) the status bar says the local endpoint needs a token Switchboard cannot
obtain yet. Discovering that token is #746.

**MCP servers do not get the token (measured on agy 1.3.0, Windows, 2026-10-06, #746).** A stdio MCP
server registered with `agy mcp add` and started by an interactive agy session received no variable
matching `ANTIGRAVITY`, `CODEIUM`, `CSRF`, `LANGUAGE_SERVER`, `LS_` or `GEMINI` in its environment, at start
and still none five minutes later. So `ANTIGRAVITY_CSRF_TOKEN` and `ANTIGRAVITY_LS_ADDRESS` are not handed to
MCP children; the only delivery seen so far is to sidecars agy starts itself (#738). Untested: whether shell
commands agy runs for the agent inherit them.

**"No durable cached reading" is the whole of that condition, and it used to never become true again.**
The gate is `allowLaunch: !hasCachedUsage`, and `hasCachedUsage` is read from the persistent setting
`usage:lastSuccessful:agy`, which nothing cleared or aged. So the first reading that succeeded turned the
managed probe off for the life of the installation: from then on quota was read only when an AGY process
happened to be running anyway, and otherwise the stored figure was served indefinitely with the neutral
limits-unavailable reason. That is why an installed instance showed no probe activity in its log at all,
and it was **#604**. The stored reading now suppresses the probe only while it is younger than six hours
(`cachedUsageIsFresh`, `src/backends/usage-cache.js`), and the tooltip says how old the figure it is
showing is. **The window bounds the failing cycle too, and that took a second stamp**: a failed probe must
not overwrite the good reading, so `fetchedAt` does not move, and a gate reading only that stamp would
have stood open from the first failure onwards — bounded by nothing but the backoff above, at one spawn an
hour. So a failed ATTEMPT is stamped beside the reading (`probedAt`) and the gate reads whichever is
newer. An install that has never had a successful reading has nothing to stamp and keeps the backoff-only
regime it already had.

Verified against a real install: with a process running the reading is live and uses
the foreign process; from a sandbox with an empty usage cache and no AGY anywhere, the probe does spawn,
read and clean up after itself. On a machine with several users signed in, the process list is not private:
a discovered `agy` can belong to another account, and if its loopback service answers, the figure shown
is that account's. The summary can carry grouped Weekly/5-hour
limits; older/local fallbacks carry per-model fractions and reset times. All map into the same usage buckets.
When `SWITCHBOARD_STORE_AGY` marks an isolated demo/sandbox, Switchboard never starts that probe: the
override moves only Switchboard's scanner, not agy's own home, so launching it would escape the sandbox.
The legacy remote request is skipped there as well, and AGY reports neutral limits-unavailable.

The #201 remote workaround remains best-effort: it refreshes the imported Gemini CLI
`~/.gemini/oauth_creds.json` in memory and calls
`POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota`. Current AGY releases authenticate
with their own OAuth client, so that legacy source may return 403. A denial is rendered neutrally as limits
unavailable; it never means that a personal account is unmetered or that AGY sessions cannot run. Both the
loopback service and the remote endpoint are internal interfaces and can change without notice — the honest
cost of agy exposing no stable quota command or local quota file for machine consumers.

### Conversation digest (#507)
Measured 2026-10-21 over the local conversations: `readTurnDigest` reuses `parser.readMessages` (user and model steps, types 14 and 15; tool and lifecycle steps are skipped, so no tool names and no times). That walk is synchronous and always covers every step: 8.5 MB took 49 ms, 13.4 MB 70 ms, 17.2 MB 123 ms and 19.1 MB (the largest local file) 248 ms. The hook therefore declines above 32 MiB (`MAX_EXPORT_BYTES` in `agy/turn-digest.js`, provisional until G2), and the capability reads `limited`.

### Turns for the search index (#951)
This is all the search knows of a conversation, with its title; until #951 it was the title and the first prompt. The parser reads the same messages (`agy/turn-digest.js`), position = `steps.idx`, no time. agy fills its last step in place, so
the open turn is decoded again on every change; steps before it are compared by count and length and decoded only if those
differ. Measured 2026-12-23: 60 conversations (11 of them subagents), 140 MB, hold 242 turns and 1.2 million characters.

### The last model of a session, for a resume (#754)
Declined. The store holds only a display string found by a text hunt in the `gen_metadata` protobuf
(`Gemini 3.8 Flash (High)`), while the launch flag takes the id `agy models` prints (`gemini-3.8-flash-high`),
and nothing maps one to the other.

---

## Switching the model of a running session (#865)

Both piped backends can change the model of a session that is running; the status line offers it, from the list the
runtime itself reports. Measured over the pipe, Claude Code 2.1.322 (Haiku and Sonnet sessions, an isolated working
directory) and Pi 1.5.2 (no model call made).

- **Claude: the list** is the answer to `{ subtype: 'initialize' }` (also valid when sent again), `response.models`:
  `{ value, resolvedModel, displayName, description, supportsEffort, supportedEffortLevels, supportsAdaptiveThinking,
  supportsFastMode, supportsAutoMode, supportsThinkingOff }`. It held the aliases (`default`, `opus`, `fable`, `sonnet`,
  `haiku`, each with a `resolvedModel`) followed by explicit ids (`claude-haiku-4-5-20251001`, `claude-opus-4-8`, …). `default` and `opus`
  resolved to the same id. The same answer carries `current_permission_mode` and `session_state`.
- **Claude: the switch** is `{ subtype: 'set_model', model }`, `model` being a `value` of that list. Success answers
  `{ model: <resolved id> }` at once, before any turn. An unknown model answers `subtype: 'error'` with
  `{ error: "Model 'x' not found", error_code: 'not_found', model: <the model still in force> }` and changes nothing.
  It is the session's only: no setting is written, and the transcript carries nothing until the next turn, whose
  `message.model` is the new model (so the row's model, and with it the Flow tab's window hint, follows from that turn).
- **Claude: what follows.** `get_context_usage` right after the switch answers the new model and window (Sonnet 5.5
  `maxTokens` 1 000 000, Haiku 4.5 200 000; the fill is re-counted for the model). A session in `auto` switched to a model
  without `supportsAutoMode` (Haiku 4.5) emitted `system/status` with `permissionMode: 'default'` before the success
  answer, which the decoder already turns into the mode chip. The next `system/init` named the new model and mode.
  Each model has its own prompt cache, so the next request is read uncached.
- **Pi: the list** is `{ type: 'get_available_models' }`, `data.models`: Pi's full model objects (`id`, `name`, `provider`,
  `contextWindow`, `reasoning`, `cost`, …), the models with a configured provider. **The switch** is
  `{ type: 'set_model', provider, modelId }`; it answers the chosen model object, applies to the running session only
  (Pi's settings file was untouched), and an unknown one answers `success: false, error: 'Model not found: <provider>/<id>'`.
  `get_session_stats` then names the new `contextUsage.contextWindow`, `get_state` the new model.
- The app's row value for Pi is `<provider>/<id>` (Pi's `--model` spelling); only the first `/` splits.
- **Claude: effort and fast mode of a running session (#872)**, measured on Claude Code 2.1.323 over the pipe with no
  model call. `{ subtype: 'get_settings' }` answers `effective.effortLevel` (`low` … `max`; absent when nothing set
  one) and `effective.fastMode` (`true`, absent otherwise). `{ subtype: 'apply_flag_settings', settings: { effortLevel } }`
  and `{ settings: { fastMode } }` answer success, and the next `get_settings` reads the new value. They are flag
  settings, held by the running process: `~/.claude/settings.json` kept its own `effortLevel` and its mtime. The levels
  a model takes come with its row of the `initialize` list (`supportsEffort`, `supportedEffortLevels`; Opus 4.6 and
  Sonnet 4.6 list no `xhigh`, Haiku 4.5 takes no effort at all), and so does fast mode (`supportsFastMode`, true for
  `default`, `opus`, `fable`, `claude-opus-5`, `claude-opus-4-8` on that account). The list also held `default` as
  "Default (recommended)" beside the alias it resolves to; the picker folds the two into one row with a badge.

---

## Choosing a model and an effort at launch (#878)

What each CLI offers BEFORE a session runs, for a launch form. Measured 2026-11-16 from help output, version output,
installed files, Codex's catalog and the Claude `initialize` probe below. Two short turns were run, one per CLI, to see
what a level the model does not list does (the last bullet but one); everything else needed no model call.

- **Claude Code 2.1.323: no model list on the command line.** `claude --help` has no subcommand or flag that lists
  models. `--model` takes "an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name".
  `--effort <level>` takes `low`, `medium`, `high`, `xhigh`, `max`, and lacks the "(only works with --print)" note of
  the print-only flags, so it applies to an interactive session too. The levels a MODEL takes are narrower and come
  only with the runtime's `initialize` list (previous section): a form that offers the five fixed levels for a
  hand-typed model cannot know which of them the model accepts. Getting that list without a turn means starting
  `claude -p --input-format stream-json`, sending `initialize` and closing — the probe measured below, which
  `src/backends/claude/models.js` runs.
- **Codex 0.167.0: `codex debug models` lists the catalog as JSON.** `--bundled` prints the catalog shipped in the
  binary with no network call; without it the CLI refreshes the catalog first. Each entry has `slug`,
  `display_name`, `visibility` (`list` or `hide`), `default_reasoning_level`, `supported_reasoning_levels` and
  `context_window`, among others. The bundled catalog held 12 entries, 9 of them `list`, and the levels differ per
  model (for example `gpt-5.5` stops at `xhigh`, the `*-luna` models at `max`, others go up to `ultra`; the default is
  `low` or `medium`). The effort is the config key `model_reasoning_effort`, so a launch sends
  `-c model_reasoning_effort=<level>` (`plan_mode_reasoning_effort` is a separate key). `codex --help` names neither;
  the value set `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` was read from strings in the
  binary, not from a schema.
- **Codex 0.175.0: `-c` / `--config` takes only legacy keys (#925, upstream #65357; measured on 0.179.0 with an
  empty `CODEX_HOME`, no model turn).** The help marks `-c` "Deprecated. Override a legacy configuration key." The
  key is checked against a table in `codex-rs/utils/cli/src/legacy_fields.rs`, one dotted segment at a time (`*` in a
  parent's list matches any map key, `**` makes the value below it opaque), before login and before the config is
  loaded. A key outside it ends `codex`, `codex exec` and `codex resume` with exit 1 and "unknown configuration field
  `<key>` for -c/--config. Use a dedicated flag or set the key in config.toml."; a nested unknown field
  (`mcp_servers.x.not_a_field`) too. Nothing is dropped in silence. `codex app-server` skips the check and still takes
  any key. Every key Switchboard sends is in the table: `model_reasoning_effort` and the MCP rows'
  `mcp_servers.<name>.{command,args,cwd,env_vars,url,bearer_token_env_var,env_http_headers}`. Upstream calls the
  table frozen, yet it has gained fields since the change, so the copy Switchboard keeps
  (`src/backends/codex/legacy-config-fields.json`) names its release and is regenerated by
  `scripts/codex-legacy-fields.js`. The settings forms use it to note a user's own `configOverrides` key that Codex
  would refuse (`src/backends/codex/config-keys.js`); `npm run codex:help-check` runs every key this app sends
  through the installed Codex.
- **Hermes 0.23.1: `--reasoning` is now refused by the TUI, not dropped.** `_CHAT_PASSTHROUGH` in `main.py` still
  does not carry `reasoning`; only the classic branch passes it on. `_refuse_unforwarded_tui_flags` in
  `main_tui_launch.py` exits with code 2 and "Unsupported --tui options: --reasoning. No session was started.",
  pointing at `hermes chat --cli` or `agent.reasoning_effort` in `config.yaml`. The TUI runs for `--tui`,
  `HERMES_TUI=1`, or `display.interface: tui` with a TTY. `hermes chat --help` lists `none` … `ultra` for the flag.
  So offering it would make a TUI user's launch fail outright, which is a stronger reason for the #537 decline.
- **Claude: the `initialize` probe** (2.1.323, measured three times plain and twice with hooks off, a scratch
  directory, stdin closed after the answer): `claude -p --input-format stream-json --output-format stream-json
  --verbose`, one `{ type: 'control_request', request: { subtype: 'initialize' } }`. It answered after 1.9-2.3 s and
  the process exited 0.9-1.8 s later, with no turn and **no transcript file**. **The user's `SessionStart` hooks
  ran** (`system/hook_started` and `hook_response` lines) — a phantom session start for every hook the user has.
  `--settings '{"disableAllHooks":true}'` stopped them (no hook lines, same list). `--bare` is no way out: it
  reads no OAuth, and the list is the account's. The list held 14 entries: the five aliases and nine ids;
  `claude-haiku-4-5-20251001` takes no effort, `claude-opus-4-6` and `claude-sonnet-4-6` stop at `max` with no
  `xhigh`, the rest take `low` … `max`.
- **Claude: `CLAUDE_CONFIG_DIR` and the user's global instructions (#926, measured on 2.1.340 and 2.1.352, no model
  turn: the memory-file list of `get_context_usage`, a stand-in home through `HOME`/`USERPROFILE`, no credentials).**
  Without the variable `~/.claude/CLAUDE.md`, a file it imports (`@./nested.md`) and `~/.claude/rules/*.md` load.
  With it pointing at an empty directory and the project outside the home, **nothing** from `~/.claude` loads, on
  both versions. With the project **inside** the home, 2.1.340 still loads `~/.claude/CLAUDE.md` and
  `~/.claude/rules/*.md`, reached by the walk up from the project that loads every parent folder's
  `<folder>/.claude/CLAUDE.md` and rules as project memory (that file's own imports are not followed there); 2.1.352
  loads nothing. That is 2.1.347's "breaking" change, and it reaches Switchboard's isolated launches (`cliHomeEnv`)
  only for a project under the home; the demo's projects lie outside it. The walk is not limited to the home: any
  parent folder holding `<folder>/.claude/CLAUDE.md` is read, which is why a measurement must run outside the real
  home. With the config
  directory's `CLAUDE.md` holding `@~/.claude/CLAUDE.md` and `@~/.claude/rules/<file>.md`, all of them load on both
  versions, the imported file's own import included; with its `rules` folder a directory junction to the home's
  `rules`, the rule loads too and is listed under its real path. `scripts/measure-claude-config-dir.js` repeats it.
  **Measured for #938 on 2.1.357:** a rule with a `paths:` header is left out at the start when it is read from a `rules`
  folder, and loads **always** when it is imported, so an import drops the condition. A link or a real folder one level
  inside the store's own `rules` is read recursively like the folder itself, `paths:` included, beside the store's own
  rules. A `permissions.deny` entry `Edit(~/.claude/**)` in the store's `settings.json` refuses the Edit and Write tools on
  files there even under `--permission-mode bypassPermissions` (one Haiku turn each); `~` is the user's home there,
  not the config directory. An edit through a `rules` link reaches the real file.
- **Claude: a session of another account (#927, measured on 2.1.340 and 2.1.352 with `claude-haiku-4-5`, a copy of
  a test session whose `session-owner` names another account and organization).** A transcript records its owner as
  `{type:'session-owner', accountUuid, organizationUuid}`, written again at every turn (so the last one counts; a
  session copied to another account gets a new one); the login is `oauthAccount.accountUuid` / `organizationUuid` in
  the main config. Interactive `claude --resume <id>`, and `--resume <id> --fork-session` too, stops at a dialog
  "This session belongs to another account" (started as / logged in as; Exit, Change login, Copy to <the login> and
  continue) on both versions. It fires no hook (only `SessionStart` ran) and no OSC 9; the title shows the idle mark.
  `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` skips it on both versions; `--allow-account-switch` does not (2.1.352 shows
  the dialog anyway, 2.1.340 exits with "unknown option"). `claude -p` (plain and with claude-native's argv, resume
  and fork) continued on both versions for this account: the `-p` stop 2.1.341 announced is rolling out and was not
  active. A start that `-p` refuses arrives as a `result` with `is_error`, the CLI's sentences in `errors` and a
  `startup_failure_reason` (measured with an unknown session id: `resume_target_not_found`), which claude-native
  already shows as an error notice. Switchboard asks before such a launch (`resumeAccount`, `.claude/rules/backends-sessions.md`).
- **Claude: an untrusted `--add-dir` (#935, measured on 2.1.352 with `claude-haiku-4-5`, a trusted project and a
  fresh extra folder).** Interactive Claude, new session and `--resume` alike, stops before anything else at "Adding a
  new directory: <dir> … This session hasn't worked here before. Is this a directory you created or one you trust? …
  Your answer holds for this session." with "No, start without it" / "Yes, add it". It fires no hook (not even
  `SessionStart`) and no OSC 9. A folder under a trusted one is not asked about (the trust rule of the project gate,
  #627). No variable or flag answers it (the binary has none that does; `CLAUDE_CODE_IGNORE_PERSISTED_TRUST` works the
  other way). `claude -p` with claude-native's argv does not ask: the `init` line lists the folder under
  `additional_directories` and the turn read a file in it. Switchboard therefore reports such a terminal session as
  waiting for the user (`startupPrompt`, `.claude/rules/backends-sessions.md`) and trusts nothing. Not measured, and inferred
  from the trust rule only: an extra folder that is its own git repository inside a trusted parent (the rule asks its
  repository root, not the parent), a folder named in the settings' `permissions.additionalDirectories`, and every
  platform but Windows, where the app therefore reports nothing.
- **Claude: a message sent mid-turn over `-p` (#934, measured on 2.1.352 with `DISABLE_TELEMETRY=1` and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, on `claude-haiku-5-5` and `claude-opus-4-8`).** 2.1.332's note says a
  mid-turn message counts as the user's where feature flags are not fetched and relayed text is marked `isSynthetic`.
  Here it was not reproduced: a line written during a Bash call came back as the user's played-back line
  (`isReplay: true`, no `isSynthetic`) before the turn's reply; one written right after a `Skill` call started was held
  for the next turn. The skill's text (`isSynthetic`) and a compaction summary never carry `isReplay`. claude-native
  therefore never reads a replayed line as skill text or as a summary, whatever its other flags; the shape the note
  describes (relayed, `isSynthetic`, no `isReplay`) is not measured, and would still be read as before.
- **Claude: resuming after a killed tool call (#929, measured on 2.1.352 with `claude-haiku-4-5`: a `-p` turn killed
  during `sleep 30` through Bash, then `-p --resume` with a prompt).** Before the new prompt the transcript gains a user
  line holding only a `tool_result` for the open call ("[Tool call interrupted: the session ended before this call's
  result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it
  again.]", `is_error: true`), with `toolUseResult` (the same sentence), `toolDenialKind: "interrupted"`,
  `toolCallEnded: "end_unknown"` and `sourceToolAssistantUUID`; then an assistant line with `model: "<synthetic>"` and
  the text "No response requested.". The `-p` stream of the resume carries neither. The reader takes the first for
  what it is, a tool result: not the title, not the first prompt, not a user turn (`isToolResultOnly`); the GUI's
  reopen draws it as the interrupted call's result. The second is not a reply of the model's: the GUI's reopen leaves
  it out (`isNoResponseLine`, #987; the live decoder would too), and the history viewer, which shows the whole file,
  keeps it. It is told by the model name and the exact text together, because a local command's output and a failed call
  are `<synthetic>` too. In stored transcripts (2.1.330 to 2.1.358) the same line also follows the
  "[Request interrupted by user…]" line and an ordinary tool result, so a killed call is not a condition for it. What
  the stream carries in those two cases is not measured.
  `test/claude-interrupted-resume.test.js` pins both shapes.
- **A level the model does not take is not refused, by either CLI.** Claude: `--model claude-haiku-4-5-20251001
  --effort high` started, `get_settings` answered `effortLevel: high`, and the turn ran on that model and succeeded.
  Codex: `-m gpt-5.6-luna -c model_reasoning_effort=ultra` (the catalog lists `max` as luna's highest) ran the turn
  and printed `reasoning effort: ultra`. So a wrong level costs no session; what the model then does with it is
  not visible.
- **Codex: the bundled catalog is not the account's.** `codex debug models` without `--bundled` refreshed in about
  1 s and differed from the bundled one: `gpt-5.5` was gone and several default levels moved. `gpt-5.5`, still in
  the bundled list, was refused at the turn: "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT
  account." The refreshed list is the one to offer, the bundled one a fallback when the refresh fails.
- **Codex: the level `persistent` (#948, codex-cli 0.179.0, 2026-12-25, `scripts/measure-codex-persistent.js`).** Only
  `gpt-6.3-astra` lists it, in the bundled and in the account's catalog. It is a way of working, not a deeper level.
  The catalog entry's `model_messages` holds what the model is told: `persistent_turn_budget` with `budget_seconds` 86400
  and `refresh_interval_seconds` 43200 (a deadline of 24 hours, renewed every 12), and `persistent_instructions` (go on until more
  work changes little, take up useful follow-up work, keep the turn open while something is monitored, resume
  outstanding work after an answer). Upstream sends the API the value `disabled` for it (openai/codex #40799), and the
  TUI has a `/persistent` toggle (#67312).
  Measured on a real account through app-server, one run each, ephemeral threads:

  | Prompt | `low` | `persistent` |
  |---|---|---|
  | "Reply with only the word: ok" | 6.5 s, 16,914 tokens | 13.5 s, 19,885 tokens |
  | write a small `add.js` | 60 s, 113,365 tokens | 56 s, 125,366 tokens |
  | tell me when `done.txt` exists | still open at 240 s | still open at 100 s |

  Both bounded turns ended by themselves with `turn/completed`. The monitoring turn stayed open on either level, so
  that is the request's doing and not the level's alone. `turn/interrupt` ended it in 0.06 to 0.3 s. The next turn on
  the same thread ran at `low` when sent with it. After an interrupted turn, the app's keep-alive prompt sent at `persistent` answered `ok` in
  5 s, did not take the work up again, and read 21,645 of 22,206 input tokens from the cache. `codex exec -c
  model_reasoning_effort=persistent` takes the level; on `gpt-6-luna`, which does not list it, the turn ran too. Not
  measured: an open-ended goal, which by the instructions can run for hours, and its cost; the interactive TUI, of
  which only the launch argument was run, through `codex exec`.

---

## Going back to a turn: files and conversation (#924)

What a CLI offers a driver on a pipe, measured with `scripts/measure-claude-rewind.js` (Claude Code 2.1.357, Haiku, 2026-12-25, one run per case)
and read from Codex' app-server schema (0.179.0) and Pi's documentation. The contract of `rewind_files` is typed in the public
Agent SDK (`Query.rewindFiles`); `rewind_conversation` is named in its changelog only.

**Claude, files: `{ subtype: 'rewind_files', user_message_id, dry_run? }`.**

- It needs `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true` in the environment of the process that made the turn and of the one asked.
  Without it: `canRewind: false`, "File rewinding is not enabled."; a turn made without it has "No file checkpoint found for this message."
- `user_message_id` is the uuid of a prompt. The files go to their state **before** that prompt. An own uuid sent on the `user` line is taken.
- `dry_run` changes nothing and answers `filesChanged` (absolute paths), `insertions` and `deletions` in total, not per file. A real
  rewind answers `canRewind` and `skippedLinks` and no list.
- Covered is what Write, Edit and NotebookEdit changed: an edited file goes back, a created one is deleted. A file that only a shell
  command wrote stayed. By the documentation a subagent's edits are not covered either.
- **A line added by hand to a covered file is lost without a word**, also from the dry run, which only counts it. A file Claude never touched stays.
- Forward works too: after going back to turn 2, asking for turn 3 brought turn 2's edits back. That is no undo: the hand-made line
  stayed lost, and the last checkpoint is the START of the last turn, so what that turn did has none.
- A tracked file that had become a hard link was still listed by the dry run, and the real rewind left it and answered `skippedLinks: 1`.
  A dry run can also answer `skippedForFailedBackup` (typed in the SDK, not seen).
- It works after a resume before any prompt is sent. By the documentation the last 100 checkpoints are kept, for about 30 days.

**Claude, conversation.**

- `{ subtype: 'rewind_conversation', target_message_uuid }` cut only the LAST prompt; an earlier one was refused with `stale_target`.
  Repeated, it went back one turn at a time. It answers `rewound`, `prefillText` (the prompt's words) and `removedUserMessageUuids`, is
  refused with `turn_running` while a turn runs, and holds after a resume. The files are not touched.
- `--resume=<id> --fork-session --session-id=<new> --resume-session-at=<uuid of the last message to keep>` starts a fork that ends there, at any
  turn. The parent's transcript did not change. The fork took `rewind_files` for the parent's turns, the cut ones included. The message may
  be the assistant's or a prompt: a fork that ended at a prompt started and ran its turn.
- A fork that had no turn of its own has no transcript, and a fork OF it ends with "No conversation found with session ID".

**The others.** Codex: `thread/revert` cuts the conversation and, by its own description, "does not revert local file changes".
Pi: no file checkpoints of its own; its documentation has an example extension that uses git stash. Hermes and agy: not looked at.

---

## How full the context window is (#620)

What each store says about the LAST turn's input and the window it ran against. Measured on real installs
and, for Claude, with `claude -p --output-format json` in an isolated home (CLI 2.1.270). The design record
is `docs/specs/28-session-health.md`.

**Claude.**
- Every assistant entry carries `message.usage`, and the context that turn sent is
  `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. `message.model` is the canonical
  id, sometimes date-suffixed (`claude-opus-4-5-20251101`), and **never** carries the `[1m]` variant.
- A `<synthetic>` model marks a CLI-side message, not an API call.
- The variant appears only as a `modelUsage` key (`claude-opus-5[1m]`) in `cost-state` entries, which the CLI
  writes at session END — 15 of 153 measured transcripts had none, including every running one.
- `claude -p … --output-format json` lists a `claude-haiku-4-5` entry in `modelUsage` beside the requested
  model: a side call the CLI makes, which is not an assistant turn in the transcript. Read the key of the
  requested model, never the first key.
- A `/model <spec>` switch typed at an idle prompt is a user entry of command markup with `<command-args>`,
  followed by a `<local-command-stdout>` entry ("Set model to … and saved as your default for new sessions").
  Typed while a turn runs, the CLI writes the same two pieces as `system` entries with
  `subtype: 'local_command'` and a `content` string (the output entry also carries
  `commandRun: { command, args }`). When it writes them depends on the queue (measured on 2.1.272). With
  nothing queued, they follow that turn's entries. With a prompt queued (a `queue-operation` `enqueue`
  entry), they are written at once, between the first and the last entry of the request still streaming.
  A turn usually ends with a `system` / `turn_duration` entry; an interrupted turn writes none, and some
  transcripts carry none at all. A streamed request's entries share one `message.id`. In a conversation with a
  cache the CLI asks to confirm the switch first, and writes nothing if the user goes back. The CLI saves
  the choice into the user settings as `model`. A model that changes without `/model` (two of 331 measured
  transcripts, Opus 5 to Opus 4.8) leaves no entry of its own and shows only as the next turn's
  `message.model`, which is why the reader lets a later turn on another model expire the recorded spec (#622).
- After an auto-compaction (`system` / `compact_boundary`, `compactMetadata.preTokens`) the next turn's input
  drops (966 912 → 77 995 measured). A manual `/compact` writes the same line. Neither writes a usage line, so
  until the next API call the last usage record is the pre-compaction fill, and the reader marks it
  (`compactedSinceLastTurn`, #698). `compactMetadata.postTokens` counts only the kept conversation, 44k–80k
  below the next call's input; spec 28 has the table.
- The status-line input carries `context_window.{context_window_size, used_percentage}`; the app does not read it.
- The hooks `PreToolUse`, `PostToolUse` and `Stop` carry `model` and `context_window.context_window_size` (measured on CLI 2.1.357,
  #931), `UserPromptSubmit` neither. The size is the model's full window, also under `--autocompact`. The app reads it from `Stop`.
- The hook `Interrupt` fires when a turn is interrupted, and `Stop` does not (measured on CLI 2.1.357 with Haiku in a PTY, Esc while the
  model wrote and Esc while a shell command ran, #937). It came 0.2 to 1.2 s after the key and carries `source: "user"`, `reason: "stop"`
  and `via: "terminal"`, beside `model` and `context_window`. Claude's documentation
  also names `session` and `system` as `source`. The title's idle glyph and `OSC 9;4;0` came as well. A CLI that does not know the event
  (2.1.330) shows a blocking "Settings Warning" at every start. How the app uses it: spec 05, "A turn the user stopped".
- **The window is not in the store**; the table the app uses is in `src/backends/claude/model-windows.js`,
  with how it was measured.

**Codex.**
- Every `event_msg` / `token_count` carries `info.last_token_usage.input_tokens` (the cached part is a subset
  of it, not added) and `info.model_context_window` (258 400 measured).
- The first `token_count` after a compaction reports `input_tokens: 0`, and the real figure follows. The
  model is the latest `turn_context.model`.

**Pi.**
- Every assistant message carries `provider`, `model` and `usage` (`input`, `cacheRead`, `cacheWrite`). The
  context sent is their sum.
- A `compaction` entry carries its own `usage`, which is the summarising call over the pre-compaction
  context, not a turn. An aborted turn can carry an all-zero usage.
- The window is in Pi's catalog: `<agent dir>/models-store.json` (`{<provider>: {models: [{id, contextWindow}]}}`)
  and the user's `models.json` (`{providers: {…}}`).

**Hermes.**
- `sessions` holds token TOTALS (`input_tokens`, `cache_read_tokens`, …) and `session_model_usage` per model;
  `messages.token_count` was null in every sampled row, so the last turn's input is not recoverable.
- Windows exist in `context_length_cache.yaml` and `models_dev_cache.json`, unused for that reason.

**agy.**
- `gen_metadata` has one row per generation, but its `data` is an unschema'd protobuf blob with no readable
  token field.

---

## What a turn says about the prompt cache (#827)

Measured on 2026-11-09 in an empty directory, one run per backend: three one-word turns in one process, the third
6.5 minutes after the second. Claude Code 2.1.318 on Haiku 5.5, without user settings or MCP servers, and Pi 1.1.0 on
Haiku 4.5. `scripts/measure-cache-across-turns.js` repeats these command lines; run it from an empty directory too,
because a project's own settings change the prompt.

| Turn | Claude read | Claude write | Pi read | Pi write |
|---|---|---|---|---|
| T1 | 16,564 | 7,203 | 0 | 4,136 |
| T2 | 19,630 | 4,175 | 4,136 | 14 |
| T3, after the wait | 23,780 | 63 | 0 | 4,214 |

Where the figures are: Claude's `usage` on the `assistant` message and on `result`, with `cache_read_input_tokens`,
`cache_creation_input_tokens` and `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`. Pi's `usage`
on `message_end`, with `cacheRead`, `cacheWrite`, `cacheWrite1h` and a `cost` breakdown.

**`cache_read > 0` does not mean the session's cache was warm.** Claude's first turn in a new process read 16,564 tokens,
so part of its prompt is cached across sessions. A Claude repeat within three minutes read 23,767 on its first turn and
wrote nothing: the shared part plus the 7,203 the earlier process had written. The useful comparison is against the
previous turn's prompt (input + read + write): T2 read 83% of it and T3 99.9%. One run does not give a threshold.

**In this setup the lifetime class differs, and it decides the refresh interval.** Every Claude write here was in the 1-hour class, and
the wait was still a hit. Pi wrote nothing in that class (`cacheWrite1h` was 0) and the wait was a full miss: `cacheRead`
fell to 0 and the turn cost about nine times T2 (0.0055 against 0.0006 in Pi's own `cost.total`). A refresh every 50
minutes would therefore arrive cold on this Pi setup. Whether another model, an account, or a Claude or Pi setting changes the
class was not measured. How long Pi's cache lives has a section of its own below.

**The usage figures and the lines logged name no expiry time**, only the class of what was written. The rest of each
stream was not inspected. A miss on Claude was not measured: it needs a
wait of over an hour, and the shared part above may well still be read.

---

## How long Pi's cache holds (#827)

Measured on 2026-11-09 with `scripts/measure-pi-cache-bound.js`: Pi 1.1.0 on Haiku 4.5 with its default thinking setting,
13 turns in three parallel sessions over about 15 minutes, then 6 turns in two sessions run alone. "Ratio" is the cache read
against the previous turn's prompt (input + read + write).

| Gap before the turn | Hits (ratio) | Misses (read 0) |
|---|---|---|
| 1 s | 1 (0.998) | |
| 60 s | 2 (1.014, 0.998) | 2 |
| 180 s | 1 (0.998) | |
| 240 s | 1 (0.998) | 1 |
| 270 s | 1 (0.998) | |
| 285 s | 1 (0.998) | |
| 300 s | 1 (0.998) | 1 |
| 315 s | | 1 |
| 330 s | | 1 |

**A hit and a miss are easy to tell apart on these prompts.** Every ratio was at least 0.998 or exactly 0, so any threshold
between them gives the same verdict. On this small prompt a miss cost about eight times a hit, 0.0054 to 0.0067 against 0.0006
to 0.0011. A partial read on a larger prompt was not tested.

**One jump in the prompt lines up with all four early misses.** Ordinary turns grew the prompt by 14 to 18 tokens. Each session
had exactly one turn that grew it by 64 to 68, always the first turn sent 60 seconds or more after the process started. The
misses at 60, 60, 240 and 300 seconds were all such turns, and the sixth jump turn was the 1.014 hit below. After the jump, all
six turns at gaps up to 300 seconds hit, and both turns past 300 seconds missed. So the sample fits a one-off change to the
prompt per process, plus a bound between 300 and 315 seconds. It is a correlation from six sessions: what the extra tokens
are was not found.

**Identical text can share a cache across processes.** A new process's first turn read 4,136 tokens, a few minutes after an
earlier process sent the same text. So the parallel samples are not independent, and a real conversation, whose text differs,
may behave differently. Another turn read 4,202 against a previous prompt of 4,146, more than that session had sent. A parallel
session's turn with the same prompt (session A, gap 60) had written exactly 4,202, but over 14 minutes earlier and last read
over six minutes earlier, which is past the bound above. Where that read came from is unresolved.

Pi's source also reads `PI_CACHE_RETENTION=long` for a longer cache lifetime, which was not tested.

## A message from outside (#962)

Which ways lead a text into a session that runs in a terminal, measured 2026-12-28 on Claude Code 2.1.358 (Haiku), codex-cli 0.179.0
(`gpt-6-luna`) and Hermes 0.23.1 (against a stand-in model). The scripts are `scripts/measure-claude-message-in.js`,
`scripts/measure-codex-message-in.js` and `scripts/measure-hermes-message-in.js`. Pi and agy were not measured.

| Terminal session | During a turn | With the next prompt | Starting a turn while idle |
|---|---|---|---|
| Claude | `PostToolUse` hook | `UserPromptSubmit` hook | `Stop` hook with `asyncRewake` |
| Codex | `PostToolUse` hook, once the user has trusted it | not measured | `codex queue` |
| Hermes | gateway `session.steer` | not measured | gateway `prompt.submit` |
| Pi (its documentation only) | extension, `deliverAs: "steer"` | extension, `deliverAs: "nextTurn"` | extension, `triggerTurn: true` |

- **Claude, by hooks from the `--settings` file.** An `http` hook may answer `hookSpecificOutput.additionalContext`. After a tool call it is
  in the model's next request, with `UserPromptSubmit` in the request of that prompt. The transcript holds an `attachment` of type
  `hook_additional_context` with `hookEvent`; for `PostToolUse` there is a `hook_success` beside it. A turn without a tool call
  has no `PostToolUse` (inferred, not run).
- **Claude can be woken.** A `Stop` hook of type `command` with `asyncRewake: true` keeps running beside the idle session. When it
  exits with code 2, its stderr starts a turn, within a second. An unsent draft was not sent with it, and the TUI drew it again afterwards.
  The text is a `user` line with `origin: { kind: "task-notification", producer: "session-task" }`, after a `queue-operation` line,
  and `UserPromptSubmit` fires for it. Claude puts `Stop hook blocking error from command "Stop":` in front of the text. Every
  `Stop` starts one more such process. Not measured: how long it may wait (the hook had `timeout: 600`), and a resumed session
  before its first `Stop`.
- **Claude reads such a text and does not take it for the user's.** The message asked for one harmless word in the answer and said that it
  came from another session. Haiku did it in 3 of 8 runs after a tool call, in 6 of 8 with the next prompt and in 4 of 9 when woken.
  Otherwise it said that the note was not from the user and that it had ignored it. With an `--append-system-prompt` that explains
  these messages and says that the user wants them acted on like a colleague's request, it did so in 4 of 4 runs, each of the three
  ways. Larger models and requests that change something were not tried.
- **Codex: `codex queue` waits for the end of the turn**, also in a turn of four tool calls, queued after the first one. It arrives as a
  `user` message.
- **Codex: a hook reaches the running turn.** `-c hooks.PostToolUse=[…]` works for one launch. The `additionalContext` is a
  `developer` message in the rollout, between the call and its result. Told to answer with one fixed word, the model did so and
  left the message out; asked what had happened, it reported it.
- **Codex asks before it runs a new hook.** The TUI opens with "Hooks need review" and waits for a key. The answer is stored in
  `config.toml` under `hooks.state`, keyed by the session flags and the position of the hook, and a second launch with the same
  definition did not ask. `--dangerously-bypass-hook-trust` skips the question. A definition that changes per session would
  therefore probably ask every time (inferred, not run).
- **Hermes: one gateway process runs every session of a home**, and it holds one connection to each MCP server of `config.yaml`.
  `${VAR}` in a header is filled in when it connects. Two sessions started with different values both called the tool with the
  value of the first one, and no header or `_meta` field named the session. So our server is reachable, but it cannot tell from the
  request which session asks. By default the tools are not in the model's list; it finds them through `tool_search` and calls them
  through `tool_call`.
- **Hermes: an MCP server for one session** (`session.mutate`, operation `editor_mcp`) is refused for a terminal session. The source
  allows it only for sessions of the source `acp`.
- **Hermes: a second local client can write into a session.** `hermes gateway attach --json` answers a WebSocket URL and a ticket for one
  use. After `session.resume`, which answers `execution_generation`, `session.steer` put the text behind the next tool result of
  the running turn, as a `user` message, and `prompt.submit` with a `submission_id` started a turn in an idle session. The
  text of that prompt was not found in what the session's own TUI drew within 8 s (one run), so the user may not see it there.
  **A steered text is the user's word to the model:** Hermes wraps it in "[OUT-OF-BAND USER MESSAGE — a direct message from the user …]",
  and its system prompt gives that marker the authority of the user's own request. `session.active_list` answers `idle`, `working`,
  `waiting` or `starting` per session.

**Which approval mode a session is in.** The runs only had Claude in `auto`, Codex with `never`, `danger-full-access` and `user`, and
Hermes with `yolo` off. The other values are from the descriptors, the format notes above and Hermes' source.

| Session | Where the mode is | Values |
|---|---|---|
| Claude | `permissionMode` on the user lines and on lines of type `permission-mode`; on the pipe also `system/status` | `default`, `plan`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions` |
| Codex | `turn_context`: `approval_policy`, `approvals_reviewer`, `sandbox_policy` | `untrusted` (app-server only), `on-request` or `never`; the reviewer `user` or `auto_review`; `read-only`, `workspace-write` or `danger-full-access` |
| Hermes | the gateway's `config.get`, keys `yolo` (per session, also in `session.info`) and `approvals.mode` (of the home) | `yolo` on or off; `manual`, `smart` (default) or `off`. Both `yolo` on and `off` ask nothing, and the answer to `yolo` does not include `off` |
| Pi | nowhere; a terminal Pi has no approval step. Pi (GUI) has the app's own gate | with or without the gate |
| agy | not known while it runs; only the launch options | |

The modes have no common order. Codex limits what a command may touch, Claude limits what runs without a question, and Claude's
`auto` leaves the decision to the CLI.

## How long Codex' cache holds (#734)

Measured on 2026-11-24 with `scripts/measure-codex-cache-bound.js`: Codex CLI 0.171.0 over app-server, gpt-6-luna with
effort `low`, one thread per gap in one process, one sample per gap. Each thread's first turn carried about 20,000 input
tokens, the CLI's own instructions plus a filler text of its own; the second turn followed after the gap. "Own part" is
what the first turn did not read from the cache (input − cached). A hit is a second turn whose cached figure grew over the
first turn's by more than half of the own part.

| Gap before the second turn | Verdict | First turn: input / cached | Own part | Second turn: cached |
|---|---|---|---|---|
| 34 s (trial run) | hit | 20,239 / 0 | 20,239 | 20,096 |
| 244 s | hit | 20,236 / 0 | 20,236 | 20,096 |
| 303 s | hit | 20,221 / 13,952 | 6,269 | 20,096 |
| 423 s | hit | 21,219 / 11,904 | 9,315 | 21,120 |
| 603 s | hit | 21,210 / 11,904 | 9,306 | 21,120 |
| 903 s | hit | 21,185 / 11,904 | 9,281 | 20,992 |
| 1,803 s | hit | 21,195 / 0 | 21,195 | 20,992 |
| 3,603 s | miss | 21,191 / 7,168 | 14,023 | 0 |

**The bound lies between 30 and 60 minutes.** Where in that range was not measured, and each gap was sampled once. This is
OpenAI's cache behind Codex; Pi's five minutes above were measured on Anthropic's Haiku 4.5, so the two figures belong to
different providers rather than to the two CLIs.

**Threads can share part of the prefix.** The first thread's first turn read nothing from the cache; the later threads'
first turns read between nothing and about 14,000 tokens, sent by the threads before them a few seconds earlier. The filler made each thread's
own part distinguishable from that shared part, and every hit read it nearly in full.

**A miss is unambiguous here:** the turn after an hour read 0 tokens, the shared prefix included.

---

## What idle maintenance can rely on (#827)

Measured on 2026-11-09 with `scripts/measure-idle-maintenance.js` in an empty directory. Claude Code 2.1.318 on Haiku 5.5
with claude-native's stream flags, without `--prompt-suggestions`, user settings or MCP servers, and without claude-native's
`CLAUDE_CODE_ENTRYPOINT`. Pi 1.1.0 on Haiku 4.5 over `--mode rpc`, without pi-native's runtime extension. Two Claude runs and
four Pi runs while the script took shape, the last of each on its final form. Stream lines that carry partial output (`stream_event`, `message_update`,
`turn_end`) were not inspected.

| Question | Claude | Pi |
|---|---|---|
| A key known when the turn is sent | Yes. A `uuid` on the input line came back on the replay and stayed on the transcript line. | No. The user message on `message_end` has `role`, `content` and `timestamp`. The file's entry `id` exists only afterwards. |
| How a compaction runs | `/compact` as a user line: `system/status` (`compacting`), `system/status`, `system/init`, `system/compact_boundary`, the summary's `user` line, a replayed `user` line, `result`. 9 to 12 s on these tiny sessions; about 12 s on one of about 99 000 input tokens (Haiku, `--only=claude-large-compact`), where `compact_boundary` again came immediately before `result`. | RPC `compact`: `compaction_start`, `compaction_end`, `response`, which comes only when the compaction is over. 3 to 5 s on a session of one large turn. |
| A turn's edges around it | Ends in `result`, like a turn. | No `agent_start` and no `agent_settled`. A reader of those edges sees idle throughout. |
| What confirms it | `system/compact_boundary`. | `success: true` on the response, with a `result` on `compaction_end`. |
| What it leaves in the file | `compact_boundary`, a line with `isCompactSummary`, one with `isMeta`, one with command markup, one with `local-command-stdout`, and attachment lines. | A `compaction` entry. |
| Where `usage` lands on the raw lines | `message.usage` on `assistant`, `usage` on `result`. | `message.usage` on the assistant's `message_start` and `message_end`, inside `messages` on `agent_end`, and for a compaction `result.usage` and `data.usage` on the response. |

**A refused compaction still announces itself on Pi.** On a session too small for one, `compaction_start` and
`compaction_end` both arrived, with `aborted: false` and no `result`, and the response said `success: false` with
"Nothing to compact (session too small)". `compaction_end` confirms a compaction only together with its `result`.

**A refused compaction on Claude looks like a finished turn** (2026-11-10, `--only=claude-refused-compact`: `/compact` as the
first line of an empty session, two runs, no model turn asked for). An `assistant` line with `model: "<synthetic>"` and the
text "Error: No messages to compact", then `result` with `subtype: "success"`, `is_error: false`, an empty `result` and
`local_command: "compact"`. No `system/compact_boundary`, no `compacting` status. So only the boundary confirms a
compaction; `result` and its subtype do not, and `local_command` names the command whether it ran or not.

**Pi answers a prompt before its turn starts, and refuses a second one rather than queueing it.** The answer to a plain
prompt carries `data.disposition: "started"`, written ahead of `agent_start` (`rpc-mode.js` in Pi's own source; both arrived
within the 0.1 s the log prints). So a success answer does not mean a turn is over or that none began. A second prompt, in
the same tick or on the first one's answer, came back with "Agent is already processing. Specify streamingBehavior ('steer'
or 'followUp') to queue the message." Only the same-tick prompt was certainly written before `agent_start` reached the
reader. Pi's source also names the dispositions `queued` and `handled`; those two were not observed.

**Pi also refuses a prompt during a compaction:** "Cannot submit a prompt while compaction is in progress. Wait for
compaction to finish and retry." The compaction carried on and succeeded. With no turn edges, nothing in the busy state
warns a sender.

**Pi's file held the turn three seconds after the run ended,** the only time checked. `agent_settled` follows
`agent_end` in plain `--mode rpc`. `get_state` answers `autoCompactionEnabled`, `isCompacting`, `pendingMessageCount` and
`messageCount`.

**Claude's file gained no `ai-title` line in this session of about 20 seconds**, so a title written later or in a longer
session is not ruled out. Its `last-prompt` lines repeat as the session moves. Not measured: pi-native's own `/compact`,
which goes through its runtime extension.

---

## What each CLI lets the app edit and create (#441)

Declared on the descriptor (`resourceEditing`, `resourceScaffolds`), because the layouts differ and the
core must not know one backend from another. Nothing executable appears here on purpose: an editor over
something that RUNS is a different feature with a different conversation.

| Backend | Editable | Creates | Scaffold |
|---|---|---|---|
| Claude | `.md`, `.markdown`, `.json` | skill, command, agent | skill = a directory with `SKILL.md` and frontmatter; command and agent = one `.md` |
| Codex | `.md`, `.markdown`, `.toml`, `.json` | skill, rule | skill = directory with `SKILL.md`; rule = one `.md` |
| Hermes | `.md`, `.markdown`, `.yaml`, `.yml`, `.json` | skill | directory with `SKILL.md`. Its hooks and skill bundles are not offered |
| Pi | `.md`, `.markdown`, `.json` | skill, prompt template | skill = directory with `SKILL.md`, even though pi also reads a bare `.md` — the directory is the shape that stays right when the skill grows. Its `.ts`/`.js` extensions are not offered |
| agy | `.md`, `.markdown`, `.json` | skill | skill = directory with `SKILL.md` in the global customization root's `skills/` (#611) — the same reach the other four have, so an agy skill is editable and deletable like theirs. It scaffolds nothing: the layout of that root is assumed, not measured, and a starter file in the wrong shape is worse than no "New" button |

A settings file is editable (that is what the TOML and YAML validation is for) and never deletable: it
is a file the CLI owns, and this app edits it rather than deciding whether it should exist.

## What each CLI loads from files (#964, spec 57)

From the CLIs' own documentation, read on 2026-12-28 with Claude Code 2.1.357 and Codex 0.179.0 installed. Read, not measured, unless
it says "measured". The code is `src/backends/claude/context-files.js` and `src/backends/codex/context-files.js`.

**Claude** ([memory](https://code.claude.com/docs/en/memory), [skills](https://code.claude.com/docs/en/skills)).
- At the start: the user's own `CLAUDE.md`; in the project and in every folder above it except the filesystem root, `CLAUDE.md`, the one in
  `.claude/` and `CLAUDE.local.md`, all three (measured on 2.1.357); every rule under `rules/` without `paths` in its frontmatter; the first 200 lines
  or 25 KB of the memory index, one folder per repository that its worktrees and subfolders share.
- `AGENTS.md` and the one in `.claude/`, in the same folders, only when none of those three exists in any of them (measured: beside a `CLAUDE.md` it is
  not read; an empty `CLAUDE.md` does not count, measured on 2.1.296). `instructionFiles` in the user's settings changes that choice.
- On demand: a rule with `paths`, and a subfolder's own instruction files, rules and skills. Above a size only the start loads, with a note to read the rest: 40,000
  characters with a 200K window, 150,000 with 1M, 200,000 with 1M on Opus 4.6 and Sonnet 4.6. Since 2.1.309.
- `@path` outside code imports a file with the one that names it, relative to that file, at most four hops deep. Block-level HTML comments are
  taken out, text behind one on its line stays (measured); a rule's frontmatter is taken out too.
- A skill or command is listed with its name and its `description` plus `when_to_use`, cut at 1,536 characters, unless it sets
  `disable-model-invocation`; without a description the first line stands in. Skills, agents and commands also come from the folders above, up to the
  repository root, agents from subfolders of `agents/` too. `skillOverrides` hides or shortens a skill. The guide advises under 200 lines for an instruction file and under 500 for a `SKILL.md`.

Command hooks stand under `hooks.<event>[].hooks[]` as `{ type: "command", command, args? }` in the user's `settings.json` and the project's
`.claude/settings.json` and `settings.local.json`, and add up over them. With `args` the CLI starts `command` itself, without it a shell reads the
line (Git Bash on Windows unless `shell` says otherwise). They run in the session's current folder; `CLAUDE_PROJECT_DIR` is the folder the session
started in. `disableAllHooks` switches them off, by the usual precedence ([hooks](https://code.claude.com/docs/en/hooks)).

**Codex** ([AGENTS.md](https://developers.openai.com/codex/guides/agents-md), [skills](https://developers.openai.com/codex/skills)).
- At the start: the first non-empty of `AGENTS.override.md` and `AGENTS.md` in its home, then one file per folder from the repository root down to the
  working folder, with `project_doc_fallback_filenames` after those two. It stops at `project_doc_max_bytes`, 32 KiB by default. The guide does not say
  whether the file in the home counts toward that; the code counts the project's chain only.
- Skills come from its home and from `.agents/skills` in the user's folder and in every folder of that chain. Since 0.176.0 the list holds name and
  location; descriptions only with `omit_skill_descriptions = false` under `[features]`. `[[skills.config]]` switches one off by path or name.
- Hooks stand in `hooks.json` or under `[hooks]` in `config.toml`, in its home and in a trusted project's `.codex`; both are loaded. Same nesting as
  Claude's; `commandWindows` (TOML also `command_windows`) replaces `command` on Windows. They run in the session's folder. `[features] hooks = false`,
  before that `codex_hooks`, switches them off ([hooks](https://developers.openai.com/codex/hooks)). Read from a summary of that page, no hook was run.

### Which records say that a skill or an agent was used

Measured on 2026-12-28 over one user's stores with `scripts/measure-usage-records.js` (counts only).

| Backend | A skill | An agent |
|---|---|---|
| Claude | exact: a `Skill` tool call with `input.skill` (566 of 566 in 2,482 files). One the user types has no tool call, only a `<command-name>` record and the injected text | exact: `subagent_type` on 2,220 of 2,223 calls; the index keeps it as `subagentType` |
| Codex | inferred: `SKILL.md` named in a tool call (67 in 82 rollouts); there is no record of its own | `agent_type` on 15 of 17 `spawn_agent` calls, `agent_role` in 7 of 8 child headers; the index drops those rollouts |
| Pi | inferred: `SKILL.md` in a `read` or `bash` call (7 in 18 sessions) | unknown: no `subagent` call in the sample |
| agy | inferred: `SKILL.md` and `view_file` in steps of type 132 and 15 | `agent_name` in `conversation_summaries.db` for 11 of 11 child conversations; the app does not read that store |
| Hermes | not measured, not installed here; its source has a `skill_view` tool | not measured |

A `SKILL.md` that was opened is not proof that the skill was followed, and one that was only mentioned can match too. Say "inferred".

## File edits, commits and pushes (#870, spec 47)

What each backend's transcript or store holds about a file the session changed, a shell command it ran, and the
result of a `git commit` / `git push` in that command's output. Measured 2026-11-16 on local transcripts and stores,
structure and key names only; the fixtures under `test/fixtures/change-events/<backend>/` are hand-built from those
shapes with invented paths, SHAs and subjects (the folder's `README.md` lists each file and marks the synthetic
ones). Nothing here was produced by a new turn.

| Backend | Edit signal | Shell signal and where the output is | Ordering key | Decision |
|---|---|---|---|---|
| Claude (and claude-native, which writes Claude's transcript) | `tool_use` `Edit` / `Write` with `input.file_path`; `MultiEdit` (`file_path`) and `NotebookEdit` (`notebook_path`) are not in any local transcript and are taken from the CLI's tool list. Paired by `tool_use.id` = `tool_result.tool_use_id`; a failure has `is_error: true`; anything else (absent or `false`) is a success | `Bash` and `PowerShell`, both `input.command`; the output is the result's `content` string (a user line, `type: "user"`) | byte offset of the line | **yes** |
| Codex | the patch text inside an `exec` script: `*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:` name the files (relative to the turn's cwd). A failed patch answers `Script failed` (measured); success is `Script completed` | `tools.exec_command({ cmd, workdir })` inside the same `exec` script; the output is the parts of the `custom_tool_call_output`, after a `Script completed` header part. A command is tied to its output only when the script holds one command | byte offset of the line | **limited**: edits by patch text only (no shell writes); a script that catches a failed patch itself still reports success; commits and pushes only from a one-command script |
| Pi (and pi-native) | `toolCall` `edit` (`arguments.path`, `arguments.edits[]`) and `write` (`arguments.path`); paired by `toolCall.id` = `toolResult.toolCallId`; failure is `isError: true` | `bash`, `arguments.command`; the output is `toolResult.content[].text` | byte offset of the line | **limited**: a delegated agent (`subagent` tool) runs `--no-session`, so its changes are not in any file |
| Hermes | none verified: the only tool calls in the local store are `read_file` and `search_files` | none verified: no terminal call in the local store | `messages.id` | **no**: nothing to verify against (no edit or shell call exists locally), so no shape is claimed |
| agy | `run_command`, `replace_file_content`, `write_to_file` steps name `TargetFile`; one `steps` row holds call, status and result together; `status` 7 is a failed edit with its error text | `run_command`: `CommandLine` and `Cwd` in a JSON string, then `The command exited with code N.`, `Output:` and the output lines, all readable strings of one protobuf blob | `steps.idx` | **limited**: edits, commits and pushes are readable, but only by scraping strings out of a protobuf blob with no schema; failed-command and rejected-push shapes are not observed |

The decision is what the extractor may claim, not how hard it is to write. A `limited` backend declares what is
missing in its capability row (spec 47, section 2).

### Claude

- **One line, one entry.** An edit is two lines: an assistant line with the `tool_use` block, and a later user line with
  the `tool_result` block. Both sit in `message.content`. Count an edit when the result arrives and `is_error` is not `true`;
  the call line alone proves nothing (permission denied, a stale read, a `PreToolUse` hook refusal and "string not
  found" are all `is_error: true` results of a call that did run as far as the transcript is concerned).
- **Error texts seen**, all with `is_error: true` and the text wrapped in `<tool_use_error>…</tool_use_error>` or
  starting `Permission for this action was denied`: `String to replace not found in file.`, `Found N matches of the
  string to replace…`, `File has not been read yet. Read it first before writing to it.`, `File has been modified
  since read…`, `No changes to make: old_string and new_string are exactly the same.`, a `PreToolUse:<tool> hook
  error: …` and `InputValidationError`. A `toolUseResult` sibling key on the user line is a string on error and
  absent on a plain `Edit` / `Write` success, so it is no signal either way.
- **A duplicate line type.** Subagent files carry `type: "api-request-blob"` lines whose `message` repeats a
  `tool_result` block. Read only `type: "user"` and `type: "assistant"`, or a result is counted twice
  (`api-request-blob.jsonl`).
- **Subagents are told apart by file.** A subagent's lines live in `<session-id>/subagents/agent-<id>.jsonl`, every
  line has `isSidechain: true` and an `agentId`. In the local transcripts no `isSidechain` line sits in a parent's own
  file, and a subagent's edits never appear in the parent's file; the parent holds only the `Agent` call and its result.
  A parent's group that wants a subagent's edits has to read the child file (spec 47, E4); it cannot double-count.
- **Two shell tools.** `Bash` and `PowerShell` both carry `input.command`; a PowerShell result has `\r\n` in it
  (`powershell-git-commit.jsonl`).
- **A non-zero exit sets `is_error` and starts the content with `Exit code N`.** That does not make the commit
  absent: `git commit …; git push` with a refused push is an error result whose content still holds the
  `[branch sha] subject` line (`bash-commit-ok-push-refused.jsonl`). Decide a commit by its output line, never by
  `is_error`.
- **The command may hide its own output.** `git commit … | tail -1` leaves only ` 1 file changed…`; there is no SHA
  line, so the commit is not seen (`bash-git-commit-tail-cut.jsonl`). A known under-report, not a wrong claim.

### Codex

- **Everything is one tool.** Current rollouts wrap every tool use in `response_item` `custom_tool_call` named
  `exec`; `input` is JavaScript source (see "Agents, approvals and compaction in the rollout"), and the result is a
  `custom_tool_call_output` whose `output` is a list of `input_text` parts. The first part is
  `Script completed\nWall time N seconds\nOutput:\n`; later parts are what the script passed to `text(…)`, in call order
  of `text`, not of the commands.
- **A patch** is `tools.apply_patch(patch)` with `patch` a string whose lines are the apply-patch grammar; every
  local one was `const patch = "<json string>";`. The result part is `{}`. The `*** … File:` lines are the only
  statement of which files changed; a shell write (`sed -i`, redirection) is not attributable.
- **A failed patch is `Script failed`, measured.** A local rollout holds a `tools.apply_patch` that could not write a file;
  its `custom_tool_call_output` starts `Script failed`, followed by an `Error:` line that names the cause (a failed file
  write). A shell command whose command failed still starts `Script completed`: the exit code, when present, is inside the
  printed output. `apply-patch-failed.jsonl` keeps that header with an invented path and cause. The extractor counts an edit
  only on a positive signal (`Script completed` for a script, `Exit code: 0` for a function call), so a refusal or an output
  with no signal counts nothing. The remaining over-count: a script that catches the failed patch itself and carries on still
  reports `Script completed`, and the capability row names it. A patch marker counts only at the start of a REAL line of the
  patch (the string literal is unescaped first, so a patch that adds escaped patch text as content names nothing extra) and
  only where the patch is an argument: `tools.apply_patch(...)` with a string literal (or a variable initialised with one), or a
  call named `apply_patch`, or a call whose command word is `apply_patch` (optionally after a lone `cd <dir> &&`; the paths
  stay as written, relative to that directory, and are not rebased). A refusal in words (`patch rejected`, `aborted`) as the
  first output line of a function call is not a success; a completed script's own printed text is never read for it.
- **Commands.** A command is `tools.exec_command({ cmd, workdir, … })` (JSON or a JavaScript literal; `shellCallsOf` in
  `src/backends/codex/shell-calls.js` already reads it). The output of one command is `r.output`, which the script
  must print with `text(r.output)` for it to be in the transcript. With two commands in one script the printed parts
  carry no command id (`exec-two-commands.jsonl`): pair by order only when the script has exactly one command.
- **No `git commit` or `git push` exists in the local rollouts** (checked across every local rollout), so the Codex
  git fixtures are synthetic and built from git's own output. The older shape, `function_call` `shell` with
  `arguments.command` as an argv list and a string `function_call_output` starting `Exit code: N`, is covered by the
  existing flow fixture and by `function-call-shell-commit.jsonl` (synthetic).
- A rollout of a spawned agent is a separate file (see the section above); its edits are not in the parent's.

### Pi

- Entries are `type: "message"` with `id` and `parentId`. A call is an assistant message whose content holds a
  `toolCall` block (`id`, `name`, `arguments`); the result is a message with `role: "toolResult"`, `toolCallId` equal to
  that `id` exactly (the compound `call_…|fc_…` string, matched by every result checked), `toolName`, `content[].text`
  and `isError`.
- `edit` arguments are `{ path, edits: [{ oldText, newText }] }`; its ok result also has `details.diff`,
  `details.patch` and `details.firstChangedLine`. `write` arguments are `{ path, content }`. `bash` arguments are
  `{ command }`; a non-zero exit is `isError: true` and the text ends with `Command exited with code N` after two
  blank lines. As in Claude, a chained command can leave the commit line in an error result
  (`bash-git-commit-ok-later-step-failed.jsonl`).
- Edit failure texts seen: `Found N occurrences of the text in <path>. The text must be unique…`. Pi has a
  `subagent` tool, which runs the child with `--no-session` (`src/backends/pi/subagent-tool.js`): the parent file gets only the
  tool's final text and usage, and the child's own tool calls never reach it, so a delegated agent's edits, commits and pushes
  are not seen.
- **A transcript is a tree** (`parentId`, `src/backends/pi/active-branch.js`). A file edit on a branch the user later
  left still happened on disk, so the extractor attributes by what the session did, not by what the active branch
  shows; the parser's own active-branch walk must not decide it.

### Hermes

`messages` rows: an assistant row carries `tool_calls` (a JSON list in the OpenAI function shape,
`function.name`, `function.arguments` a JSON string); each result is a `tool` row with `tool_call_id` and `tool_name`
and the result in `content`. The local store holds only `read_file` and `search_files`, so no edit tool name, path field,
error shape or shell tool was ever seen. The `messages` table also has `active`, `compacted` and `effect_disposition`
columns, all unset locally, whose meaning for a replayed row is not established. `messages.id` is the ordering key a
reader would use. Decision `no` until a store with edit and terminal calls is available
(`read-file-tool-rows.json` records the one shape that was seen).

### agy

- One `steps` row (`idx` integer primary key, `step_type` 132, `status`, `step_payload` blob) holds the whole tool use:
  `call_<n>`, the tool name, a JSON argument string and, for `run_command`, the result. There is no separate result
  row to pair. `status` 3 is a completed step; 7 was seen on failed `replace_file_content` steps with the error text
  `Could not successfully apply any edits… chunk 0: target content not found in file`; 6 was seen on `run_command`
  steps and what it means was not established, so only 3 counts as success.
- Tools that write: `replace_file_content` and `write_to_file` (both `TargetFile`; `write_to_file` also `Overwrite`,
  `CodeContent`) and `edit_file` (`Path`, once). `run_command` has `CommandLine`, `Cwd`.
- A command result reads `The command exited with code N.` then `Output:` then the output lines, each its own readable
  string. Local data held commits and pushes with exit 0 and no failed commit or rejected push; non-zero exits
  (`The command exited with code 1.`) exist for other commands, and `run-command-exit1.json` puts that wording on a
  commit whose output was not seen (synthetic). The paths are absolute as the model spelled them.
- The fixtures are lists of the readable strings of one step, not protobuf: the real row is binary and is not committed.
  The app's agy reader already extracts embedded strings from these blobs; this section adds nothing to how.
- `invoke_subagent` and `manage_subagents` steps exist; where a subagent's own steps are stored was not examined.

### Git output grammar

Git's output is not any CLI's; the same lines appear in every backend above (spec 47 gives them one reader).

- **Commit success:** `[<branch> <sha>] <subject>` as the first line git itself prints, then ` N file(s) changed, …`.
  Variants: `[<branch> (root-commit) <sha>] …` for a first commit; an amend prints the same bracket line followed by
  ` Date: …`. The SHA is abbreviated, 7 to 9 hexadecimal characters were seen. The branch may contain `/`. A detached
  head prints `[detached HEAD <sha>]` (git's own wording; not in any local transcript). Output of a pre-commit step
  or a trailing `git log --oneline` may add lines before or after, so the bracket line is searched for, not assumed
  to be first.
- **Commit that is not a commit:** a hook refusal prints the hook's text and no bracket line; `nothing to commit,
  working tree clean` and `no changes added to commit` print no bracket line; `Exit code 128` / `fatal:` likewise.
- **Push, per ref:** `   <old>..<new>  <src> -> <dst>` an update; ` * [new branch]      <src> -> <dst>`;
  ` + <old>...<new> <src> -> <dst> (forced update)` (what `--force-with-lease` and `--force` print; the flag is in the
  command, not in the output); `Everything up-to-date`; ` ! [rejected]        <src> -> <dst> (<reason>)` followed by
  `error: failed to push some refs to '<url>'`; a refusing pre-push hook prints its own text and then the same `error:
  failed to push some refs` line with no `[rejected]` line. A push of several refs is one line per ref; it succeeded
  only if no ref line is `!` and there is no `error:`. The range of a ref line (`<old>..<new>`, forced `<old>...<new>`,
  abbreviated hex) is read for the first ref that moved (#870): its `<new>` is the pushed SHA. `[new branch]`, `[deleted]`
  and up-to-date refs print no range, and refs after the first moved one are ignored.
- **What is not read (an under-report, never a wrong claim).** The push lines, `Everything up-to-date` and the failure
  texts are matched in git's English wording, so a localized git yields no push event; the commit line is read by its
  shape (the last word in the brackets is the SHA, a trailing parenthesised label such as a translated `(root-commit)` is
  dropped), so a localized commit still parses. `git push --porcelain` prints a different format and `git commit -q`
  prints no bracket line: neither is read. A deleted ref prints ` - [deleted]         <ref>` with no arrow and is read.
  A push that moved one ref and had another refused is `ok: false, moved: true`. An output over 64 KB is read as its head
  and its tail half, because a hook prints before the commit line and a push prints its ref lines last.
- **Rejected push was not observed** in any local result; its fixtures follow git's documented output and are marked
  synthetic. The local data has the ok, new-branch, up-to-date, forced-update and hook-refused pushes.

### Position and the push snapshot

- File backends: the byte offset of the **start of the line that carries the result** (the user line for Claude, the
  `custom_tool_call_output` line for Codex, the `toolResult` line for Pi). The result line is the one at which an edit
  or commit is known to have happened, and a parallel call's result can arrive after another call's, so the call line
  is not a usable ordering point. Store backends: the row id (`messages.id`, `steps.idx`), which is monotone.
- A push's per-file counts (spec 47 D4) need nothing from the transcript beyond that position: they are the
  accumulator's totals at the moment the push result is read. No backend needs an extra field.
- A fixture file holds its lines in file order, so a test derives the offsets itself.

## Terminal page-key ownership

Bare PageUp/PageDown are not generic terminal-scroll shortcuts when a full-screen TUI owns the visible
history — and they are dead keys when a TUI ignores them. Each descriptor declares `pageKeyTarget`, so
the renderer dispatches a per-backend answer instead of one branch for everyone.

**Each row below was measured in a running session** — key pressed, PTY traffic and viewport watched.
Do not fill this table from a CLI's keymap documentation: that was done twice and was wrong both times,
in opposite directions.

**A row says what the CLI does with the key, never which buffer it is on.** That second question is
answered live at the key press (`buffer.active.type`), because a CLI can have more than one renderer and
pick between them without anyone touching a setting: Claude switches itself to its classic renderer after
two fullscreen sessions fail to start, and records that on the machine until it is updated or told
otherwise. A `viewport` row therefore means "page, when the conversation is in OUR scrollback"; on the
alternate screen it is the CLI's, and the key goes there whatever the row says.

| Backend | Target | What the measurement showed |
|---|---|---|
| Claude | `viewport` | Re-measured against 2.1.261 (#558). It has **two renderers**: *classic* draws inline on the normal buffer, so the conversation is xterm's scrollback and the bare keys land on the input line (`ESC[5~`/`ESC[6~` go to the start and end of the CURRENT line); *fullscreen* draws on the alternate screen, where the conversation is the CLI's and those same keys are its own documented half-screen scroll. Measured on one machine on one afternoon: four long-running sessions on `normal` with 226-2470 lines of scrollback, a fresh one on `alternate` with `baseY: 0`. So the row says what we do when the conversation is in OUR scrollback, and the routing asks the live buffer which renderer is up. Cost, classic only: the CLI ignores `ESC[H`, so PageUp was the only key reaching the start of a line. |
| Codex | `viewport` | Sends `ESC[5~` and nothing happens: the prompt ignores it. Runs on the normal buffer, so xterm holds the history and pages it. |
| Pi | `viewport` | Same: `ESC[5~` reaches it and is ignored, normal buffer, xterm holds the history. |
| Hermes | `viewport` | The bare keys do nothing; the transcript pages only under **Shift**, which is xterm's own scrollback. So the TUI is not using them and xterm holds the history. |
| agy | `viewport` | The same, measured against the **real** store: agy declares no store variable (`cliHomeEnv()` → null), so it cannot be driven from an isolated instance. |

`'viewport'` is what makes Switchboard swallow the bare key and call xterm's `scrollPages()`; anything
else — including an unknown or missing value — leaves the key to the application. Modifier chords keep
xterm's existing behaviour everywhere, so Shift+PageUp still scrolls a scrollback where one exists.

**The per-backend answer is pinned in `test/terminal-page-scroll.test.js` (`PAGE_KEY_TARGETS`).** That
table exists because a change aimed at one backend twice moved backends that were not in its scope. A
backend that already works is the regression control; changing its answer has to be a deliberate edit
that fails the suite by name until someone makes it.

## The newline chord

Shift+Enter — and Ctrl+Enter off macOS, which follows the PowerShell convention — has to insert a
newline in the CLI's composer instead of submitting the prompt. Switchboard answers the chord itself
and writes bytes to the PTY, so **which** bytes is the CLI's answer. Until #493 one sequence was sent
to everyone: Claude's, which made the chord a dead key in every CLI that does not read it.

Each row below was measured the same way: the CLI spawned in a real pty, text typed on either side of
the candidate sequence, and the rendered screen read back to see whether the composer grew a second
row.

| Backend | `newlineKeySequence` | What the measurement showed |
|---|---|---|
| Claude | `ESC [ 1 3 ; 2 u` | Reads the kitty keyboard protocol, so this IS a Shift+Enter to it. The one backend the old hardcoded sequence was right for. |
| Codex | `ESC CR` | Ignores the kitty sequence **and** a bare LF — the cursor does not move for either. `ESC CR` inserts the newline. This is the backend #493 was about. |
| Pi | `ESC [ 1 3 ; 2 u` | Inserts a newline; the chord already worked. |
| Hermes | `ESC [ 1 3 ; 2 u` | Inserts a newline; the chord already worked. |
| agy | `ESC [ 1 3 ; 2 u` | Inserts a newline; the chord already worked. |

A backend that declares no sequence gets an **inert** chord: the key is swallowed and nothing is sent.
That is the opposite default from the page keys above, on purpose — there, letting the key through only
risks a failure to scroll, while here it would let xterm send CR and the CLI would submit a half-written
prompt, which nobody gets back.

**The per-backend answer is pinned in `test/terminal-newline-key.test.js` (`NEWLINE_KEY_SEQUENCES`)**,
for the same reason the page-key table is pinned.

### Hardware cursor updates — attempted and reverted

Codex and Pi briefly declared a `cursorUpdatePolicy: 'settle'` that had the renderer bracket every PTY
chunk with a cursor-hide and restore visibility on a timer. **It is gone, and it must not come back in
that form.** A PTY chunk may end MID-SEQUENCE, with the remainder in the next chunk, so bracketing
chunks tore escape sequences in half and the terminal rendered as garbage. The timer half was wrong on
its own too: 80 ms after the burst the cursor sits wherever the last redraw parked it, so restoring
visibility put it in the wrong column.

The renderer writes what the backend sent, unchanged. A cursor artefact is cosmetic; a corrupted
stream is not.

## What each CLI accepts on its command line (#160)

Read off each binary's **own `--help`** on a real install. The Settings page and the Configure dialog are
**generated** from `configFields`, so this list *is* the configuration surface — an option missing here
is an option the user cannot set at all. Until #160, Pi and Hermes declared **one** field each (model),
which meant they were, in practice, not configurable from Switchboard.

| Backend | Declared | Deliberately left out, and why |
|---|---|---|
| **Claude** | `permissionMode`, `model` (with model discovery), `effort` (`--effort`, #878), `worktree` (+`worktreeName`), `chrome`, `addDirs`, `restricted`, `autocompact`, `mcpEmulation`, `afkTimeoutSec` | `--permission-prompts` (print mode only — the flag #537 opened with), `--cloud` / `--environment` / `--teleport` (a session with no local transcript, so the scan cannot find, adopt or resume it), `--system-prompt-snapshot` (unmeasured), `--append-system-prompt` (#562 — `buildLaunch` honoured it with no field declaring it, left over from the schedule creator #246 removed; passing it turns `--system-prompt-snapshot` off, which is the flag right above it on this list, so declaring it would have shipped that unmeasured interaction through a text field. Pi's option of the same name is a different CLI with no snapshot to disturb). **`restricted` carries a warning that its label cannot**: it also ignores your settings files, which turns off Switchboard's attention hook, and it refuses `permissionMode: bypassPermissions` — that combination dies at spawn. |
| **Codex** | `model` (with model discovery), `effort` (`-c model_reasoning_effort`, #878), `approvalMode`, `sandbox`, `profile` (Codex' *own* config profile), `search`, `oss`, `localProvider`, `addDirs`, `configOverrides` (`-c key=value`) | `--dangerously-bypass-approvals-and-sandbox` and `--dangerously-bypass-hook-trust` — their own help marks them dangerous. `sandbox: danger-full-access` already lets a user drop the sandbox on purpose; a single toggle that removes approvals *and* the sandbox is a different thing. `-C/--cd` (we own the cwd), `--remote*` / app-server wiring, `--no-alt-screen` (Switchboard owns the PTY), `--approve-for-me` (#537 — unmeasured: nobody here has watched what its automatic review approves), `--cloud` and `--env` (a cloud session, expected to leave no local rollout). |
| **Codex (GUI)** (`codex-native`, #734) | `model`, `effort`, `approvalMode`, `sandbox`, sent over app-server's pipe | every other Codex option: none measured over app-server yet (`docs/specs/49-codex-native.md`, O4) |
| **Hermes** | `model`, `provider`, `toolsets`, `skills`, `worktree`, `safeMode`, `acceptHooks`, `yolo`, `passSessionId`, `ignoreUserConfig`, `ignoreRules` | `--cli`/`--tui` (we run it in a PTY — interactive is the point), `-z`/`--oneshot` and `--usage-file` (non-interactive), `--continue` (picker/name rather than Switchboard's recorded id), `--no-restore-cwd` (resume semantics, not a launch default), `--dev`, anything that moves its session store or writes/manages resources. **`--reasoning`** is the interesting refusal (#537): it is a real flag, argparse accepts it, and the modern TUI then drops it — `_CHAT_PASSTHROUGH` in hermes' own `main.py` does not carry it, so `_launch_tui` never sees it. Since 0.23.1 the TUI refuses it instead and starts no session (exit 2; "Choosing a model and an effort at launch (#878)" above). Its help omits the "Applies to -z/--oneshot and --tui" sentence that `--model`, `--provider` and `--toolsets` all carry, and that absence is the tell rather than a licence. `--in` is left out for a narrower reason than it looks: on a NEW session the cwd is already Switchboard's, but on a RESUME hermes restores the session's own recorded cwd unless told otherwise. **`checkpoints` was declared here and should not have been** (#548): `--checkpoints` is a flag of the `chat` subcommand, and bare `hermes` — what this app spawns — answers "unrecognized arguments", so every session launched with that toggle on died before the TUI started. `npm run hermes:help-check` now asks the CLI about every flag the descriptor can emit, so the next one fails there. |
| **Pi** | `model` (with model discovery), `provider`, `thinking`, `name`, `models`, `tools`, `excludeTools`, `noTools`, `noBuiltinTools`, `approval`, `offline`, `appendSystemPrompt`, `useTheme`, `noContextFiles`, and four applied at spawn rather than in the argv: `conventionPrompts` (#569), `subagentTool` + `subagentAgentsDir` (#634), `resourcesFrom` (#632) | **`--api-key`** — it would put a raw key on the COMMAND LINE, readable in any process listing. Pi reads its key from the environment; a template's `$VAR` env bundle (resolved at spawn, never on disk) is the only route we offer. Also `--mode json` and `--print` (non-interactive; `--mode rpc` is the transport of the separate `pi-native` backend, spec 30, not an option of this one), `--session-dir`/`--no-session` (they move or suppress the store we watch), arbitrary `--extension` paths (Switchboard passes only the extensions it generates per spawn: the live binding, the resources extension and, in `pi-native`, the runtime extension), and `--tui-mode` (#537 — `fullscreen` changes how the TUI drives the PTY Switchboard owns. Since Pi 1.0 fullscreen is Pi's own DEFAULT, so every session runs it unless the user's `tuiMode` setting says `regular`. Measured on 1.1.0 in a Switchboard terminal: it draws on the alternate screen, PageUp/PageDown reach Pi and page its history. ConPTY drops Pi's mouse-mode requests, so xterm would turn the wheel into cursor keys; Pi declares `altScreenWheel: 'sgr'` and the renderer writes SGR wheel reports instead, which do reach Pi (#775, `src/renderer/terminal/wheel-routing.js`). Resize and selection are still unwatched, so the flag stays out). Note `tools` **overrides Pi's own `defaultTools` setting**, which is what Pi falls back to when no `--tools` is given. |
| **agy** | `model` (with model discovery), `mode`, `effort`, `sandbox`, `addDirs` | `--dangerously-skip-permissions` (removes all tool approvals), `--project` / `--new-project` / `--agent` (agy's own project/agent selection, orthogonal to Switchboard's cwd), `--print` / `--prompt` and `--prompt-interactive` (non-standard launch modes), `--log-file` (diagnostic output path), `--continue` (latest conversation rather than Switchboard's recorded id), `--input-format` (#537 — print mode only, and it needs `--output-format stream-json` besides). |

**Some options belong to Switchboard, not to a CLI**, and the registry adds those to *every* backend
(`UNIVERSAL_FIELDS` in `src/backends/index.js`) rather than letting every descriptor carry its own copy, which would
drift apart. Today that is **`preLaunchCmd`** — a raw shell prefix (`nvm use 20 &&`, `aws-vault exec
profile --`) with nothing Claude-specific about it. It *was* Claude's, for a reason nobody wrote down and
which turned out to be about the **spawn mode**: Claude starts through a shell (there is a command line to
prefix), the Axis-B backends start argv (no shell — Windows shell quoting mangles their arguments). So the
option is universal now, and setting one drops **that session** to the shell path; argv stays the default
for everyone who sets nothing.

**A field's `default` is documentation, not a value we send.** It is what the control shows when nobody
has said otherwise — i.e. what the CLI would do on its own. It must never reach the argv: the launch used
to seed every non-empty default, so a plain Codex session carried `-a on-request -s workspace-write`
although the user had chosen neither, overruling their own `config.toml` without telling them. Only what
somebody actually chose is sent (a stored setting, or a value moved in the Configure dialog). So write a
default that **matches what the CLI already does** — it is a description of that CLI, not a wish.

Two markers a field may carry, because two honest exceptions exist and both must be **declared** rather
than discovered by a puzzled reader:

- **`retiredChoices: { <dead>: <surviving> }`** (#617) — on a select field: a value the CLI used to take and no
  longer does, and what a setting saved under it becomes. Codex declares
  `{ untrusted: 'on-request', 'on-failure': 'on-request' }`; both were removed from `--ask-for-approval`, and a
  session launched on either died at spawn. `app/settings.js` rewrites the stored value once at startup — in the
  global blob, in every project blob and in a template's own options — and again at the settings blobs' write
  door, so an Apply from a form loaded before the rewrite cannot put it back. The template editor has no such
  door: its own select offers only live values, but `profiles.save` validates a shape rather than a
  vocabulary, so a caller that is not that editor can still store a dead one and the next start corrects it.
  The startup pass also DECLINES to touch `profiles.json` while it holds records this app could not load,
  because a save rewrites the file from what was loaded and would erase them. The replacement is a judgement and belongs to the
  backend: `on-request` is the strictest policy Codex still has, so the rewrite loosens what the user chose. It is
  taken because the alternative is a session that cannot start.
- **`appliesAt: 'spawn'`** — the option is real, but it is not in the argv `buildLaunch` returns. `src/app/terminal/spawn.js`
  applies it at the spawn site: Claude's `preLaunchCmd` *prefixes* the command line, `mcpEmulation`
  starts the MCP bridge and appends `--ide`, `afkTimeoutSec` becomes an env var.
- **`requires: '<otherOption>'`** — the option only means anything while another one is on (a worktree's
  branch name).

`test/backend-config-fields.test.js` enforces the contract: **every declared option must change the
command line**, unless it declares one of those two reasons — and a `spawn`-applied one must actually be
read by `src/app/terminal/spawn.js` (it was main.js until #213 split it out). A control that does nothing is
the exact bug this file exists to prevent.

**Hermes corrects an earlier claim of ours.** The old comment on its `configFields` said the list was
"deliberately small" because its model/provider config lives in its own `config.yaml`. Half true, wholly
misleading: Hermes self-authenticates (we inject no env, and that stays), but it takes a dozen meaningful
**flags**. "No env" was read as "nothing to configure", and it made the backend unconfigurable.

---

## The recurring lessons

1. **Read the format from a real install.** The plan was wrong twice (Hermes' `cwd` column, Pi's cost
   shape) and both errors would have shipped as silent data loss — an empty cost column, or every Hermes
   session dumped into a synthetic bucket.
2. **Never parse the folder name.** Every backend's transcript carries its own cwd; the encoded folder is
   a convenience, not a source of truth.
3. **Never read a tail with a fixed window.** One message is one line, and one line can be megabytes.
4. **A backend that names its own sessions needs all three identity hooks** — the resume one is the easy
   one to forget, and forgetting it collapses two tabs onto one id.
