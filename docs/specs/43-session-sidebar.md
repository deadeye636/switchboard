# 43 — The session sidebar

Issue #817. Status: **built**. The code is `src/renderer/session/session-sidebar.js`.

## What it does

Each session has a collapsible sidebar on its right, opened from the session's toolbar. Its groups collapse one by
one: Repository (#821), Changes (#870), Processes (#834), Context, Tasks & notes (with a project's forge issues when spec 42 is on),
Handoffs, Instructions (#823) and Connectors. That is the default order since #841, which put the two figures a user
glances at most right after the repository, and #870 added Changes after Repository; a user can change it (see "The
section order"), and a saved order is kept. A collapsed Processes or Context group shows its figure in its header (see
"Figures in a collapsed header"). The Changes group lists what this session edited, committed and pushed since the
last review; spec 47 holds its design.

## Decided by the owner (2026-11-06)

- **E1:** one per session or pane, not one per window. A user has it open in one pane and closed in another.
- **E4:** those four groups first. The breakdown by category came with #758, repository, branch and worktree with #821
  (see "The Repository group"), and changes, background tasks, the plan and bookmarks are candidates for later.
- **E6:** a new session starts collapsed.
- **E7, E8:** open or closed, which groups are open and the width are per session and survive a restart.
- **E9:** no sidebar in a grid card.
- **E10:** only groups that are open and in view read anything.

## How it fits the terminal

The sidebar is a child of the session's `.terminal-container`, so it travels with the session between panes and windows.
The container keeps its size. FitAddon subtracts the `.xterm` element's own padding, so the open sidebar is that padding,
through the `--session-sidebar-width` variable, and `safeFit` needed no change. `.xterm-viewport` gets the same inset, or
its scrollbar would sit under the sidebar. A wrapper element around xterm would have moved what every fit, the drag-over
state and the panes host address.

Opening, closing and the end of a drag each ask for one refit. A drag moves only the sidebar's own width, so it starts no
PTY resize per frame. The width shown is capped at 60 % of the container and follows the box through a `ResizeObserver`,
because a padding wider than the box would make FitAddon answer its minimum of two columns and rewrap the buffer.

## State

`localStorage` key `sessionSidebar`: one row per session, the newest 300 kept, moved on a re-key. A detached window shares
this storage, so a write reads the map fresh and changes only its own session's row. A write can still lose a change made
by another window in the same moment, which costs a remembered width.

A session with no row starts as the global setting `sessionSidebarDefault` says (`open` or `closed`, default `closed`, #831).
A row, once written, keeps its own state whatever the setting says, so changing it never moves a session that was set. There
is no "last state" option and no per-project override. `sidebarStateOf` takes the default as a third argument and applies it
only when there is no row; a write passes it too, so a width change in a session that was showing open by default stores
`open`.

### Where the state applies (#892, #893)

The global setting `sessionSidebarScope` says whose state a session shows: open or closed, the width and the open groups.

| Scope | Where the state is | Why there |
|---|---|---|
| `session` (default) | the session's own row in `localStorage` | as it always was |
| `project` | the settings row `sessionSidebarState:<owner>`, `<owner>` from `settingsOwnerPath` | not in the project blob: the project settings window replaces that blob on Save and would erase it |
| `global` | the global setting `sessionSidebarSharedState` | every window hears a change through the settings broadcast, as it does the order (#829) |

It replaced the switch `sessionSidebarShared` of #892. A blob that has only that one, on, reads as `global`
(`sessionSidebarScopeOf` in `src/renderer/lib/sidebar-groups.js`, which both pages load); the next Save drops it.

- **A write goes to the scope's state only.** The session's own row is left as it was, so going back to `session` brings
  each session's own state back on screen, in every window that drew a shared one.
- **The window that made the change applies it to its other sidebars itself**, because the broadcast skips the sender.
  Nothing is rebuilt: a sidebar opens or closes, takes the width, and its groups are set open or closed. A group set
  that way is marked, so its `toggle` writes nothing back; an unchanged state is not written at all, because a sidebar
  drawn with groups open reports them once by itself and every write is a broadcast.
- **A new scope starts from the active session.** The settings screen clears `sessionSidebarSharedState` when its Save
  changes the scope; the main window then fills it from what its active session shows (`sidebarShownState`; the last
  width and groups while its sidebar is closed, and closed when no session is active), so nothing moves in the session
  the user is looking at. A detached window waits for that write instead of starting one. In the scope `project` the
  active session's project starts from it too, a project that has a row keeps it, and any other project shows
  `sessionSidebarSharedState` until something is changed in it.
- **A project's row is read asynchronously**, when its first session mounts and again on every settings broadcast, and
  nothing is drawn or started for a project before its row was read: a state drawn first would be reported by its own
  groups and overwrite the row. A read that a write of the same window overtook is dropped. For the same reason a report
  that equals what the session shows is not written, or drawing a sidebar would give its project a row.
- **A session can keep its own state** (E4 of #893): "Keep own sidebar state" in its tab's menu and in the sidebar's
  right-click list, offered while the scope is not `session`. It marks the session's own row `own`, starting from what
  the session shows, so a re-key moves it along and the cap of 300 rows neither counts nor drops it. Released, the session
  shows the scope's state again. The row it keeps is the one the scope `session` uses, so keeping replaces what the session
  had there. Nothing cleans up a project's row when the project is removed or remapped, as with `forgeIssueFilter`.
- **Order and hidden sections are not part of it** (E1 of #893). They are global (#829, #835): a preference, not a state.

## Choices worth keeping

- **A group reads when it is open and in view.** A restart can bring back several sessions with an open sidebar. Hidden
  ones, and grid cards, mark their groups stale and read when they come into view. A group drawn open fires one `toggle`
  by itself, which reads nothing, or every build would read twice.
- **Forge issues start a CLI**, so they load with the group and after the local tasks are drawn, and refresh on a timer
  only while the group is open and shown (#882: 5 minutes focused, 15 visible, none hidden, closed or away; spec 42
  "Keeping an open list fresh"). Panes and
  windows on one project share main's answer for 30 seconds per query (#830, spec 42). The sidebar's reload button asks
  again for every open group; a button in the issues subhead reads only the issues, forced.
  The issue filters sit under the subhead: a text field, and a "Filter" button whose popover holds the state, the label
  and the two "me" toggles. How the text matches, its ×, "Show more" (#950) and how it reads the next issues (#1004) are in spec 42. A control with the caret keeps it across the group's redraw (`data-ssb-focus`).
- **Focus returns to the session** after a handoff insert, or Enter would press the row again, and after the sidebar is
  closed.
- **The head has Reload only.** The session's toolbar button opens and closes the sidebar; a close button in the head
  was a second one for the same thing and was taken out after #829. The body uses the app sidebar's thin scrollbar.
- **The sidebar is out of the container's handlers:** its right click, mouse release and wheel do nothing to the session.
- **All text is escaped.** A task title, an issue and a skill name can be someone else's.
- **Clicks:** see "The row pattern" below.

## The row pattern (#822)

Owner decisions: E1 one pattern for every group, a click inserts into the session's prompt and hover buttons offer the
rest; E2 a local task inserts its title plus a task reference.

| Row | Click | Shift+click | Hover buttons |
|---|---|---|---|
| Local task | the `taskInsertTemplate` setting (default `{title} (task #{id})`), through `taskInsertText`; Shift the bare title | the title | open in the Tasks view, copy the title |
| Forge issue | `#number` | same | preview in an overlay (#950, spec 42), open in the browser (when it has a url), copy `#number` |
| Handoff | the path, with no template (requirement 4) | same | open in the preview (editable), copy the path |
| Skill | the invocation from the backend's `skillInvocation` hook, through `skillInsertText` (template only for a skill with none), submitted unless `submitSkillOnPick` is off | same | edit: Settings → Plugins → Skills on that skill |
| Instruction file, memory file | opens read-only in the preview (#823) | same | none |
| MCP server | opens the server manager, as `/mcp` does | same | none |

- **One way to insert.** Every insert goes through `sidebarInsert` to `insertResolvedText`, with the pickers' text
  functions (`handoffInsertText`, `skillInsertText`); the caret returns to the session afterwards (requirement 8). A
  conversation view takes the text into its input, a terminal pastes it.
- **A task has a picker and a template (#857).** `terminal/task-palette.js` is the task picker (`insertTask`, default
  `Ctrl/Cmd+Shift+Y`, also a command-palette row "Insert a task"): this project's open tasks, inserted as text through the
  effective `taskInsertTemplate` (global or the project's) and left in the prompt, Shift+Enter for the bare title. `taskInsertText` lives there, and the
  sidebar's task rows insert through the same function, so one task reads the same wherever it is picked from.
- **A handoff's Open leaves the file editable**: handoffs are working documents, not configuration, so unlike an
  instruction file it opens in the ordinary preview, not read-only.
- **A memory file's row reads the neutral `path`** that the backend puts on the memory row (`title` stays the tooltip).
- **The server manager** is `openSessionServers` in `servers-dialog.js`, shared by `/mcp` and the server rows.
- **A row has only the buttons it can honour:** `sidebarRowActions`. The buttons are siblings of the row button (never
  nested in it), shown on hover and when focus is anywhere in the row, so the keyboard reaches them.
- **The row finds its object by key** (`entry.sidebarRows`), the markup carries no payload but the key. Skill rows carry
  `id`, the inventory id main computes (`skillId`), so Edit opens that skill's page without the window building an id.
- Pure parts: `sidebarRowModel`, `sidebarInsertText`, `sidebarCopyText`, `sidebarItemHtml` (`test/session-sidebar-rows.test.js`).

## The token figures (#921)

Where a backend answers `context.usage`, the Context group lists those figures under the fill:
`[{ id, label, session?, rows: [{ label, tokens | text, part? }] }]`, `part` meaning "contained in the row above" and `session` "counted over the
whole session". The backend decides which rows
there are, in its own folder; a field its CLI does not send has no row.

| Backend | What it reports | Source |
|---|---|---|
| Codex (GUI) | Last request and whole conversation, each: input, of it from cache and written to cache, output, of it reasoning, total. No cost. | `thread/tokenUsage/updated` |
| Pi (GUI) | Whole session: input, output, read from cache, written to cache, total, and the cost where Pi has a price for the model. | `get_session_stats` |

The groups marked `session` stay when the model is switched; Codex' last request goes with the fill, because it was the old model's. Pi
reports its figures also where it has no fill (right after a compaction, or for a model without a window): they are then updated beside
the fill there was, or shown without one (`usageFromResponse`).

Neither CLI says which part of the window is instructions, tools or messages, and the app does not work it out: counted figures would look as
exact as Claude's measured ones. So there is no bar by category and no share of the window here. A terminal session shows the fill alone, as
before; so does Claude, whose breakdown says more. The tooltip of a row has the exact number.

## The context breakdown (#758)

Where a backend answers `context.breakdown`, the Context group draws one bar, a row per category, and a collapsible list
each for memory files, skills, custom agents and MCP tools with their tokens. A session without one shows the total as
before: a terminal session, and pi-native, whose stats name no categories.

- **A colour belongs to its category, not to its place.** The backend answers a `slot` per category, so the colours stay
  put when a category comes or goes, as Messages does with the first turn. A category it does not know is grey. The eight slots are a
  categorical palette, validated against the sidebar's surface.
- **The bar shows what is used and the reserved buffer.** The rest of the track is the free space. Deferred tools are not
  in the context, so they have a row, no share and no segment.
- **A memory file shows its file name, its path only in the tooltip** (owner's decision on #758).
- **A list keeps its open state across a redraw.** The group redraws with every `context` op, so it reads the open lists
  from the DOM first. That state is not stored, so closing the sidebar or a restart closes them.
- **An attach redraws the group too**, or a sidebar drawn before the answer came says it has no figure until the next
  `context` op.
- **The answer can hold several hundred MCP tools.** A real answer held 440. Synthetic rows of that count measured 67 KB of
  markup and 8 ms to build and parse, so the rows are drawn with the group rather than on opening a list.
- **A group out of view marks itself stale** on a `context` op and redraws when it comes into view (E10).

## The Instructions group (#823)

Between Handoffs and Connectors (the default order since #841); closed by default, because it reads the files of two scopes (E10: only when open and in
view, marked stale otherwise). It lists what applies to this session: the instruction, memory and settings files of the
session's CLI, under the subheads Global and Project. A driver backend answers as its owner CLI; main decides that
(`get-session-instructions`, `src/app/instruction-files.js`), the window sends the session's backend and project and names
no CLI. A CLI with none shows its sentence as a note.

- **A click opens the file read-only in the preview panel** (`openFileInPanel(sessionId, path, { readOnly: true,
  editInSettings })`) and the caret returns to the session. The preview has no Save and no editing.
- **The preview's Edit button** asks main which listed file the path is (`locate-instruction`) and opens Settings on that
  file's page (`openSettingsWindow(scope, projectPath, { cat: 'instructions', item: id })`). No listed file, no navigation.
- **The path is the one place a path reaches the window**: the preview panel is path-based (label, language, watcher), so
  main sends it with the row. The id stays for Settings.
- **Edit without a located file**: the plan said no Edit button when `locate-instruction` answers null. The button is
  shown for every file opened this way and answers with a toast when main does not list the path, which saves a locate
  call per open. Read-only also stops typing (the editor is reconfigured, any file kind), and opening the same path again
  in the other mode reopens the viewer.
- **For #822 to reuse**: `instructionRow(row, meta)` draws a file row (`data-ssb="open-file"`, escaped) and
  `sessionSidebarOpenInstruction(entry, row)` opens it and returns the caret to the session once the panel has opened;
  the Context group's memory files call the same two.
- **A group drawn closed reads on its first real open.** The toggle handler only loaded a group that had been closed
  once, which a group drawn closed never was, so Handoffs and Instructions stayed empty on the first open of a fresh
  session. Groups drawn closed now start marked (`sidebarToggleAction`); a group drawn open still reads nothing on the one
  toggle it fires by itself.

## The Repository group (#821)

Where the session runs: the repository, the branch and, when the session's directory is a linked worktree, the worktree.

- **Owner decisions (2026-11-07):** a group of its own, at the top of the sidebar (the default place since #829). The figures come from a new IPC,
  cache first. It is open by default for a session with no stored state; a session that has a stored set of open groups
  keeps it, so the group starts closed there.
- **Main answers** (`vcs-describe` in `src/app/vcs.js`, `window.api.vcsDescribe`): the provider's `describeRepo(cwd)`
  names the checkout root and, for a linked worktree, the main repository's root (filesystem only: git's `commondir`).
  The branch, its state and ahead/behind come from the poller's cache when it holds that directory, else from one
  status run with the poller's own flags; the sidebar's reload button asks with `fresh` and always runs it. That run happens whether or not the version-control chip polls, because the
  group reads only when it is open and in view (E10): one spawn per open or reload at most. The answer carries names and
  paths, no backend id and no VCS name beyond the provider's label.
- **Rows:** the repository's folder name, the branch with `↑n ↓m` and an in-progress state (merging, cherry-picking), or
  "detached HEAD" with the state beside it (a rebase detaches HEAD, so it shows as "detached HEAD · rebasing"), and the
  worktree's folder name. Each row's tooltip is its path. A row only shows; it is a `div`, not a
  disabled button, so its tooltip appears (Chromium shows none on a disabled button).
- **No VCS:** "This project is not under version control." A status that could not be read leaves the branch row out.
- **Repository name in a worktree** is the MAIN repository's folder, not the worktree's: the worktree has a row of its own.
  A bare main repository has no folder to name, so there the worktree itself is the repository.
- **A separate git directory** (`git init --separate-git-dir`, #858): the main working tree's `.git` is a file, and the
  git directory lives elsewhere, so `<root>/.git` does not name the repository. `describeRepo` then reads that git
  directory's `config` (a bounded read, no spawn): `bare = true` is a bare repository as above; `core.worktree`, which a
  submodule's repository records, names the working tree; with neither, nothing on disk or in git records where the
  working tree is, so for a worktree session the repository row names the git directory (for example `app.git`), with
  the worktree row beside it. A session in the main working tree itself names that folder. The same repository can
  therefore carry two names, depending on where the session runs.
- **Follows the poller** (#858): while the group is open and shown, the sidebar subscribes to the `vcs-status-changed`
  pushes the poller already sends (`window.api.onVcsStatusChanged` returns the function that ends the subscription).
  A push for the session's directory whose branch, state, ahead or behind differs from what the group drew reads the
  group again from the poller's cache; there is no timer of its own. Closing the group, hiding it and closing the
  sidebar end the subscription, and so does closing the session's tab (`destroySession`, which a move to another window
  passes through too).
- **The poller watches what is followed** (#858): the renderer reports the folders of its open Repository groups
  (`window.api.vcsFollow`, message `vcs-follow` in `src/app/vcs.js`, the whole list per window, dropped with the
  window, and on a reload or crash recovery of that window). Main adds them to the poller's watch list whether or not the version-control chip is on, as an open changes
  window's folder is kept, and the heartbeat runs while any is followed. Closing a group removes its folder. A push
  goes to the main window and to every detached window, so a detached session's sidebar follows too.

## The Changes group (#870)

Group id `changes`, closed by default, placed after Repository. It follows the row pattern above with one deviation: a
click on a file or commit row opens the Details window at that item instead of inserting text into the prompt;
Shift+click inserts the file's path or the commit's short SHA, and hover shows Open (files) and Copy. The group
reads git only while it is open and shown; its collapsed header figure reads the database only. Spec 47 holds the model,
the timeline and the known gaps.

## The section order (#829)

A user drags a section by the grip at the right of its heading, or presses Alt+Up or Alt+Down on the grip. The order is
one global setting, `sessionSidebarOrder`, and every session sidebar in every window shows it.

- **Owner decisions (2026-11-09):** E1 the grip sits beside the `<details>`, inside a wrapper (`.ssb-slot`), not in its
  `<summary>`, so a press or Space on it never opens or closes the section. E2 the reset is a button in Settings →
  Sessions that writes at once, without Save. E3 the list functions are the variables manager's
  (`src/renderer/lib/variable-order.js`), used under their names. E4 the key is `sessionSidebarOrder`. E5 a settings
  change now reaches every window, detached ones included (below).
- **Reading the order:** `orderSidebarGroups` drops an id it does not know, counts a repeat once, and puts a section the
  list does not name, one added in a later version, right after the section that comes before it by default.
- **One funnel for a move:** `commitSidebarGroupOrder` moves the slots of every sidebar in this window (it never rebuilds
  them, so a section keeps what it read), updates this window's `appGlobalSettings`, writes the key through
  `mergeSetting` and then calls `notifySettingsChanged`. The broadcast skips the sender, which is why the sender applies
  the move itself. A failed write puts the old order back and says so.
- **The other windows** apply it from `reapplyGlobalSettings` through `sessionSidebarOrderChanged`, which only reads.
  Until #829, `broadcastSettingsChanged` sent to the main and the settings window only, so a detached window took any
  global setting at its next start. It now sends to every window but the sender. To keep that cheap,
  `reapplyGlobalSettings` switches the GPU renderer only when its value changed: the switch reloads WebGL into every open
  terminal past the per-mode policy.
- **A drag carries its own type**, `application/x-switchboard-sidebar-group`. The terminal container under the sidebar
  lets it through (`isPaneTabDrag`), so a section dropped on the terminal inserts nothing, and the sidebar keeps drag
  events from that container while its own drag runs.
- **The settings screen does not hold the key.** Its Save reads the blob fresh and writes only its own fields, so an open
  settings window cannot put an old order back.

## Processes (#834)

What the session costs the machine: its process tree from its root (the terminal's shell, or the pipe child of a
backend driven over a runtime protocol; both are `session.pty.pid`), each process with its name, CPU and memory. Closed
by default, between Repository and Context (#841).

- **An overview first, the tree folded below it (#845).** The open group shows three rows, process count, CPU and
  memory, and under them a "Process tree" fold of the Context breakdown's kind (`.ssb-sublist`) with the row count beside
  it, `M of N` when the list is cut at `MAX_ROWS` (the note saying so sits inside the fold). The fold is closed by default; a redraw (a tick that changes shape, a reload) reads its state from the DOM first,
  so it stays as the user left it while the sidebar is open. It is not stored: a new sidebar starts folded.

- **Owner decision (way a):** Windows measures through `@vscode/windows-process-tree`, a native module (N-API, so no
  rebuild per Electron version). It is in `optionalDependencies`, required lazily, and unpacked from the asar; a machine
  where it did not build answers that it is not installed, and the group says so. Building it needs the
  Spectre-mitigated MSVC libraries (`docs/build-windows.md`).
- **One measurement for every session.** `src/app/process-usage.js` takes one `getProcessList(process.pid)` and one
  `getProcessCpuUsage` (its worker reads the times a second apart, off the main thread). Every shell and pipe child is a
  direct child of the main process, so its descendants hold every session; each session is cut out of that one list by
  its root pid. macOS and Linux run one `ps -A -o pid=,ppid=,rss=,time=,comm=` and take CPU as the CPU time used between
  two samples; the first sample therefore shows memory only. CPU is a share of all cores, 0 to 100, on every platform.
  A sample answers every request within `REUSE_MS` or while it is out, so several sidebars and windows cost one.
- **Measured only when looked at.** The group's read starts a poll (`SIDEBAR_PROCESS_POLL_MS`, 4 s). A collapsed group
  goes on at `SIDEBAR_PROCESS_POLL_COLLAPSED_MS` (15 s) for the figure in its header (#840); showing the sidebar or the
  group again with the group collapsed measures once at once. A tick with the sidebar out of view or the window hidden
  measures nothing and waits; when the sidebar comes back into view (its pane or tab is shown again) the next tick runs
  at once, while a window shown again waits for the next tick (up to one interval); a hidden group, a closed sidebar
  or a removed session ends the poll, and the next read starts it again. Nothing in main runs on its own.
- **Only what changed is redrawn.** Rows are keyed by pid: a row whose figures did not move is not touched, a row that
  came or went is inserted or removed, and the overview and the tree's count update their text. The rows are patched
  while the fold is closed too, so opening it shows the last sample at once. No animation.
- **The answer is neutral:** per session `running`, a total `{ cpu, memory, count }` and at most `MAX_ROWS` rows
  `{ pid, name, depth, cpu, memory }`. No command line, no path, no backend id.
- A process that ends between two samples drops out; a session whose root is not running says it has no running process.

## Figures in a collapsed header (#840)

A collapsed group shows nothing of its body, and two groups hold a figure worth a glance without opening them. Their
header carries it at the right, in the row-meta tone, and only while the group is collapsed (the stylesheet hides it in
an open one, whose body shows the same figure).

- **Processes:** the session's total CPU, in the total's own format (`processHeadFigure`, `sidebarCpu`). It comes from
  the slow poll above. A session with nothing running, an unsupported machine or a first sample without CPU shows no
  figure, never `0 %`.
- **Context:** the share of the window in use, rounded (`contextHeadFigure`). It costs no read: the figures come from
  what the conversation view and the session already hold, so it is set when the sidebar is shown, when it comes into
  view, on the conversation view's context change (a session driven over a pipe) and after `loadProjects` refreshed the
  session objects (a terminal session's `contextFill`, `sessionSidebarSessionsChanged`), collapsed or not. The open
  group's body still redraws only on the conversation view's context change, as before. While the app sidebar shows
  another tab than Sessions, `loadProjects` waits for the way back, and a terminal session's header waits with it.
- The header stays one line; the name and the figure sit in two spans (`.ssb-group-name`, `.ssb-group-figure`).
- **Spoken apart (#842).** The drawn figure is `aria-hidden`; a `.visually-hidden` span beside it carries what a screen
  reader says, with what the number is: ", CPU 3.2 %" for Processes, ", 42 % used" for Context. It follows the drawn
  figure (empty with no figure) and is hidden with it in an open group, so an open group announces its name only.
  Read from Chromium's accessibility tree (CDP `Accessibility.getPartialAXTree`, Electron 45): collapsed "Processes ,
  CPU 3.7 %" (Chromium puts a space before the absolutely positioned span; the comma still gives the pause), open
  "Processes", a group without a figure its name.

## Hidden sections (#835)

A user can hide a section and show it again. The list is one global setting, `sessionSidebarHidden`, a list of section
ids, and every session sidebar in every window hides the same sections.

- **Owner decisions (2026-11-10):** Settings → Sessions offers the same list as the sidebar (a switch per section), not
  only a "show all" reset. Every section may be hidden; the sidebar then shows a note that says how to bring them back,
  instead of the last switch being locked.
- **Where the list opens:** a right click on a section's heading, its grip, the sidebar's head, or the empty sidebar's
  note. The context-menu key and Shift+F10 arrive as the same `contextmenu` event, at a point Chromium puts on the
  focused control; an event with no position opens the list under the control. A right click on a section's rows is not
  the list. The list is the terminal menu's surface (`popover terminal-context-menu`)
  with `.popover-option` rows as `menuitemcheckbox`; it stays open while sections are checked and unchecked, the arrows,
  Home and End move, Escape and Tab close it and give the caret back, a click outside closes it.
- **A hidden section reads nothing.** `loadSidebarGroup`, every section's one way to read, returns before reading and
  marks the section stale. Showing a section that is open reads it at once when the sidebar is in view, else when it
  comes into view.
- **The slots are hidden, never rebuilt** (`applySidebarHidden`), so a section keeps its open state and its place in the
  order. Alt+Up and Alt+Down step past the neighbouring SHOWN section; a hidden one keeps its place.
- **One funnel for a change**, as for the order: `commitSidebarHidden` applies it to every sidebar in this window, updates
  `appGlobalSettings`, writes the key through `mergeSetting`, then calls `notifySettingsChanged`. A failed write puts the
  old list back and says so. The other windows apply it from `reapplyGlobalSettings` through
  `sessionSidebarHiddenChanged`, which only reads.
- **The names live in `src/renderer/lib/sidebar-groups.js`**, which the settings window loads too (it does not load the
  sidebar). The sidebar's own table adds a loader per id; `test/session-sidebar-hidden.test.js` checks both name the
  same ids in the same order. The settings switches write at once like Reset order, and each reads the stored list fresh
  before it changes its own section, because the settings window holds a snapshot.

## Known gaps

- Two windows moving sections at nearly the same moment can each end up drawing the other's order while the database
  holds the last write. The same can happen in one window when a move's write fails just before a later move's write
  succeeds. The next settings broadcast or a restart puts it right. The hidden sections (#835) have the same race: a
  sidebar writes its whole list from its window's cached copy.
- An open settings window does not follow a section hidden from a sidebar: its switch shows the state the window opened
  with until one of its switches is used, which reads the stored list and sets every switch from it.

- A backend that measures no context fill shows "No figure for this session yet." rather than leaving the group out, as
  does a session that has not reported yet. A projected capability could tell the two apart; nothing does yet.
- MCP status exists only for a session driven over a pipe. A terminal session leaves that row out.
- The Context group in a terminal session updates when the group is reloaded, not live.
- MCP is missing from the breakdown until the servers have settled, up to a minute after the start (spec 32). The core
  then asks the fill once more and the group redraws. While a turn runs it waits, and a turn that ends after they
  settled brings them itself. A server answer that does not come ends the wait without that ask.
