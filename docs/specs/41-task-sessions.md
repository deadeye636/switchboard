# 41 — Task sessions on another backend: what was measured before the design

Issues #804 (start a task session), #805 (worktree isolation), #806 to #810 (the rest of the former #507). Status:
**in progress**. Built: the worktree service (#805), the task target declaration, the task runner with its approval policy,
the `tasks` tool group and the task's row (#804), each under "Built" below, Codex, agy and Pi as callers (#808) and the
cost roll-up (#809, spec 48). Open: #806 (resume and the lifecycle of children), #807 (attention and "Open as tab") and
#962 (messages between sessions; it took over #810). The working plan is
`docs/plans/507-mcp-orchestration/PLAN.md` (local); its step T1 produced the measurements. The design sections are
written as each build phase starts.

## Decided by the owner (2026-11-03)

#507 was closed as built for discovery (spec 35) and review (spec 39) and split into #804 to #810 (E1). Every other open
decision was answered as recommended. Each issue's first comment lists its own.

| ID | Decision |
|---|---|
| E2 | A new `tasks` group (`startTask`, `taskResult`) beside `review`, with its own toggle; the runner is shared with the review. |
| E3 | An approval a task raises is shown in its row; unanswered past a bound, it is refused and the task ends. A per-backend allow-list may follow. Corrected by E18 (2026-11-22): `needs-input` is what the task reports while the question is open, and it ends `failed` past the bound. |
| E4 | Only pipe-driven backends can be a task target for now (claude-native, pi-native; codex-native since #939). |
| E5 | The app manages the worktree outside the project tree. Nothing is merged automatically; the caller is told the branch. |
| E6 | A writing task gets a worktree, a read-only one works in the caller's folder; a folder that is not a git repository refuses a writing task. |
| E7 | A caller resumes only what it started. |
| E8 | When the caller ends, running children stop; rows and worktrees stay. |
| E9 | No tab opens or closes by itself; there is an explicit "Open as tab". |
| E10 | An OS notification for a task that needs input, through the existing attention engine. |
| E11 | Depth stays 1. |
| E12 | Tasks get their own caps (constants), with a longer time cap than a review. |
| E13 | agy and Codex may call `review` and `tasks` once their tool-call timeouts are known; Pi as its own step. |
| E14 | Privacy text in the backend's settings; the worktree is the visible boundary. |
| E15 | Messaging is deferred. **Superseded on 2026-12-25:** #962 plans it (its E1 to E14), and #810 is closed. |
| E16 | Cost is rolled up on read through `spawnedBy`. |

## Measurements (T1, 2026-11-03)

Versions on the measuring machine: Claude 2.1.314, Codex 0.166.0, agy 1.4.12, Hermes 0.21.0, Pi 1.1.0, git 2.56.0
(Windows). No model turn was started. Sources are the code, the CLIs' own help and docs, and the installed sources.

### M1. How a terminal session's turn end reaches the app

The pipe-driven backends announce the idle edge themselves (`src/app/agent-rpc.js`, `outcome` on `busy: false`). The
terminal backends do not, and only two of them report it exactly.

| Backend | Signal | Exact? | How it fails silently |
|---|---|---|---|
| Claude | `Stop` / `UserPromptSubmit` hooks (`src/app/hooks.js`, `src/backends/claude/live-binding.js`); the OSC title as fallback | yes | a `Stop` before a queued prompt (held by `readTurnQueue`); `StopFailure` (a turn ending on an API error) is not subscribed; the `restricted` option drops the settings hook |
| Pi | its binding extension posts `busy` / `idle` on `agent_settled` (`src/backends/pi/live-binding.js`) | yes | a dropped post until the transcript tail corrects it |
| Codex | `task_started` / `task_complete` / `turn_aborted` in the rollout tail (`src/backends/codex/state.js`) | inferred | a crash mid-turn stays busy until the process exits; no rollout before the first turn |
| agy | the last step's status in its database (`src/backends/agy/state.js`), a 15 s settle after a tool step | inferred | a turn reads idle up to 15 s late, or idle during a long tool gap; a waiting prompt maps to idle |
| Hermes | the last message row in `state.db` (`src/backends/hermes/state.js`) | inferred | a cut stream reads busy for minutes; an interrupt writes no closing row |

Consequence: a task in a terminal session would need a hard time cap and a process-exit check as its only signals that
cannot hang. This is why E4 keeps tasks on pipe-driven backends.

### M2. How an approval is asked, and whether something can answer it

| Backend | Visible to the app while open | A channel that answers without the terminal |
|---|---|---|
| Claude | yes: the `Notification` hook (`permission_prompt`) and OSC 9 (`src/shared/attention-source.js`) | a `PermissionRequest` or `PreToolUse` hook answering allow / deny; launch modes and tool lists |
| Codex | no code path | a `PermissionRequest` hook (stable in 0.166), which must first be trusted by hash; launch policy flags |
| agy | no; a waiting prompt maps to idle | permission rules in its settings file and launch modes only |
| Hermes | no | approval mode, deny globs, allow-list, a `pre_tool_call` shell hook (its answer format is not documented in what was read) |
| Pi (terminal) | nothing to see: Pi asks no approval; the pipe-driven pi-native has the app's own gate | `--no-tools` / `--no-builtin-tools` |

There is no common "answer this prompt" channel. What all of them share is a policy set at launch.

### M3. How long a CLI waits for one MCP tool call

| CLI | Default | Configurable | Confidence |
|---|---|---|---|
| agy | 180 s per call, 300 s to connect | `timeoutSeconds` per server; the app writes none | documented, not measured |
| Codex | 60 s per the docs, 300 s per the 0.166 source; the two disagree | `tool_timeout_sec` per server (`-c mcp_servers.<name>.tool_timeout_sec=<n>`); the app writes none | conflicting, a live probe decides |
| Pi | 60 s per request, reset by progress notifications | `timeout` per server | documented |
| Hermes | 300 s in the installed source, 120 s in a mirrored doc | `timeout` per server | code-read |

Handle and poll (spec 39) keeps every call short, so none of these limits constrains the `tasks` group.

### M4. The CLIs' own `--worktree`

- **Claude:** creates `.claude/worktrees/<name>/` with branch `worktree-<name>`, locked; the pipe-driven claude-native reports
  the directory as `cwd` in its `system/init` (spec 32). On an interactive exit a clean unnamed worktree is removed with its
  branch; `-p` runs never clean up.
- **Hermes:** creates `<repo>/.worktrees/hermes-<hex>` with branch `hermes/<name>`, adds `.worktrees` to the repo's ignore
  file, prints the path only as terminal text, and at exit removes a worktree without unpushed commits with
  `remove --force` (uncommitted changes appear to be discarded; its docs say they are kept).

Neither reports the path in a form the app can rely on before the session starts, and both delete on their own terms. This
supports E5: the app makes its own worktree.

### M5. Can Pi and Hermes take the `switchboard` entry

- **Pi:** yes, through `pi.registerMcpServer(name, { url, headers, timeout })` from the per-spawn resources extension
  (`src/backends/pi/resources-extension.js`), session-scoped, with the token in an environment variable. Today
  `providesMcpInjection` is `false` and Pi takes only stdio rows (`src/backends/pi/index.js`, `session-resources.js`).
  **Built (#808, 2026-11-22):** see P6 below and "Measured: MCP tool-call timeouts".
  Whether it works for an HTTP server with a bearer header on Windows needs one turn on the smallest Pi model.
- **Hermes:** no clean channel. It reads MCP servers only from `config.yaml` under `HERMES_HOME`, with no launch flag; writing
  the user's file or moving `HERMES_HOME` per session both break existing rules. It keeps declining.

### M6. `git worktree` in the cases a worktree service meets

Repeatable with `scripts/measure-git-worktree.sh` (Git Bash; it builds throwaway repositories in the demo sandbox and
removes them).

| Case | What git does | What the service does |
|---|---|---|
| Not a repository | `rev-parse --is-inside-work-tree` exits 128 | refuse a writing task with a sentence |
| Bare repository | `worktree add` works; `list` names the bare entry first; `--is-inside-work-tree` prints `false` with exit 0 | skip the `bare` entry; do not use that check alone |
| Dirty main checkout | the new worktree does not see uncommitted or untracked files, no warning | tell the user before the task starts |
| Detached HEAD | `add -b` branches from the commit | record the base commit |
| Branch already checked out | refused, exit 128; `-b` with an existing name exits **255** | pick a unique branch name; never decide on the exit code alone |
| Submodules | the new worktree has them uninitialised; a local-path submodule needs `protocol.file.allow=always`; `remove` is **always** refused | initialise or tell the agent; check for changes itself, then `remove --force` |
| Uncommitted changes in the worktree | `remove` refused (exit 128), even for one untracked file | ask, never `--force` silently |
| Locked worktree | `remove` refused | treat the lock as the user's |
| Folder deleted by hand | `list` marks it `prunable`; `prune` clears it | `prune` before `add` and at start |
| Branch after `remove` | always left behind | delete it (`-d`, `-D` only with consent) or keep it on purpose |
| Worktree path of about 220 characters or more (Windows) | `fatal: '$GIT_DIR' too big`, with or without `core.longpaths`; 210 works | keep the worktree root short and refuse a longer path up front |
| A failed `add -b` | the branch exists although no worktree was made | delete the branch it just created |
| Path with spaces | works with an argument vector | `execFile`, never a shell string |
| Cost | about 0.3 to 0.4 s per `add`, 0.3 s per `remove` | off the main thread |

`list --porcelain` spells paths with forward slashes and the drive letter as git writes it, so compare them through
`src/app/path-containment.js`, never as strings.

## Built: the worktree service (#805 T2)

`src/app/task-worktree.js` creates, reads and removes the checkouts a writing task works in. Its caller is the task
runner (#804); it has no IPC and no tool of its own. It names no VCS: the provider's `worktree` hooks in
`src/vcs/git.js` spell every argv and read every output, and a folder whose provider has none refuses a writing task.

Where a checkout goes: `<data folder>/wt/<task id>`, outside every project (E5). The branch is
`switchboard/task-<task id>`, from the caller's `HEAD`. A task id is letters, digits and hyphens, at most 40.

| Case (M6) | What the service does |
|---|---|
| Not a repository, a bare one, or one with no commit | `rev-parse --show-toplevel HEAD` fails; refused as `not-a-repository` |
| The data folder lies inside the repository, also through a junction | refused as `inside-project`, so a checkout never lands in a project tree |
| Path over 200 characters | refused as `path-too-long` before git runs (210 worked, about 220 failed) |
| Branch name taken | checked with `show-ref` first, then `-2` to `-5` appended; never decided on `add`'s exit code |
| A failed `add -b` | the branch is deleted only while it still points at the base commit (`update-ref -d <ref> <commit>`), so one somebody else made under that name survives; an empty folder it left is removed |
| Dirty main checkout | the worktree is made; `baseDirty: true` tells the caller the task will not see those changes |
| Submodules | `hasSubmodules: true` on create (they are not initialised); on remove, `--force` after the service's own clean check |
| Edits, staged changes or untracked files in the worktree | `remove` refused as `dirty` unless the caller passes `force` (the user's consent) |
| Locked worktree | refused as `locked`, even with `force` |
| Folder deleted by hand | `create` and `remove` prune first; `remove` then drops the record and answers `removed: false`. `status` only reads and answers `exists: false` |
| A row left by a task of the same id whose folder is gone | `create` drops it once git has forgotten the checkout, then makes the new one on a fresh branch |
| Path not created by the app | refused as `not-owned`: the owner marker is a row in `app_worktree` |
| Owned path resolving outside `<data folder>/wt` (a junction) | refused as `outside-root`, decided on real paths, and asked again right before `add` and `remove` |
| The record cannot be written | the checkout and its branch are taken back; refused as `internal` |

`remove` keeps the branch: the work on it is the task's result, and nothing is merged automatically (E5). Operations
on one repository run one after another. A refusal carries a reason code and a fixed sentence; git's own text goes
only to the log, and so does a thrown error's. Once the app starts quitting, nothing is written, and every write is
preceded by that check: a checkout made in that moment stays unrecorded and the log says so. The caller decides
whether the folder may be touched at all: a network path has to pass `src/app/network-path.js` before `create`.

**O14 (decided by the owner, 2026-11-04: keep it so):** there is no prune when the app starts. A checkout deleted by hand stays `prunable` in the user's own
`git worktree list` until the next `create` or `remove` in that repository. M6 asked for a prune at start; it would
run `git worktree prune` in every repository that holds an app-owned checkout, and that also clears the user's own
entries whose folder is missing at that moment (#679's cost).

The record is the table `app_worktree` (`src/db/worktree-store.js`): path, repository, branch, base commit, task id,
creation time. It sits apart from `worktree_repo`, which holds what a sweep observed; an app-owned checkout is still
found by that sweep through its `.git` file and resolves to its project like any worktree outside the layout
(`src/projects/known-worktree.js`, then `worktreeRootOf`).

**The app's settings follow the worktree (T3).** A sweep reads a worktree's `.git` file only once a session there is
indexed, which is after the task's spawn has resolved its settings. So `create` hands the new checkout to
`known-worktree` at once (`noteWorktree` in the service's ctx: `forget`, then `refresh`, so a task id reused for another
repository is read again), and `settingsOwnerPath` answers from the first moment. What it answers is the #757 owner:
the nearest LISTED project that holds the repository — the caller's project when it is the repository or contains it.
The app's launch defaults, approval memory and external MCP servers cascade from there. A failure is logged and does
not fail the create.

**Open (O15, deferred by the owner, 2026-11-04):** a caller whose project is a subfolder of the repository, or not listed at all, owns no worktree by that
rule, so its task gets the global settings. Recording the caller's project as the owner of an app-owned row would close
it; that changes the #757 rule and is the owner's call.

**O16 (decided by the owner, 2026-11-04: inherit):** a backend's own folder trust is keyed by path in its CLI's
config, and both task targets declare `trustBeforeStart`, so the spawn would refuse every new worktree. A task
therefore inherits trust: only when the target already trusts the caller's project, the app grants trust for the
worktree through the target's `projectTrust.set` before the spawn and takes it back when the worktree is removed.
When the target does not trust the caller's project, the task is refused with a sentence, as a review is. Built in
Phase 2 (the task runner).

**Discovery does not follow it (owner, 2026-11-04).** Spec 35 O4 stays strict: a task's sessions are not listed for the
caller's project, and `readSession` refuses them like any other directory's. The caller reaches its task through the
`tasks` group (#804), so there is one way to a child, not two.

Tests: `test/task-worktree.test.js`, against real git in throwaway repositories; `test/app-worktree-store.test.js` for
the migration and the store.

## Built: the task target declaration (#804 T4)

Every backend answers `taskProfile()`: `null` to decline, or `{ options }` for the launch a writing task starts with. Per
E4 only the pipe drivers answer: claude-native with `permissionMode: 'default'` SENT as a flag
(`permissionModeSent`), because the stored default sends nothing and an unconfigured Claude starts in auto mode on the
models that take it (#776), so a task would edit without one ask; and no prompt suggestions. pi-native with the
approval gate on. Since #939 codex-native answers too: `approvalMode: 'untrusted'`, `sandbox: 'danger-full-access'`,
`approvalsReviewer: 'user'`, which asks before every command and patch (measured, spec 49, "A review or a task on Codex"). `taskTargets` (`src/backends/review-targets.js`) offers a backend only with a profile, a pipe and
an answer reader, never a template, and only while it can launch. The capability row is `task`.

Trust (O16, above) is not part of the profile: both targets declare `trustBeforeStart`, and the runner grants the
worktree the caller project's trust before the spawn.

## Decided by the owner (2026-11-22): the task runner

Taken on the main session's recommendation after an adversarial check of the code; recorded on #804. Numbered after
E1-E16 above.

| ID | Decision |
|---|---|
| E17 | T5 (the approval policy) and T6 (the shared runner and the task runner) are one step: the policy lives in the task runner's observer. |
| E18 | `needs-input` is what a task reports while a question is open. Past the bound the question is refused and the task ends `failed` with a fixed sentence. |
| E19 | The bound is a constant, 10 minutes, per open question. |
| E20 | The app never answers a task's question from what was allowed before (the session's mode, its keys, the project's rules), and an answer on a task's card is not remembered. |
| E21 | The user answers by opening the task's row: the conversation's attach hands the open questions to the view, so the card is there. |
| E22 | A task's overall cap is 30 minutes, above the bound. |
| E23 | The bound applies to every kind of question: a tool approval, a question to the user, a plan approval. |

## Built: the task runner and its approval policy (#804 T5 + T6)

`src/app/child-runner.js` is the machinery a session uses to start another one and follow it: the id table, the
per-caller and app-wide caps, the timers, the end of a turn, the stop path, the caller ending. Both kinds are a POLICY over
it. `src/app/review-runner.js` is the review's (spec 39), unchanged in behaviour: every existing review test passes as it
was. `src/app/task-runner.js` is the task's:

- **Worktree first.** A start creates the worktree (`task-worktree.js`, named by the task id, short: E25) and starts the session in
  it. A refused start removes it again; a task that ends keeps it (E8), with its branch, until the user removes it (T8).
  A folder that is not a repository refuses with the worktree service's sentence.
- **Trust inherited (O16).** For a target that declares `trustBeforeStart`, the caller's project must already be trusted
  by it, or the start is refused before anything is made. The worktree is then granted that trust through the target's
  `projectTrust.set`. `task-worktree.js` `remove` takes it back: it asks every CLI that holds an answer for the path
  (`ctx.trustAskers`, main's `oneAskerPerCli`) and clears a `true` with `projectTrust.set(path, null)`. A CLI whose file
  could not be written keeps the folder trusted; the log warns about it, and nothing tries again. A file
  that cannot even be read (Codex, Claude) reads as "not trusted" and is passed over without a warning.
  For Codex that also drops the worktree's table from `config.toml` when nothing else is in it (#945).
- **The kind of child.** The launch carries `spawnKind: 'task'`. `src/app/terminal/spawn.js` sets `_review` (no busy
  edge, no attention) only for `spawnKind` `review`, the default for a launch without a kind, and keeps `_spawnKind`;
  a resume reads the kind back with the stored link. `src/app/live-sessions.js` reports it, so a task row is not drawn
  as a review. The renderer's session restore skips every started child, a task included: a plain resume of one would
  also drop the permission mode its launch sent (T4 verifier, point 1).
- **Questions go to the user (E3, E18-E23).** The task's observer answers no question (`onAsk` returns `null`), so the
  core draws the card and reports `waiting`, which raises attention like any session's. It says
  `answersFromMemory: false`, so `agent-rpc.js` asks no approval memory for that session (`autoAnswer`; a mode switch
  therefore settles none of its questions either) and remembers no answer given on its card. It arms a bound per question
  and hears `onAskSettled(id)` when the question leaves the open set (answered, withdrawn by the runtime, closed with the
  run). While
  one is open, `result` answers `needs-input`; the record itself stays `running`, so the cap, a session exit and the
  caller ending still apply. Past the bound the runner refuses the question through `answerAsk` and ends the task
  `failed`: a refused question does not end the turn by itself (read in the code: claude-native answers `deny`,
  pi-native `cancelled`). A question the user answered first (`answerAsk` answers `notOpen`) is left alone; a refusal that
  could not be written ends the task too, because the question has left the open set. A quit at the bound writes nothing.
  The trust grant writes nothing when the CLI already answers yes for the checkout (a CLI that keys a worktree by its
  repository root, a trusted folder above), and the removal clears only an answer that is the path's own (`describeMany`
  scope `own`; a CLI without `describeMany` has its exact entry cleared). A refused start after the spawn waits for the
  session's exit, up to 10 seconds, before it removes the worktree, and logs a removal that failed.
- **What a result carries.** The branch, the worktree path and the base commit in every answer, and the text the task
  wrote also when it ends `failed` or `stopped`, because it may have changed files.
- **The prompt.** A preamble names the branch, says nothing reaches the project until the caller merges, and asks the
  task to commit on that branch and end with a short summary.
- **Caps.** 30 minutes (`SWITCHBOARD_TASK_MAX_MS` shortens it for a measurement), one running task per caller, three in
  the app, counted apart from reviews (three confirmed by the owner, 2026-11-22, as was the preamble's request to commit).

The `tasks` tool group came next (T7, below), then the sidebar row (T8).
The `backendDefaults` a task launch merges under its profile (T4 verifier, point 2; owner, 2026-11-22): the profile is
merged last, so it clears what must not reach a task. claude-native's clears `worktree`/`worktreeName` (the task already
has a worktree; a stored one would nest a second inside it) and `addDirs` (a directory outside the worktree, the project
included, would be writable); `restricted` stays as stored, because it only takes tools away. pi-native stores no option
of that kind. Pinned in `test/task-profile.test.js` on the argv.

Known limit: "never answered from what was allowed before" holds for the APP's answers. A CLI that allows a call from
its own settings never asks (claude-native: the user's `permissions.allow` rules), and that is not visible to the app.

Tests: `test/task-runner.test.js` (fakes), `test/agent-rpc-stream.test.js` (the observer without approval memory, on a
real pipe), `test/spawn-review.test.js` (the kind on a launch and on a resume), `test/task-worktree.test.js` (the trust
taken back on removal); the review tests run unchanged against the shared runner.

## Built: the `tasks` tool group (#804 T7)

`src/servers/task-tools.js` is the group, the sibling of `review-tools.js`: `startTask` (`backend`, an `enum` of the task
runner's targets when `tools/list` is asked, and `prompt`) and `taskResult` (`id`). A result is one `text` item of compact
JSON or an `isError` result with a sentence; a throw never carries its own text. The descriptions say what the review's
do not: the task may change files, only in a worktree on a branch of its own, nothing is merged, it asks the user before
each edit or command, and a question nobody answers within 10 minutes ends it (E14: the text names the vendor, the
account and the worktree as the boundary).

The toggle is `taskTools` (off, applied at spawn), declared on every caller that has `reviewTools` (owner, 2026-11-22,
#808): Claude, Codex, agy and Pi, and claude-native and pi-native, which take their owner's field. Its description in
each backend's settings carries the privacy text. `src/app/terminal/spawn.js` opens the group only where the backend
declares the toggle, builds one task runner per registration (`ctx.createTaskRunner`) beside the review runner, and
drops the group when no runner can be built; a started child (`spawnedBy`, or a resume of its row) gets no group at all,
so a task cannot start a task (E11). `ownServerSource` (`src/app/mcp-inject.js`) hands the runner to the registration and
releases it once with the launch, which stops a running task (E8: its row and its worktree stay). The bridge
(`src/servers/mcp-bridge.js`) lists the group only for a registration that carries `entry.tasks`.

Since #970 (2026-12-28) a global switch per tool group (Settings → Switchboard tools, off by default) lies under the backend's own value; `taskTools` follows that order. A started child still gets no group.

Since #940 `startTask` takes an optional `model` and `effort`, released per target in its settings (spec 39, "Caller's
model and effort"), and since #947 one that names no effort runs at the one stored for the target; the task's permission mode and approval gate stay its profile's.

Since #941 `taskResult` takes an optional `waitSeconds` (at most 45 s; it answers as soon as the task ends or needs the
user), and a pipe-driven caller with `runEndMessages` on is sent a message when its task ends; spec 39, "Telling the
caller" and O9, has both.

Since #942 the group has a third tool, `cancelTask` (`id`): the caller stops its own task, as `cancelReview` does for a
review (spec 39). Only the caller's own ids are found, so a foreign, unknown or expired id answers the sentence
`taskResult` answers. A running task takes the timeout's path (turn aborted, session stopped, its open questions' timers
cleared) and ends `stopped` with the reason "The calling session cancelled the task. Its worktree and branch are kept.";
the result carries the text written so far, the branch and the worktree, as for any stopped task, and nothing is removed
(E8). A task that has already ended is left as it is and answered with its final state. The caller can start the next
task at once.

The safety text in the field, the tool description and the README says what the start mode and the worktree are: requests
to the target CLI, not a sandbox. Its own allow rules can let an edit or a command through without a question, and a
path outside the worktree is not blocked (plan R2; the review's field says the same about its read-only modes).

Tests: `test/task-e2e.test.js` (the whole chain once: the real emitter, listener, bridge and task runner against a
stand-in client and session), `test/task-tools.test.js` (schemas, pass-through, refusals, the two groups side by side, the release),
`test/spawn-review.test.js` (the toggle on and off, both groups, a child gets none), `test/claude-native.test.js` and
`test/codex.test.js` (the declared fields).

## Built: the task's row (#804 T8)

- **Where the row is (E24, decided after the click test).** A writing task runs in its own worktree, so its row is in
  that worktree's block of the project, not in the caller's list, and the per-list nesting reviews use never sees the
  two together. The row stays there: the worktree is the task's visible boundary (E5), and its header already carries
  the worktree's actions. `nestReviews` (`src/renderer/shell/sidebar-state.js`) still nests a child of either kind
  that IS in its caller's list, and a child takes no children. The caller reaches its tasks through
  `taskChildIndexOf(projects)`, built once per render across every list of the payload (`sidebarTaskChildIndex` in
  `src/renderer/shell/sidebar.js`): the caller row carries a plain pill "N task(s)" whose click reveals the newest task's
  row (`revealStartedTask` in `sidebar-events.js`: it opens the worktree fold and the worktree block the way their own
  toggles do, scrolls to the row and marks it for a moment; it opens no session). The task row's pill names its caller.
  Rejected: pulling the row under the caller (breaks the running-worktree rule of #598, leaves a header with no row but
  a delete button, separates the task from its subagents), a second reference row (breaks one row per session),
  nesting only while running (the row moves when the user looks for the result).
- **The worktree header's Delete** on a task's worktree goes through the same door as the row's removal
  (`deleteWorktree` hands it to `removeTaskWorktree`), so it is refused while a session runs there, asks before losing
  uncommitted changes, drops the owner marker and takes back the trust. A row in a closed "N older" fold of the
  worktree block is not built (#516); the reveal opens that fold through its own toggle and looks again, at most ten
  times. `task-actions.js` asks `liveSessionsIn` (`src/projects/projects.js`), the one reading of "a session of ours runs
  in this folder".
- **The worktree's name (E25, kept as built by the owner, 2026-11-22).** The worktree folder, and so the name its block
  shows, is the first eight characters of the task id, and its branch `switchboard/task-<those>`; when those are taken,
  the whole id.
- **Hide (E26, decided not to build, owner 2026-11-22).** Hiding a worktree with a running task was to be refused. That
  contradicts the rule that `hideProject` has no live-session guard (`.claude/rules/projects-and-servers.md`, #578: hiding is the
  way out every refusal names), so Hide stays as it is; a task that waits for an answer still reaches the user through
  the attention inbox, which a hidden worktree does not silence.
- **The pill.** A task row carries the plain `Task` pill beside where a review carries `Review` (the review's classes plus
  `session-spawn-task-chip`; `session-task-chip` is the task LIST's chip and is not reused). Its state is the session's own: running, waiting on a question (the attention the core raised), idle.
- **Its actions** (`src/renderer/shell/sidebar-session-row.js`, styled with the row's shared button rule): the task's
  changes open the session's Changes window (`sessionChangesOpenDetails`, spec 47), and "Remove the task's worktree"
  asks first, then calls `task-remove-worktree` with the SESSION id (`src/app/task-actions.js`). Main finds the
  worktree as the session's own folder, accepts only an `app_worktree` row, refuses while any live session of the app
  runs in it, and answers `dirty` for uncommitted changes, which the renderer asks about a second time before it sends
  `force`. The branch always stays.
- **Not restored.** The session restore skips every started child (since T6).

Tests: `test/sidebar-review-nesting.test.js` (task nesting, depth, the pill, the buttons, the shared rule, the session id),
`test/task-actions.test.js` (the removal by session id, the refusals, `dirty` and `force`), and
`test/sidebar-task-row-vm.test.js` (#891: the row built by the real `buildSessionItem` and clicked through the real
`dispatchSidebarActivation` in jsdom: the Task pill and both buttons, the caller's "N tasks" pill, the reveal through a
closed worktrees fold, a collapsed block and a deferred "N older" fold, the header Delete taking the task's door with
"Remove Anyway", and a caller re-keyed while its task runs).

Clicked in the demo instance (#891, claude-native caller and task, Haiku): Stop on a task that waits on its question ends
the task (`[task] … stopped`), the row stays and its worktree moves into the closed fold; the caller's "1 task" pill
reveals it there; the worktree header's Delete on a dirty task worktree asks "Remove Task Worktree", then "Uncommitted
Changes", and "Remove Anyway" removes the folder and keeps the branch; the row's own remove button does the same for a
clean one; quitting with a task running names the task's worktree in the quit question, stops both processes, keeps the
worktree, and the next start restores the caller but not the task, whose row and link stay. What that click test found,
and how each was answered:

- **A Stop clears "Needs You" (#898).** A session the user stopped while it asked loses the flag and its reason at the
  exit (`onProcessExited` in `src/renderer/shell/session-ipc.js`); its unread reply and finish stamp stay. A session that
  ended on its own keeps the flag, as #259 decided. A task the app ended (a cancel, the time limit, an unanswered question,
  the caller's end) loses it like one the user stopped (#943): `child-runner.js` stops it with `byApp`, and the exit
  carries `endedByApp`.
- **A quit ends the task, logged (#899).** `killAll` in `src/app/session-shutdown.js`, the one module both kill sites use,
  releases each live session's MCP injection before the kill. That is what ends a task or review the session started
  (E8); it used to run only in the exit handler, which a quit does not wait for.
- **A removed task worktree stays (#900, owner's choice).** The #757 rule that drops a worktree whose checkout is gone
  (`buildProjectsFromCache` in `src/index/projects-view.js`) keeps one that holds a task row, read off `spawnKind`. It is
  drawn as the missing worktree block of #679: the caller's pill counts it, the reveal finds it, and the block's Delete
  is the clean-up of the history (`cleanupMissingEntry`), never the task door again. A task folder deleted by hand stays
  the same way. A click on the kept row opens its transcript read-only (#902, spec 10); it cannot be resumed.
- **The reveal opens a collapsed project (#901)**, through the stored state the header's own toggle writes.

## Probes not run

These need a real turn. E4 keeps tasks on pipe-driven backends, so none of them blocks the first build phase.

| ID | Probe | Needed for |
|---|---|---|
| P1 | Claude: does `Stop` fire on Esc; the `Notification` body for a permission prompt | a terminal target (E4 B) |
| P2 | Claude: does an HTTP `PermissionRequest` hook answer the prompt within its timeout | an allow-list (E3 C) |
| P3 | Codex: the approval's trace in the rollout; the `PermissionRequest` hook after trust. ~~The real tool timeout with a stub tool that sleeps~~: measured, 300 s (see below) | ~~E13~~, E3 C |
| P4 | agy: the step status an open prompt writes; whether a `timeoutSeconds` in the plugin bundle changes the limit. The default timeout: measured, 180 s (see below) | a terminal target |
| P5 | Hermes: the database row while a prompt is open and after an interrupt; the cwd it records for `-w` | a terminal target |
| P6 | ~~Pi: `registerMcpServer` over HTTP with a bearer header~~: measured, works (see below) | ~~Pi as a caller (#808)~~ |

## Measured: MCP tool-call timeouts (#808, 2026-11-22)

One turn per CLI on its smallest model against `scripts/measure-mcp-tool-timeout.js`, a stub server whose `sleep` tool
was asked for 620 s, wired the way the app injects its own endpoint (Codex: `-c mcp_servers.<name>.url` plus
`bearer_token_env_var`; agy: a workspace plugin bundle with an `Authorization` header). The probe folder was a throwaway
project; nothing of the user's configuration was changed.

| CLI | Version | Model | The call ended after | What the CLI said | What the server saw |
|---|---|---|---|---|---|
| Codex | codex-cli 0.167.0 | `gpt-6-luna`, effort low | 300.0 s | `timed out awaiting tools/call after 300s` | the request closed, then `notifications/cancelled` ("MCP request cancelled by caller") |
| Pi | 1.5.2 | `anthropic/claude-haiku-4-5` | 61.3 s (the request; the cancel at 60 s) | `MCP request timed out after 60000ms` | `notifications/cancelled` ("Request timed out"), then the request closed |
| agy | 1.5.13 | `gemini-3.8-flash-low` | 180.0 s | `MCP tool call to server "<bundle>_sleepstub" timed out after 3m0s: context deadline exceeded` | the request closed, then `notifications/cancelled` ("context deadline exceeded") |

What follows:

- Codex' source (300 s, spec 37 O2) is right and its documentation (60 s) is not. agy's default, unknown until now, is
  180 s. Both are far above what `startReview` and `reviewResult` take (they answer at once), so handle and poll holds and
  Switchboard still writes no timeout into an injected entry. That is what let #808 declare `reviewTools` on both.
- All three cancel a timed-out call cleanly; none retried it on its own.
- **agy and a long bundle name (#808 click test, agy 1.5.14):** with the plugin bundle named from the whole terminal tag
  (57 characters) agy registered the server but exposed none of its tools, so discovery and review were out of reach
  in a real session. Fixed by a short bundle name (`src/backends/agy/mcp-inject.js`, spec 34 G1); confirmed in the
  demo instance afterwards: agy listed all six tools and `listSessions` answered.
- **Pi (P6):** an extension's `pi.registerMcpServer(name, { url, headers, exposure: 'direct' })` connected over http
  with an `Authorization` header (no 401), listed and called the tool on Windows. Pi's client times a call out at its
  `timeout` default, 60 s (docs/mcp.md of Pi: "per-request timeout in seconds (default 60)"). That is what #808
  builds on (`src/backends/pi/mcp-inject.js`): the app's own server and a project's external http servers go through
  Pi's client, stdio servers stay with the resources extension's section. Run with a prompt asking for 70 s.
- Headless agy (`-p`) denies an MCP call outright without an allow rule (`user denied permission for mcp(...)`). In a
  terminal agy asks, as for its other tools; a headless agy caller would need a rule, which Switchboard does not write.
- On each connect agy sent one `GET` with the bundle's `Authorization` header (the stream) and two `GET`s without one.
  The run's stub logged no request paths (the script now does); the unauthenticated ones match the OAuth discovery probes the app's endpoint already
  answers 404 (`src/servers/mcp-http.js`, before the Bearer check). Nothing in the measurement depends on them.
