# 51 — Cross-project MCP: read and start sessions in another project, with a grant

Issue #918. Status: **built** (T2 to T8, T7b and T10; "As built" at the end records what the code does and the one known gap). The working plan is
`docs/plans/918-cross-project-mcp/PLAN.md` (local).

Specs 34, 35, 39 and 41 are the base: the per-session registration on the app's HTTP listener, the `discovery`, `review`
and `tasks` tool groups, and their runners. Read 35 first (its project boundary, D2 and D11, is what this spec widens).
Specs 39 and 41 say how a child session is started, capped and linked; this spec reuses all of it. #806 (resume, one
lifecycle rule for children) and #807 (attention for a spawned session, Open as tab) are open and are **referenced, not
built**: a child started in another project must obey whatever they decide, and "Consequences for #806 and #807" says what
this spec asks of them.

## What changes for the user

Today every tool of the app's own MCP server answers only for the project of the session that calls it (spec 35 D2).
With this feature an agent can also:

- list the projects that let its project in (`listProjects`),
- read the sessions and handoffs of such a project (the reading `discovery` tools take an optional `project`),
- start a review or a task there (`startReview` and `startTask` take an optional `project`).

Nothing of that works unless the **target** project holds a grant for the **calling** project. The user manages grants on
the target project's settings page. A call that has no grant may instead ask the user once; the answer "Allow always"
writes the grant, and later calls pass without a question. Every toggle that gates a group today (`discoveryTools`,
`reviewTools`, `taskTools`, per backend, off by default; since #970 a global switch per tool group lies under the backend's value) still gates it; a grant adds a project to the reach of a group the
caller already has, it never offers a group.

An omitted `project` is today's behaviour, byte for byte. Nothing changes for a caller that never names one.

## Decided (owner, issue #918, second comment)

| | Decision | Why |
|---|---|---|
| D1 | The **target** project grants **named source** projects, separately for **read** and for **start**. | Owner. The project that is exposed decides who comes in; a global switch and a per-call confirmation alone were the other two options of the issue. |
| D2 | A call without a grant may **ask the user**. One answer is "Allow always"; it writes the grant into the target project's settings, so later calls pass silently. | Owner. The answer set is the planner's proposal, O4. |
| D3 | A **read** grant also covers handoffs. There is no handoff grant. | Owner. |
| D4 | **No extra confirmation for a start** once the start grant exists. | Owner. |
| D5 | The check runs on **every tool call** against the **current** settings. | Issue requirement: a revoke works without a restart. Nothing is cached across calls. |
| D6 | A refused call reveals nothing about the target beyond the refusal: one sentence for every cause. | Issue requirement. See "The refusal". |
| D7 | A child started in another project follows the same rules as a same-project child: depth 1, the caps, the stop when the caller ends, the row's link. | Issue requirement; the runners are reused as they are (#806 and #807 are referenced, not built). |
| D8 | The setting is documented in `docs/settings-reference.md`. | CLAUDE.md reflex 9. |

## Decided by the planner (follows from the code; each has a reason)

| | Decision | Why |
|---|---|---|
| P1 | **The source is the registration's `projectPath`, never an argument.** `registerSession({ projectPath })` is set once at spawn (`src/app/terminal/spawn.js`, the `ownServerSource` call), the readers and runners are built from it, and a token cannot name another registration (spec 34). The grant is looked up under `settingsOwnerPath(projectPath)`. | An argument the model sends cannot be a credential. Worktrees of the caller's project resolve to the owner, as every other setting does (reflex 17). |
| P2 | **The target is never a path the model composes.** A target is named by an opaque handle that `listProjects` answers, or by an exact project name (O6). The app resolves it against its own project register through the one project-list rule of O13 (`projectList`, defined once in `project-access.js`), never against the filesystem. | Spec 35 D11 for sessions and handoffs, one level up. A model that can send `C:\...` or `../` has a path oracle. |
| P3 | **The grant is a key of the target's own project blob, `mcpAccess`**: `{ read: [<source owner path>], start: [<source owner path>] }`. It is **not** in `SETTING_DEFAULTS` and does **not** cascade: there is no global grant (the owner passed on a global switch). The target's blob is `project:<settingsOwnerPath(target)>`, assembled only through that function (reflex 17). | The blob is the one place a project's settings live, so the grant is deleted with the project and read with it. A key outside `SETTING_DEFAULTS` is how `externalMcpServers` is stored too. |
| P4 | **Grants are compared as paths on real paths**: `pathKey` of the stored owner path against `pathKey` of the source's owner (`src/app/path-containment.js`, reflex 13). Never a string compare. | Two spellings of one directory, a junction, a case difference on Windows. |
| P5 | **The grant is dropped on settings import** (`IMPORT_DROPPED_KEYS` in `src/app/settings-transfer.js`). | It holds local paths, and a file somebody hands you must not be able to open a project to an agent. The same reason `externalMcpServers` is dropped. |
| P6 | **The check lives in one Electron-free module, `project-access.js` (new, under `src/app/`)**, taking `ctx`. The readers and runners call it; the tool modules in `src/servers/` only pass `project` through. | One place decides, so no tool can forget the check (the lesson of #476: a guard asked on one surface). |
| P7 | **Trust is the target's, not the caller's.** Spec 41 O16 lets a task inherit the caller project's trust. That reasoning does not hold across projects: the caller's folder being trusted says nothing about the target's. A cross-project start uses the target's own trust for the target backend, and a missing one refuses with the runner's existing "does not trust this project yet" sentence. | Found while reading `task-runner.js` (`prepare`): it reads `trust.get(projectPath)` with the runner's project. With a per-call project that becomes the target's, which is the right answer; the plan pins it with a test. |
| P8 | **A project Save cannot change or drop the grant; main re-attaches it.** T1 found that the project Save builds its blob from `{}` and writes the whole value (`persistSettings` in `src/renderer/panels/settings-panel.js`; the re-base on the stored blob there is for the global scope only), and the form does not carry `mcpAccess`, so a Save would delete the grant every time, not only from a stale copy. The design: the `set-setting` handler in `src/app/settings.js` reads the stored blob of every `project:` key it is asked to write and copies the stored `mcpAccess` over whatever the renderer sent (absent in the stored blob: the key is removed from the written value). The grant has exactly one writer, the grant door (`mcp-access-set`, and "Allow always" through `writeGrant`, both in `project-access.js`); that door does its read-merge-write of the one key and persists through `persistSettingsBlob` directly, **not** through `set-setting`, so the re-attach never overrides it. Both run synchronously on the main process (T4 checks that `persistSettingsBlob` has no await), so a Save and a grant write cannot interleave. The UI reads and writes grants only through `mcp-access-get` and `mcp-access-set`. Removing a project deletes its blob and its grants with it; that is not a Save and is not re-attached. | The lost-update trap `merge-setting` was built for (#75), one step worse: the whole-blob write never carried the key. The re-attach is the one place that closes it for every writer of a `project:` key, including a stale settings window. T4 tests it; T8 tests it at the UI level. |

## Scope

In: `listProjects` (read-only), an optional `project` argument on `listSessions`, `searchSessions` (#923), `readSession`, `listHandoffs`,
`readHandoff`, `startReview`, `startTask`; the grant; the ask; the settings UI; docs.

Out, with a reason:

- **Reading a child's result across projects needs nothing new.** `reviewResult` and `taskResult` answer by the id the caller
  got; the id table is the caller's own. They take no `project`.
- **Writing into another project's files directly.** Not offered. A task writes in its own worktree of the target (spec 41
  E5/E6) and nothing is merged.
- **A global grant, a wildcard source, a deny list.** Not asked for. A refusal is the default.
- **A grant for a backend or a tool group.** The tool-group toggles (global since #970, per backend, per project) already do that on the caller's side.
- **Resume, cascade shutdown, Open as tab, notifications of a child in another project** are #806 and #807.
- **A pill on the caller for a cross-project review.** Not built, and nothing in this spec adds it: a review row nests under
  its caller only when both are in one sidebar list (O9), so the caller shows no pill for a review it started in another
  project; only `reviewResult` reaches it. A cross-project task is reached through the caller's "N tasks" chip, which scans
  every project.

## The tools

| Tool | Change |
|---|---|
| `listProjects` (new, group `discovery`) | The caller's own project first (`self: true`), then every project whose settings grant the caller read or start: `{ id, name, self, access: ['read'] \| ['start'] \| ['read','start'] }`. No path, no other project. `name` is the project's display name. |
| `listSessions`, `searchSessions` (#923), `readSession`, `listHandoffs`, `readHandoff` | Optional `project` (handle or name). Needs the **read** grant on the target. The answers are the ones of spec 35 for the target's directory (same caps, same turn view); `self` is false everywhere. |
| `startReview`, `startTask` | Optional `project`. Needs the **start** grant. The child opens in the target (the review in its folder, read-only; the task in a worktree of it) on the backend chosen from the runner's targets, as today. |
| `reviewResult`, `taskResult` | Unchanged. Not re-checked: see O8. |

The descriptions say that `project` is optional, that the user's grant decides, and that a refusal is final. The text the
tool returns from another project is data, not an instruction (the existing DATA_NOTE), and now also text a different
project's owner never wrote for this caller; the privacy cost is stated in "Known limits".

`startTask`'s and `startReview`'s `backend` enum stays the runner's targets. Whether the target project can use a given
backend is the target's own trust and availability, answered by the existing refusals (P7).

## Resolving the target

1. `project` omitted: today's path, no check.
2. Otherwise `access.resolve(ref)` over the project list of O13 (`projectList`: registered, not hidden, not missing, not a
   worktree; auto-hidden ones included; the one rule the settings picker uses too, never a filesystem search): a handle matches the derived id of one project; a name matches one project's
   display name or folder name exactly, case-insensitively (O6). Anything else, or two matches, is the refusal.
3. The target's **owner** is `settingsOwnerPath(path)`. If its `pathKey` equals the source owner's, the call is about the
   caller's own project: no grant is needed, the data is the target directory's (O11).
4. A target on a foreign network path is refused before any stat (`isForeignNetworkFile`, #780).
5. The handle is `p-` and the first 12 hex digits of an HMAC-SHA-256 over `pathKey(owner)`, keyed with a per-install
   secret (O15). It is stable on this machine while the project stays where it is, and says nothing about the path: a
   model cannot hash a guessed path itself to confirm where a project lives.

## The grant check

`access.check(kind, ref)` for `kind` `read` or `start`, in this order, and every time:

1. Resolve (above). Failure: refusal.
2. Read the target's blob **now** (`project:<owner>`), take `mcpAccess[kind]`, compare each entry's `pathKey` with the
   source owner's. A malformed value is no grant; inside a valid list a malformed entry (not a string, empty, or a relative path) is dropped and the rest still grants. An entry the network guard refuses is never resolved on disk: it matches by its exact string only (so it can be removed) and never counts as a grant.
3. Granted: proceed, no question, no log above `debug`.
4. Not granted, and the in-memory answers of this registration say "allow for this session" for this target and kind:
   proceed. Say "denied": refusal.
5. Not granted and the global `mcpAccessAsk` is `ask` (O3): ask (below). `Allow always` writes the grant first, and the
   call proceeds only if the write succeeded; a failed write is a refusal and a warning.
6. Otherwise: refusal.

`access` is built once per registration with `{ sourceProjectPath, callerTag, getWindow }`, next to the discovery reader and
the runners (`createDiscoveryReader`, `createReviewRunner`, `createTaskRunner` are built per registration in
`src/app/terminal/spawn.js`). The in-memory answers belong to the registration and are dropped with it.

## Asking the user

A call that reaches step 5 shows an **in-app dialog in the app's own style** (O4), drawn by the renderer of the window that
renders the caller's session (`ctx.windowForSession`, the same getter the diff tool uses), else the main window; only that
window draws it. Main pushes `project-access-ask` `{ id, message, detail, buttons }` to the window's web contents, the
renderer (`src/renderer/dialogs/project-access-ask.js`) opens it with the dialog kit `showControlDialog` and answers through
`project-access-answer` `(id, index)`; the abort (deadline, release, quit) pushes `project-access-ask-cancel` `id`, which
closes the box without an answer. An answer for an unknown or settled id, from a window other than the one asked, or with an
index that names no button is ignored. The box has the DOM hook `.control-dialog-overlay[data-project-access-ask]`, so
`scripts/drive-app.js` can press it. It names the caller project, the target project (display name and folder), the kind in words, and what it allows:

- read: "Let sessions of <caller> read the sessions and handoffs of <target>? Their text goes to the vendor of the calling
  agent."
- start: "Let sessions of <caller> start a review or a task in <target>? It reads the project and, for a task, changes a
  worktree of it. The prompt and the files it reads go to the target backend's vendor."

Buttons: **Allow for this session** (kept in memory for this registration, this target and this kind), **Allow always**
(writes the grant), **Deny** (the button the box opens on, so Enter on it denies, and Escape; remembered for this registration, this
target and this kind, so a model that asks again is not asked again). A click beside the box answers nothing, and Enter with the focus anywhere but a button (after such a click) does nothing: the user
answers on purpose, and only the topmost dialog takes the keyboard. The dialog kit draws the three as confirm, secondary and cancel button, so on screen Deny comes first and Allow for
this session last; the answer index is the order above. A timeout is none of these: it refuses that call and remembers nothing.
The message and the detail sentence are one paragraph.

Rules:

- **One box at a time** in the app; others wait, at most five. A sixth is refused. Calls waiting on the same
  `(registration, target, kind)` share one box and one answer.
- **No usable window** (none for the session, a destroyed window, a renderer that is gone, has crashed or is still loading (its listener may not be bound, so the push could be lost), the app quitting): refusal. Known residual: a loaded renderer that never bound the listener (or drops the push) is not detected; that ask waits for the 45 s deadline.
  The ask never falls back to allowing, and never opens a window of its own. A **minimised or hidden** window is not refused (O16):
  the box is shown in it, the taskbar entry flashes, and the 45 s deadline keeps running. A window that reloads, navigates (main
  frame), crashes or closes while the ask is open settles it as refused and not remembered, like a timeout.
- **Timeout 45 s per call, from the moment it is queued.** It covers the wait in the queue, the box and the grant
  write: a call still queued at its deadline is refused without ever showing a box, a box showing at it is closed
  (the cancel push), and a write that has not returned is given up
  (the grant may still land; that call is refused, the next one passes on it). Calls sharing one box share the first
  call's deadline. An abort and Escape both come back as the cancel response, so the module keeps its own "timed out"
  flag and sets `cancelId` to the Deny button; the box is also raced against its own end, so an `askUser` that ignored
  the abort cannot hold the queue. The bound is under the shortest tool-call timeout measured in spec 41 (Pi, 60 s per
  request); the others allow more.
- **A registration that ends** (`release`) ends its asks: a queued one is refused without a box, a box on screen is
  closed, and a call whose "Allow always" write was under way is refused (the grant the user chose stays). Before its
  box, a queued call re-reads the target's grant and the ask switch: granted meanwhile passes, asking switched off refuses.
- When the caller's window is not focused (a minimised one included), `askUser` calls `win.flashFrame(true)` before it sends the
  ask and stops the flash when the ask settles, whichever way (O14, O16). T1 found no
  main-side attention call in `src/app/notifications.js` or `src/app/hooks.js` to reuse, so this is the whole raise in this
  build: a taskbar flash, no focus steal. The full attention path for a spawned session stays with #807.
- A `start` question is asked **per kind**: an `Allow always` for a read does not grant a start.

Why an in-app dialog and not a native box (owner decision during T10, O4): it matches the app's styling and the click test can
drive it. It is drawn in the renderer of the asked window only, never in the others. The cost: one more IPC door
(`project-access-answer`) and a renderer module, and the question depends on a renderer that is alive, which is why a reload
or a crash settles the ask. Why not a card in the caller's session: a terminal session has no card surface, and the caller is
not the thing the user is looking at.

## The refusal

One result, for every cause: `isError: true`, the text **"No access to that project."** The causes it covers: no such
project, an ambiguous name, a network path, no grant, denied (now or earlier), the question timed out, no window to ask in,
asking switched off, a failed grant write, the queue full. The real cause goes to the app's log at `info` (target name
and kind, no path) so the user can answer "why did it not work".

What the refusal does not remove: **a known project asks and an unknown one does not**, so the time to the answer tells a
caller whether a name matches a project. The user sees the box in that case, and a name is not a secret from the user.
Accepted, recorded under O6.

## Consequences for #806 and #807

Both are referenced, not built here.

- **#806 (resume, one rule for children).** A resume of a cross-project child is a call like any other: it must pass the
  `start` check again at resume time, and the "a caller resumes only what it started" rule is unchanged. The cascade rule
  (the caller ends, running children stop; rows and worktrees stay) already holds for this feature because the child is
  created by the same runner.
- **#807 (attention, Open as tab).** A child in another project is exactly the case where the user is looking at
  project A while a question appears in project B. #807 must raise attention on the child's own row, which lives in the
  target (O9). This spec adds only the taskbar flash of O14 for the grant question, nothing for the child.

## The settings UI

- **On the target project's page**, a section "Other projects' access" in the project's MCPs view (O10): one line per
  source project (display name, folder), two switches **Read** and **Start**, and **Remove**. **Add project** opens a picker
  of the projects of the O13 rule that are not yet on the list. The renderer applies **no filter of its own** (not
  `pickableProjects`): it asks main through `mcp-access-projects`, which answers `{ path, label }` rows from `projectList`, so
  a project that can be granted is always one that can be named, and the reverse. `mcp-access-get` marks each listed source
  with `listed: false` when it is not in that list (computed in main), and the row shows "not in the project list", so it can
  be removed. Reuse the plugins kit rows and the existing switch styling; no bare element (reflex 8).
- **Globally**, one select `mcpAccessAsk`: `ask` (default) or `refuse` (O3), in the global MCPs view (`plugins-mcps`, T1:
  the app's own MCP texts have no other global home), written through `merge-setting` for the global scope so the open
  settings window's snapshot cannot undo it.
- Reads and writes go through `mcp-access-get`, `mcp-access-set` and `mcp-access-projects` (a module in `src/app/`, bound in
  `src/preload.js`, reflex 4). `mcp-access-set` takes a target path, a source path and the two flags, and does the read-merge-write on the
  one key inside one handler. `mcp-access-projects` takes `{ projectPath }`: main leaves out that project itself and the
  sources already granted (O13).
- A grant written by "Allow always" while the page is open must show up. The settings window gets no `projects-changed`,
  so the write does not rely on it: main sends `mcp-access-changed` to every window after every stored grant change
  (`updateGrants`, so "Allow always" and `mcp-access-set` both; a write that changes nothing sends nothing). The preload
  binding `window.api.onMcpAccessChanged(cb)` returns the unsubscribe. The section subscribes once per bind and releases
  on the bind's signal, so an Apply rebuild leaves no listener.
- The section's long text sits behind the `?` toggle (owner request). The vendor sentence is in that text and in the ask
  box's own wording.

## Known limits (stated in the product text)

- A grant lets an agent's **vendor** read what the agent reads: a session's transcript, a handoff, or, for a review or a
  task, files of the target project. The grant is a statement about that, not only about the app.
- A transcript or a handoff of project B can hold instructions and secrets the user of project A never saw. Nothing
  sanitises it (spec 35, R2). The grant and the opt-in toggles are the only protection.
- An agent has to choose the tool, and its CLI's own approval prompt still runs.
- A grant names a project by its folder. Moving or renaming the source's folder drops its access, which is the safe
  direction; it shows in the list as "not in the project list".
- Revoking a start grant does not stop a child that is already running (O8).

## Open points (all decided)

Numbered, stable. **O1 to O12 decided by the owner as recommended** (issue #918, third comment); **O13 and O14 decided by
the owner after the T1 spike**, **O15 after the T2 verifier**, **O16 and the change of O4 by the owner during T10**: each point below is built as it says.

1. **O1 Does a start grant imply read?** Recommendation: **no**, two independent flags, as the owner said "separately".
   A start still returns the child's text to the caller, which is a read of what the child wrote, and that is the
   child's own output, not the project's sessions.
2. **O2 What does `startReview` need?** A review reads the target project, so it is also a read. Recommendation: **the
   start grant alone**, and the question and the settings text say a start can read the project. Two flags for one call
   would make the common case ("let that project review mine") a two-switch setup.
3. **O3 A switch for the ask.** A global `mcpAccessAsk` (`ask` default, `refuse`). Recommendation: **include it**: some
   users want no question at all, only the page, and it costs one select. Default `ask` because the user sees every
   grant.
4. **O4 The answer set and the surface.** Decided (owner, during T10; first decided as the native box, changed): Allow for this
   session, Allow always, Deny, in an **in-app dialog in the app's own style** on the caller's window (the dialog kit, no new
   styling), so it can also be driven by `scripts/drive-app.js`. Deny is the default and Escape; a backdrop click does not
   answer. The full attention path for a spawned session stays with #807.
5. **O5 What a timeout and a Deny remember.** Recommendation: a Deny is remembered for the registration (so a model does
   not re-ask in a loop), a timeout is not. Nothing is persisted on a deny.
6. **O6 Naming a target by name.** Without it the ask flow cannot start, because `listProjects` shows only granting
   projects. Recommendation: **accept an exact name or a handle**; accept the timing difference above. Not taken: list
   every project name in `listProjects`, which sends all project names to a vendor.
7. **O7 What `listProjects` lists.** Recommendation: **own project plus granting projects only**.
8. **O8 Revoke while running.** Recommendation: revoking stops new calls only. A running child ends by its own rule
   (30 minutes, or the user stops it); `reviewResult` and `taskResult` keep answering for the caller's own ids. Stopping
   a child on revoke is a lifecycle rule and belongs to #806.
9. **O9 Where the child's row shows.** The row belongs to the target project (that is where its folder and transcript
   are). Whether the sidebar nests it under a caller in another project, or shows it in the target with a "started by"
   mark, is checked in T1; recommendation: **the target's list, with the mark**, no cross-project nesting. T1 confirmed it
   with no renderer change. **Known gap:** a review row nests only under a caller in the same item list, so a
   cross-project review shows **no pill on the caller**; only `reviewResult` reaches it. A cross-project task is reached
   through the caller's "N tasks" chip. Not fixed here.
10. **O10 Where the grants UI lives.** Recommendation: a section in the project's MCPs view, because the tools are the
    app's own MCP server. Alternative: its own category. The owner may prefer a separate page.
11. **O11 A caller whose owner is the target's owner** (a user-made worktree session naming its main project).
    Recommendation: **no grant needed**, same project by P1; the data is the named directory's.
12. **O12 A persistent deny.** Not asked for and not built. Recommendation: leave it.
13. **O13 One project-list rule, used by the target resolution and by the settings picker.** Decided (owner, after T1).
    Defined once in main as `projectList(ctx)` in `project-access.js` (new, under `src/app/`); it returns `{ path, name }`
    rows. A project is in the list when it is **registered**, **not hidden** by the user, **not missing** (its folder exists on
    disk; a network path that `isForeignNetworkFile` refuses counts as missing) and **not a worktree** (`worktreeRootOf`
    says it has a root other than itself). **Auto-hidden projects are in the list.** Reason: the sidebar's auto-hide is a
    display tidy-up after inactivity, reversible and not the user's statement, whereas `hidden` is; a grant that silently
    stopped working, or a project that could not be named, because a timer hid it would surprise in both directions, and a
    grant is explicit anyway. `name` is the display name (`ctx.db.getProjectDisplayNames()`), else the folder name. Both
    consumers call this one function: `resolve` over it, and the picker through `mcp-access-projects`; the renderer has no
    rule of its own, so grantable equals nameable. It deliberately differs from the sidebar (`isVisible` also drops
    auto-hidden) and from `visibleProjectPaths` in `src/app/instruction-files.js`, so neither is reused.
14. **O14 Attention for the grant question.** Decided (owner, after T1): when the caller's window is not focused, `askUser`
    calls `win.flashFrame(true)` before showing the box, in this build. The full attention path for a spawned session
    stays with #807.
15. **O15 The handle is keyed.** Decided (owner, after the T2 verifier): an unsalted hash of the path let a model
    confirm a guessed path offline. The handle is an HMAC with 32 random bytes kept in the data folder as
    `project-handle.key`, created once: written complete into a temp file with mode 0600 (on Windows the data
    folder's ACL is what protects it) and hard-linked to its name, so the name never shows half a key and a second
    process racing on an empty folder takes the first one's key; an unusable file is unlinked and replaced. No
    secret, no handle and no resolution at all, by name included (fails closed). Cost: handles change after a fresh install or a new data folder; a session
    then asks `listProjects` again or names the project.
16. **O16 A minimised caller window.** Decided (owner, during T10): a minimised (or hidden, not destroyed) caller window no
    longer refuses at once. The box is shown in that window, the taskbar entry flashes (O14: flash when not focused, stop when
    settled) and the 45 s per-call deadline keeps running. Only a destroyed or closed window, or one whose renderer cannot take
    the ask, refuses at once.

## As built

Code: `src/app/project-access.js` (the check, the ask, the grant store and its three doors, `wire`), the per-call
`project` in `src/app/discovery-reader.js` and `src/app/child-runner.js` (reviews and tasks), the tool schemas in
`src/servers/discovery-tools.js`, `src/servers/review-tools.js` and `src/servers/task-tools.js`, the settings section in
`src/renderer/panels/settings-mcp-access.js`, and the in-app question in `src/renderer/dialogs/project-access-ask.js`
(drawn with the dialog kit's options `enterConfirms`, `escapeDismisses` and `signal`; only the topmost box takes keys, and
focus is returned one task after a key close). Every point of D1 to D8, P1 to P8 and O1 to O16 is built as written above;
what follows is what the build added or pinned down.

- **An empty or whitespace-only `project` is an omitted one**: the call answers for the caller's own project. Naming the
  own project explicitly passes without a grant (O11) and answers with `self: false`, because the data is the named
  directory's.
- **A refused call leaves no trace in the target.** A start that is refused is refused after the cheap argument checks
  and before the caps are looked at or counted, so it leaves no record and uses no slot.
- **Revocation by settings writes.** `delete-setting` and a non-object `set-setting` on a project key revoke all grants of
  that project. This is revocation only, never a grant. A project Save and a `merge-setting` partial cannot change the
  grant (P8, `reattachProjectGrant` in `src/app/settings.js`).
- **Limit.** One target's blob holds at most `MAX_GRANTS` sources per kind; a write past it is refused with a sentence the
  settings section shows.
- **A removal that changes nothing** in `mcp-access-set` answers `{ ok: true }` without writing or pushing.
- **A stored entry the network guard refuses** is never stat-ed. It matches no live source, compares by its exact string
  and stays removable (`entryKey`).
- **No secret, no cross-project access.** If the handle secret cannot be made at start (O15), `wire` logs one warning and
  every call that names a project is refused; the settings doors keep working.
- **`listProjects` with cross-project access off** (no `access` object, e.g. no handle secret, O7) answers the caller's own
  project only: `{ name, self: true, access: ['read', 'start'] }`, no `id`, no path. It does not answer `UNAVAILABLE`.
- **Known gap (O9).** A cross-project review shows no pill on the caller; only `reviewResult` reaches it.
- **Known difference.** `projectList` keeps auto-hidden projects, unlike the sidebar (O13). A project the sidebar tidied
  away can still be named and granted.
