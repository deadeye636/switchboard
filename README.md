# Switchboard

Your command center for Claude Code, Codex, the Antigravity CLI, Hermes and Pi.

Switchboard is a desktop app that gives you one view of every session your coding agents have, across
every project. Launch, resume, fork and monitor them from a single window, instead of juggling
terminal tabs and digging through `~/.claude/projects` for that conversation from last week.

> ## ⚠️ Read this first — personal fork, no warranty, no liability
>
> This repository (codename **deadeye**) is a **personal, unofficial fork**, maintained for my own use.
>
> - **It is built on upstream work** and has since been substantially rewritten. Who built what:
>   [Lineage & credits](#lineage--credits).
> - **This is not an official product.** It is **not affiliated with, endorsed by, or supported by**
>   Anthropic, OpenAI, Google, or any upstream author.
> - **No warranty. No support. No liability.** Provided *"as is"* under the MIT license, with **no
>   guarantees of any kind**. You use it **entirely at your own risk**.
> - **Builds are unsigned.** For anything you care about, **build it yourself from source** and run
>   the code you audited — see [Security & trust](#security--trust).

![Switchboard](docs/images/session-view.png)

## What it does

**One sidebar for every agent.** Sessions from all five CLIs group into the same project by working
directory, are searchable together, and each carries a provider badge. Resume keeps a session on its
own binary and on the model it last ran on. A backend you do not use can be switched off entirely — a Codex-only setup is a
first-class setup.

**Maintenance while idle.** A session driven over a pipe (Claude, Codex and Pi in their GUI mode) can keep its prompt cache
warm, compact its context, or both, while it sits idle. It is off by default, because each action is a real model turn and a
compaction can lose detail. Every idle period is limited in refreshes and in time, the session line shows the mode and lets you
change it for that session alone, and a turn the app sent is drawn folded and dim.

**Sessions in panes.** The default layout splits the area the way VS Code splits editor groups: each
pane keeps its own tabs with a right-click menu (close, stop, relaunch, redraw), you drag a tab onto a pane
edge to split, and the arrangement is still there after a restart. The terminal is live — connect to
a running session or start a new one without leaving the app. Seven terminal themes, configurable
font and zoom, clipboard image paste (a pasted mail brings its pictures along, each where it stood), drag-and-drop that inserts files and images the same way, GPU
rendering with automatic fallback. A session can also move into a **window of its own** for a second
monitor, and back again, or across into any other window that is already open — it keeps running
throughout, and a window can hold as many sessions as you move into it. The other layout is the
**grid** below: every session as a card at once, rather than one at a time.

**It tells you when an agent needs you.** A prioritized attention inbox, OS notifications, a taskbar
badge and a tray icon — even when the window is in the background. Each session gets a notification of
its own, named after the session and its project, and on Windows and macOS it goes away once you have read that session.
Detection runs off CLI hooks, so it catches the permission prompts a terminal heuristic misses.

**And it tells you what you missed.** Come back after being away from the machine and the inbox holds
one entry: every session that changed while you were gone, in one list, each row opening to what it
did and which files it touched. Away means away — leaving the desk, not switching windows — and the
record behind it survives a reload, a window close and a restart.

**It can draw what a session did.** The timeline viewer has a second tab, Flow: the session as a lane
graph, time running down, every subagent in a lane of its own that branches off where it was started
and joins back where it returned. Each model request shows how much context it sent, measured or marked
as an estimate. Risky commands, refused or blocked calls, and the moments a session stopped or waited for
you are marked with a symbol and a word, and *Highlights only* folds the rest away. It works for Claude,
Codex and Pi and reads the transcript, so a Claude or Pi session looks the same whether it ran in a
terminal or in the conversation view. It exports to JSON, SVG, PDF or Mermaid.

**You can hand a busy session its next job and walk away.** Stage a prompt for a session that is
working, or sitting on a permission dialog, and Switchboard types it in once the session is ready for
it — never over a turn in progress, and never over a line you have half-typed in the session's own
prompt. It is a prompt of its own, not a keystroke buffer: nothing is intercepted on its way to the CLI,
so the keys that answer a permission dialog still answer it. The session's row says what is waiting, and
says when something you left in that prompt line is holding it up — send that line and the staged prompt
follows as its own turn.

**It notices when a session's context is filling up.** For Claude, Codex and Pi it measures how much of
the model's context window the last turn used, shows it in the row ("62 % context"), and recommends a
handoff from 80 % (adjustable). Long sessions below that are marked Growing or Marathon Risk. When it is
time, a guided handoff asks the agent for a context packet, starts a fresh lean session with it, and
switches over.

**Projects are a list you control.** Add them by hand or automatically, hide them, rename them, tag
them. Nothing goes missing quietly: sessions in projects that are not on your list stay indexed and
searchable, and a line under the sidebar says how many there are and offers to add them.

**A worktree belongs to its project, and behaves like it.** Checkouts under `.claude/worktrees/` and the
two layouts beside it are gathered under one caret in their project's row, not scattered through the list
as if they were projects of their own — a worktree created inside another one included. They read the
project's settings, they are hidden when it is, and a fresh checkout with no sessions still gets a row
you can start a session in. Anything running is drawn outside the fold, so collapsing it can never hide
work in progress.

**It introduces itself once.** The first launch opens a short tour: the CLIs that are switched off, the
attention hooks nobody finds, the drag that splits a pane, why the sidebar is shorter than the session
list. Every pane that names a setting also carries it, so a thing you have just had explained is a
thing you can change without going looking for it, and some of them draw what your choice will look
like. Four ways out of it, plus Done on the last pane, and Settings → Maintenance brings it back.

**Your repository, in the app.** A git glyph on every project header opens a changes window: files
grouped by state, as a flat list or a folder tree, renames as `old → new`, click one and its diff expands inline. Polling never takes
git's index lock, so it cannot fight the agent working in that repo.

**Notes that stay attached to where they came from.** Tasks scoped to a project, a session or a
single transcript message, created from a selection or from the terminal, with a captured quote and
a jump back to the source. Plus per-message bookmarks and colored tags on both projects and sessions.

**It knows what you spent.** Per-backend token, message and cost metrics; a contribution heatmap;
tokens per backend over time; a weekday × hour grid of when you actually work. Cost is never
presented as a bill — an estimate is labelled as one, and a backend that reports no money gets no
chart rather than a row of zeroes.

<details>
<summary><b>The full feature list</b></summary>

- **Session browser** — every session, by project, with full-text search over everything you and the agent wrote in it;
  a hit shows an excerpt and opens the transcript at that place
  → [`docs/specs/54-search-index.md`](docs/specs/54-search-index.md)
- **Built-in terminal** — attach to a running session or launch a new one; seven color themes
  (Switchboard, Ghostty, Tokyo Night, Catppuccin Mocha, Dracula, Nord, Solarized Dark)
- **Multi-LLM backends** — Claude Code, Codex, Antigravity CLI (`agy`), Hermes and Pi side by side.
  Each declares its own launch options, and the settings UI is generated from that declaration.
  **Profiles** point the Claude binary at another endpoint (DeepSeek, GLM, OpenRouter…); keys stay
  `$VAR` references, resolved at launch, never written to disk. → [`docs/multi-llm.md`](docs/multi-llm.md)
- **Pi without a terminal** — a second Pi backend that drives Pi over its RPC mode and draws the
  conversation itself: streamed replies, tool calls with their output and diffs, and a question before
  it runs a command or changes a file. `/login`, `/model`, `/thinking` and `/compact` work there too, so
  logging in and switching models do not need Pi's terminal, and `/tree` walks the session's branches and
  switches it to an earlier point, and images you paste or drop go out with your message, while any other
  file is named in the text by its path. Its sessions are
  ordinary Pi sessions and reopen where they were driven.
  → [`docs/specs/30-pi-native.md`](docs/specs/30-pi-native.md)
- **Claude without a terminal** — a second Claude backend that drives the `claude` you installed over its
  stream-json protocol and draws the conversation in the same view: streamed replies, tool calls, Claude's
  own permission questions (with "always allow in this project" where Claude suggests that rule), its
  questions to you and its plans as cards you answer in place, and images you
  paste or drop go out with your message, while any other file is named by its path, which Claude reads
  when it needs it (or as `@path` by a setting). A "+" under the input's text lists what can go into the prompt: a file, a skill or command, a plan, a handoff, a task, a variable or a shell line. `/mcp` opens the session's MCP servers as the CLI's own `/mcp` does, by mouse or keyboard: their state and tools, and reconnect, enable or disable, sign in or out. A running subagent shows a badge on its row and tab, and its transcript opens live in an overlay over the conversation, the way a document does. A setting decides whether Enter during a turn holds the prompt or steers it into the turn. Scrolled back through a long turn, the prompt that started it stays pinned at the top of the
  conversation, in both views without a terminal. A `!` line runs in the project's shell and stays visible while it
  runs: its time, its last lines above the input, and a Stop for that line alone. It starts only
  in a project Claude trusts, and it has no login of its own. Its sessions are ordinary Claude sessions and
  reopen where they were driven.
  → [`docs/specs/32-claude-native.md`](docs/specs/32-claude-native.md)
- **Codex without a terminal** — a second Codex backend that drives the `codex` you installed over its app-server protocol
  and draws the conversation in the same view: streamed replies, commands and file changes with their output, and Codex'
  approval questions as cards. It needs Codex 0.151.0 or newer, starts only in a project Codex trusts, and has no login of its
  own. Its sessions are ordinary Codex sessions and reopen where they were started. Shift+Tab
  switches its plan mode, and images you paste or drop go out with your message.
  → [`docs/specs/49-codex-native.md`](docs/specs/49-codex-native.md)
- **Documents an agent reads are cards** — in the conversation view of Claude and Pi without a terminal, a
  PDF page range, an image, a Markdown or an HTML file the agent reads is one card with a first-page
  thumbnail, the name and a page count, not every page in the log. A click opens a viewer over the
  conversation with a pager and zoom, and a Markdown, HTML or whole PDF file opens there rendered; Ctrl/Cmd-click
  opens it the way your file-click setting says. Buttons open
  it in the default app or in a tab, show it in its folder, or copy its path. `Documents in the conversation` switches back to inline images. An HTML
  page or a Markdown document the agent writes into its answer as a code block has a Preview button that opens it
  rendered in the same viewer, HTML with scripts off. Every code block has a Copy button.
  → [`docs/specs/33-document-preview.md`](docs/specs/33-document-preview.md)
- **Terminal or GUI, per session** — with both halves of a pair switched on (Claude and Claude (GUI),
  Codex and Codex (GUI), Pi and Pi (GUI)), each sidebar row shows where it opens, and a session can be opened in the other view
  from the row, the pane menu, the command palette or *Resume with config*. A running session is stopped
  and opened there again in the same tab, once it is idle. The choice is remembered for that session until
  you pick *Use the default view*.
- **Codex (GUI) skills and slash commands** — type `/` for the commands this view supports, including `/skills`, `/mcp`, `/model`, `/plan`, `/compact`, `/new`, `/fork`, `/rename`, `/copy` and `/quit`. The skill picker uses the running Codex session's enabled skills and sends the selected skill by name and path. Unsupported TUI commands return an error and keep the draft. → [Codex GUI commands](docs/codex-gui-commands.md)
- **MCP servers that change while a session runs** — in Claude (GUI), Codex (GUI) and Pi (GUI), `/mcp` shows the session's servers
  with a *Reload servers* button, and an edit to the project's MCP server list reaches the running sessions without a restart where
  the CLI allows it; otherwise the conversation says to restart. → [spec 50](docs/specs/50-mcp-live-reload.md)
- **Files back to before a prompt** — in Claude (GUI), a button on a prompt puts the files the session edited back to how they were before it,
  after showing the list. The restore can be undone, and the conversation can go back too, in a fork.
- **One row per CLI** — Claude and Claude (GUI), Codex and Codex (GUI), Pi and Pi (GUI) are one row in Settings with a mode badge (Terminal,
  GUI or Both, click to change), one launch-defaults page, and one pane per project. Fields both modes share, such as the model, are set once.
  The New Session list and the welcome tour group them the same way. With both modes on, the row starts the mode you
  pick on the row's "Picker" badge (Terminal unless you change it) and a button beside it starts the other one.
  → [`docs/specs/26-settings-screen.md`](docs/specs/26-settings-screen.md)
- **Project check** — what every session of a project pays for before the first prompt: the instruction files, rules, skills and
  agents Claude and Codex load, with estimated tokens, the ones over a limit, paths, scripts and
  hooks that lead nowhere, and passages that stand twice. Measured without a model, from the "…" menu of a project's row.
  If you want more, one Claude (GUI) session reads the setup, reports up to ten findings sorted by what they bring, and applies the ones you tick. What it changed is listed and can be taken back, or kept, and then the open findings can be picked again.
  → [`docs/specs/57-project-check.md`](docs/specs/57-project-check.md)
- **Subagents for Pi** — an opt-in `subagent` tool that hands one task to an agent from a markdown
  definition, run as a separate Pi process with a fresh context; the result says what it cost.
  → [`docs/settings-reference.md`](docs/settings-reference.md)
- **Another CLI's skills, commands, agents, MCP servers and hooks in Pi** — pick a source under *Resources from* and a Pi
  session gets that CLI's skills and slash commands beside its own, and its agents through the subagent
  tool, with the tools Pi has a counterpart for. Arguments and `@file` work, and a command's shell
  lines run where its `allowed-tools` allows them. Switch on *MCP servers from the source* and its stdio
  MCP servers start with the session, their tools offered beside Pi's own. Switch on *Hooks from the source*
  and the commands it runs when a session opens, a tool finishes or the agent goes idle run in Pi too. A
  project's own directories, servers and hooks come along only when Pi trusts the project, and settings
  shows what a session would take over.
  → [`docs/specs/31-resources-from.md`](docs/specs/31-resources-from.md)
- **A diff-review tool for agy and Codex** — an opt-in launch option offers the agent an `openDiff` tool over
  MCP. A proposed change opens in the file panel and your accept, reject or edit goes back to the agent;
  Switchboard never writes the file. It is an offer, not a redirect: the agent has to choose the tool and
  agy's own approval prompt still runs — in practice agy prompts a lot before it will call the tool.
  In Codex, a decision you make later still reaches the agent, as a short message that starts a turn. Off by default.
  → [`docs/specs/34-switchboard-mcp-server.md`](docs/specs/34-switchboard-mcp-server.md)
- **Session discovery tools for agy, Codex, Claude and Pi** — an opt-in launch option lets the agent list, filter and
  search the other sessions of its project, read the last turns of one or the turns around a search hit, and list and read
  the project's handoffs. Read-only and capped. The search covers what the user and the agent wrote, not the agent's commands or tool output. Text from another session, possibly another vendor's, reaches the calling model, so it is off by
  default. Claude and Pi take them in the terminal and in the conversation view (Pi through its own MCP client, 1.1 or
  newer); Hermes cannot call them yet. Like every tool group of Switchboard's own, it can be switched on for all backends at once
  in Settings → Switchboard tools, and a backend or a project can differ.
  → [`docs/specs/35-session-discovery-tools.md`](docs/specs/35-session-discovery-tools.md),
  [`docs/specs/37-claude-on-the-seam.md`](docs/specs/37-claude-on-the-seam.md)
- **A second opinion from another backend** — an opt-in launch option for Claude, Claude (GUI), Codex, agy, Pi and
  Pi (GUI) gives the agent tools to start a read-only review on Claude (GUI), Codex (GUI) or Pi (GUI) and poll for its answer.
  The review is a real session in the same folder, shown under the caller in the sidebar, in plan mode, in Codex' read-only
  sandbox or behind Pi's approval gate, with every action it asks about refused. One at a time, ten minutes at most, no notifications. The prompt
  and the files the reviewer reads go to that backend's vendor, so it is off by default.
  → [`docs/specs/39-review-tool.md`](docs/specs/39-review-tool.md)
- **Hand a task to another backend** — a second opt-in launch option on the same backends gives the agent tools to
  start a task that may change files on Claude (GUI), Codex (GUI) or Pi (GUI) and poll for its result. The task works in a git
  worktree of its own on a separate branch, and nothing is merged into the project. It starts in a mode that asks
  before edits and commands, and each question waits for you on its row; one left unanswered for ten minutes ends the
  task. The worktree is not a sandbox, and the target's own allow rules still apply. Off by default, for the same
  vendor reason as the review. The agent can name a model and an effort level you released for the target, cancel
  its own review or task, and a pipe-driven agent can be told by
  Switchboard when one has ended, so it does not have to keep asking (off by default, because that message starts a
  turn).
  → [`docs/specs/41-task-sessions.md`](docs/specs/41-task-sessions.md)
- **A browser the agent can use** — a third opt-in launch option on the same backends gives the agent a browser inside the app: it opens
  a page, reads it, clicks, types, takes pictures and reads the console and the network list. It works in the background; a
  globe button in the session's toolbar shows the page in a pane, where you can use it too. Local addresses open at once,
  any other one asks you: once, always or not at all. Sign-ins are kept per project, apart from your own browser. What a page says goes to
  the agent and its vendor, so it is off by default, and it is no barrier for an agent that has a shell.
  → [`docs/specs/52-built-in-browser.md`](docs/specs/52-built-in-browser.md)
- **SSH hosts the agent can use** — another opt-in launch option on the same backends. You list your hosts in the settings, and the agent runs
  commands and copies files there by the host's name, without seeing the address or the key. Keys stay in your password manager's SSH agent
  or in their file; hosts from your own SSH config work too. The first use asks you, a host marked as production asks before every
  action, and an unknown host shows its fingerprint first. Files are copied only within the project and folders you add. It
  is no barrier for an agent that has a shell.
  → [`docs/specs/53-ssh-hosts.md`](docs/specs/53-ssh-hosts.md)
- **An agent that knows how full its context is** — another opt-in launch option for Claude, Codex and Pi. The agent reads the figures
  you see in the sidebar and can decide in time to write a handoff. In a GUI session it can also ask for a compaction and leave itself a
  prompt for afterwards, so a long run goes on without you. Whether it may do that is a setting: off, ask each time or automatic. It is off by default.
  → [`docs/specs/56-session-context.md`](docs/specs/56-session-context.md)
- **Documentation by section** — another opt-in launch option on the same backends as the session discovery tools. The agent searches the
  project's Markdown and reStructuredText files and reads the one section that answers, instead of whole files. It only reads, leaves out
  what git ignores except the folders you name in the project's settings, stores nothing and asks no model. It is off by default.
  → [`docs/specs/59-code-and-doc-lookup.md`](docs/specs/59-code-and-doc-lookup.md)
- **Reach another project from a session** — the app's own MCP tools can list projects, read the sessions and handoffs of
  another project, and start a review or a task there, but only where that project's settings grant the calling project
  (read and start separately). A call without a grant asks you (unless you set the app to refuse such calls without asking), and "Allow always" writes the grant; you manage the
  list on the target project's MCPs page. Any refusal is one sentence that says nothing about the target.
  → [`docs/specs/51-cross-project-mcp.md`](docs/specs/51-cross-project-mcp.md)
- **External MCP servers per project** — list MCP servers (a stdio launch or an HTTP endpoint) in a project's
  settings, as a one-line row per server with an on/off switch and a form to add or edit one; an *Edit as JSON* view
  holds the same list. Its sessions start with them for that launch only. Works for Codex, agy, Claude and Pi; Hermes
  not yet. Confirmed end to end: a Claude/Haiku turn chose and called an external tool. A project can also start its
  Claude sessions with only the servers Switchboard injects (off by default; Claude only). Each server's page says,
  without starting anything, whether the command is found, which `${VAR}` references are unset, and which backends
  take it.
  → [`docs/specs/36-external-mcp-servers.md`](docs/specs/36-external-mcp-servers.md)
- **MCP servers to choose from** — *Marketplace* in the settings lists the servers of GitHub's MCP registry, the most
  starred first, and searches it. Opening the page asks GitHub for that list; your search text goes out only when you press
  Search. Every server is marked Unverified, with its source and licence. A PyPI or npm package installs from here:
  Switchboard shows what will run, asks, and runs `uv`, `pipx` or `npm` in a terminal tab. *Installed* lists the servers on this machine, with
  the projects that use them, and updates or removes them the same way.
  → [`docs/specs/38-mcp-addon-catalog.md`](docs/specs/38-mcp-addon-catalog.md)
- **Plugins manager** — a *Plugins* group in both settings windows, also reached from the command palette, with
  the views Plugins, Apps, MCPs, Skills, Agents, Commands, Rules and Marketplace. Each is a short list with a filter and a count, and chips
  that narrow it to one or several CLIs; a row opens its own page. Plugins shows what each CLI has installed and, where the CLI says, whether it is on (read only). Skills lists every skill
  file once, whichever CLI reported it, says what each CLI makes of it, has an editor on its page, creates a new one in a CLI's skills folder and
  deletes a CLI's skill after asking. MCPs and
  Marketplace are the two entries above. Nothing is read until you open a view.
  → [`docs/specs/40-plugins-manager.md`](docs/specs/40-plugins-manager.md)
- **Templates** — a named set of defaults for a backend: *Codex with this model and sandbox*, or
  *Claude Code pointed at another endpoint*. Appears in the launch menu with its own badge.
- **Attention inbox** — a prioritized queue of every session needing you, with "focus next" and a hotkey
- **Staged prompts** — queue the next instruction for a session that cannot take it yet; it goes in when
  the session is ready, one per turn. A chip on the row counts what is waiting, opens it for reading and
  discards it, and says when your own unsent prompt line is holding delivery up
- **Native notifications** — OS toasts, dock/taskbar badge, tray icon; one per session, flood-guarded
- **Usage in the tray** — an optional second tray icon showing one backend's worst usage window as a
  ring or a badge, fixed or rotating through the backends the status bar shows. Off by default, and it
  polls nothing of its own
- **Session health & handoff** — flags sessions whose context window is filling up; one-click fresh start with a context
  packet; packets are markdown files in the project, so they are editable, greppable and travel with it.
  A picker hands one to the session you are already in, and writing one is a keyboard route out of that
  session rather than a trip to the sidebar
  → [`docs/handoffs-convention.md`](docs/handoffs-convention.md)
- **Session flow** — a Flow tab beside Events in the timeline viewer: the session as a lane graph with its subagents,
  context per model request (measured or marked as an estimate), risky and refused calls marked with their reason, a
  *Highlights only* view, and export as JSON, SVG, PDF or Mermaid. Claude, Codex and Pi.
  → [spec 46](docs/specs/46-session-flow.md)
- **Session changes** — a Changes group in a session's sidebar: the files this session edited (with how often), the
  commits it made and whether it pushed, read from its own transcript so a shared working tree stays correct. *Clear*
  marks a review; a range picker and an All / Split view cover earlier work, and a Details window shows the commits,
  files and diffs. Claude fully; Codex and Pi in part. → [spec 47](docs/specs/47-session-changes.md)
- **Session lineage** — a session that continued another's work reads as one, with the earlier ones
  folded behind a caret. Backend-neutral, and a Claude `/clear` is inferred.
  → [spec 13](docs/specs/13-session-lineage.md)
- **Nothing left running** (Windows) — a dev server or a build an agent has started ends with its session when you stop
  it, close it or quit the app. A program with a window of its own stays open
- **Subagent-aware status** — running subagents get a live indicator, an "N running" badge on the
  parent, and a two-color status dot while one works
- **Fork & resume** — branch off from any point in a session's history
- **Tags on both projects and sessions** — a chip editor with autocomplete and a color palette; the
  filter bar ANDs project chips and session chips, and the two namespaces are separate
- **Tasks & notes** — scoped to a project, session or message; status, notes, captured quote; open-task
  count badges on session cards and the project icon
- **Bookmarks** — per-message transcript bookmarks with a hover gutter
- **Saved variables** — a reusable snippet panel with template composition. A secret reached through a
  template is never inlined as plaintext: it goes through a 0600 temp file the shell reads at exec
  time, so it stays out of your history, your scrollback and the transcript your CLI uploads. A template
  can also name the project's plan and handoff directories, and `{clipboard}` composes whatever was
  copied last with the stored ones — a file or a screenshot as its path, text with the control characters
  a terminal would obey removed. Arrange them in your own order in the manager, and every picker lists
  them that way.
  → [spec 12](docs/specs/12-saved-variables.md)
- **IDE emulation** — Switchboard registers as an IDE for the Claude CLI: file opens and proposed
  edits appear in a side panel with inline or side-by-side diffs, where you accept, reject or edit
  before they are applied. Switch it off to let Claude find your real editor instead.
- **File preview** — Markdown, sandboxed HTML (no scripts), and images inline
- **Live editing** — a Markdown or HTML file can be edited *as the rendered document*: the syntax
  markers are hidden and the content is styled, while the line under the cursor shows its markers
  again. The file stays plain Markdown throughout — nothing is converted, so nothing is lost. A
  formatting bar writes the syntax for you, and a file you cannot write opens read-only.
  → [spec 19](docs/specs/19-editor-live-preview.md)
- **Version control** — per-repo changes window with inline diffs, an optional branch + counts badge,
  behind a provider seam so another VCS would be a new file, not a change to the app.
  → [spec 15](docs/specs/15-vcs-status.md)
- **Grid overview** — every open session as a live terminal card, resizable and drag-reorderable,
  with status filters and bulk actions
- **Plans** — every plan document grouped by the project it belongs to, whether the CLI wrote it into
  its own home or the project keeps its own `docs/plans/`. A shortcut hands one to the running terminal
  as a reference, the palette can ask the agent to write one where this project keeps them, and a project
  can point its CLIs at one directory so a plan written in Claude is readable by whatever runs next.
  → [the convention](docs/plans-convention.md)
- **Skills** — a shortcut hands the CLI in the terminal one of its own skills, or one you keep in
  Switchboard for every CLI. A CLI that can run a skill from its prompt gets its own command; the rest
  get a reference to the document. → [spec 21](docs/specs/21-skills.md)
- **Instructions, agents, commands and rules** — what each CLI reads, in Settings. *Instructions* (global and per
  project) lists the instruction files, memory and settings files, with the work files of a project under them;
  *Plugins → Agents / Commands / Rules* list the rest (skills are in *Plugins → Skills*). Rows carry a chip per CLI that
  actually reads them, the Instructions page also has a chip per kind, and the filter matches a name or what is inside
  the file. Editing one saves it back: the format
  is checked first, the file's own line endings survive, and a save built on a version something else has changed since
  is refused rather than winning. Commands, rules and agents can be created from a template and deleted. A session's
  sidebar has an Instructions group with what applies to it. → [spec 44](docs/specs/44-instructions.md),
  [spec 24](docs/specs/24-resource-editing.md)
- **Command palette** — F1 over your sessions, your projects and the app's own commands, under
  headings. It opens on what the app can do rather than on where you were, answers from the first
  keystroke, and each row says which key does the same thing. Commands that act on the session you are
  in are offered only when there is one, and say which one by name.
  → [spec 23](docs/specs/23-command-palette.md)
- **PDFs open in the app** — rendered page by page in the panel, instead of arriving in the source
  editor as unreadable bytes. → [spec 22](docs/specs/22-pdf-preview.md)
- **Documents stay live** — a file open in the viewer follows an agent rewriting it, keeping your
  place in it, and says so instead of overwriting when both of you have changed it
- **Stats** — one sticky filter bar (range, backend, project, model), key figures against the previous
  period, a chart with a measure and a split switch, drill-down tables, a project list with trend lines in
  the sidebar, usage windows with a burn-rate projection, CSV and JSON export. → [spec 48](docs/specs/48-stats-page.md)
- **Usage monitoring** — a status-bar segment per backend that reports a quota, with a durable cache
  that shows the last good reading when a poll fails
- **Spring cleaning** — bulk-clear stale and abandoned-short sessions, never touching starred,
  archived or live ones
- **Settings** — two-column layout in a window of its own, Apply without closing, export and
  import to move a configured Switchboard to another machine
- **The window comes back as you left it** — size, position and a maximized state survive a restart, and a window left on
  a display that is gone opens on the primary one
- **Custom launchers** — any command or script saved as a launcher, globally or per project, started in
  a monitored tab or a window of its own. A project's VS Code tasks (`.vscode/tasks.json`) are offered
  beside them, read-only
- **Log level and build provenance** — raise the log to `debug` or `silly` live in a packaged build, and
  About names the branch and commit the installation was built from

</details>

## The welcome tour

![Welcome tour](docs/images/welcome-tour.png)

The first launch opens a short tour of the things a fresh installation does not explain by itself: the
CLIs that are switched off until you say otherwise, the attention hooks nobody finds, the drag that
splits a pane, why the sidebar is shorter than your session list, what the × on a tab does and does not
stop.

Every pane that names a setting also **carries** it, so something you have just had explained is
something you can change without going looking for it — and some of the panes draw what your choice
will look like and redraw as you change it: the split zones against the grid of cards, your sidebar
with its fold, the directories a plan and a handoff
will be written to. The pictures are drawn, not photographed, which is why they can answer to a number.

Four ways out of it, plus **Done** on the last pane, and **Settings → Maintenance** brings it back at any time.

## Session overview

Every open session as a live terminal card, grouped by project — press `Cmd/Ctrl+Shift+G` or use the
overview button. Filter by status, step through the attention queue, or stop everything at once.
Cards can be resized and dragged, and the layout survives a restart.

![Session overview](docs/images/grid.png)

## Session flow

![Session flow with subagent lanes](docs/images/session-flow.png)

The timeline viewer has two tabs: **Events**, what happened to a session (it needed you, it stopped, it was forked), and
**Flow**, what the session itself did. It opens on Flow. Flow reads the transcript and draws it as a lane graph. Time runs down; each
subagent gets a lane of its own that branches off at the call that started it and joins back where it returned, and a
finished lane folds into one summary row until you open it. Every model request shows how much context it sent, against
the model's window, and a figure the transcript does not measure is marked as an estimate rather than shown as fact.
What a backend cannot tell is listed above the graph instead of being guessed.

![Marked steps and the detail panel](docs/images/session-flow-marks.png)

Risky and refused calls are marked with a symbol and a word: a destructive command from a short built-in list (a
heuristic, and it says so), a permission mode that skips prompts, a Codex escalation request and the guardian's verdict on
it, a hook that blocked a call, a denial. Select a row and the panel below gives every mark's reason and where it came from.
**Highlights only** folds the unmarked steps away, and the Events entries for a stop, a fork or a session needing you sit on
the step before them. It works for Claude, Codex and Pi, and a Claude or Pi session looks the same whether it ran in a
terminal or in the conversation view. Export a flow as JSON, SVG, a paginated PDF or Mermaid. → [spec 46](docs/specs/46-session-flow.md)

## Version control

![Changes window](docs/images/vcs-changes.png)

Staged, unstaged and untracked, grouped and counted; a rename as `old → new`; click a file and its
diff expands inline. A diff over ~200 lines offers **Open in window** — side by side in a CodeMirror
view with syntax highlighting.

## IDE emulation

![IDE emulation](docs/images/ide-diff.png)

Switchboard registers itself as an IDE for the Claude CLI, so a proposed edit opens above the terminal of the session
that asked for it, in whichever window that session lives in, instead of being sent to an external editor. Review it inline or side by side,
accept or reject whole files or individual chunks, or edit the result before it is applied. Switch it
off in the settings and the CLI goes back to discovering your real editor.

## Projects

![Projects](docs/images/projects.png)

Add projects manually (naming and tagging one as you add it, or going straight on to its settings with
**Add & Edit**) or automatically, hide or remove them (and a removal *sticks* — the sessions it
left behind do not bring it back, but a new one does), rename them, set per-project trust, or delete
one backend's history without touching another's. A worktree row is the exception: it can be hidden and
renamed, and it is deleted from the sidebar's own header rather than removed here. Projects and worktrees
whose directory is gone are cleaned up in one step with **Clean up missing**. Worktrees start ticked;
projects start unticked, because a drive that is not plugged in looks the same.

## Tasks & notes

![Tasks](docs/images/tasks.png)

A task can hang off a project, a session, or one specific message in a transcript — created from a
selection, a message gutter, or the terminal's right-click menu. It keeps the quote it came from and
jumps back to it.

A project can also list its GitHub or GitLab issues there, read-only, through the `gh` or `glab` CLI, filtered by text,
state, label and the issues assigned to or opened by you. It shows how many there are in all and loads more on a click. This is off until you turn it on in Settings.

## Session sidebar

![Session sidebar](docs/images/session-sidebar.png)

Each session has a collapsible sidebar, opened from the session's toolbar: its repository, branch and worktree, its
processes, its context fill, its project's tasks and notes, its handoffs, the instructions that apply to it, and its
connectors. Processes opens as an overview (how many, CPU, memory) with the process tree folded below, and a folded
Processes or Context group still shows its figure in the heading. On a Claude session driven over a pipe, the context
group breaks the fill down by category, memory file, skill, custom agent and MCP tool; on a Codex or Pi session driven over a pipe it
lists the token counts the CLI reports, and Pi's cost. A click on a task, issue, handoff or
skill puts it into the session's prompt; small buttons on hover open it, copy it or edit it. Its sections can be reordered
by their grips, and a right click on a heading hides or shows them, for every session; a setting decides whether a new
session starts with the sidebar open or closed.

## Writing a prompt

The conversation input checks spelling, in German and English unless you set other languages in Settings. A right click
in it always opens the text field's own menu, whatever the terminal's right-click setting says; on a marked word it offers
corrections and adds it to the dictionary. On Windows these come from the system's spell checker
where it holds the language, through a small PowerShell process that starts on first use.

In the plan, handoff and variable pickers, Enter inserts the row with its template and Shift+Enter the bare path or value.
A secret stays behind its template either way.

## Stats

![Stats](docs/images/stats.png)

One filter bar at the top (time range, backend, project, model) scopes everything below it and is
remembered across restarts. Under it: key figures with the change against the previous period (sessions,
messages, tokens, cost, cache hit rate, active days), one chart with a measure and a split switch, and
sortable tables for projects, models, backends and sessions. A row sets the matching filter or opens the
session; a heatmap day sets the range to that day. A Sessions column pair rolls up the sessions an agent
started (#809). The left sidebar lists the projects with a trend line, a Rhythm block holds the year heatmap
and a weekday-by-hour grid, and the tables export as CSV or JSON. Rate limits are a compact strip that
ignores the filter, because they belong to a subscription, not a project.

## Project check

![Project check](docs/images/project-check.png)

The "…" menu of a project's row opens it. It shows what Claude and Codex load before your first prompt, what that takes of the
context window, and what is broken in those files: a rule that is cut, a path or a hook that leads nowhere, a passage that stands
twice. A click opens the file. No model is asked and nothing is changed.

If you want it judged as well, one Claude (GUI) session reads the setup and lists what to improve, one line per finding, sorted by what
it brings. You tick, it applies, and the page shows what the session is doing, lets you answer what it asks, and says how much text every session carries before and after. What it changed
is listed file by file, with the change and a button that takes it back.

## Settings

![Settings](docs/images/settings.png)

Every backend declares what it can do, and this page is generated from that declaration — Claude's
permission mode means nothing to Codex, and Pi's dozen switches were invisible while it had a single
model box. Each option carries a *use the backend's default* box, so a setting you never touched
follows the shipped default even after that default improves.

## Keyboard

| Shortcut | Action |
|----------|--------|
| `F1` | Command palette — a session, a project or an action |
| `Cmd/Ctrl+F` | Find in file (also works in the terminal) |
| `Cmd/Ctrl+G` | Go to line |
| `Cmd/Ctrl+Shift+A` | Focus the next session needing attention |
| `Cmd/Ctrl+Shift+G` | Toggle the grid overview |
| `Cmd/Ctrl+Shift+V` | Insert a saved variable |
| `Cmd/Ctrl+Shift+P` | Insert a plan into the focused session |
| `Cmd/Ctrl+Shift+S` | Run a skill in the focused session |
| `Cmd/Ctrl+Shift+H` | Insert a handoff into the focused session |
| `Cmd/Ctrl+Shift+M` | Move mode on the focused grid card — arrows reorder, `Shift`+arrows resize |
| `Cmd/Ctrl+Shift+,` / `.` | Back / forward through the sessions you visited |
| `PageUp` / `PageDown`, `Home` / `End` | In any picker (variables, plans, skills, handoffs, the palette): a page at a time, or to the ends |

## Download

Prebuilt (unsigned) releases — **convenience only**, prefer building from source:

**[Download Switchboard](https://github.com/deadeye636/switchboard/releases/latest)**

- **macOS**: `.dmg` (Apple Silicon & Intel), macOS 13 (Ventura) or later (Electron's own floor since Electron 44)
- **Windows**: `.exe` installer
- **Linux**: `.AppImage`, `.deb`, or `.pacman` (Arch/Manjaro)

There are **no auto-updates** — the upstream updater was removed on purpose, because an unsigned
build cannot verify an update signature. Download a newer release and install it over the old one.

### macOS: first launch

These builds are **not signed or notarized by Apple**, so Gatekeeper blocks the app on first launch
("Switchboard is damaged" / "cannot be opened because the developer cannot be verified"). To approve
it: move **Switchboard.app** to `/Applications`, double-click once (it will be blocked), then open
**System Settings → Privacy & Security**, scroll to **Security**, and click **Open Anyway**. If it
still refuses, clear the quarantine attribute:

```bash
xattr -dr com.apple.quarantine /Applications/Switchboard.app
```

## Security & trust

These builds are **unsigned** and are **not audited, reviewed, or vouched for by anyone**. For
anything you care about, build it yourself rather than trusting a prebuilt binary from a third party:

```bash
git clone https://github.com/deadeye636/switchboard.git
cd switchboard
npm install
npm run build   # or build:win / build:mac / build:linux
```

That way you run exactly the code you can read. Any prebuilt release is **convenience-only** — see
the disclaimer at the top of this README.

## Development

Prerequisites, the demo environment, tests, packaging, releasing and the project structure live in
**[`docs/development.md`](docs/development.md)**.

Other documents worth knowing about:

| Document | What is in it |
|---|---|
| [`docs/development.md`](docs/development.md) | Build, run, test, package, release |
| [`docs/demo-env.md`](docs/demo-env.md) | The isolated demo instance these screenshots come from |
| [`docs/settings-reference.md`](docs/settings-reference.md) | Every setting with its real code default |
| [`docs/plans-convention.md`](docs/plans-convention.md) | Where plan documents live, so a plan written in one CLI can be read by another |
| [`docs/multi-llm.md`](docs/multi-llm.md) | How the backends, profiles and templates fit together |
| [`docs/backend-formats.md`](docs/backend-formats.md) | Each CLI's on-disk transcript format |
| [`docs/fork-features.md`](docs/fork-features.md) | Per-module breakdown of what is inherited and what is new here |
| [`docs/specs/`](docs/specs/) | Design records — why a feature is built the way it is |
| [`docs/build-windows.md`](docs/build-windows.md) | The Windows toolchain (node-gyp override, node-pty patch) |

The task board is **GitHub Issues**. `node scripts/build-backlog.js` writes a local, untracked mirror
(`docs/BACKLOG.md`) for grepping.

## Contributing

Issues and pull requests are both welcome — see **[`CONTRIBUTING.md`](CONTRIBUTING.md)** for what a change
has to satisfy before it can be merged.

Worth knowing up front, because it explains why that page is as specific as it is: this project is built
largely by AI agents working against a written rulebook, which lives in `CLAUDE.md` and `.claude/rules/`.
Two of its rules apply to anything anyone sends: a new test has to fail against the code as it was, and
nothing that lands here carries a real path or a personal name. For a change of any size, open an issue
first — several things are half-planned in issue comments that the code does not show.

Found a security problem? Please report it privately through GitHub's Security tab rather than as an
issue.

## Lineage & credits

Switchboard is a fork of a fork. The foundation is upstream work, and the credit for it belongs to
its authors — this fork exists because they built the thing worth forking.

| Repository | Role here |
|---|---|
| [doctly/switchboard](https://github.com/doctly/switchboard) | The original. Everything starts here. |
| [HaydnG/switchboard](https://github.com/HaydnG/switchboard) | The base this fork was taken from — the agent-supervision and productivity waves |
| [JeanBaptisteRenard/switchboard](https://github.com/JeanBaptisteRenard/switchboard) | Feature source |
| [brianstanley](https://github.com/brianstanley/switchboard), [kreaddis](https://github.com/kreaddis/switchboard) | Individual features ported here, credited in the commit history |

Much of what the app does today — the attention inbox, handoff, the grid overview, usage monitoring —
started upstream and was extended here rather than replaced. What is new in this fork (multi-LLM
backends, the pane layout, projects as a managed list, tags, tasks, version control, the generated
settings surface) is listed per module in [`docs/fork-features.md`](docs/fork-features.md).

Licensed under the **MIT License** — see [`LICENSE`](LICENSE). MIT includes an explicit
no-warranty / no-liability clause; it applies in full to this fork.

This fork is **not affiliated with, endorsed by, or supported by** Anthropic, OpenAI, Google, Doctly,
or any of the upstream authors.
