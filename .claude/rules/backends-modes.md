---
paths:
  - "src/backends/index.js"
  - "src/backends/*/index.js"
  - "src/backends/*-native/**"
  - "src/backends/rpc-shared.js"
  - "src/backends/review-targets.js"
  - "src/backends/*/live-binding.js"
  - "src/backends/*/mcp-*.js"
  - "src/backends/*/transport-marker.js"
  - "src/backends/pi/*-section.js"
  - "src/backends/pi/*-extension.js"
  - "src/backends/pi/command-bridge.js"
  - "src/backends/pi/prompt-templates.js"
  - "src/backends/pi/session-resources.js"
  - "src/backends/pi/subagent-tool.js"
  - "src/shared/backend-modes.js"
  - "src/app/agent-rpc.js"
  - "src/app/idle-maintenance.js"
  - "src/app/mcp-inject.js"
  - "src/app/mcp-prune.js"
  - "src/app/plugins-inventory.js"
  - "src/app/*-runner.js"
  - "src/app/terminal/spawn.js"
  - "src/backends/capabilities.js"
  - "src/backends/app-tool-texts.js"
  - "src/backends/flow-app-tools.js"
  - "src/backends/codex/queue-message.js"
  - "src/backends/pi/cache-warming.js"
  - "src/backends/*/usage.js"
  - "src/index/context-window.js"
  - "src/app/skills.js"
  - "src/app/approval-memory.js"
  - "src/renderer/dialogs/dialogs.js"
---

# Drivers, modes and what a launch is given

The rules for the whole area are in `.claude/rules/backends.md`.

## A backend can DRIVE another backend's binary without owning its rows (#568)

`pi-native` runs Pi over its RPC mode (`transport: 'rpc'`) and declares `transcriptsOf: 'pi'`. It declares
no discovery, no parser and none of the live-record hooks — two backends over one store cannot both own a
row, and the scan's delete-diff is per `backendId`, so a row stamped with the driver's id would outlive its
transcript. The row stays the owner's; the owner's parser records HOW it was driven (`row.transport`, from a
marker the driver's per-spawn extension writes), and `backends.openerFor(row)` is the one answer to which
backend OPENS it — the sidebar payload and the spawn path's cache fallback both ask it. A driver that is
switched off hands the row back to the owner. `test/backend-parity.test.js` pins that shape, spec 30 has
the reasoning. `claude-native` is the second such driver (`transcriptsOf: 'claude'`, #653), and spec 32 says
what it shares with pi-native and what it deliberately does not; `codex-native` (#734, spec 49) is the third.

**The user may pick the view per session, and it goes through the SAME function (#670).**
`openerFor(row, storedChoice, launchable)` takes the stored choice (`session_meta.opener`) as its second
argument and honours it before the marker, without the transport match: the owner, or a built-in driver with
`transcriptsOf === owner` that is in `launchable`. Anything else falls through to the marker routing and the
stored value is kept. `launchable` is `backends.launchableIds()` — ready AND enabled AND `available !== false`
— resolved ONCE per build by the caller, because the payload asks per row; left out, `openerFor` falls back to
the enable switches alone, which is what it asked before. `isOpenerFor(owner, candidate)` is the spawn path's
validation of an explicit choice (`sessionOptions.openerChoice`, a key of its own — never the generic
`backendId`, which a fork and the launch-options resolver set). **Templates are never owner or driver**: a
template's owner is its own id and it does not inherit `transcriptsOf`, so no choice is ever offered or
honoured on a template row. Do not "fix" that. Do not add a second reading of the choice beside the function
either — the payload, the spawn's stored-choice branch and the cache fallback all ask it.

**Two more answers the registry owns for such a pair (#658), and neither is spelled twice.** `rowOwnerOf(id)`
turns the id a launch RECORDED into the row's owner — Claude's provenance stamp reads the launch overlay,
which names the driver, and stamping that would put the row outside Claude's own reconcile. It is not
`recordOwnerOf`, which answers who keeps the record for the fork and resume guards and returns a driver
that declares `liveRefFor`. And `storesRead()` answers which stores are scanned and watched: the owner's
switch OR any launchable driver's (#653 E12), so a session the driver writes reaches the sidebar with the
owner off. Claude's indexer (`claudeEnabled`), the other stores' roster (`axisBRoster`) and the store
watcher all ask it. **What that costs, stated:** the WHOLE store is read then, not only what the driver
wrote — so with the owner off, sessions run outside the app appear too, under the owner's id, and opening
one is refused as disabled (`openerFor` hands the driver only a row that carries its `transport`, or one the
user explicitly put there — #670). The
older line "a disabled backend's store is not re-scanned" holds for a store nobody drives. A driver's marker is its owner's format and lives in the owner's folder — Pi's is a
`custom` entry the driver writes, Claude's is the `entrypoint` Claude Code writes itself from
`CLAUDE_CODE_ENTRYPOINT` (`claude/transport-marker.js`).

`usageReaders()` is the same relation for the subscription's usage reading (#885): the owner that declares `usage.fetch` is asked while it or a launchable driver is on, once, under the owner's id and label; a driver declares no `usage` of its own and a template never borrows the reading. `collectUsage` and `getUsageWindows` both ask it. `backends-list` stamps `usage.read` from it, and the settings pane's rows and the tray's backend choice filter on that, not on `enabled`.

**A driver's shared launch fields live under its owner (#761).** The settings screen shows an owner and its drivers as one
CLI, and `src/shared/backend-modes.js` is the one answer for it: `cliGroups` for the grouping, `sharedIdsOfGroup` for
which fields are stored once (the same id, type, default and choices in the owner and in every driver; computed, never
listed), `launchLayer` for what a launch reads, `targetAfterModeChange` for where the default target goes, `pickerModeOf` for which mode the New Session row starts. A driver
declares `modeLabel` (the word on the mode badge and switch), and `test/backend-parity.test.js` requires it of every descriptor
with `transcriptsOf`. The readers that build a launch's options all go through `launchLayer`: `storedDefaultsFor`
in `src/renderer/dialogs/dialogs.js`, `spawnOptionsFor` in `src/app/terminal/spawn.js`, the context-window resolver
in `src/index/context-window.js` and `getSkillDetail` in `src/app/skills.js`. Do not read `backendDefaults[backend.id]`
for a launch anywhere else; a driver would miss the values stored under its owner. A field you give a driver that its
owner declares differently (other choices, other default) stops being shared on its own, which is how Claude's
`permissionMode` stays per mode. `src/app/approval-memory.js` reads a field only Pi (GUI) has and stays on its own id.
`backendEnabled` is still one flag per id. Spec 26 has the reasoning.

A descriptor with `transport` spawns on a pipe (`src/app/agent-rpc.js`), and its `rpc` half is where the
protocol lives: it turns the CLI's lines into the app's own ops and the app's requests into lines. The
core names no event of it. Its per-spawn extension is a hook pair on the descriptor
(`providesRuntimeExtension` + `buildRuntimeExtension` / `releaseRuntimeExtension`), called from `spawn.js`
the way the binding and the templates are, so a spawn-applied option (`approvalGate`) can name it in
`appliedBy`. It declares no `pageKeyTarget`, no `newlineKeySequence` and no `altScreenWheel` — there is no
xterm to read them, and the terminal-key tests check the absence.

**A runtime-driven backend keeps its translator and nothing the core already has (#664).** The pipe's line
reader, the open-question registry and the busy/owed tracking are `src/app/agent-rpc.js`'s, once. What two
translators need that is not either protocol — `textOf`, `argsFromText`, the `/` list's one-line
description, the shared notice sentences, the fields an approval carries — is `src/backends/rpc-shared.js`.
`test/runtime-backends.test.js` holds it: an `rpc` key or a decoder member that agent-rpc.js does not read
fails by name, as does an op nobody handles, a helper defined again in a backend folder, and an approval
missing a field the card reads. A new optional hook is therefore read in agent-rpc.js FIRST, then declared.
Spec 32 records what was merged and what stays apart on purpose.

The `rpc` half's declarations are in `.claude/rules/backends-native.md`; read it before changing
`src/app/agent-rpc.js` or a pipe-driven backend.

**A CLI's own hook payload on the binding route is translated by its backend** (`readBindSignal`, #937): it answers the binding's neutral shape or
null. `buildLiveBinding` may answer a promise (Claude asks its CLI's version first, because an unknown hook name blocks an older one).

**The per-spawn hooks that exist, and the order they were added in.** `supportsLiveRebinding` +
`buildLiveBinding` / `releaseLiveBinding` (the terminal backends' busy/idle binding); `providesPromptTemplates`
+ `buildPromptTemplates` / `releasePromptTemplates` (#569 — the app's `/handoff` and `/plan` as Pi prompt
templates, spec 29); `providesRuntimeExtension` + `buildRuntimeExtension` / `releaseRuntimeExtension` (#568,
pi-native's marker and approval gate); `providesSessionResources` + `buildSessionResources` /
`releaseSessionResources` (#632/#634/#639, everything a session is GIVEN). All four predate the rule below,
and `spawn.js` calls each in a fixed order (resources before templates, so a source's name wins).

**A new per-spawn feature is a SECTION, not a hook pair (#632).** Everything a Pi session is GIVEN goes
into the resources extension (`src/backends/pi/resources-extension.js`), built through
`providesSessionResources` + `buildSessionResources` / `releaseSessionResources`. It sits beside the
extensions that make the app's own seams work (the live binding in terminal Pi, the runtime extension
above in `pi-native`) and the #569 template directory, and it is not one of those. The resources extension
composes sections: the `subagent` tool (#634) and the commands taken over from another backend
(`command-bridge.js`), each exporting its imports and its source text, and the composer merges them into
one `pi-resources-<tag>.ts`. MCP (#633) and hooks (#635) are further sections of that file
(`mcp-section.js`, `hooks-section.js`). Another
hook pair would be another file per spawn, another release on exit and another place to forget the quit
re-check after the await, which the spawn path already carries once.

**Per-spawn MCP injection is a QUARTET (spec 34).** `providesMcpInjection` (the flag) +
`buildMcpInjection({ dir, tag, cwd, servers, options, log })` → `{ args, env, cleanup } | null` +
`releaseMcpInjection(cleanup, log)` + `acceptsMcpTransports: ['http' | 'stdio', ...]` (a declaration, so the
core drops a row the CLI cannot take instead of writing a config it will reject). `src/app/mcp-inject.js`
composes it and names no backend. Every backend answers the flag, declining included
(`providesMcpInjection: false` with a comment naming why, and none of the other three), and the `mcpInject`
capability row says the same; `test/backend-parity.test.js` pins the shape. A template forwards the whole
quartet in `profileToDescriptor`: the declaration without the hook it promises would be a half. agy (a plugin bundle on disk) and Codex
(launch `-c` overrides, no file, token via an env var) are the consumers, and since #808 Pi and pi-native (a per-spawn
`-e` extension that registers http rows with Pi's own MCP client, `src/backends/pi/mcp-inject.js`; Pi's stdio rows stay
with its resources extension, so its `externalMcpTakes` names both transports and `acceptsMcpTransports` only `http`), and since #789 T10 so is the piped `claude-native`,
which reuses terminal Claude's `--mcp-config` file — the gate `providesMcpInjection === true` no longer excludes a transport
backend, and its injected tools are gated by its own `--permission-prompt-tool stdio` approval path. The registration carries tool GROUPS: besides `diff` there is a read-only `discovery`
group (list a project's sessions and handoffs across backends, read a bounded transcript view), offered on
agy, Codex, Claude, claude-native, Pi and pi-native through the `discoveryTools` option (spec 35, spec 37; Pi since #808),
and a `review` group on Claude, claude-native, Codex, agy, Pi and pi-native through `reviewTools` (spec 39, the last
four since #808; see the `reviewProfile` paragraph below), and a `tasks` group on the same callers through `taskTools`
(spec 41, #804; see the `taskProfile` paragraph), and a `browser` group on the same callers through `browserTools` (spec 52, #952), an `ssh` group through `sshTools` (spec 53, #954), a `context` group through `contextTools` (spec 56, #963, #1008; offered tool by tool: agy, whose fill is unknown, gets the usage limits alone, Pi everything but them), and a `docs` group through `docsTools` (spec 59, #973). How a call to it reads in the
session flow is `src/backends/flow-app-tools.js`, asked by each flow reader before its own wording. The Claude family
declares no `diffTool`: its diffs stay on `--ide`. A backend whose running TERMINAL session can be handed a message from
outside answers `messageRunningSession({ sessionId, text, env, wanted })` → `{ ok, reason? }` (#912, only Codex: `codex queue`); the
core uses it for a late diff decision, a template forwards it, a pipe-driven backend has the app's own queue instead. A group opens only for a toggle the backend DECLARES in its
`configFields` — a stored value it never offers opens nothing (spec 37, O9).

**A first prompt on the command line is ONE hook, `initialPromptArgs(text)` (#888):** an array of strings appended last
on a fresh terminal launch, or `null`, answered by every backend (`test/backend-parity.test.js`). The core asks it in
`src/app/terminal/spawn.js` after the spawn mode is decided and declines on a resume, a fork, a pipe, cmd.exe and past
16 000 characters, and on what PowerShell 5.1, fish or nushell would alter and a quoted line past 30 000 characters; the
renderer then offers the text instead of typing it (spec 25, "How the first message reaches a new session").
Codex `-- <prompt>`, Pi `-- <message>`, Claude `-- <prompt>` and agy `-i` (declining a text that starts with `-`) answer,
each measured; Hermes declines (only its `chat` subcommand takes a prompt). The core appends the prompt after everything
else it adds, Claude's `--ide` included, or the flag is read as prompt. A template inherits it, and `scripts/managed-flags.js` asks it, so a flag it uses is audited.

**A prune is a flag and ONE hook, not a quartet (spec 36).** `providesMcpPrune` + `buildMcpPrune({ injectedNames, options, env, cwd, log })` → `{ args, env } | null`, composed by `src/app/mcp-prune.js`. There is no release half (launch arguments and environment only), so it is not a `HOOK_PAIRS` row; `test/backend-parity.test.js` pins the flag-and-hook shape separately. Every backend answers the flag, declining included, and the `mcpPrune` capability row says the same; a template forwards both in `profileToDescriptor`.

**A review target is ONE hook, `reviewProfile()` (spec 39):** `{ options } | null`, answered by every backend (`null` to
decline, with a comment naming why). The options are the read-only profile a review session starts with, in the backend's
own option keys (claude-native `permissionMode: 'plan'` and `promptSuggestionsOff: true`, pi-native `approvalGate: true`,
codex-native `approvalMode: 'never'`, `sandbox: 'read-only'`, `approvalsReviewer: 'user'`). `src/backends/review-targets.js`
(`reviewTargets`) is the one place that decides what is offered: a profile, a `transport`, an `rpc.assistantTextOf`, not a
template, launchable. The `review` capability row says the same; `test/backend-parity.test.js` and
`test/review-profile.test.js` pin both. A template does not inherit it (`NOT_INHERITED`).

**Idle maintenance is one hook and an `rpc` part (spec 45, #827).** `idleMaintenance()` answers `{ cacheClass, maxRefreshMs, warm, compact, callsCold } | null`, every backend answering, with the capability row beside it and the bound a measured number pinned in `test/backend-parity.test.js`; a template does not inherit it. A backend whose runtime keeps its own cache warm answers `warm: false` with `warmBy: 'runtime'` and a `warmNote` (#861, pi-native on Pi 1.5.1+): the schedule sends no refresh and shows the note; the answer may depend on the installed CLI, so tests pass the hook an explicit `{ exe }`. The `rpc` half declares `maintenanceCommand({ id, action, instructions })` → `{ line, endsBy: 'idle'|'answer', key, text, confirmedBy? } | null`, which words the action — `confirmedBy` names the op that proves an action whose end does not say whether it ran (claude-native's compaction: `compacted`, sent at `compact_boundary`; without it the schedule records "Compaction skipped") — and `usageOf(msg)` → `{ input, read, write } | null`, the figures of one model call. A runtime that acknowledges its turns may declare `answerStartsTurn(res)` → `true | false | null` (a turn is coming, none is, not said), and `promptTextOf(entry)` is how a maintenance turn with no key at send time is known when read back. The schedule is `src/app/idle-maintenance.js`; the gate and the quiet turn are `src/app/agent-rpc.js`'s.

**A task target is the same shape, `taskProfile()` (spec 41, #804):** `{ options } | null`, every backend answering,
the options a WRITING task starts with (claude-native `permissionMode: 'default'` with `permissionModeSent: true`, so
`--permission-mode default` is SENT — the stored default sends nothing, and an unconfigured Claude would start in auto
mode (#776) — plus `promptSuggestionsOff`; pi-native `approvalGate: true`; codex-native `approvalMode: 'untrusted'`,
`sandbox: 'danger-full-access'`, `approvalsReviewer: 'user'`, checked against the values Codex answers, spec 49).
`taskTargets` in `src/backends/review-targets.js` applies the review's rule to it; the `task` capability row says the
same, `test/task-profile.test.js` and `test/backend-parity.test.js` pin both, and a template does not inherit it.

**The Plugins manager asks two hooks, `listPlugins` and `listApps` (#803, spec 40)**, answered by every backend —
a function or `null` (`test/backend-parity.test.js`). `listPlugins({ projectPath })` → `{ ok, plugins: [{ name, scope,
state, path, brings }] }` is for a backend that can say what is installed AND whether it is on, read from its own
settings in its own folder (Claude `installed_plugins.json` + `enabledPlugins`, Codex `config.toml`); `state` is
`enabled` / `disabled`, `brings` neutral words (`skills`, `commands`, `agents`, `hooks`, `mcp-servers`) for parts the
backend has measured. A backend that declines is shown by `src/app/plugins-inventory.js` from its `listResources` rows of
kind `plugin` / `package` / `extension`, read one level through its own `expandResource`, with the state "not reported" —
never a guess. `listApps` is optional and nobody answers it yet. A driver forwards its owner's answers; a template does
not inherit them (`NOT_INHERITED`), because the consumer asks one entry per CLI.

**What a backend takes of a project's external servers is `externalMcpTakes` (spec 36, slice D):** `{ transports, cwd } | null`, answered by every backend (`null` = no channel; `cwd: false` = an entry with a `cwd` is not given at all, declined rather than stripped) and forwarded by a template; it also covers Pi and pi-native, which take servers through the resources extension without the quartet, and `test/external-mcp-takes.test.js` pins each answer against the real emitter.

**A select may declare where its choices come from** (`choicesFrom: 'sharedResourceSources'`, #632). A
backend's own folder cannot list other backends (reflex 5), so the core fills the choices at the
`backends-list` projection (`resource-sources.projectFields`) and every form reads the same list. A new
token there is core vocabulary. Add it to that module, never as a backend id in a descriptor.
