# 50 — MCP servers that change while a session runs

Status: **built** (#910, plan `docs/plans/910-mcp-live-reload/`, T1-T11; with #911, Codex (GUI) handing the app's servers over, built in the same pass, designed in spec 49). The design record below was written before the build; "As built" says where the build differs.
Measurements are in the three backend specs, not repeated here: [32](32-claude-native.md) ("A server added while the session
runs"), [49](49-codex-native.md) (same heading), [30](30-pi-native.md) (same heading).

## The problem

A running pipe-driven session (claude-native, codex-native, pi-native) knows the MCP servers that existed when it started. A server
added to a project's list afterwards, or one a CLI's own configuration gained, reaches it only after a restart. The three CLIs differ
in whether they can take it without one (measured in the three backend specs; built, see "As built").

## Owner decision (2026-12-09): way C

1. A **reload action** in the session's server dialog (the `/mcp` manager, spec 32 "Managing a server from `/mcp` (#728)"), for every
   runtime-driven backend that can do it.
2. An **automatic reload of running sessions only when the app's own MCP settings change**: the servers the app hands a launch itself
   (per-spawn injection, spec 34; a project's external servers, spec 36). There the app knows exactly what changed. O5 narrowed this
   to the project's external server list and its prune flag: the discovery, review and task tool groups (specs 35, 37, 39, 41) are a
   session's launch options and do not trigger a reload (see Triggers).

Not taken: the button alone (A); a watcher on every config file with an automatic reload (B). **No watcher on a CLI's own
configuration files, and no unasked Claude `reload_plugins`**, which also reloads commands, agents and plugins.

## What exists today, and what the measurements change

- **Only claude-native had a server dialog when this spec was written** (codex-native has one since T7, pi-native since T10). `serversCommand`, `serverList`, `serverActionCommand`, `serverActionResult` are in
  claude-native's `rpc` half (`src/backends/claude-native/rpc-protocol.js:1334`, `:1396`, `:1431`, `:1451`); the core reads them in
  `src/app/agent-rpc.js` (`listServers` `:2505`, `serverAction` `:2522`, `agent-servers` and `agent-server-action` `:2547`). codex-native
  and pi-native declare none of the four, so `/mcp` is not answered by the app there and the sidebar's server rows have nothing to open.
  So "a reload action in the dialog" means building the dialog's data for those two first (T7, T10).
- **codex-native handed the app's servers to nobody until #911 (built, spec 49 "The app's MCP servers").** It now declares
  `providesMcpInjection: true` and takes Codex' quartet and `externalMcpTakes`; capability row `mcpInject: limited`. The servers are
  `-c` overrides, fixed for the process, so Codex (GUI) has app-given servers a running process cannot change, and the automatic half has
  nothing to apply (O1, D10: a notice, no reload).
- **claude-native and pi-native do take app servers** (claude: a per-session `--mcp-config` file, with `--strict-mcp-config` when the
  project prunes; pi: http rows through a per-spawn `-e` extension, stdio rows through the resources extension, `src/backends/pi/mcp-inject.js`).
- **The launch composes the list in one place**, `src/app/terminal/spawn.js:1147` and below, through `composeMcpInjection`
  (`src/app/mcp-inject.js`), with the project's list read by `externalServersSource`. A reload must reuse that, not copy it (one answer).

## Design

### The neutral seam (first)

The core decides **whether, when and for whom**; the backend decides **how**. No backend id in the core.

- **Capability row `mcpReload`** in `src/backends/capabilities.js` (group `resources`, next to `mcpInject` and `mcpPrune`), answered by
  every backend: `yes` / `limited` (with a note) / `no`. Declared by a descriptor answer, not derived.
- **A descriptor answer** `mcpReload()` returning `null` (cannot) or
  `{ manual: boolean, auto: 'apply' | 'notice' | 'none', when: 'any' | 'idle', removes: 'all' | 'dynamic-only' | 'none' }`.
  `manual` says the dialog offers the action; `auto` says what a changed app setting does (apply it, only tell the user, nothing);
  `when` says whether a running turn blocks it; `removes` says what a dropped server can do. The renderer reads these through the
  list the dialog already receives, never a backend name.
- **An `rpc` hook** `mcpReloadCommand(id, { rows, previous })`, a line builder like `serverActionCommand`, plus `mcpReloadResult(res)`
  wording the answer. Where a reload is more than one line (Pi rewrites a file first), the hook may return an ordered list. The hook set
  is read in `agent-rpc.js` first, as every `rpc` hook is.
- **One core module** under `src/app/` (`mcp-reload`, new): computes the desired list for a running session by reusing the composer's
  sources, diffs it against what the session was given, keeps a per-session "changed while busy" flag, applies at the idle edge, and
  words the notice. Electron-free and db-free like `mcp-inject.js`.
- **One IPC** `agent-reload-mcp(sessionId)` registered in `agent-rpc.js` and bound in `src/preload.js` (nothing in `src/main.js`).
  It is session-level, so it does not go through `agent-server-action`, which needs a server name.

### Triggers

- **Manual:** the dialog's "Reload servers" action. Offered only where the descriptor says `manual`.
- **Automatic:** one door. `persistSettingsBlob` (`src/app/settings.js`) already sees every project-blob write from the settings
  screen; it compares the project's external server list and prune flag before and after (normalised through `readExternalMcpServers`
  and `readExternalMcpPrune`) and tells the core module which project changed. A write through `merge-setting` is not a door (it never
  carries these keys), and settings import drops them (`IMPORT_DROPPED_KEYS`). The core module then picks the running sessions whose
  settings owner (`settingsOwnerPath`, never a hand-built `project:` key) is that project and whose backend answered `auto` other than
  `none`. Reflex 17 applies.
- **Not triggers:** a CLI's own config files; the per-launch tool-group toggles (`diffTool`, `discoveryTools`, `reviewTools`,
  `taskTools`), which are the session's launch options, not live settings (O5).

### What each backend can do (from the measurements)

| | claude-native | codex-native | pi-native |
|---|---|---|---|
| Takes a new server live | `mcp_set_servers` (works with `--strict-mcp-config`); scope `dynamic`; prompt cache held | `config/mcpServer/reload` re-reads `config.toml` into the running thread; servers already up are not restarted | an extension command calling `ctx.reload()`; restarts **every** server and re-runs extensions |
| Drops a server live | only one it added itself through `mcp_set_servers` | one dropped from `config.toml` | yes, all |
| App-given servers | `--mcp-config` file: **cannot** be changed or removed by `mcp_set_servers` | `-c` overrides from #911 (spec 49): fixed for the process, so a change is a notice | per-spawn `-e` file left as it is: the rows go over the pipe as the reload command's argument (O11), then reload |
| Manual reload | yes, any time | yes, any time | yes, **idle only** (O3, O8) |
| Automatic on app-setting change | additions yes; removal or change of a launch-given server: notice "restart to apply" (O2) | notice "restart to apply" for any change, no reload (O1, D10 of the plan) | yes when idle (O3), subject to the header caveat (O7) |
| Server dialog | yes | yes (T7) | yes (T10) |

With #911 the Codex descriptor answers `mcpReload()` with `auto: 'notice'` (not `'none'`): O1 stays as decided, no automatic reload; the
notice is the same "restart to apply" O2 gives Claude for a launch-given server, because Codex' app-given servers are fixed for the process.

Claude's desired set is the project's external rows (and only those) minus the names the launch already gave by file; the app keeps what
it added per session so it can send the full set `mcp_set_servers` expects. A server's configuration, headers and environment
travel only over the session's own pipe: they are never logged, never put in a notice and never passed to the renderer (the same
rule as spec 32's "A server's `config` is never passed on").

### The user sees it

A reload writes one notice line into the conversation (the existing `notice` op, `info` level): the names added, the names dropped,
and, where the backend could not apply part of the change, the names with "restart the session to apply". A failure is a `warning`
notice with the backend's own sentence through the URL filter. An automatic reload that was held while a turn ran says it ran
"after the turn". Log tiers: `info` for the edge (reload requested, applied, held), `debug` for the diff, never the configuration.

## Decided points (owner, 2026-12-09)

O1–O9 were decided as recommended; O11 came out of the T9 measurement.

- [x] **O1** Codex: a changed app setting cannot reach a running thread through `-c`; and codex-native gets no app servers
  at all today. — No automatic reload for Codex, the manual reload only. Codex (GUI) handing the app's servers over is a
  separate issue (#911); once it does, a changed app setting on a running Codex (GUI) session becomes the "restart to apply"
  notice (`auto: 'notice'`, plan D10, confirmed by the owner), still without a reload. The user's `config.toml` is never
  written.
- [x] **O2** Claude: an app-given server cannot be removed from or changed in a running session. — The `--mcp-config`
  contract stays. Additions go live through `mcp_set_servers`; a launch-given server that was removed or changed gets the
  notice "restart to apply".
- [x] **O3** Pi: a reload restarts every server; cost of doing it automatically. — Automatic only while idle.
- [x] **O4** When an automatic reload runs relative to a turn, and how it is shown. — One rule for all three: at the next
  idle edge (not busy, no open ask, nothing held). Changes coalesce into one reload and one `info` notice line naming
  what was added, what was dropped and what needs a restart.
- [x] **O5** Which settings count as "the app's MCP settings". — The project's `externalMcpServers`; a change to
  `externalMcpPrune` gives a notice only. The per-launch toggles (`diffTool`, `discoveryTools`, `reviewTools`,
  `taskTools`) stay launch options.
- [x] **O6** Codex: what feeds the server dialog. — The thread's `mcpServer/startupStatus/updated` states, no tool counts;
  `mcpServerStatus/list` is not asked.
- [x] **O7** Pi: header values of a server added while running. — Only header-free rows go live; the rest get the
  restart notice. T9 measures it first.
- [x] **O8** Manual reload while a turn runs. — Any time for Claude and Codex, idle only for Pi.
- [x] **O9** An opt-out setting for the automatic reload. — None.
- [x] **O11** Pi (GUI): how a changed stdio row list reaches the running Pi process, since the per-spawn extension file holds
  no rows (they arrive once in an environment variable that is then deleted; spec 30, T9). — Owner, 2026-12-09: over the RPC
  pipe, as the argument of the runtime extension's reload command, with no secret on disk. Condition: measured first that
  Pi writes no extension command text into the session transcript; if it does, a short-lived 0600 file in the per-spawn
  directory that the command reads and deletes.

## As built

- **The core** (`src/app/mcp-reload.js`, T1-T3) keeps per session the rows it holds (`have`), diffs a project's rows against them
  (`diffRows` in `src/app/mcp-inject.js`), holds every automatic change to the idle edge (`when: 'idle'` holds a manual reload too), coalesces
  changes into one reload and one notice, and says "Restart the session to apply" once per state (`told`). The trigger is the
  settings write door (T4); the dialog's "Reload servers" is `requestReload(sessionId, { reason: 'manual' })` (T5) and reaches the
  backend as `manual: true`.
- **The backend's answer** to `mcpReloadCommand` + `mcpReloadResult` is `{ ok, error, added, removed, failed?, restart?, declined?, kept?, reloaded? }`.
  `declined` (#917) names rows the backend will not apply in this session at all, with the reason: not held, said once as
  "Not applied".
  `failed` rows are not held and are tried again next time; `restart` rows (added with T10) are left as the session runs them, so
  the core keeps the running version as held and a later drop of the row is still a drop; `reloaded: false` says the backend had
  nothing it could apply and did not reload. The notice is `info` unless something failed.
- **claude-native** (T6): `mcp_set_servers` with the dynamic rows; a launch-given server cannot be dropped or changed and gets
  the restart notice (O2). Spec 32.
- **codex-native** (T7, T8): the dialog from the thread's startup notifications (`serversNow`, no `mcpServerStatus/list`);
  "Reload servers" is `config/mcpServer/reload`; a change to the app's `-c` rows gives only the restart notice (O1, D10). Spec 49.
- **pi-native** (T9, T10): two internal commands of the runtime extension, one listing the servers and their tools, one taking the
  rows over the pipe as its argument (O11) and calling `ctx.reload()`, idle only. Header rows that are new or changed come back
  as `restart` (O7); a change made only of those does not reload Pi, since a reload restarts every server; a manual reload always
  runs. A session that started with no stdio server has no section to start one, so a new stdio row comes back as `restart`
  too. The `/mcp` row is offered in Pi's `/` list. Spec 30.
- **No setting** (O9): the automatic half has no opt-out.

## Known gaps (to keep)

Not measured: the cache after a Codex reload (spec 49: undecided), a Pi model call through a reloaded server, a project's
`.codex/config.toml`, and a Pi reload while a turn runs against a real model (the fake-provider measurement is in spec 30). An app-written MCP row through Pi's extension after a reload is measured there too: stdio rows are not in the file, a new or changed header value cannot reach a running process through the file. Measured in T10: Pi writes no extension command's text into the session transcript (spec 30), so the rows go over the pipe.

The baseline a session is compared against is the list its launch composed (`handle.launchRows()`). A backend whose launch
composes no list reads the project's list at its first edge instead, so an edit made between the launch and that edge becomes
its baseline and is not applied. And the `${VAR}` expansion for a reload uses the session's final environment, a superset of
the launch's: a variable that exists only in the layers the launch adds (injection, prune, resources) can make a launch row
read as changed at the first reload.

The trigger is the settings write door (`persistSettingsBlob`). Deleting a whole project blob (`delete-setting`) tells no
running session, and switching the prune flag on and back off gives two notices although the launch state never changed.

Pi (GUI): a project stdio row with the same name as a server taken over from another CLI (`resourcesFrom`) is skipped at
launch and declined by every reload (#917, spec 30); until the first reload the core still lists it among the rows the session
holds. Removing it from the list then drops nothing: the runtime keeps the taken-over server and reports the name as `kept`, so
the notice does not call it dropped. A header row
that was added (not changed) is not held, so later reloads send it again and get `restart` back; the told mark keeps the notice
from repeating.

Claude (GUI): "Reload servers" sends the project's list (`mcp_set_servers`), as every reload does for a backend answering
`auto: 'apply'`. A server added to `.mcp.json`, the user's Claude configuration or a plugin after the start does not reach the
running session; way C leaves a CLI's own configuration out on purpose, and the `reload_plugins` branch of the builder is not
reached.
