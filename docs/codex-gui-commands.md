# Slash commands and skills in Codex (GUI)

Type `/` in the conversation field to see the commands Switchboard handles for a running Codex (GUI) session. The list is deliberately limited to commands with a working GUI action. Codex App Server receives turns, not TUI keystrokes, so sending an unknown slash command as a prompt would make Codex answer its text instead of running the command.

| Command | GUI action |
|---|---|
| `/skills` | Open the skill picker. It lists enabled skills reported by this running Codex session, including project and plugin skills. Selecting one sends its exact name and path to Codex. |
| `/mcp` | Open the MCP server manager for this session. Use its controls for server actions. |
| `/model` | Open the model and reasoning picker. `/model <id>` selects a model offered by this session; completion lists the IDs. |
| `/plan` | Enter Plan mode. With `/plan <task>`, send the task after the mode switch succeeds. The session line shows the mode; Shift+Tab can switch modes again. |
| `/compact` | Start conversation compaction when the session is idle. |
| `/new` or `/clear` | Start a new Codex conversation in this project, in a tab of its own. The current conversation stays open. |
| `/fork` | Fork the current session through the ordinary fork flow. Codex records a session only after its first answer, so a new, empty one cannot be forked yet. |
| `/rename` | `/rename <name>` renames the session. A bare `/rename` edits the name in the header when this session is the one shown there. |
| `/copy` | Put the agent's last reply on the clipboard. |
| `/apps` or `/plugins` | Open the corresponding inventory in Settings. |
| `/mention` | Open project file completion in the composer. |
| `/status` | Show the current model and mode. |
| `/pwd` or `/cwd` | Show the session's working directory. |
| `/quit` or `/exit` | Stop the session, after the same confirmation as the Stop button. The history stays in the sidebar. |
| `/help` | List these GUI commands. |

The skill picker and the session sidebar use the same live list. If a skill is disabled or removed before sending, Switchboard refuses that selection and keeps the prompt for editing. A skill with the same name as another stays a separate row; selecting one sends its exact path. Type `$skill-name` anywhere in a prompt to invoke a skill directly. The first `$word` that names a skill of this session counts; a `$word` that names none (`$5`, `$HOME`) is ordinary text. If several enabled skills have that name, choose the intended one in the picker. If the session has that skill switched off, the prompt is refused.

While a turn runs, `/status`, `/pwd`, `/help`, `/mcp`, `/skills` and `/model` still answer at once. `/plan`, `/new` and `/fork` are refused until the turn ends, and the draft stays. A prompt sent meanwhile is held and keeps the skill picked for it. A prompt that starts with a path of more than one segment, such as `/etc/hosts is wrong`, is text, not a command; `/tmp is full` reads as the command `/tmp` and is refused.

Other slash commands are refused before a turn starts, and the text stays in the composer. That includes arguments the GUI command does not support, such as `/mcp login <name>`. Use Codex in Terminal mode for its TUI commands.

The audit against [Codex 0.174.0's TUI command list](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/tui/src/slash_command.rs) leaves these commands to Terminal mode, for the reasons given:

- `/resume`, `/archive`, `/delete`: a GUI tab holds one conversation. Open, archive or delete sessions from the session list.
- `/worktree`, `/cd`: the GUI session keeps the project it was launched in. Start a session in the other folder instead.
- `/review`: Codex runs a review as a turn of its own kind, which this view does not draw.
- `/init`: it sends a prompt that ships inside the Codex TUI, and app-server does not offer it.
- `/diff`: the TUI prints the working tree diff. Switchboard shows a project's changes in its own views.
- `/export`, `/recap`, `/goal`, `/side`, `/btw`, `/agents`, `/subagents`, `/ps`, `/stop` (`/clean`): no app-server call that this view uses covers them. Codex (GUI) draws what an agent does as lines in the conversation, and has no list of agents.
- `/permissions`, `/presets`, `/daybreak`, `/ide`, `/keymap`, `/vim`, `/setup-default-sandbox`, `/experimental`, `/approve`, `/memories`, `/import`, `/hooks`, `/config`, `/voice`, `/daemon`, `/rc` (`/remote`), `/usage`, `/debug-config`, `/title`, `/statusline`, `/theme`, `/pets` (`/pet`): they change Codex' configuration or the terminal's presentation. Approval and sandbox are set in the session's launch options.
- `/app`, `/raw`, `/tui`, `/warnings`, `/logout`, `/feedback`, `/rollout`, `/test-approval`, `/debug-m-drop`, `/debug-m-update`: terminal and diagnostic commands with no meaning in the GUI.

Codex may add commands in later releases. Unknown commands remain refused until the GUI has a defined action for them.
