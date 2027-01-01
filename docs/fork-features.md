# Fork Features

> **Lineage.** This repo (codename *deadeye*) is a downstream fork of a fork:
> `doctly/switchboard` (original) → `HaydnG/switchboard` (base) →
> `JeanBaptisteRenard/switchboard` (feature source) → **this fork**. The foundation is
> upstream work and the credit for it belongs to its authors; it has since been
> substantially rewritten here. **Waves 1–3 below document what the HaydnG base adds over
> upstream `doctly`** (inherited by this fork). **Wave 4 documents what *this* fork adds on
> top of HaydnG.**

Everything in the HaydnG base fork (`HaydnG/switchboard`) that is **not** in the upstream
project (`doctly/switchboard`). The base fork takes upstream `v0.0.30` to `v0.1.0`,
adding two major feature waves plus a set of reliability/packaging fixes.

At a glance:

- **19 new renderer modules** in `src/renderer/` (pure, `node --test`-covered logic — they lived in
  `public/` until #214 moved every source file under `src/`)
- **47 new test files** at the time this list was started (72 total under `test/`; the base fork had 29) —
  count `test/` for today's number, it has grown several times over
- **Two feature waves**: an *Agent Supervision* layer and a *Productivity* layer
- **A reliability/infra wave**: crash-resistance, packaging, caching, hardening

> How this was derived: `git diff upstream/main...main`. Per-feature design docs
> live in `docs/specs/` (features 01–08); the planning context now lives in the
> GitHub Issues.

---

## Wave 1 — Agent Supervision

Turns Switchboard from a session browser into an "agent control room": explicit
per-session state, a prioritized attention queue, health/cost insight, and safer
human control flows. Upstream tracked some raw runtime state inline; this fork
extracts it into tested pure modules and builds a full supervision UI on top.

### Session status model
`src/renderer/session/session-status.js`

- A formal status model: **Needs You → Ready → Working → Running → Exited →
  Idle**, each with a label, CSS class, priority, and inbox membership.
- Derives status from runtime state (`attentionSessions`, `responseReadySessions`,
  `sessionBusyState`, `activePtyIds`, open/closed terminals).
- Helpers for inbox ordering, status counts, and status filtering — all pure and
  unit-tested (`test/session-status.test.js`).

### Session lineage / provenance (#223, #193)
`src/session/session-lineage.js`, `src/renderer/shell/sidebar-lineage.js`, spec 13

- A session that continued another's work folds its earlier sessions under the live head behind a
  **"▶ N earlier"** caret (the subagent-nesting affordance), each a **full session row** with all its
  actions; a live earlier session stays its own row. Lineage is a tree — each head walks its own path up,
  so a shared ancestor can appear under more than one head (Model A).
- Backend-neutral via `lineageParentId`/`lineageKind`: Hermes `parent_session_id`, a Claude fork's
  `forkedFrom` and a Pi fork's `parentSession` are hard links; a Claude `/clear` (no on-disk back-link) is inferred and labelled a guess —
  never presented as fact.
- #223: a `/clear` folds the old session onto the new one so the tab follows — **including with several
  sessions live in one folder**. No folder-local signal (mtime, cwd, gitBranch) can attribute a clear, so
  Switchboard asks the CLI instead: each launch gets a per-spawn hook settings file whose `SessionEnd`
  hook names the terminal, and the CLI then reports which terminal cleared which session. A fact, not a
  guess. Two terminals clearing in the same folder at the same moment still bail on purpose (#242).
- Tested: `test/session-lineage.test.js`, `test/clear-rekey.test.js`, `test/sidebar-lineage-vm.test.js`.

### Session visit history
`src/renderer/session/session-history.js`

- Browser-style **back / forward** through visited sessions
  (`Ctrl/Cmd+Shift+,` / `.`, rebindable). Temporal order, unlike `navigateSession`,
  which cycles the sidebar's spatial order.
- A visit stack with a cursor; going somewhere new from the middle abandons the
  forward tail, and a back/forward jump never records itself. Entries whose
  session is gone are pruned, not navigated to. Pure and unit-tested
  (`test/session-history.test.js`).

### Attention inbox + status chips
`src/renderer/shell/sidebar.js`

- An **"Attention" section** that appears above projects whenever any session
  needs human action, has finished with unread output, or is actively running.
- The list is **priority-ordered** with a working **"Focus next"** button
  (`getNextAttentionInboxItem`) that cycles through everything needing you.
- Visible **status chips** on session rows so state is conveyed by text, not just
  a colored dot.
- **Sticky inbox** (global setting `stickyAttentionInbox`, default on) — the section
  pins to the top of `#sidebar-content` while the project list scrolls under it.

### Grid command center
`src/renderer/views/grid-view.js`

- Per-card status chips and per-project counts.
- Status **filters** in grid mode: All / Needs You / Ready / Running.
- Attention-session card actions stay visible (not hover-only).
- **Auto-open running sessions** in the grid (`getGridAutoOpenSessionIds`) —
  reattaches to live PTYs only, never spawns a new `claude`.
- **Keyboard move mode** (`Ctrl/Cmd+Shift+M`, rebindable) — the a11y counterpart to
  pointer drag/resize: arrows reorder the focused card, `Shift`+arrows resize it,
  `Esc`/`Enter` leave. While the mode runs it gates its keys away from the focused
  terminal; every exit path (blur, card destroyed, grid closed, focus moved) clears
  it. Announcements go to a grid-owned live region, separate from the attention one.

### Session health + handoff packets
`src/renderer/session/session-health.js`

- A health model: **Healthy → Growing → Marathon Risk → Handoff Recommended**.
  Handoff Recommended comes from the **context fill**: the last turn's input
  against the window of the model it ran on, or against the point where the CLI
  compacts by itself where that is known (#957), at a global threshold (default
  80 %). User turns, entries, active time, cache reads and the largest prompt
  raise Marathon Risk at most (#620, `docs/specs/28-session-health.md`).
- The fill is measured for Claude, Codex and Pi and shown as text in the row
  ("62 % context · 4h active", switchable); Hermes and agy cannot measure it
  and show no health badge.
- Shows *why* a session is flagged (the fill first, then the crossed thresholds)
  in the handoff dialog.
- `buildHandoffTemplate()` / `buildHandoffRequestPrompt()` generate a structured
  handoff packet so a long/expensive session can be continued cheaply in a fresh
  one. (Wired into one-click handoff — see Wave 2.)

### Per-session timeline
`src/renderer/session/session-timeline.js`

- A per-session event log (capped at 80 events) for the supervision-relevant
  moments: started, busy, idle, needs-attention, response-ready, exited, stopped,
  forked.
- Searchable/filterable timeline viewer, separate from raw terminal scrollback.

### Session card details / traffic-light metrics
`src/renderer/session/session-card-details.js`

- Compact per-session metric labels (turns, cache, context fill (#620), active time, message count)
  with **green/amber/red** traffic-light levels for each metric and for
  last-activity age — so an at-risk session reads at a glance.
- Worktree label extraction for a session working in one — all three conventional layouts and either
  separator since #582, and since #586 the whole chain (`agent-a / hotfix-1`) rather than the leaf, so two
  checkouts of the same name under different agents do not read alike. `worktreeLabelOf`
  (`src/shared/worktree-path.js`) is the one answer; every surface that names a worktree asks it.

### Usage monitoring (per backend, #191)
`src/renderer/shell/usage-status.js`, `src/backends/usage-format.js`, `backends/<id>/usage.js`

- **One status-bar segment per backend that reports a quota**, each with its own badge and each
  selectable in *Settings → Usage & notifications*. A backend declares the capability on its
  descriptor; nothing in the core names a backend id.
- **Claude** is fetched live from the API (5h, weekly, Sonnet, Opus, and the extra-usage credit pool
  with money formatting). **Codex** is read out of its own transcript — no network call, no credential
  access — so its figure is *as of its last run*: the segment dims past an hour and its tooltip says
  when it was measured. **Antigravity** reads AGY's loopback quota service, preferring any running `agy`
  process — its own sessions or one started in a terminal — and otherwise using one bounded probe that
  backs off while it keeps failing; the old Google OAuth endpoint remains a best-effort fallback.
  Isolated demo/sandbox runs never start or query the real AGY CLI. Hermes and Pi have no quota and never
  appear.
- **A switched-off backend is never fetched.** Colour thresholds are keyed on how fast a bucket
  refills, not on a window name, so a backend that invents its own windows still colours correctly.
- Graceful states for rate-limited / unavailable / never-reported / **stale-cached** usage, including
  retry-timing hints.

### Spring cleaning (bulk session cleanup)
`src/renderer/session/session-cleanup.js`

- Finds stale sessions safe to clear out:
  - **Age-based candidates** (inactive ≥ 3/7/30 days), excluding starred,
    archived, and live sessions.
  - **"Abandoned short"** sessions — started, barely used, then left untouched
    (conservative bounds on messages, user turns, and cache-read tokens; unknown
    metrics are never flagged).
- Selection summary (count + project span).

### Accessibility hardening
`src/renderer/lib/a11y-utils.js`

- Make custom clickable rows keyboard-operable: `role="button"`, tab focus, and
  Enter/Space activation.
- Sync icon-button `title`s to `aria-label`/tooltip.
- Live-region announcements for status changes ("3 sessions need attention") and
  `prefers-reduced-motion` support across ripples, spinners, shimmer, toasts.

### Safer human-control dialogs
`src/renderer/dialogs/control-dialogs.js`

- App-styled confirmation dialogs/toasts replacing native `confirm`/`alert` for
  archive, hide-worktree, remap, and stop actions — with affected counts/names,
  an explicit destructive-action label, and an **Undo** path where supported.

---

## Wave 2 — Productivity (specs 01–08)

Gets the supervision intelligence *out of the app window* and shortens every
context switch. Each feature has a full design doc under `docs/specs/`.

### 01 — Native notifications + badge + tray
`src/renderer/shell/notification-policy.js`, `src/app/notifications.js`

- Native **OS notifications** when a session needs you while Switchboard is
  unfocused; clicking one focuses the window and that session.
- **Dock/taskbar badge** count of inbox sessions; **tray icon** with summary
  tooltip and a menu (Open / Focus next attention / Quit).
- **One notification per session** (#847), titled with the session and its project and grouped by
  project; a new event replaces the session's entry, and reading or removing the session takes it away.
  A flood guard (5 per 10 s) folds the rest of a burst into one summary. Linux gets plain per-session
  toasts under the same guard. (This replaced the old coalescing into one "3 sessions need you".)
- Global Settings toggles (notifications on/off, notify-on-Ready vs only-Needs-You).
- The notify/badge decision is a pure, unit-tested helper.
- An **optional second tray icon** showing usage (#113): one backend's worst window as a
  ring or a badge, in that backend's own colour, fixed or rotating through the ones the
  status bar shows. Drawn in the renderer — the main process has no canvas, and the app
  has no close-to-tray, so a renderer is always there. On macOS the figure goes beside
  the icon with `setTitle` rather than into a bitmap the menu bar cannot recolour. It
  reuses the status bar's own reading: no poll and no fetch of its own.

### 02 — Next-attention hotkey + alert sound
`src/renderer/shell/alert-sound.js`, `src/renderer/app.js`

- A configurable in-app **hotkey** (default `Cmd/Ctrl+Shift+A`) to jump to the
  next session needing attention, working even while a terminal is focused.
- An optional **alert sound** on a new "Needs You" (coalesced, off by default),
  with the decision logic unit-tested.

### 03 — "While you were away" recap
`src/renderer/shell/away-summary.js`, `src/renderer/shell/away-overview-view.js`,
`src/renderer/shell/presence-report.js`

- Tracks whether **you** were away — not whether a window lost focus (#386).
  `src/app/presence.js` owns it: every window reports focus and input, and main
  is the only place that can see all of them. Since #673 main also polls the
  OS idle time, so working in another application is not an absence either.
  Switching windows and sessions while you work shows nothing; the attention
  inbox is the surface for that.
- On coming back after a real absence you get **one entry in the attention
  inbox**, and opening it shows **one overview of every session that changed**:
  rows expand to that session's events and the files it touched, and each row
  has a button that reveals its session in the window that holds it (#402).
- It used to be a banner over the terminal, per session, in whichever window
  rendered it — so the answer to "what did I miss" sat wherever the sessions had
  been scattered to, and a stray keystroke destroyed it before it was read.
- Losing it is a decision now: closing the overview leaves the entry to be opened
  again, and only its × discards it. Every inbox row has that × — dismissing a
  session settles it *without* marking it as read.
- The record behind it lives in the main process (#396), so it survives a reload,
  a window close and a restart — the exact span the recap exists to describe.
- Two settings: show it at all, and how long counts as away.

### 04 — One-click handoff
`src/renderer/handoff/handoff-actions.js`, `src/renderer/dialogs/dialogs.js`

- Turns "Handoff Recommended" into a single guided flow: ask the current agent
  for a handoff packet → start a fresh, lean session seeded with it → switch to
  it. Every token-spending step is explicit and cancelable.

### 05 — Hook-based attention detection
`src/shared/attention-source.js`, `src/app/hooks.js`

- A more reliable attention signal sourced from **Claude Code hooks**
  (`Notification` + `Stop` events) via a local `127.0.0.1` HTTP ingest server,
  catching permission/tool prompts the OSC-9 regex misses.
- Direct session correlation via the hook's `session_id`; the OSC-9 heuristic
  remains the fallback. Classification/precedence is a single tested helper.
- Opt-in: only writes to `~/.claude/settings.json` when enabled, and removes its
  own handlers reversibly when disabled.

### 06 — Bulk actions from the grid
`src/renderer/shell/bulk-actions.js`, `src/renderer/views/grid-view.js`

- Safe bulk actions scoped to the current grid filter: **Step through queue**,
  **Mark all ready as seen** (with Undo), and **Stop all running** (destructive →
  confirmation listing names). Target computation is pure and tested.

### 07 — Session groups (visual folders) — **removed (#185)**

Shipped, then taken back out. Session tags carry the same idea on a better model
(many per session, their own table, central management) and the tag filter (#164)
selects the same set a group section drew — so groups, the folder-first sidebar
layout and the grid's group regions were deleted rather than maintained twice.
The design record survives in `docs/specs/07-session-groups.md`.

### 08 — Flexible grid layout (resize / drag)
`src/renderer/views/grid-layout.js`, `src/renderer/views/grid-view.js`

- **Resize** grid cards to span columns/rows (snap presets 1×1 / 2×1 / 1×2 / 2×2 /
  full width; up to 3 rows via the keyboard move mode) and **drag to reorder**
  them, with a live FLIP reflow preview and snap-layout popover.
- Per-session span + order persist across restarts; a "reset layout" affordance
  restores the uniform grid. Geometry math is pure and tested.

---

## Wave 3 — Reliability, packaging & hardening

Smaller but important changes (mostly in main/Node-side files).

### Crash & lifecycle resilience
- **Single-instance lock** (`requestSingleInstanceLock`) so replacing a running
  AppImage doesn't orphan PTYs.
- **Exit banner**: when a session's process dies, the terminal stays mounted with
  a banner instead of silently closing.
- **What a session started ends with it** (Windows, #986): Stop, closing the tab, a relaunch and quitting end the programs a CLI
  has started, also those whose own shell has ended. A program with a visible window stays, and so does a server that all sessions of
  a CLI share. Not for plain terminals and Hermes. How it works and its limits: [`specs/60-session-programs.md`](specs/60-session-programs.md).
- **Restore open sessions** across a normal quit/relaunch, with a one-shot restore
  on app restart (`src/renderer/shell/update-restart.js`; originally built for auto-update
  relaunches — the auto-updater itself has since been removed from this fork).
  Restored is what was **running**, not only what had a tab (#438) — and the two come back
  differently, because the goal is the state at quit rather than a busier one:
  - a session that had a **tab** is reopened with its tab, as before;
  - a session that was only **running** (its tab closed, its CLI still going — the quit guard already
    counts it) gets its **process back and no tab**. The sidebar marks it running and a click
    reattaches it with its scrollback, exactly as before the quit. The exception is a review row (spec 39): one
    running without a tab is not brought back, because the review it ran for ended with the quit.

  In panes mode such a session keeps its tab in the saved layout, drawn dormant. Its placeholder follows
  the process it describes: once the poll has seen the restarted process it stops saying "not running"
  and offering Launch, and says so again if the process ends (#668).

  The set is written on the unload that goes with a quit, and a crash or a killed process never unloads.
  A session re-keyed while the app runs (a `/clear`, a fork) is therefore renamed in the saved set on the
  spot, as the pane layout and a window of its own already were (#669); otherwise the next launch resumed
  the session from before the `/clear`. Chromium writes that state to disk on a delay of its own, so the app
  asks it to commit shortly after each re-key, or a kill right after it would lose the rename. The price:
  after a crash, a fork re-keyed before its first turn has no transcript under its new id yet and is skipped
  by the restore instead of resuming its parent — which is what a normal quit already did.

  A window of its own restores its own sessions the same way, telling the two apart by its saved pane
  arrangement. A plain terminal stays excluded: it has no transcript, so a reopened one would be a
  fresh shell wearing the old session's name.

### Session/cache correctness
- **Reconcile the cache with the filesystem** on `get-projects` so sessions stop
  going missing (`test/reconcile-cache.test.js`).
- **A name given in the app stays (#961).** A title from the CLI replaces it only when it is a new one, and clearing the name brings
  the CLI's title back. The cases that cannot be told apart are in `docs/specs/30-pi-native.md`.
- **A damaged search index repairs itself (#959)** in the background, and the search says that matches may be missing meanwhile. A
  search that fails says so and leaves the list unfiltered instead of showing an empty one.
- **Detect missing project paths** and let the user remap them; show error
  feedback and disable clicks on missing projects.
- **Canonicalize/dedupe** project folders that resolve to the same path.
- Don't apply the worktree default when resuming a session.
- **Adaptive polling** of active sessions (faster when active, slower when idle)
  and resolving `projectPath` from cache metadata instead of re-reading JSONLs.

### Durable caches & DB robustness
- **Durable usage cache** (`src/backends/usage-cache.js`) so usage survives rate-limits with a
  stale-but-useful fallback, including a write fallback.
- **SQLite busy/locked retry** wrapper (`src/db/sqlite-busy-retry.js`) for overlapping
  watcher/index writes.

### Security hardening
- Route terminal **copy through the main-process clipboard** and handle **OSC 52**.
- Harden the interactive `claude` spawn and the MCP lock file.
- Use `execFileSync` for Keychain reads (avoids shell interpolation).
- Add `dompurify` for safe HTML rendering.
- Renderer IPC security hardening and shell hardening (integrated
  upstream-safe PRs).

### Packaging & release
- **Arch/Manjaro `pacman` target** (published as `switchboard-doctly` to avoid a
  name collision), plus multi-size Linux **icons** (`build/icons/`).
- Fork release pipeline via GitHub Actions with **unsigned fork builds** (no
  signing secrets required), publishing to `HaydnG/switchboard`.

---

## Wave 4 — deadeye fork additions (on top of HaydnG)

Everything below is added by **this fork** on top of the HaydnG base. Derived via
`git diff haydng/main...main`. Some items are ports of other community forks (noted).

### Onboarding

- **A welcome tour on the first launch (#146)** — a set of panes over one dialog, opened once on a profile
  that has no `welcomeDismissed`, and reachable again from **Settings → Maintenance** (it is a thing you do, not a plate to read). What makes it more than a
  splash screen: **every pane that names a setting also writes it**, through the route that setting is
  actually written by (a flat merge, a read-modify-write for the nested ones, the hook call for the
  attention hooks) and re-applied in the window on the spot. Some panes draw the effect of their own
  controls — the arrangement, the sidebar's fold, what the × on a tab does, which
  directories a plan and a handoff go into — and redraw as the controls change. The figures are inline
  SVG rather than screenshots, because a picture that answers to a number cannot be a PNG. It names no
  backend: a pane about a CLI's own option asks the registry which backend declares it and shows that
  backend's label.

### Multi-LLM backends

The largest structural change this fork makes: Switchboard stops being a Claude-only cockpit and
becomes a **multi-CLI** one. Full spec: [`multi-llm.md`](multi-llm.md).

- **Five backends, one app** — Claude Code, **Codex**, the **Antigravity CLI** (`agy`), **Hermes** and
  **Pi** run side by side in one sidebar, one FTS index, one launch menu and one stats view. A backend is a folder under `backends/`
  with a single descriptor; the registry, scanner, watcher, launch menu, settings page, Configure
  dialog, badge, search, stats and resume all derive from it.
- **Pi driven through its runtime (#568)** — `Pi (GUI)` starts `pi --mode rpc` instead of Pi's TUI and
  draws the conversation from its events: the turn being streamed, tool calls and their output, and
  questions an extension is waiting on. It has no terminal. A text field sends, queues and steers turns,
  and before `bash`, `powershell`, `edit`, `write`, a delegation to the `subagent` tool, a taken-over
  command's shell line or a taken-over MCP tool runs, the call is shown with its command or diff and waits for
  allow once, allow for the session, or refuse. Its sessions stay Pi's rows. A marker in the
  transcript says how a session was driven, and the row reopens there. **Pi's own commands (#642, #643)**:
  `/login` (subscription or API key), `/logout`, `/model`, `/thinking` and `/compact` work in the text field.
  The questions they ask appear as cards in the conversation. `/tree` (#646) opens the session's branch tree
  in a dialog and moves the session to an earlier point, with or without a summary of the branch it leaves;
  a picked message of the user's goes back into the text field. Pi's other terminal commands say where the
  function lives instead of going to the model as a prompt. The text field completes as you type: `/` lists
  Pi's commands, prompt templates and skills, `/model`, `/thinking`, `/login` and `/logout` list their
  arguments, and `@` lists the project's files. An image pasted or dropped into the conversation goes out
  with the next turn (#656); any other file is named in the text by its path (or as `@path` by a setting), for the
  model to read itself (#699, #922). Spec:
  [`specs/30-pi-native.md`](specs/30-pi-native.md).
- **Claude driven through its stream protocol (#653)** — `Claude (GUI)` starts the installed `claude` in
  print mode with stream-json on both sides, the protocol the Claude Agent SDK wraps, and draws the
  conversation in the same view as `Pi (GUI)`. Tool approvals are Claude's own permission prompt,
  answered on a card: allow once, refuse, and "for this session" where Claude suggests something for the
  session, worded as what it allows, and "always allow in this project" where Claude suggests a rule for the
  project's local settings, which Claude then writes itself (#674). `AskUserQuestion` and `ExitPlanMode` arrive as a question card and a
  plan card. A pending card takes the input's place until it is answered, from the keyboard like in the CLI:
  a tab per question, numbered options, notes and "chat about this" (#704). A text field sends, queues and
  steers turns, and Stop interrupts the turn without ending the process (Stop and Escape ask for a second press,
  unless *Confirm before Stop* is off, #994). A prompt sent during a turn is held
  by the app until the session is idle, so it can still be edited or withdrawn (#702); Ctrl+Enter steers it
  into the running turn instead, where it can be taken back until it is delivered (#995; Claude and Pi, not Codex), and
  *Enter while a turn runs* (`conversationEnterWhileBusy`) swaps the two keys for every conversation view (#756). Under the input a
  session line shows the context fill, the model, the permission mode (Shift+Tab switches it, #696) and the
  working state, and background shells and agents get a list with Output, Open and Stop (#691, #695). In a
  session that has the documentation tools, its far right says how many documentation files they can search,
  and marks it when something is left out or cannot be read (#996).
  Claude's prompt suggestions appear greyed in the empty input and Tab takes one (#693), a sent message
  shows at once (#694), and tool calls start collapsed unless *Show tool calls expanded* is on (#687). A
  skill the model loads is part of its `Skill` call's collapsed output, not a message from the user (#710).
  Scrolled back from the end, the view pins the prompt of the turn being read over the top of the log, in
  Pi's conversation too, and a click on it goes back to that prompt (#709). The
  terminal backend's launch options come along: worktree, Chrome, extra directories, restricted mode and the
  auto-compact window (#685). An image pasted or dropped into the conversation goes out with the next turn (#662), and any
  other file is named by its path, which the model reads when it needs it, or as `@path` by a setting (#699, #922); `/`
  completes Claude's commands and skills, a "+" under the input's text lists what can go into the prompt (a file, a
  skill or command, a plan, a handoff, a task, a variable, a shell line) with its key (#920), and `/clear` moves the tab to the new session. A local command is
  drawn as the user's line above its output (#718), and `/mcp` opens the session's MCP servers in a dialog shaped
  like the CLI's own — grouped, with state, tool count and error, where the CLI alone would point to a terminal
  (#719) — and manages them from there by mouse or keyboard: view tools, reconnect, enable or disable (asked
  first, since the CLI stores it for the whole project), sign in through the browser and sign out (#728). A
  subagent's report is drawn as a closed card of its own, opened in place, so it does not read as the main
  session answering (#729). A running subagent wears the agent badge on the row and the tab, its start and
  end taken from the pipe rather than from file activity (#762, #769), foreground agents count in the
  background list (#768), and a click on an `Agent` call opens that subagent's transcript live in an overlay over
  the conversation, the way a document card opens, with *Open in tab* in its bar (#770, #787); the Background list's
  Open and an agent's notice and report open the same overlay, one per conversation. A `!`
  line runs in the project's shell as it does in the CLI: the app runs it, since the pipe has no shell command, shows
  the output, and hands it to the model: with the next prompt, or as a turn of its own once the line has finished and nobody wrote (#786, #788). The input shows when it holds such a line (#788). A running line shows as running: its entry reads `running · m:ss` with a Stop, a strip above the input has its last output lines, the session line counts it and the Background list lists it; the finished entry folds like a tool block (#836, Claude and Pi without a terminal). Print mode skips Claude's trust dialog, so a session starts only in a project Claude trusts, and
  the app asks the trust question at launch when there is no saved answer (#655). The backend has no login
  and handles no token. Its sessions stay Claude's rows; the marker is the `entrypoint` Claude Code writes
  itself, and Claude's own `/resume` picker does not list them. Off by default. Spec:
  [`specs/32-claude-native.md`](specs/32-claude-native.md).
- **Codex driven through app-server (#734)** — `Codex (GUI)` starts the installed Codex as `codex app-server`
  and draws the conversation in the same view: messages and reasoning as they are written, commands, file changes, tool
  calls and agents with their results, and Codex' approvals as cards with "for this session" where Codex offers it
  (from Codex 0.180.0 on its own reviewer answers them by default; "Who approves: You" in its launch defaults brings the cards back, #990). Turns
  are sent, held, steered and stopped from the text field; sessions are resumed and forked. It needs Codex 0.151.0 or newer, starts only in a project Codex trusts, and handles no login. The sessions stay Codex' rows: a marker in the rollout says where one was
  started, and switched off they open in the terminal. Off by default. Shift+Tab switches Codex' plan mode, in which
  its questions to the user arrive as a card. Images pasted or dropped go out with the next turn. The model and the effort are switched from the
  session line (#909). Idle maintenance (spec 45) covers it. Enabled skills and GUI slash commands (#915) are available from the conversation field and sidebar; unsupported TUI commands are refused with the draft kept. The `!` line is not built yet.
  Spec: [`specs/49-codex-native.md`](specs/49-codex-native.md).
- **MCP servers that change while a GUI session runs (#910, #911)** — Claude (GUI), Codex (GUI) and Pi (GUI) show their
  servers under `/mcp` with a "Reload servers" action, and a change to a project's MCP server list reaches the running Claude
  and Pi sessions without a restart, once the session is idle (a reload restarts all of Pi's servers). What a running session
  cannot take, such as a server the launch gave Claude, a header for Pi, or any change for Codex, whose app-given servers are
  fixed for the process, gets one "Restart the session to apply" line in the conversation. Codex (GUI) also gets the app's own servers and tool groups
  at launch (#911). Spec: [`specs/50-mcp-live-reload.md`](specs/50-mcp-live-reload.md).
- **Idle maintenance off until you are back (#989)** — `Idle: Auto` in the status bar, left of the zoom buttons, turns keep warm
  and idle compaction off in every session with one click. It turns itself on again when you return to the machine after the
  away time, and no setting is changed. Shown only where idle maintenance is in use. Spec:
  [`specs/45-idle-maintenance.md`](specs/45-idle-maintenance.md).
- **One row per CLI (#761)** — a CLI and its GUI mode (`Claude` / `Claude (GUI)`, `Codex` / `Codex (GUI)`, `Pi` / `Pi (GUI)`) are one row,
  one launch-defaults page and one project pane, with a mode badge (Terminal, GUI or Both; a click opens the choices) that
  writes the per-id `backendEnabled` flags. Launch fields every mode declares alike are stored once under the CLI; the permission mode
  stays per mode. The New Session list and the welcome tour use the same grouping
  (`src/shared/backend-modes.js`), and the tour gained panes for the session sidebar and for keep warm. With both
  modes on, a second badge beside it, "Picker: …" (`pickerModeByBackend`), decides which mode the New Session row
  starts; the button beside the row starts the other one, and the Configure dialog opens on the chosen mode. Spec 26.
- **Terminal or GUI, per session (#670)** — a session of an owner/driver pair (`Claude` / `Claude (GUI)`,
  `Codex` / `Codex (GUI)`, `Pi` / `Pi (GUI)`) opens where the user last put it, stored per session in `session_meta.opener`.
  Without a stored choice the old routing applies: the transcript marker while the driver can launch,
  otherwise the terminal. The sidebar row keeps the owner's backend badge and shows a terminal or a
  conversation glyph beside it; a hover button, a pane menu entry, a palette action and the View field of
  *Resume with config* open a session in the other view and store the choice, and *Use the default view*
  clears it. A running session is switched in place: only while idle (no turn running, nothing waiting for
  an answer), after a confirmation, by stopping it and opening it again in the same tab. When either half cannot
  launch, none of this is shown and a stored choice waits until it can. Specs:
  [`specs/32-claude-native.md`](specs/32-claude-native.md), [`specs/23-command-palette.md`](specs/23-command-palette.md).
- **Document preview card (#755)** — in the conversation view of Claude (GUI) and Pi (GUI), and in the
  Message History viewer, a file the agent reads (a PDF page range, an image, Markdown, HTML) is drawn as one
  card with a first-page thumbnail, the name and a page label, instead of every page inline. A click opens a
  viewer over the conversation with a pager, zoom and Esc, built from the pages the result already holds. A
  Markdown or HTML card reads its file on the click and shows it rendered in the same viewer (#764);
  Ctrl/Cmd-click follows the file-click setting instead. A whole-PDF read (Claude's, which carries no page
  images) does the same since #781: the click reads the file and the viewer draws its pages with the PDF
  preview's renderer, Ctrl/Cmd-click follows the file-click setting. With `external` that setting sends a PDF, an image or an HTML file to the default
  program and Markdown to the editor. Buttons open the file in the default app or in a tab, show it in its folder, or copy its path (#837). The backend stamps a neutral
  `document` element into the read result; main keeps the paths a session's backend reported and the open
  button is answered only for those (absolute and local, a document extension, a real path that is not
  sensitive, a regular file), so the renderer names no path of its own. The history viewer shows a card and
  the pager but no open buttons. `Documents in the conversation` (`card` or `inline`) and `Largest document with
  a thumbnail (KB)` are in the Sessions category. Pi returns no PDF pages, so its PDF reads stay text; Codex,
  Hermes and agy do not stamp and keep their images inline, but for a picture Codex (GUI) generated, which is a card since #932; the open buttons are refused once the session has
  exited. Since #811 a fenced `html` or `markdown` block in a message has a Preview button that opens the block
  rendered in the same viewer, HTML in a frame without scripts; the conversation view and the history viewer both show it.
  Since #838 every code block also has a Copy button that copies the block as written. Spec:
  [`specs/33-document-preview.md`](specs/33-document-preview.md).
- **A diff-review tool offered to agy over MCP (#333)** — an opt-in `diffTool` launch option on the
  Antigravity CLI. With it on, Switchboard registers its own loopback HTTP MCP endpoint for that session and
  hands agy a per-session plugin bundle under the project's `.agents` folder, so the agent is offered an
  `openDiff` tool: it proposes a change, the proposal opens in the file panel, and the answer (accept, reject
  or an edited version) goes back as the tool result. The file is never written by Switchboard. This is an
  offer, not a redirect: the agent has to choose the tool and agy's own approval prompt still runs beside
  ours — in practice agy prompts heavily before it will call the tool. Confirmed end to end in an interactive
  agy session (the diff opens and accept/reject/edit answer the agent); off by default. Spec:
  [`specs/34-switchboard-mcp-server.md`](specs/34-switchboard-mcp-server.md).
- **The same diff-review tool offered to Codex (#330)** — an opt-in `diffTool` launch option on Codex, riding
  the seam of the agy slice. Nothing is written to disk: Switchboard passes the loopback endpoint as launch
  `-c mcp_servers.switchboard.*` overrides and hands the token over in an environment variable, so it never
  appears in the process list. Same `openDiff` tool, same file-panel review, same accept / reject / edit
  answer. An offer, not a redirect: Codex's own approval prompt still runs. Confirmed end to end in an
  interactive Codex session; off by default. Codex (GUI) offers it too. A review can take longer than a model waits (#912):
  after 45 seconds the agent gets a "pending" answer and goes on, and once you have decided, Switchboard sends the Codex
  session a short message, so the agent fetches your decision. Spec:
  [`specs/34-switchboard-mcp-server.md`](specs/34-switchboard-mcp-server.md).
- **One switch per Switchboard tool group, above the backends (#970)** — Settings → Switchboard tools offers a group (diff,
  session discovery, review, task, browser, SSH, context) to every backend that has it, all off at first; a backend, a
  project, a template or the Configure dialog can each differ. Spec: [`specs/26-settings-screen.md`](specs/26-settings-screen.md).
- **Session discovery tools for agy, Codex, Claude and Pi (#507, Phase 1 and slice 2a; Pi in #808)** — an opt-in `discoveryTools` launch option
  adds a second read-only tool group to the per-session MCP endpoint of the diff tool. The agent is offered
  tools to list the other sessions of its project (by backend, time and title), find one by its text (#923; since #951 the search
  covers what the user and the agent wrote in the whole session, not the agent's commands or tool output), read the last turns of one or the turns around a hit, list the project's handoff packets and read one. Every output is capped, a session or handoff is named by id, and a session of another
  project answers the same as one that does not exist. Switchboard writes nothing and spawns nothing. Sessions
  of every backend can be read. agy, Codex, Claude and Pi can call the tools, in the terminal and,
  where the CLI has one, in the conversation view; Hermes cannot yet. The scope is the caller's own directory, worktrees not included. What an agent reads is
  text from another session, possibly another vendor's, so the option says so and is off by default. Checked on a
  real Codex: the spawn gate and the unchanged user config. A real model choosing a tool was observed on Claude
  (Haiku called `listSessions` in a terminal and in the conversation view). Specs:
  [`specs/35-session-discovery-tools.md`](specs/35-session-discovery-tools.md),
  [`specs/37-claude-on-the-seam.md`](specs/37-claude-on-the-seam.md).
- **The review tool (#507, slice 2b)** — an opt-in `reviewTools` launch option on Claude and claude-native (and since #808 on Codex, agy, Pi and pi-native) adds a
  `review` group to the session's own MCP endpoint: `startReview` answers an id at once and `reviewResult` answers
  running or the reply (a call does not block, because each CLI times tool calls out differently), and since #942
  `cancelReview` lets the caller stop its own review. The review is a
  real pipe-driven session of the target (claude-native in plan mode, pi-native behind its approval gate, codex-native in Codex' read-only sandbox) in the
  caller's folder, on the model and effort set for that backend in Switchboard. Claude's plan mode answers on Sonnet at the
  least (a Haiku setting is raised) and on Opus when no model is set, so setting one keeps a review off Opus. Every approval it asks for is refused and counted. It gets no
  tools of the app's own, so it cannot start a review itself, also when resumed later. It runs for ten minutes at
  most, its answer is cut at 32 768 code points, and a caller runs one at a time, the app three. The row nests under
  the caller in the sidebar with a Review pill and raises no attention. Clicked on the demo with Haiku: the approval
  card, a claude-native review answering, the nesting. A live Pi review was not run. Spec:
  [`specs/39-review-tool.md`](specs/39-review-tool.md).
- **Built-in browser (#952)** — an opt-in `browserTools` launch option on the callers that have `taskTools` adds a `browser` group to
  the session's own MCP endpoint, eleven tools from `browserOpen` to `browserClose`. The page is a native Chromium view in the app, one per
  session, with a profile per project and no access to the app. It waits in a hidden window until its pane is opened, ends with
  the session, and moves with it into another window. Every navigation of the page passes one guard: local addresses are free, any other asks
  (allow once, always in this project, always everywhere, deny), and the lists sit on the MCP pages of the global and the project
  settings. The questions and the steps show in the Flow tab and its exports, without typed text. Clicked on the demo, once
  with Claude Haiku driving; Codex, Pi and agy have not used it yet. Spec: [`specs/52-built-in-browser.md`](specs/52-built-in-browser.md).
- **SSH hosts for agents (#954)** — an opt-in `sshTools` launch option on the same callers adds an `ssh` group to the session's own MCP
  endpoint: list the hosts, run a command, upload and download a file, ask for a result that took longer. A host is either set up in
  Switchboard (one picked key of the SSH agent or a key file, jump hosts from the same list) or a name from the user's SSH config. The
  installed `ssh` does the work. A host asks on first use (allow once, always in this project, always everywhere, deny), a production host
  before every action; an unknown host key is confirmed by its fingerprint, a changed one is refused. The questions and calls show in
  the Flow tab. Spec: [`specs/53-ssh-hosts.md`](specs/53-ssh-hosts.md).
- **Own context and compaction (#963)** — an opt-in `contextTools` launch option on Claude, Codex, Pi and agy, in the terminal and the GUI, adds a
  `context` group to the session's own MCP endpoint. `contextStatus` answers the sidebar's figures with their age, and "unknown" where a
  value is not known. `requestCompaction` compacts a GUI session after the running turn and then sends a prompt the agent wrote for itself,
  marked as such. The setting `agentCompaction` is off, ask or automatic, global and per project. Clicked on the demo with Claude Haiku;
  Codex and Pi were tested against stand-ins only. Since #1008 `usageLimits` tells a Claude, Codex or agy session how much of the usage
  limits is left and when they reset, from the status bar's reading, so that it can pause in time. Spec:
  [`specs/56-session-context.md`](specs/56-session-context.md).
- **Documentation by section (#973)** — an opt-in `docsTools` launch option on Claude, Codex, agy and Pi, in the terminal and the GUI,
  adds a `docs` group to the session's own MCP endpoint: `searchDocs` (at most five sections), `readDocSection` and `docOutline`. It reads
  the Markdown files of the folder the session is started in that git knows or would add, through a full-text index held in memory by a
  worker thread. Since #974 `.rst` files count too, cut at their adorned headings, and a project can name folders in its settings that are
  read although git ignores them, for instance a framework manual cloned into the project. Since #1005 the limits on files, size and
  sections are settings, and folders can be excluded, both global and per project. Tested without a CLI. Spec: [`specs/59-code-and-doc-lookup.md`](specs/59-code-and-doc-lookup.md).
- **Tasks on another backend (#804)** — an opt-in `taskTools` launch option on the callers that have `reviewTools`
  adds a `tasks` group to the session's own MCP endpoint: `startTask` answers an id and a branch at once, `taskResult`
  answers running, `needs-input` while a question waits, or the result, and since #942 `cancelTask` stops it (worktree
  and branch kept). The task is a pipe-driven session of the target
  (claude-native in its default permission mode, pi-native behind its approval gate, codex-native asking before every
  command and patch) in a git worktree the app makes
  under its data folder, on a branch of its own; nothing is merged, and the caller gets the branch. It starts only when
  the target already trusts the project, and the worktree takes that trust over and gives it back on removal. Its
  questions go to the user and are never answered from remembered approvals; one unanswered for ten minutes ends the
  task, which then still reports what it said and its branch. Thirty minutes, one per caller, three in the app. The
  task's row sits in its worktree's block with a Task pill naming its caller, and offers the task's changes and the
  removal of its worktree (the branch stays); the caller's row counts its tasks and a click shows the newest. Spec: [`specs/41-task-sessions.md`](specs/41-task-sessions.md).
- **The caller picks a released model and effort (#940)** — `startReview` and `startTask` take an optional `model` and
  `effort`. Per target backend (Claude (GUI), Pi (GUI), and since #946 Codex (GUI)) the user releases in its settings which models and effort levels
  a calling agent may name (`callerModels`, `callerEfforts`); `tools/list` shows them per target. Anything else is
  refused, nothing is swapped silently, what is not named runs on the model and effort set for that backend (#947; Codex' `persistent` is for sessions only and is not passed on, #948), and the permission mode, approval gate and sandbox stay the profile's. Spec:
  [`specs/39-review-tool.md`](specs/39-review-tool.md), "Caller's model and effort".
- **Knowing when a review or task ended (#941)** — `reviewResult` and `taskResult` take an optional `waitSeconds`
  (at most 45 s) and answer as soon as the run ends, or a task needs the user. A caller driven over a pipe
  (claude-native, pi-native, Codex (GUI)) can also turn on `runEndMessages`: when its review or task ends, Switchboard
  sends it one short message, as a turn of its own once it is idle, and the agent fetches the result. Off by default,
  because that turn costs tokens; the message is drawn folded as sent by Switchboard. Spec:
  [`specs/39-review-tool.md`](specs/39-review-tool.md), "Telling the caller".
- **Cross-project MCP access (#918)** — a session's `discovery`, `review` and `tasks` tools take an optional `project`
  (an id from `listProjects` or an exact name, never a path). The target project holds the grant, `mcpAccess` in its own
  settings, separately for read (sessions and handoffs) and start (review and task), and it is checked on every call, so a
  revoke needs no restart. Without a grant the app may ask on the caller's window (allow for the session, allow always,
  deny; global `mcpAccessAsk`). The grant is dropped on settings import and a project Save cannot change it. A cross-project
  start uses the target's own trust. Every refusal is the same sentence. Spec: [`specs/51-cross-project-mcp.md`](specs/51-cross-project-mcp.md).
- **External MCP servers per project (#789, slices A and B)** — a project can list MCP servers that exist elsewhere
  (a stdio launch, an HTTP endpoint), and each session started in it gets them for that launch only. Nothing is
  written to the CLI's own config. It reaches Codex, agy, Claude and Pi, in the terminal and, where the CLI has
  one, in the conversation view; Hermes has no per-launch channel yet. The list lives in the app's settings, edited as a card per
  server with an on/off switch and an add/edit form, with an *Edit as JSON* view for the raw list; it is dropped on
  settings import, since a stdio entry is a command that runs. Entries hold `${VAR}` references, and no secret value
  reaches a command line. There is no tabbed marketplace; the list below finds, installs, updates and removes a server. The injection is confirmed
  on a real spawn for Codex, agy and Claude, and a Claude/Haiku turn chose and called an external server's tool.
  Slice A2 adds a per-project *prune* switch (off by default, dropped on settings import): Claude and claude-native
  then start with `--strict-mcp-config`, so only the servers Switchboard injected are present and the user's own,
  a project `.mcp.json`, plugin servers and claude.ai connectors are hidden. Every other backend declines. Slice D
  adds a facts line to every card, drawn without starting anything: whether the command is on PATH (an absence is
  claimed only with evidence), which `${VAR}` references are unset, and which backends take the entry and why not. Spec:
  [`specs/36-external-mcp-servers.md`](specs/36-external-mcp-servers.md).
- **MCP servers to choose from (#790, #977)** — *Marketplace* in the Plugins group of both settings windows lists the
  servers of GitHub's MCP registry, the most starred first, page by page, and searches it on Search or Enter. When GitHub
  does not answer, a search goes to the official MCP Registry and the page says so. Every server is marked *Unverified*
  and shown as text: how it is had, stars, licence, source, the address of a remote one, and an install command when main
  can build one from a valid PyPI or npm name. *Install* asks, then runs that command in a terminal tab, in the home folder, and
  the list says *installed* once `uv`, `pipx` or `npm` reports the package. An *Installed* list above it updates and removes the same
  way, and names the projects and running sessions that use a server first. The catalog kept in the repository is empty and not
  shown. Spec:
  [`specs/38-mcp-addon-catalog.md`](specs/38-mcp-addon-catalog.md).
- **Plugins manager (#803)** — a *Plugins* group in the nav of both settings windows (and *Open Plugins* in the
  command palette) with the views *Plugins*, *Apps*, *MCPs*, *Skills* and *Marketplace* (#823 added *Agents*, *Commands* and *Rules*, below). Every view is a compact
  list with a filter and a count, and a row opens its own detail page with Back and keyboard navigation. Above the list, a chip per CLI with its count narrows it to one or several CLIs (#824); a CLI driven over a pipe is part of its CLI's chip. *Plugins*
  lists what each CLI has installed: Claude and Codex say whether a plugin is on (shown, never changed), the others
  are listed from their folders as "not reported". *Apps* is empty until a CLI reports apps. *Skills* lists each skill
  file once with its source and scope, says per CLI whether the skill is native there, shared to it, handed over as
  text, declined or not offered, edits the file on its page with a conflict check against the disk, and creates a new
  skill from a CLI's own template in a skills folder that CLI declares, or deletes a CLI's skill after asking
  (#803, E15, E16). *MCPs* is the
  project's server list as one-line rows (the global window explains it is per project and opens a project's), and
  *Marketplace* is the list of MCP servers above. The views read only when
  first shown, and leaving a skill page with unsaved text is refused. Spec:
  [`specs/40-plugins-manager.md`](specs/40-plugins-manager.md).
- **Subagents for Pi (#634)** — Pi has no nested agents of its own. With the `subagentTool` setting on, a
  Pi session gets a `subagent` tool that hands one task to an agent defined in a markdown file. The agent
  runs as a separate Pi process with a fresh context and without a session file, and the tool result says
  what the run cost. The tool is passed as a per-spawn extension, so nothing is installed into Pi's own
  configuration. It is off by default. Both Pi backends offer it, and `Pi (GUI)` asks before a
  delegation unless `approvalGate` is off or that agent was allowed for the session, naming the agent's
  tools and model, because the child runs
  without the app's approval question. Settings: [`settings-reference.md`](settings-reference.md).
- **Resources from (#632)** — switching a session from Claude or Codex to Pi used to leave the user's setup
  behind. The `resourcesFrom` setting on both Pi backends names one source (Claude Code, Codex or the
  Antigravity CLI), and a Pi session then gets that CLI's skills as `--skill` directories and its commands
  through the session's resources extension, which expands arguments, `@file` and inline shell lines. A shell
  line runs only where the command file's `allowed-tools` permits it, and `Pi (GUI)` asks first unless `approvalGate` is off. Pi's
  own skills and commands win by name (only the app's own `/handoff` and `/plan` give way to a source's), and a project's own directories are passed only when Pi trusts the
  project. The settings screen fills the choices from the backends that offer something and previews what a
  launch would get. **Agents (#639)** come along while the subagent tool is on: their tools are mapped through
  a neutral vocabulary, anything Pi has no counterpart for or cannot enforce is left out and named, an agent
  left with nothing is refused, and a model name is resolved within the session's own provider, never
  another. **MCP servers (#633)** come along while their own switch is on: the source's stdio servers are
  started by a small MCP client in the same extension, their tools are offered as `mcp__<server>__<tool>`,
  the server list reaches Pi through its environment rather than a file, a project's servers need Pi's
  trust and the user's approval in the source CLI, and `Pi (GUI)` asks before each tool. **Hooks (#635)**
  come along while their own switch is on: a command the source attached to the session opening, a tool call
  finishing or the agent going idle runs at the matching moment in Pi; a hook that answers back does not come
  along. Spec:
  [`specs/31-resources-from.md`](specs/31-resources-from.md).
- **Two kinds of history, one seam** — discovery is dual-mode from the start: a backend yields
  `{kind:'file'}` handles (Claude, Codex, Pi, and agy — whose per-conversation file happens to be a
  SQLite DB, read via an exporter like Hermes) **or** `{kind:'db'}` handles (Hermes keeps its sessions
  in SQLite). Every file parser also exposes an incremental contract (byte offset + tail fingerprint +
  schema version).
- **Launch options per CLI** — each backend declares its own `configFields`; the Settings page and the
  Configure dialog are **generated** from them and stored under `backendDefaults.<id>`, cascading
  global → project. Claude's permission mode is never shown to Codex.
- **Provider badges + mixed mode** — a badge per session row, shown only once more than one backend is
  actually in use. A Claude-only user sees the app unchanged.
- **Busy/idle from four different sources, and an honest answer when there is none** — Claude states it
  in the terminal; Codex, Hermes, Pi and agy have it read out of their own store. When a live session
  never pairs with a store record — Hermes writes plain JSON when it cannot open its own database, and
  the database is what we read — no state can be reported for as long as it runs. The session then
  carries a **hollow dot and the reason on hover** (#151, #460) instead of a blank indicator. It is
  never inferred from PTY output: output is liveness, never work.
  **A second reason sits in the same place** (#305): a backend that CAN announce its turns still needs
  the per-spawn argument that makes it, and everything that stops that is swallowed on purpose — so a
  session that will never say a word used to look exactly like one with nothing to say. Now it says so,
  in one sentence in the session bar's tooltip, joined with the notice above rather than replacing it.
  Deliberately not a badge on the row: the CLI in such a session works, and this explains a quiet
  session rather than reporting a broken one. **A template inherits its base's ability to report**
  (#603) — it runs the base's binary, so it gets the base's binding, and the turn-hold that goes with it. Each backend also says WHEN its record
  appears (#512) — Codex writes its rollout and agy its conversation database with the first turn rather
  than at the spawn, so a session of theirs sitting at its prompt with nothing asked of it yet is never
  reported as one the backend cannot see. That same answer narrows who a record can belong to when two
  sessions of one backend run in one project (#527): a session that has been asked nothing has written
  nothing, so it no longer walks off with the record the session next door produced — as long as that
  neighbour is still live and unpaired, which is the honest limit of what a directory and two timestamps
  can settle.
- **Cost analytics** — where a backend prices its own turns (Hermes, Pi), Stats shows it per backend.
  An estimate is labelled as an estimate, a zero estimate reads as "no cost reported" rather than
  `$0.00`, and a token-only backend shows an em dash.
- **Profiles + presets** — the Claude binary against another endpoint (DeepSeek, GLM, OpenRouter, or
  blank). Secrets are `$VAR` references resolved at spawn and never written to disk; a literal key is
  refused, and a profile that would send your Anthropic key to a third-party endpoint is blocked.
- **Custom launchers (Tier-3)** — any command or script as a saved launcher (in-app monitored tab or
  detached window), global template ⊕ per-project override. The launch menu offers them behind one
  **Custom commands** entry, so a project's tools cannot push the rest of the menu off a short window;
  the entry is absent while nothing is saved and the project has no VS Code tasks. Under a **From VS
  Code** label the same flyout lists the project's `.vscode/tasks.json` tasks, read-only, with the
  command line under each name. `shell` and `process` tasks run in a terminal tab like an in-app
  launcher, with `${workspaceFolder}`, `${workspaceFolderBasename}`, `${userHome}`, `${pathSeparator}`,
  `${cwd}` and `${env:NAME}` filled in. A typed task (`npm`, `typescript`, …), a task that only runs
  others (`dependsOn`) and one that uses any other variable (`${file}`, `${input:…}`) stays listed,
  greyed out, with the reason underneath. `launch.json` is not read, `"hide": true` tasks are left out,
  and a file that does not parse shows nothing. Switchboard never writes the file.
- **Identity, resume and fork done honestly** — a backend that names its own sessions (Codex, Hermes,
  Pi) has its id adopted, so one session is one row; resume reapplies the recorded backend and never
  falls back to Claude; Fork is only offered where the backend can actually fork. A resume keeps the model the
  session last ran on (Claude, Codex, Pi) unless you chose one for that launch.
- **What each backend supports, as one table** — a matrix with one row per capability, one column per
  installed backend, each cell supported / limited / not supported with a short note saying what is
  limited. It opens from the global Backends settings page and from the page of a single backend, which
  is where someone is already asking what that one can do. Every answer is declared on the backend's own
  descriptor, so a new backend fills its column without a renderer change. Where a capability is missing
  the app says so rather than going quiet — a session whose backend cannot fork keeps the Fork button,
  greyed, and it names the backend that cannot do it.
- **Its skills, rules and commands, in the app** (#440; the sidebar's Agent Files tab that showed them was
  replaced by #823, see *Instructions, agents, commands and rules* below) — what each CLI reads its own
  behaviour from, listed per CLI. Since #803 skills are listed, edited, created and deleted in Settings →
  Plugins → Skills; since #823 agents, commands and rules (with Hermes' skill bundles) are Plugins views too.
- **And they can be changed there** (#441) — a rule, a command or a CLI's settings file is saved back
  from its Settings page. The format is checked before anything is written (JSON, TOML, YAML, a skill's
  frontmatter), the file's own line endings and BOM survive the round trip, the write is atomic so a CLI
  reading its config mid-save never sees half of one, and a save built on a version something else has
  changed since is refused with the same conflict bar an external change raises. Which files a CLI lets
  the app touch is that CLI's own declaration, so nothing executable is on the list. Commands, rules and
  agents can also be created from a per-backend template and deleted, the deletion asking a narrower
  question than the reading did. (Skills did the same here until #803 moved them to Settings → Plugins.)
- **Instructions, agents, commands and rules in Settings (#823)** — replaces the sidebar's Agent Files tab,
  which is gone. *Agents*, *Commands* and *Rules* are views of the Plugins group, listed and edited like Skills:
  New, Edit and Delete where a CLI's descriptor allows it, Delete asking first and never for something a plugin
  installed. *Instructions* is a category of its own in both settings windows: the global window shows the
  instruction, memory and settings files that apply everywhere, a project window the project's, each page
  pointing to the other; a project's work files are a section there. The filter of these views and of Skills
  matches the name or the file content, decided in the main process. The Instructions page narrows by CLI and,
  in a second row of chips, by kind. The session sidebar gets an
  Instructions group with what applies to that session; a click opens the file read-only, its Edit button opens
  the file's page in Settings. Handoff packets stay in the handoff picker. Spec:
  [`specs/44-instructions.md`](specs/44-instructions.md).
- **A command palette** — F1 over sessions, projects and the app's own commands, matching from
  the first keystroke rather than the third. It opens on the **commands**, under a heading of their own,
  with the jump targets below: an empty palette is being asked what the app can do, and where you were is
  one keystroke away either way. Each group gets its own slice, so the longest cannot eat the list, and
  typing ranks across everything at once with the best match still leading.
  - The commands are declared by whatever owns them, so a feature that gains one does not have to be
    remembered in a list somewhere else — opening a picker, splitting or closing a pane, bookmarking,
    creating a task, writing a handoff or a plan. Navigation is deliberately not there: a direction lives
    in the key press, and a row for it would say nothing without one.
  - **A row says which key does the same thing**, read from the same binding table the key handler
    matches against, so a rebound key cannot leave a stale hint behind. A command that acts on the
    session you are in is offered only when there is one, and names it in the row.
- **Every CLI that reads a file is credited on it** — a project's `AGENTS.md` is Codex', Pi's and
  Hermes'; `CLAUDE.md` is Claude's, Pi's and Hermes'. Hermes had declared no per-project instruction
  files at all while its own launch option offered to skip them, so a Hermes-only project showed nothing;
  its own source settles the set, and files without an extension (`.cursorrules`) open like the rest.
- **Filtered by type and by backend** (#447; the tab is gone, #823 keeps the by-CLI chips from #824 and gives
  each kind its own page, so "by type" is the page you are on) — a row can be narrowed by which CLI reads it,
  alongside the search. A file two
  backends declare — `AGENTS.md` belongs to Codex and Pi, `CLAUDE.md` to Claude and Pi — wears both
  badges and answers to both filters, rather than being attributed to whichever was asked first.
- **A document stays live while an agent rewrites it** — the viewer already reloaded a file that changed
  on disk, which was enough while the only writer was the user. Now the change arrives as a change: the
  reading position and the cursor survive it, a document being appended to follows the writer if you were
  already at the end, and it reaches whichever window the document was pushed to rather than the main one
  only. If you have edits of your own when the file moves, nothing is overwritten in either direction —
  a bar says so and offers to show you what changed, and a save over a file that moved underneath is
  refused rather than silently winning.
- **Hand a plan to the running CLI from the keyboard** — a shortcut opens a plan picker anchored in the
  focused terminal, holding that terminal's project and nothing else — a foreign plan in a list opened by
  hotkey is another codebase's instructions one Enter away, and the Plans tab is where you go to borrow
  one deliberately. It
  inserts a reference rather than the plan: a plan runs to hundreds of lines and belongs in the agent's
  context through the agent's own file tools, not pasted into a prompt. What exactly gets typed is a
  template you can change, per project if you want to.
- **Hand a skill to the running CLI from the keyboard** — a shortcut opens a skill picker in the focused
  terminal, listing the CLI's own skills alongside skills you keep in Switchboard for every CLI. A CLI that
  can run a skill from its prompt gets its own command, measured for each one rather than guessed; the rest
  get a reference to the document, and a note saying so. Taking a row runs it, which a setting turns off.
- **Hand a handoff to the running CLI from the keyboard** — the same picker shape again, over the
  packets this project keeps. It inserts a reference and does not press Enter: a handoff is context for
  what comes next, not an instruction to act on it.
- **PDFs open in the app** — a PDF from a terminal file link or the file list is rendered page by page
  in the panel instead of being decoded into the source editor, where it used to arrive as unreadable
  bytes over a Save button that would have written them back destroyed.
- **One place for plans, across CLIs** — plan documents can live in the project they are about instead of
  in one CLI's home directory, so a plan written in Claude can be read by whatever runs next. The path is
  a setting with a per-project override, and a button in the project's settings writes what each installed
  CLI needs after showing every file it would change. Because Claude declines a plans directory it does
  not like — outside the project, reached through a link — and does so silently, the list reports what
  actually arrived rather than what was configured. The convention itself is written down in
  `docs/plans-convention.md`, for a person and for an agent, and it degrades: a plan with no issue, no
  tracker and no version control is still a plan.
- **A project's own plans are found, not imposed** — plenty of projects already keep plan documents in
  `docs/plans/` or somewhere of their own choosing. Switchboard looks for them and lists them under that
  project, in a group named after the directory they came from, without anything being configured and
  without writing anything. The names it looks for are a setting, so a layout nobody anticipated can be
  added rather than argued with.
- **A plan knows its project** — plan documents are written into one flat directory under a generated
  name, with nothing in the file to say which project they belong to. The session that wrote the plan
  recorded a reference to it and knows its project, so the Plans list groups by that instead of showing one
  undifferentiated pile. A plan whose session is no longer on disk keeps its place in a group of its own
  that says so, rather than being dropped or labelled as an error.
- **Work files beside the instructions** — the files in a project's `.work-files/` directory are a section of that
  project's Instructions page in Settings (#823), where they can be read and deleted, instead of a sidebar tab of
  their own.

### UI / window
- **The main window comes back as you left it** (#846) — Electron keeps its size, position and display mode
  (`windowStatePersistence`), so a maximized window starts maximized; the app's own saved bounds stay as the fallback, and a
  window whose corner lies on no display is moved onto the primary one.
- **Session tabs** — the fork started with a tabbed single view as its primary layout. That mode was
  retired in #357, and its tabs live on in every pane of **Panes**, the default since #374 (below); the
  grid is the other mode left. Right-click **tab context menu** (Close / Stop / Relaunch / Redraw —
  the last repairs a screen a foreign writer has destroyed, #479),
  auto-close, and removal of the top menubar for a cleaner window.
- **Detached session windows** (#2, #314, #315, #316) — move a running session into an OS window of its
  own (pane menu or the tab's context menu) and drag it to a second monitor. It comes back the same
  way: **Return to main window** in that window's menu, or the sidebar row's own button — a detached
  session is marked `⧉` there and its row raises the window instead of opening it twice. A session can
  also move **into any window that is already open**, so a second monitor can carry several of them;
  a window that gives away its last session closes — unless it still holds a view or a review nobody
  has answered (#393) — and closing one by hand hands everything it holds back, answering any open
  review first. The PTY never moves: only the window that receives its output changes, so the session
  runs through the whole detour. Its **attention inbox, badge and sidebar row** stay in the main window,
  and so does "Ready for review", which says something is waiting for *you*. Its own **status** does
  not: since #395 a window of its own learns what its sessions are doing, so its tabs show "Working"
  and its away recap has something to report (#390 keeps it from announcing any of it).
- **Panes** (#309, #312, #313, #318, #321) — the default display mode since #374 (the grid is the other one), which splits the terminal area into a
  VS-Code-style tree of panes, each with its own tab strip. Drag a tab onto a pane's edge to split,
  onto its middle to move it there — a caret marks the gap it will land in — and sashes resize; the
  layout survives a restart. The session tools (messages, tasks, variables, stop) sit with the pane,
  so they act on the terminal below them rather than on "the active session", with the running state
  as a dot in front of the session name. Right-click a tab for its own actions plus the pane's, or the
  strip and the session bar for the pane's alone. A tab whose session has ended offers a **Launch**
  button rather than restarting the CLI on a stray click. `Ctrl/Cmd+Shift+\` splits,
  `Ctrl/Cmd+Shift+1…9` focuses a pane.
- **The settings screen is a category list, in both scopes** — a nav on the left, one page per subject on
  the right, with the field count beside each name **counted** rather than written down (the Terminal page
  said ten and held twenty-six). Project settings got the same shell in #490, and there every installed
  backend is an entry of its own whose page holds its launch defaults **and** its own resources — before
  that the screen listed every backend's defaults first and every backend's resources after them, so a
  backend and the files belonging to it were never on screen together. An entry says how many launch
  options this project overrides, which is the question a project screen exists to answer. A backend's
  resources are read the first time you open its page, so opening settings walks no filesystem at all.
  Design record: [`docs/specs/26-settings-screen.md`](specs/26-settings-screen.md).
- **Settings overhaul** — two-column layout, permission modes aligned to the Claude CLI, and
  a settings window of its own that paints instantly and is kept warm between opens (the in-window
  overlay it used to be an alternative to was removed in #365).
  The actions are pinned to the bottom edge, reachable at any scroll position in any category:
  Hide/Remove Project on the left, then Cancel, **Apply** (save without closing, so several
  categories can be adjusted and checked one after another) and Save. Custom launchers have a
  page of their own.
- **A backend declares what it can do, and it is all configurable** — `configFields` on the descriptor;
  the settings page, the Configure dialog and the template editor are **generated** from it. Pi and
  Hermes declared a single option each while their CLIs took a dozen (`--provider`, `--thinking`,
  `--tools`, `--toolsets`, `--skills`, `--safe-mode`, `-c key=value`, …) — so neither was configurable at
  all. Two honest exceptions are **declared** rather than discovered: `appliesAt: 'spawn'` (applied by
  `src/app/terminal/spawn.js`, not in the argv) and `requires: '<other>'` (meaningless on its own). `preLaunchCmd` belongs to
  Switchboard rather than to a CLI, so the registry adds it to **every** backend; setting one drops that
  session to the shell path, because a shell prefix needs a shell. A declared option that changes nothing
  is a control that lies, and `test/backend-config-fields.test.js` refuses to let one exist.
- **Per-option "is this set?" marker, at every level** — the cascade is
  `backend default → global → project → template`, resolved **per option**, and each level stores only
  what it explicitly set. Without the marker, "not set" cannot be told from "deliberately empty / off",
  and an option whose default is ON could not be switched off at all. The **global** scope lacked it and
  therefore froze the shipped defaults into every user's settings the first time they saved — after which
  no improved default could reach them, and nothing said so.
- **A backend default is never put on the command line** — it describes what the CLI does anyway. Every
  non-empty default used to be seeded into the launch, so a plain Codex session carried
  `-a on-request -s workspace-write` although the user had chosen neither, overruling their own
  `config.toml` without telling them. Nothing anybody chose, nothing on the argv.
- **The Configure dialog is a per-session override that layers on the cascade** — same marker, ticked by
  default, so opening it and pressing Start changes nothing. Each control says where its value comes from
  (*"From your settings."* / *"Codex decides."*), and an override is sent even when it equals our own
  default — which is the only way to say *"workspace-write, just this once"* when your `config.toml` says
  otherwise.
- **Per-backend environment variables** (`$VAR` references, resolved at spawn, never on disk). Only a
  template could carry a bundle before, so the only way to hand Codex a variable was to wrap it in a whole
  extra backend.
- **Templates** — a named set of defaults **for a backend**: *Codex with this model and sandbox*, or
  *Claude Code against DeepSeek*. The same mechanism, not two concepts. A template names its base backend
  (it was hardcoded to Claude in three places, and the editor never said so), carries its own options and
  env bundle in **one** record, and is **staged** like every other setting — created, edited and deleted
  by *Save Settings*, discarded by *Cancel*.
- **Claude is disableable** like any other backend. The "always enabled" rule lived in one line of
  renderer code while the model would have half-broken on it — so a settings import could already produce
  a state the app could not handle. The gate is in the model now, every Claude fallback that assumed it
  could not fail is gone, and *disable is not delete*: the sessions stay visible, and what the search
  index holds of them stays searchable. Their transcripts are not read while the backend is off, so a session that was not indexed by then (after an
  update that builds the index anew, for example) is found again once the backend is switched on.
- **Settings export / import** (*Settings → Maintenance*) — the global settings blob to a JSON
  file and back, for a backup or a move to another machine. Import **merges**: keys the file does
  not name keep their value, and keys this build does not know survive untouched, so a file from a
  newer Switchboard cannot silently drop a setting. A file from a *newer format* is refused rather
  than guessed at. Import and a normal save share one write path (`persistSettingsBlob`), which is
  what keeps the launcher secret-scrub and the backend re-arm from being bypassed — the imported
  backends take effect with no restart. Values that could not mean anything elsewhere
  (`windowBounds`) are dropped in both directions. Pure logic in `src/app/settings-transfer.js`, unit-tested.
- **About tab.**

### Projects & sidebar
- **Projects tab** — dedicated project management: add manually vs. automatically, hide /
  restore, and rename. The Add Project dialog also takes an optional name and tags, and **Add & Edit**
  opens the new project's settings once they are written (#675). While sessions work, the table refreshes
  in place — scroll position, search text and an open rename survive (#672).
- **The project list is a stored list, not a derivation** (#167) — it used to be read out of the
  transcripts on disk, so a project without one could not exist however often you added it (the
  old "add" wrote a **fake transcript** to fake one up), and "remove" could not be implemented at
  all — the next scan derived the project straight back, so it was faked as a permanent hide.
  Now: `project_meta` carries the register, **hide** and **remove** are different acts (hide keeps
  it listed and unseen; remove takes it off and leaves a tombstone, so the sessions on disk do not
  resurrect it — a *new* session does), a project with **no sessions** can be on the list, and
  discovery registers from **any** backend's store. Design record: `docs/specs/10-project-registry.md`.
- **A worktree is a SUB-UNIT of its project, not a project beside it** (#582/#586/#593/#594/#595/#598).
  All three conventional layouts, either separator, one pattern — the copies that existed before had
  drifted so far apart that the nesting never ran on Windows at all. Discovery no longer registers one;
  its visibility, its auto-hide and its settings all resolve to the project, walked up through however
  many levels sit between. In the sidebar its worktrees are gathered under one caret carrying the count,
  with anything RUNNING drawn beside the fold so a collapse can never hide work in progress; a worktree
  created inside another hangs from the top-most project and its name carries the chain
  (`agent-a / hotfix-1`). A checkout with no sessions still gets a row — the third row source is what the
  project holds on disk, real `git worktree add` checkouts only, collected on the index sweep behind a
  floor of its own. The project manager groups and indents the same rows, naming the parent in the cell
  wherever a filter breaks the grouping — and its Settings button names the project it opens, because a
  worktree carries none of its own. Hiding a worktree works and is undone from the manager's eye;
  **Remove is not offered on a worktree row at all**, because three of its four effects were wrong there
  and one of them silently destroyed the checkout's own display name.
  Design record: `docs/specs/10-project-registry.md`.
- **Clean up what is gone in one step** (#679, #602). "Clean up missing (n)" in the project manager lists
  every project and worktree whose directory no longer exists. Worktrees start ticked, with their history
  and config entry. Projects start unticked, because an unplugged drive looks the same as a deleted
  directory. A missing worktree also gets a Delete button of its own, in the manager and in the sidebar,
  and the repository is told to forget the checkout. Design record: `docs/specs/10-project-registry.md`.
- **Sidebar** — favorite projects, an own favorites list, and a startup-collapse setting.
- **A menu on the project row (#964)** — Project check, Project settings, Archive all sessions and, for a project whose folder is missing,
  Change project path are in the "…" menu of the row. They used to be buttons of their own. Tasks, bookmarks, changes and New session stay in the row.
- **Project check (#964)** — a page that shows which instruction files, rules, skills, agents and commands Claude and Codex load for a project, and what
  that costs before the first prompt. It shows the share of the context window, names files over a limit, references that lead nowhere, hooks whose script is gone, and passages that stand more than once, and a click
  opens the file. No model is asked and nothing is changed. Each backend says itself what it loads; Pi, Hermes and agy do not yet.
  From the same page one Claude (GUI) session can judge the rest: contradicting or outdated instructions, overlapping skills, rules that make small work heavy or hand it to agents for no gain. It reads only and reports
  at most ten findings, sorted by what they bring: quick and worth it, worth it but larger, can wait. Each is one line that opens on a click, with what it saves. You tick the ones you want, answer the open questions once, and the same session applies them without asking about every file. Which areas it looks at is yours to tick. For possible defects it notices in the project a switch decides whether issues are filed, from which level on and in which form; switched off, they are only listed or left out.
  Afterwards the page lists every changed file, shows the change and takes it back, one or all, also without git. While the session works the page shows what it is doing and how long, lets you answer what it asks, and can stop it. *Keep the changes* closes what is done and offers the open findings again without a new check. A run that was cut off says that it did not finish and marks what is not confirmed. A result you do not want is discarded with one button.
  Spec: [`specs/57-project-check.md`](specs/57-project-check.md).
- **View menu** — the project order (Activity / A–Z / Manual) sits in the
  sidebar, where the list is, instead of only behind the settings dialog. What it sets is an override
  for **this run of the app**: it is never written anywhere, Settings stays the source of truth and the
  fallback, and a restart is back to it. The button carries a dot while the order differs from the saved
  one, and the menu offers *Reset to saved* — an order you cannot tell from the saved one is how you end
  up "fixing" a setting that was never wrong.
- **The sidebar says what it is NOT showing** — a session in a project that is not on the list is indexed
  and searchable and painted nowhere (correct: in manual mode discovery may not write to the register).
  A line under the project list now says how much is being withheld and opens the project manager
  filtered to exactly those projects. It offers precisely what auto-add would have taken — it asks the
  same registry function — so the offer can never contradict what the register would do, tombstone
  included.
- **Tag filter, both kinds in one bar** — tag projects in the project settings via a chip editor
  (type + Enter adds, `×` removes) with a datalist of existing tags for reuse and a per-chip
  palette picker, including a custom color. The chips below the search bar filter the sidebar:
  **project chips** (folder glyph) drop whole projects, **session chips** (`#`) drop session rows and a
  project disappears only as a consequence of having none left. **AND** within a kind, and the two AND
  together (*sessions tagged `bug` in projects tagged `kunde`*) — which is why they share one bar rather
  than sitting behind a Projects/Sessions switch. The glyph is not decoration: the namespaces are
  separate, so the same word can be both. Tags live in their own tables; both filters are pure,
  unit-tested modules (`src/renderer/bookmarks/project-tags-filter.js`, `src/renderer/session/session-tags-filter.js`).
- **Closing does not silently kill your work** — the window owns every running CLI: when it goes, they
  go, and it used to go without a word (an accidental Alt+F4 was enough). Closing with sessions running
  asks first, in the app's own dialog, naming how many sessions and terminals and in which projects.
  The dialog opens on Cancel, so Enter keeps the sessions, and it is not dismissible: Escape and a click
  beside it do nothing. The decision
  and the wording are a testable module (`src/app/quit-guard.js`); the native message box survives only as the
  fallback for a renderer that cannot answer, or a crashed one would leave a window that can never be
  closed. Switch it off in *Settings → Sessions*.

- **Version-control state on the cards (#277, #284, #285, #287)** — a session's working directory is
  usually a repo, and the app showed nothing about it. A git glyph on every project/worktree header and
  grid card opens a **changes window** per repo: files grouped by state (conflicts first), renames as
  `old → new`, Open and Reveal, live-refreshed on the same poll. A List / Tree switch draws each group as
  a flat list or as a foldable folder tree; the session's Details window has the same switch (#894). A file row expands a colored inline
  diff; above ~200 lines it offers *Open in window*, a standalone CodeMirror side-by-side view with
  syntax highlighting. The branch/counts badge is opt-in (`vcsShowBadge`, default off) — the glyph alone
  is the default affordance. The poll is scoped to the cwds actually on screen, backs off per repo, and
  passes `--no-optional-locks` so it can never take `index.lock` away from the agent working in that
  repo. The core names no VCS: `src/vcs/` is a provider registry (detect / statusArgs / parse /
  detectState / diffArgs / showArgs), git is the only provider shipped, and a parity test makes a future
  hg/svn answer the whole contract. Full spec: [`specs/15-vcs-status.md`](specs/15-vcs-status.md).

### Agent status signals
- **Working detection for full-screen TUI sessions** — the CLI renders its busy spinner
  inside the alternate screen buffer instead of emitting the OSC-0 title spinner the busy
  detection relied on, so such sessions showed *Running* and never *Working*. A
  `UserPromptSubmit` hook now marks the turn start; the existing `Stop` hook clears it.
- **Hermes says when it waits for you (#936)** — Hermes 1.0 and later reports working, done and an open question itself, so its tab turns to
  *Needs You* at an approval instead of staying on *Running*. Older versions keep the state read from Hermes' store.
- **Live subagent status** — a running indicator on a subagent's nested sidebar item plus an
  "N running" badge on the parent caret, driven by the `subagent-spawned`/`-completed` signals.
- **Subagent activity overlay** — while a subagent works, the parent keeps its own status
  (*Working* / *Running*) and its dot goes two-color: a green core (subagent working) inside
  the parent's own ring. Subagent work is deliberately **not** a status of its own — with
  async subagents the parent keeps generating rather than waiting, because the Agent tool call
  returns seconds after launch while the subagent runs on.
- **Exact subagent edges from hooks** — `SubagentStart` / `SubagentStop` drive the live set.
- **Subagent display settings** — a *Show subagents* toggle (off hides the caret and both the nested and
  the orphan subagent rows) and a *Subagent row layout* choice — **A** title-first with the type demoted
  into the meta line, **B** three-line (title / badge / stats), **C** a badge only when the type differs
  from `general-purpose` — with the per-type colour kept in every layout. Both are shown only for a backend
  that declares the `supportsSubagents` capability (so a Codex-only setup sees none).
  Both carry the *parent* `session_id` plus the subagent's `agent_id`, and `SubagentStop`
  fires at the subagent's real end, so both edges land with ~no lag. `SubagentStop` is
  explicitly *not* treated as `ready`: its session is the parent's, and doing so would end the
  parent's turn while it is still generating.
- **Filesystem fallback, kept in its place** — the JSONL spawn→complete scan writes into the
  same live set, so the indicators still work with hooks disabled. Completion there is a guess
  (stable mtime), and a subagent that goes quiet inside a long tool call would otherwise be
  declared finished mid-run. Entries are therefore tagged with their source: the scan may only
  retract what the scan set, never a hook-tracked agent. If a "completed" agent writes again,
  the scan reopens it. A self-stopping sweep re-checks open subagents every few seconds, since
  a finished subagent produces no further watcher events to trigger the check. A file the scan
  has never seen only counts as a spawn when it was written recently — otherwise the five-minute
  GC, which forgets finished agents while their transcripts stay on disk, would rediscover them
  and resurrect long-dead subagents on the next walk.
- **Adjustable log level** — packaged builds log at `info` (transitions and lifecycle). A
  global setting raises it to `debug` or `silly` live, without a dev build; the raw per-event
  terminal lines sit at `silly` because the CLI retitles on every spinner frame.
- **No stuck "Working"** — an OSC 9;4 progress sequence used to latch the busy flag with no
  way to release it (`4;0` was ignored, TUI sessions emit no OSC-0 idle glyph, and a dialog
  runs no turn so no `Stop` hook fires). Opening `/mcp` and pressing ESC left the session on
  *Working* forever. The latch now releases on `4;0`, and with hooks enabled the progress
  sequence no longer sets busy at all — the turn boundaries are authoritative
  (`src/app/terminal/osc-busy.js`, unit-tested).
- Gated by a **Subagent live status** setting (default on).

### Terminal
- Configurable **font / size / zoom** (Ctrl+mouse-wheel + status-bar buttons), **clipboard
  image & file paste** via Ctrl+V, a right-click **behavior dropdown** (Menu / Copy or paste /
  Copy only / Selection bar + paste / Native — the selection bar pops a floating Copy/Task toolbar above a
  text selection, Office-style, with right-click paste), a **mouse-mode dropdown**
  (Native / Select PowerShell-style / Off — `select`
  keeps native wheel scroll in a TUI while a left-drag selects text locally), an
  **external-terminal + file-explorer** launcher, a **configurable external editor** (open
  files via Ctrl/Cmd+click a file link, the right-click menu, or the file-panel button;
  OS-default fallback), and a batch of **Windows ConPTY** rendering fixes.
- **A plain terminal says what it is, and says when nothing is happening** (#585, #588). It opens with
  one dim line — this terminal is not monitored, the `+` button starts a tracked session — written into
  its own buffer once the shell has stopped drawing, so a login shell's own clear cannot wipe it. A
  launcher terminal does not get it: that one was opened to run a command the user saved. And a terminal
  whose shell prints nothing at all says so after six seconds, in the terminal and in the log, instead of
  sitting black behind a Running tab. What replaced the old `claude` wrapper: it names no backend, wraps
  nothing, and reaches the user before they type rather than after they guessed wrong.
- **Drop = paste** (#307): a drop on a terminal takes the same route as Ctrl+V — files insert their
  absolute paths, quoted the way the reader takes them (#700: in a plain terminal cmd gets double quotes,
  PowerShell single quotes with inner quotes doubled, every other shell and every CLI session POSIX single
  quotes), an image with no file behind it (a screenshot, an image dragged out of a
  web page) is saved to a temp file so the CLI can read it as a path, and text inserts as text. A
  drop never submits, and it focuses the session it landed on, so the next keystroke goes where the
  path went. Those temp images are age- and size-pruned (#308).
- **A pasted mail keeps its pictures** (#779): a copy whose pictures exist only in its HTML (Outlook and
  web mail put them in as `data:` URIs, classic Outlook and Word as links to local temp files) pastes as
  one prompt, each picture in the place it stood. In a terminal the picture becomes a saved temp file's
  path; in the conversation view it is attached and its `[Image #n]` label stands there. Pictures that
  declare a side under 32 px (signature logos, tracking pixels), SVG, remote or `cid:` sources and links
  to a network share are skipped, and one paste takes at most 10. A copy without such pictures (plain text, a
  single copied image, Excel cells) pastes the way it always did. The reader is
  `src/renderer/lib/rich-paste.js`.
- **Terminal renderer robustness** — a VSCode-style **`gpuAcceleration` mode (Auto / On / Off)**:
  Auto tries WebGL and auto-falls back to the DOM renderer for all terminals once the GPU/driver
  drops or corrupts a WebGL context (ports VSCode's suggested-renderer fallback). Every open terminal
  holds its GL context for its whole lifetime, so Chromium's per-renderer budget is **raised from 16
  to 32** (`--max-active-webgl-contexts`) — well above the terminal LRU cap, so a normal session never
  overflows it. A context that is lost anyway now **re-fits and repaints** instead of silently keeping
  a stale WebGL fit on the DOM renderer. Plus a
  **devicePixelRatio re-fit** — on a DPR change (monitor switch, display scaling, zoom) every open
  terminal is re-fit so xterm's DOM cell grid can't drift into garbled/misaligned text (xterm.js#6015).
  On Windows, PTYs run on **node-pty's bundled conpty.dll** (Windows Terminal codebase) instead of
  the in-box conhost ConPTY, which leaves stale/duplicated rows (e.g. a doubled status line) during
  rapid in-place redraws — the same escape hatch as VSCode's `windowsUseConptyDll`. An advanced
  **Windows ConPTY setting (Bundled / System)** falls back to the OS pseudo-console without a rebuild.
- **Bookmarks & session tags** (SQLite) — per-message transcript bookmarks with a hover gutter
  (bookmark / copy / create task); session-level bookmarking removed in favor of the pin.
- **Task / note system** (SQLite) — scoped tasks (project / session / message) with status
  (open / in progress / done / dropped), notes and a captured quote. Created from a transcript
  selection or whole message (block gutter, right-click, or a configurable shortcut) or from the
  terminal (right-click / shortcut). Jump to the transcript source, or open/start the live
  session from a task. Opened from the project header or per-session from the terminal toolbar;
  session cards show an open-task count badge and the project task icon highlights on open tasks.
- **Session sidebar** (#817, spec 43) — one per session or pane, collapsible, with Repository (repository, branch with
  ahead/behind, worktree; #821), Processes (the session's process tree with CPU and memory, measured only while the
  sidebar is in view; #834), Context, Tasks & notes, Handoffs, Instructions and Connectors as groups that collapse on
  their own (default order since #841). A collapsed Processes or Context group shows its CPU or usage figure in its
  header (#840), spoken apart from the group's name for a screen reader (#842). Processes opens as an overview (process
  count, CPU, memory) with the process tree folded below it (#845). A setting decides whether a new session starts with the
  sidebar open or closed (#831). Its state survives a restart. The groups can be put in any order by dragging a grip or with Alt+Up /
  Alt+Down, one order for every sidebar in every window (#829), and hidden or shown again from a right-click list on a
  heading or from Settings → Sessions; a hidden group reads nothing (#835). On a Claude session driven over a pipe,
  Context breaks the fill down by category, memory file, skill, custom agent and MCP tool (#758); on a Codex or Pi one it lists the
  token counts the CLI reports, and Pi's cost (#921). One row pattern (#822):
  a click inserts into the session's prompt through the pickers' own path (Shift leaves the template out), hover buttons
  open, copy or edit, a memory file opens read-only and an MCP server opens the server manager.
- **Context baseline** (#758) — before the first turn, the session line draws the fill dimmed and says that nothing has
  been sent yet. Its tooltip names the categories and the largest memory files.
- **Forge issues in Tasks & notes** (#816, spec 42) — a project's open GitHub or GitLab issues, read-only, in a group of
  their own. Read through the `gh` or `glab` CLI when the view opens. Off by default; provider and remote per project,
  binary paths global. Filters (#830): text, state (open, closed, all), label, "Assigned to me" and "Opened by me",
  all but the text asked of the forge and kept per project. The count is the forge's own total, and "Show more" reads the
  issues after the first 100, a page per click (#1004).
- **Spell check in the composer** (#815, spec 32) — marks words in text fields and offers corrections, Add to dictionary
  and the edit actions on a right click. On by default, `de-DE, en-US` unless set. A language the Windows spell checker holds gets
  its corrections from that checker, through one PowerShell started on first use and ended when idle (#818). A right click
  in the composer always opens that text field menu, whatever the terminal's right-click setting says (#839).
- **Shift+Enter in the pickers** (spec 25) — the plan and handoff pickers insert the bare path, the variable picker the value
  without its template. A secret ignores it.
- **Saved Variables** — reusable snippet/template panel with quick-pick, insert-template and
  a management tab (port of **brianstanley**). Insert into the terminal via the right-click
  menu or a **configurable hotkey** (default Ctrl/Cmd+Shift+V) — works in every right-click mode.
  - **Cross-references** (#205): a template can compose other variables —
    `mysql -u {var:user} -p{var:db-pass}`. A secret reached through `{var:}` is **never** inlined as
    plaintext, even when its own template says `{value}`: that consent was given for inserting *that*
    variable, at its own row, with its Secret pill — not for someone else's insert months later, where
    it would land in shell history, scrollback and the transcript the CLI uploads. It resolves through a
    0600 temp file instead. Cycles, a 20-node cap, a control character and a **quoted** file reference
    are all refused before anything reaches the terminal.
  - **A multi-line template inserts as text**: every surface pastes rather than types, so a template holding
    a whole prompt arrives as one block and nothing is submitted. Only an insert that materializes a temp
    file collapses its breaks to spaces — a file reference is one shell word on one command line.
  - **A template editor that shows what the insert will do** (#204): chips to place `{value}` / `{path}` /
    `{ref}` / another variable, and a live preview built with the **same functions the insert runs** — so
    it cannot drift from what will actually be produced. It needs no plaintext to do it. A file reference
    is a complete shell word, and quoting it silently produces a wrong credential plus a leaked temp-file
    path — so the preview does not explain that rule, it runs the real check and says which reference is
    about to break, before you reach for the credential.
  - **A template can name what is around it** (#485, #491): `{handoffDir}` / `{handoffPath}` /
    `{planDir}` / `{planPath}` resolve for the project the terminal belongs to, so one global variable
    works everywhere instead of one per project — and **`{clipboard}`** is whatever was copied last,
    composed with the stored ones instead of pasted separately. A copied file or a screenshot inserts its
    path as one quoted shell word, the same ladder paste and drop already walk; text is inserted with the
    control characters a terminal would obey removed, and its line breaks kept. It is the one token whose
    content the app has never seen, so it is treated exactly like another variable's value: resolved once,
    never rescanned, and seen by the check that catches a file reference someone has quoted. A secret's
    template does not resolve it at all — a clipboard usually holds someone's last password.
  - **Your own order** (#676): drag a variable in the manager, or move it with Alt+Up/Alt+Down, and every
    picker lists them that way — one list with global and project variables mixed, each row badged with its
    scope. New variables go to the end; **Sort by name** restores alphabetical order, with an Undo.
  - Design record: [`docs/specs/12-saved-variables.md`](specs/12-saved-variables.md).
- **File preview** — the integrated file panel renders **Markdown**, a **sandboxed HTML preview**
  (`allow-same-origin`, no scripts), and **images** (PNG/JPG/GIF/WebP/SVG/… via a size-capped
  base64 data-URL IPC) inline (port of **brianstanley**). Pure kind/MIME helpers in
  `src/shared/preview-kind.js` (unit-tested).
- **Live Preview and a formatting bar in the editor** — a Markdown or HTML file opens in one of three
  modes: **live** edits the source *drawn as the rendered document* (the syntax markers hidden, the
  content styled, and the cursor's line showing its markers again), **preview** is read-only, **text**
  is the raw source. All three hold the same text — the file's own — because `live` renders with
  CodeMirror decorations rather than converting anything, so nothing is ever serialised back. A
  formatting bar writes into the source (bold through tables, per-kind command tables) and can sit
  under the toolbar, float over the editor, or appear beside the selection. A file the app cannot
  write is pinned to the read-only preview, and that forced mode is never remembered.
  Design record: [`docs/specs/19-editor-live-preview.md`](specs/19-editor-live-preview.md).

### Supervision extensions
- **Session flow** (#826, spec 46) — a Flow tab beside Events in the timeline viewer. The session is read from its transcript
  in a worker and drawn as a lane graph: one card per step, subagents in lanes of their own with their spawn and return,
  context per model request (measured or estimated, said so), turns and compactions. Claude, Codex (child rollouts and the
  guardian's verdicts) and Pi. Risk and outcome marks: a built-in, conservative list of destructive commands (a heuristic,
  labelled as one), prompt-skipping modes, escalation requests, hook blocks, denials and refusals; each mark is a symbol and
  a word with its reason and evidence in a detail panel. *Highlights only* folds unmarked detail, keeping prompts, starts,
  compactions and lane anchors; stop, fork and
  needs-attention events from the Events record sit on the step before them without being merged into it. Exports: JSON,
  SVG, a paginated PDF and Mermaid. A snapshot with an explicit Refresh, polled for new steps only while it is on screen.
- **Session changes** (#870, spec 47) — a Changes group in the session sidebar, after Repository and closed by default. The
  transcript says which files this session edited and which commits and pushes it ran (read inside the incremental scan,
  one neutral accumulator, a per-backend extractor); git supplies line counts and history only while the group is open.
  *Clear* sets a review point that hides nothing: a range picker (since last review, today, since last push, whole
  session, or two picked entries) and an All / Split view (split at each push) cover earlier work. *Details* opens a window
  with the commits, the files with `+/-`, the diff and a timeline strip whose Clear ticks reopen a past review read-only.
  Claude fully; Codex and Pi in part; agy and Hermes decline and say so in the capability row.
- **Maintenance while idle** (#827, spec 45) — Off, Keep warm, Compact only or Warm then compact, for a pipe-driven session, set
  globally, per project, or for one running session from its session line. A refresh comes within the backend's cache bound;
  a read that finds the cache cold ends keep-alive for that idle period. Nothing runs over a draft, a question or a held prompt,
  and a prompt sent during maintenance is held and sent afterwards. Each action is a real model turn. A popover on the
  session control sets it for that session (#832), and the global settings have a category of their own for it; in the
  settings nav, Instructions moved into the Extensions group (#833).
- **Staged prompts** (#614) — hand a busy session its next instruction and walk away. The command palette
  asks for the text, the session's row carries a chip with the count, and Switchboard types it in when the
  session is ready for it: never while the agent is working, never while it is waiting for an answer, and
  never while you have something half-typed in its own prompt line. It is staging, not keystroke
  buffering — the prompt has an input of its own, so nothing is intercepted on its way to the CLI and the
  keys that answer a permission dialog still answer it. Held delivery says so on the chip rather than
  going quiet, and only submitting the line releases it: whether Esc empties a composer is that CLI's
  business, and one of them was measured not to. Staged items live in the window's memory and go with the session when it exits; the chip
  is where you read them back and throw them away.
- **Handoffs as files** — a packet is markdown in the project (`.handoffs/` by default, plus the directories a project or a CLI already uses), so it is editable, greppable and travels with the repo. A picker on Ctrl/Cmd+Shift+H hands one to the session you are already in as a reference, and its rows say when each packet last changed. Writing one is a keyboard route out of the session too — the command palette offers it for the session you are in, and the picker's empty state offers it when there is nothing to pick.
- **Handoff library** — save packets, editable prompt, resume, direct "New session" seed,
  and target selection in the review dialog (extends inherited feature #03/#04). Since #468 a saved
  packet is a file in the project rather than a row in the database.
- **Per-session AFK timeout.**
- **Attention inbox** made configurable — "Running" mode ("timed"), "Working" removed.
- **Token/usage stats** — per-(session, date, hour, model) token/tool/message/cost metrics into the DB,
  bucketed on the **local** clock so every backend's day means the same thing.
- **Stats: one filter bar, key figures and drill-down** (#877, [spec 48](specs/48-stats-page.md)) — a sticky
  bar (time range, backend, project incl. its worktrees, model) scopes every figure and is remembered. It is
  resolved in SQL, not in the renderer: only aggregates cross IPC. Key figures with the change against the
  previous period, one hand-drawn chart (measure and split switch, a bar click sets the range), sortable
  tables for projects, models, backends and sessions whose rows set the filter or open the session, a project
  list with trend lines in the left sidebar, a collapsible Rhythm block (year heatmap, weekday × hour grid),
  CSV and JSON export, a usage-windows block (the provider's percent per window projected to its reset, #883), and #809 roll-up columns (what a session started, in the Sessions table only). Cache
  hit rate is a per-backend descriptor answer and shows "—" where a backend cannot report. Cost is never
  dressed up as a bill: an estimate is labelled as one, and a backend that reports no money shows "—". Rate
  limits are a compact strip that is deliberately unfiltered — they belong to a subscription.
- **The cache invalidates itself when a parser changes** — a cached row records the parser version that
  wrote it, and the scan re-reads a session whose parser has moved on, even though the file has not. Its
  absence is why the charts sat stale for every existing user until they found the manual *Rebuild
  session cache* button.
- **Usage** as status-bar color-threshold progress bars.
- **Search** — 3-char minimum + explicit reindex (Enter / refresh button); the sidebar search
  also matches **project names** (display name + path short-name), not just session content.
- **Search over whole sessions (#951)** — every session is indexed from its first turn to its last, subagents included, where the index used to
  hold only the beginning. It holds what you and the agent wrote, not the agent's commands, file contents or tool output. A growing session updates
  only its open turn. The first launch after the update reads every transcript once; the session list does not wait, and the search says that its
  index is being built. Spec: [`specs/54-search-index.md`](specs/54-search-index.md).
- **From a search hit to its place (#960)** — a found session shows its best hit as an excerpt with the turn's number, and a click on it opens the
  transcript at that message with the words marked. A hit in the title only, or a session whose transcript is gone, says so instead. Same spec.
- **Files back to before a prompt (#924)** — in Claude (GUI) a prompt has a button that puts the files the session edited back to how they were
  before it. It lists them first and marks the ones changed since, keeps copies for an undo, and can take the conversation back too, in a fork. Files
  only a shell command or a subagent changed stay. Spec: [`specs/55-restore-files.md`](specs/55-restore-files.md).

### Infra / hardening / tooling
- **Build provenance in About** — every build is stamped (`scripts/gen-build-info.js` → bundled `build-info.json`) with its git branch @ short-commit and a `dirty` flag, shown in the About pane so an installation is traceable to its source commit.
- Ported **security hardening** (kreaddis #46) + dependency audit fixes.
- **Isolated demo/sandbox env** — `npm run demo:start`: a fully isolated instance (own DB, userData, and every backend's session store root via a unified `SWITCHBOARD_STORE_<ID>` env var) against a seeded layout under `C:\temp\switchboard`, so it never touches real data (`docs/demo-env.md`). Since #241 the isolation also covers where each **CLI**
  writes (`cliHomeEnv()` per backend), so a session actually launched in the demo lands in the demo store —
  and `npm run demo:auth -- <backend>` logs a CLI in there so such a session can run at all. A setting can give its Claude sessions a
  copy of your global instructions (#938, off by default).
- **`upstream:check`** tooling to detect portable upstream changes across all fork branches.
- **Issue-based workflow** — Conventional-Commits (English), backlog migrated to GitHub Issues.
- Windows build path for **VS 2026** (node-gyp 13 override, node-pty Spectre-off patch).

---

## Testing

Everything pure above is covered by `test/*.test.js`, run with `node --test` and no Electron —
attention/status, health, timeline, usage, cleanup, notifications, hotkey/sound, away-summary, handoff,
bulk actions, groups, grid layout, accessibility, update-restart, cache reconcile, shell quoting,
DB busy-retry, containment, and more. Count the directory rather than trusting a number here: the one
that used to stand in this paragraph was off by a factor of five before anyone noticed. Run with:

```bash
npm test
```
