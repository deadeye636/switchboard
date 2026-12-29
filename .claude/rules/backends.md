---
paths:
  - "src/backends/**"
  - "src/session/**"
---

# Backends

The app runs **several coding CLIs** (Claude, Codex, Hermes, Pi, agy — all five ready), not just Claude,
and drives three of them over a pipe as well (`claude-native`, `codex-native`, `pi-native` — eight descriptor folders in all).
One folder per backend — `index.js` (registry) + `claude/` (a **thin adapter**, and the one backend whose
readers the core still imports directly instead of going through the descriptor) + a folder per Axis-B
binary + the shared modules beside them (`file-store.js`, `resource-expand.js`, `capabilities.js`,
`cli-probe.js`, … — list the directory rather than trusting an enumeration here).

**Read first:** `docs/specs/09-multi-llm.md` (the contract + why each decision is what it is) and
`docs/backend-formats.md` (what each backend actually writes — taken from real installs, because the
published docs were wrong in three places).

This file is what holds for every backend. The rest is in narrower files, each loaded by its own paths:

| Before you change | Read as well |
|---|---|
| a driver over another CLI's store, a mode, what a launch is given (MCP, prune, review, task, plugins, first prompt) | `.claude/rules/backends-modes.md` |
| a `rpc` half or a pipe-driven backend | `.claude/rules/backends-native.md` |
| what a parser or a hook reports about a session: turns, flow, changes, name, live owners, resume questions | `.claude/rules/backends-sessions.md` |
| the listing, reading, writing or deleting of a backend's resources | `.claude/rules/backends-resources.md` |
| Hermes | `.claude/rules/backends-hermes.md` |
| projects and the servers | `.claude/rules/projects-and-servers.md` |
| version control | `.claude/rules/vcs.md` |

## THE DESIGN RULE: the core is neutral, the backend declares what it can do

A capability that varies per backend (lineage/provenance, cost, usage, fork, compaction, live-id
adoption, …) is NOT a `switch (backendId)` in the core and NOT a Claude implementation with the
others bolted on. It is a **descriptor hook** each backend implements to declare *whether* it
supports the thing and *how* it reads it from its own format; the core calls the hook and treats a
missing/`null` answer as "this backend doesn't do that."

Build the neutral seam FIRST, then fill it in per backend — **never ship the Claude path and call
the rest a follow-up**, because that is exactly how a feature ends up hard-wired and an "island"
(#193 shipped Claude+Hermes only and had to be redone). If you cannot verify a backend's signal
against its real format, the hook returns `null` for it *on purpose* and that is documented — an
honest gap, not a fake read. `test/backend-parity.test.js` is where you assert every backend answers
the hook (even if to decline).

Everything derives from the descriptor: spawn routing, scanning, the watcher, the launch menu, the
generated settings page and Configure dialog, the sidebar badge, search, stats, resume — plus session
**lineage** (`resolveLineage`, #193/#223), the **transcript path** for a row (`transcriptPathFor`,
#211), per-project **config/meta** (`projectMeta`, #211 — Claude's `~/.claude.json`), where a backend
keeps its **plans + memory/instruction files** (`plansDir(scope)` / `memorySources(scope)`, #227 —
both scoped since #450, because a project can point its CLI at a plans directory of its own), how one
of its plan files is **referred to** in its sessions and what it would take to **point it at a project's
plans directory** (`planRef` / `planDirSetup`, #449/#450), where it keeps **handoff packets inside a
project** (`handoffDirs({ projectPath })`, #468 — Claude's handoff skills write into `.claude/handoffs`,
and a core that spelled that would have learned one backend's layout), whether it has
**subagents** (`supportsSubagents`, #230 — Claude implements the whole seam; agy implements it without the
live drive since #739: its parser keys a subagent conversation under its root, `listSubagents` answers
`null`, and the row id is its own `agy-sub:<root>:<conversation>`, never Claude's `sub:` space; Hermes writes delegated child
sessions its descriptor could describe and deliberately does not, because a child belongs to its parent's
turn and the seam's fourth part — the DRIVE — exists only for Claude's store, #553), where its CLI
**publishes what changed**
(`changelogSource`, #528 — `npm run backends:changelog-check` asks every backend rather than holding a
list of pages, and a CLI without a public changelog declares `null`), what a session **opened with** when that is
still all it has said (`openedWithCommand`, #229 — a `/clear` re-keys onto a session whose transcript is
one line of the CLI's own command markup, and the row it replaces would be titled after the command that
ended its predecessor; the renderer names such a row after the session it continues and holds no grammar
of its own), which **context window** a stored row's last turn ran against (`contextWindow`, #620 — Codex
reports it, Pi reads its own catalog, Claude resolves `[1m]` from a `/model` spec, the stored launch model,
`ANTHROPIC_MODEL` and its settings files against a MEASURED table, where the larger window among the specs
naming a model wins and rank decides only whether a family alias counts (#621); since #931 what the CLI reported at the end of a turn
(`readContextReport`, kept by `src/app/context-report.js`, handed back as `row.reportedWindow`) comes before that inference; the core must ask with the user's
per-backend variables and stored launch options, or a 1M session reads as 200k and raises a false handoff
badge; Hermes and agy decline and therefore show no health badge — Spec 28), whether it still **owes a turn** it has
not announced (`readTurnQueue`, #495 — a `Stop` that arrives with a prompt still queued is a `Stop`
the core must not believe; Claude reads it out of its own transcript, Pi is told by its binding extension
and remembers it (#530), and a backend that cannot tell answers `null`, which is **not** the same as
"nothing is queued"), which of its resources ANOTHER backend may take over and which it takes itself
(`sharedResources` — the `source` rows that may leave it plus a `commandDialect` and an `agentDialect` as
DATA, because the target reads those files in its own process — against `acceptsSharedResources` +
`trustsProjectResources` + the optional per-launch `declinesSharedResource`, #632/#639; its MCP servers are
not listing rows but config entries, so a source that offers them implements `listSharedMcpServers` in its
own folder and answers neutral rows, #633; an agent's TOOLS
meet in the neutral words of `src/backends/tool-vocabulary.js`, the source mapping its names onto them and
the target declaring its own, so neither folder spells the other's tools; `src/app/resource-sources.js` is the one resolver, asked by the spawn and by the settings preview,
spec 31), what of its files reaches a session's context, when and up to which size (`contextFiles`, async or null, #964, spec 57 — the load
rules and every limit stay in the backend's folder, the core only adds up), and its CLI home variable (`cliHomeEnv`, #241).

## The capability matrix is DECLARED, not derived (#439)

`src/backends/capabilities.js` holds the catalog of "what can this backend do"; each descriptor answers
every row with `yes` / `limited` / `no`, and a `limited` answer carries a note saying which half is
missing. **Do not replace that with `typeof descriptor.hook === 'function'`** — nearly every hook exists
on every backend, several of them precisely in order to decline (agy's `cliHomeEnv` returns null, agy's
`resolveLineage` returns null), so presence says a backend answered the question, not what it answered.

Derivation stays as a *check*: `test/backend-capabilities.test.js` refuses a `yes` whose declaring field
is absent, and pins every backend's every answer by name.

**Wiring a hook is half the change — the row is the other half.** The guard is one-directional by design,
so a row that says `no` while its hook now answers is silent: Codex' `lineage` stayed `no` after #229 gave
it a real `resolveLineage`, and only a reading of the descriptor caught it. Change the row in the commit
that changes the hook.

**A new row means every backend answers it, declining included.** A row nobody answered renders as a
visible gap rather than as a no — that is deliberate, not a bug to paper over.

## A TEMPLATE inherits by hand, and the list goes stale silently

`profileToDescriptor` (`src/backends/index.js`) builds an Axis-A template's descriptor by copying
capability after capability off the backend whose binary it borrows — around two dozen lines, each added
the day somebody noticed it was missing. **A capability you add to a base descriptor does not reach a
template unless you add it there too**, and nothing derives or checks that.

It has gone wrong at least four times, each as its own issue and each found by a user rather than a test:
`resolveLineage` (#193 — a forked template session lost its lineage), `transcriptPathFor` and
`projectMeta` (#211 — remap left its sessions behind), `rewriteProjectPath`/`deleteSessions` (the manager
treated every template like Hermes), and the live-binding family (#603 — a template announced no turn at
all, and could not even be flagged for it, because the flag asks the capability the same question).

**The symptom is silence, not an error**, which is why it survives review: the template launches, runs
and writes its transcript exactly as expected, and only the missing behaviour is absent.

**Since #605 the two shapes are COMPARED**, so the decision is no longer made by memory.
`test/template-descriptor-shape.test.js` subtracts a template's keys from every base's and fails on
anything left over, naming the key. So when you add a hook to a descriptor there are exactly two
outcomes: forward it in `profileToDescriptor`, or add it to `NOT_INHERITED` in that test **with the
reason a template must not have it**. A reason, not a category — the test refuses a label — and a stale
entry fails too, so the list cannot quietly become a place to silence a finding.

That measurement found twenty more, in seven families, and the pattern in them is worth carrying: **the
expensive ones are a DECLARATION forwarded without the hook it promises.** `transcriptAccess: 'export'`
reached a template while `readMessages` did not, and the transcript path checks for both — so a template
on agy fell through to the file branch and had its `.db` read as JSONL, which is the failure the comment
at that branch exists to prevent. `supportsSubagents` without `listSubagents` is the same shape, and so
was `readTurnQueue` without `noteTurnQueue`. Grep a new flag for the hook that answers it.

Some hooks deliberately do NOT travel, and the reason is always the CONSUMER rather than the capability:
`projectMeta` would make a template a second "meta backend" and double Claude's Info column (#211);
`handoffDirs` and `planRef`/`planDirSetup` are read by consumers that filter `!b.isProfile` already, so
the base answers for both. `listResources` is the one that splits: the session-scoped consumer
(`app/skills.js`, keyed on the SESSION's backend) needs it, and the settings screen must not print the
base's inventory twice — so the hook is forwarded and `backends-panel.js` skips the disclosure for a
profile. When a hook is right for one consumer and wrong for another, put the refusal at the surface,
not on the descriptor.

**And FORWARDING IS HALF THE QUESTION — the other half is who asks.** A consumer that walks the whole
list gets a template and its base as two answers to one question, because they are one binary over one
store and one config file. That is #211's doubled Info column reproduced one hook along, and it shipped
twice in the #605 work before a review caught it: the live-owner poll collected every foreign session once
per template (wrong count in the close warning, and one CLI spawn per template per poll, against that
module's own "one interval for every backend, not one per backend"), and the trust list grew a duplicate
chip per template in the Projects manager.

`oneAskerPerCli` (`src/backends/index.js`) is the one answer, and it is a DEDUPE rather than an
`isProfile` filter on purpose: a base can be switched off while a template on it stays on (#162), and
then the template is the only entry that can still answer for that CLI. Its callers are named in
`test/backends.test.js` with the reason each is on the list, so a surface that stops asking fails by name.
**The test to apply when you forward a hook**: does any consumer of it take a LIST? Then it goes through
`oneAskerPerCli` in the same commit. **A driver (`transcriptsOf`) stands in for its owner the same way
(#655)**: pi-native forwarded Pi's `projectTrust` and the manager drew two chips for one trust file until
the dedupe learned that relation too.

**A backend whose CLI asks its own trust question of nobody declares `trustBeforeStart` (#655).** The spawn
path then asks `projectTrust.get(<the directory the child starts in>)` before `buildLaunch` and refuses
anything but `true` — a declaration without a `projectTrust` to ask included — with an
`untrusted: { backendId, backendLabel, trustLabel, projectPath }` payload, where `trustLabel` names the CLI
whose trust file it is (`cliOwnerOf`: a driver's owner, a template's base's owner); the renderer puts
the one trust confirm (`confirmProjectTrustGrant` in `src/renderer/dialogs/dialogs.js`, shared with the
Projects manager) to a user who launched it and starts again on a yes. A declaration, never an id. pi-native
declares it; a CLI shown in a terminal asks for itself and does not.

## What an isolated home is given: `prepareIsolatedHome` (#938)

Called by the spawn path before every launch with the global settings; `null` on every backend but the Claude family. It
works only with the store override set, stays synchronous (sessions restored at once share one store), and takes back only
what its state file says it added. A setting of that kind is an `integrations` field with `isolatedOnly: true`, not a
`configFields` option: the store is one for all sessions, so a per-project or per-session value would contradict itself.
Claude's levels and what each writes: `docs/demo-env.md`; the measurements behind them: `docs/backend-formats.md`.

## Don't hardcode a backend id outside its own folder

`src/main.js` / `src/app/**` / `src/watch/**` / `src/index/session-cache.js` / `src/renderer/**`
contain no backend id **in a branch or a composed path**, and must not gain one. They do `require` Claude's
readers directly (`session-cache.js`, `main.js`, both workers) — the documented exception named above, not
a violation. The core reads no backend's format and hardcodes no `~/.claude`
path; `test/backend-path-neutrality.test.js` is the guard for the last one (a hardcoded store PATH is
a backend id the id-hunt cannot see). `test/backend-integrations.test.js` guards the renderer — **only**
the renderer, from a hand-listed file map; nothing hunts ids in the main process, so there the rule is
prose and the reviewer is you.
The same migration ran through `src/projects/projects.js` under #211, which is CLOSED — what is left
there is the absence of a GUARD, not open work. Treat an id you find there as a defect to remove.

The one place this paragraph is knowingly not true today is the pre-#161 legacy default — see the
exception under the two honest answers below before you "fix" a `|| 'claude'` in main-process code.

**Reaching for a backend id nobody named? There are exactly two honest answers** (#212/#225), and
the code must say which:

1. it is **reading a record from before the multi-LLM era** — a template with no `backendId`
   predates #161, when a template was always Claude. Bind it to a named `LEGACY_TEMPLATE_BASE` /
   `LEGACY_SESSION_BACKEND`.
2. it resolves to a backend that **can actually launch** — and the two processes answer that with
   different functions, so name the one that exists where you are standing.
   In the **renderer**: `firstLaunchableBackendId()`, a window global defined in
   `src/renderer/backends/backend-registry.js`. It answers `''` when nothing is launchable, and `''`
   must not be turned back into an id.
   In the **main process**: `backends.getDefaultLaunchTarget()` (`src/backends/index.js`) — the stored
   choice, then Claude if it is launchable, then whatever else is; `null` when nothing is, and `null`
   must not be turned back into an id either. `firstLaunchableBackendId` is **not** reachable here
   (`grep -rn firstLaunchable src/ --exclude-dir=renderer` finds nothing), so a rule or a comment that
   sends main-process code to it is sending it nowhere.

`|| 'claude'` as a **live launch target** is neither: Claude is disablable (#162), so it hands back a
backend that cannot spawn.

**The one exception, written down so nobody has to either break this rule or "fix" correct code to
obey it.** Answer 1 — a NULL `backendId` on a row written before #161 was a Claude session — is spelled
as the bare literal `|| 'claude'` in main-process code today: `src/main.js`, `src/app/terminal/spawn.js`,
`src/index/index-worker-client.js`, `src/index/projects-view.js` (`grep -rn "|| 'claude'" src/` is the
list; a count written here would be stale by the next split). Every one of them is answer 1 and is
correct. The NAMED constant exists beside several of them already — `LEGACY_SESSION_BACKEND` is defined in
`src/app/terminal/spawn.js`, `src/index/projects-view.js`, `src/index/index-writes.js`,
`src/session/session-transitions.js` and the renderer's backend registry (`grep -rn
"LEGACY_SESSION_BACKEND =" src/` is the list), with `LEGACY_TEMPLATE_BASE` for a template's base — and
the bare literals still stand next to it in the first two and elsewhere. Two things follow, and they pull
in opposite directions on purpose:

- **Do not go replacing them as a drive-by.** Renaming them is a decision of its own; it is not a side
  effect of touching the line above one, and a diff that does it while doing something else is the shape
  this repo has already paid for.
- **Do not read their existence as permission.** A NEW one binds the named constant and says in a
  comment which of the two answers it is — because nothing in the main process will tell you if you get
  it wrong.

## A file-mode backend composes `src/backends/file-store.js`

It does not copy the walk. Discovery, `watchTargets`, the birth-time `matchLiveSession` and the
suffix `liveRefFor` are the same code for every backend that keeps one transcript per session;
declare `root` (lazy), `matches`, `parseSession` and `refSuffix` and take the rest. `findOnPath`
lives there too (PATHEXT — the npm CLIs are `.cmd` shims).

**`readFileTail` is there for the same reason** (#495), and it is the synchronous one — for a worker or a scan; `readFileTailAsync` below is the one for a launch path. Two backends read a fact out of the END of a
transcript that grows to tens of megabytes — Codex' rate limits and Claude's prompt queue — and both
are asked while the user is waiting. One implementation, because reading the whole file for a question
about its last few kilobytes is exactly the shape this repo has watched get fixed in one backend and
kept in its twin. It reports whether the view is `partial`, and **that answer is load-bearing**: a
caller whose question cannot be answered from a fragment has to notice and read the file.

**`readFileTailAsync` is the one for anything asked while a launch waits** (#754). Same window, same
`partial` answer, same `MAX_TAIL_BYTES` cap (a caller cannot ask for more), on `fs.promises`. Use it wherever
the question is put on the main thread's path rather than in a worker: `readFileTail` blocks the event loop for
the read, which is fine in a scan and not in a spawn. A hook that reads a transcript uses the async form only.

**`resumeLaunchOptions(row, {projectPath, env, launchOptions})` (#754)** answers `{ options: { <key>: value }, label, notice? }`
or `null`: the launch option a resume of this session should carry. A patch, so the option key stays in the
backend (`model` today, a model and its `provider` for Pi) and the core names none; it is applied as a unit, and a
`null` value clears that key. The core (`src/app/terminal/resume-options.js`) asks it once, from the spawn path
of a resume that is not a fork, awaits it with a short timeout, and treats a throw, a timeout or `null` as "launch
as before" — so the hook is **async-only**: its one read is a bounded `readFileTailAsync` tail, the cached row
answers only where the tail names nothing, and no synchronous fs call (settings reads included — a hook may read settings asynchronously) may sit on its path (the
parity guard sees only the hook's own body, so check the helpers it calls by hand). Answer only a value that is
safe as an argv element, and decline (`null`) where the transcript's value is not one the CLI takes back
(a template's remapped alias, a model the account cannot use). A template does not inherit the hook. The
spawn path says `notice` once, through the session's own notice path, only for an answer that was applied. The
BACKEND words it (English, short, naming the model as the user would recognise it) and sets it only when the launch
really changes against what would have happened without the hook, given `ctx.launchOptions`: Claude and Pi restore
the last model themselves, so they speak only when a sent model differs; Codex does not, so it speaks whenever the
answer differs from the sent model, an empty one included. The core composes no wording.

## A probe goes through `src/backends/cli-probe.js` (#532)

Running a CLI just to read what it prints — `agy models`, `pi --list-models`, `claude agents --json`,
`tasklist` — must close the child's stdin, or a CLI that reads standard input before answering waits
for an EOF that never comes and the probe burns its whole timeout.
**And what it says when it fails goes through `cliComplaint`** (#540): a spawn errno names the executable
it failed on, and a CLI's own stderr can be a stack trace full of absolute paths — both used to reach the
message a user reads. It hands back the CLI's first line, capped, or `null` when that line looks like a
path, and the caller words its own sentence. **The two call shapes need different
fixes and that is the trap**: `spawnSync`/`execFileSync` honour a `stdio` option and take `PROBE_STDIO`,
while `execFile` silently IGNORES one (Node passes `spawn` an allow-list without it) and has to be
wrapped — `closeStdin(execFile(...))`. `test/cli-probe.test.js` sweeps this directory for both forms, so
a new probe that skips them fails there rather than in a user's model picker.

**The module stays here (#541).** Shell discovery had the same open stdin pipe, and moving `cli-probe.js`
somewhere `src/app/**` could import it was the obvious answer. It was refused: the header's scope
sentence is what the sibling sweep rests on, and an app module importing from a backend folder is the
direction this file spends a section forbidding. `src/app/terminal/shell-profiles.js` closes its own
stdin instead, with a comment naming this module — spec 9's decision 11 is the record.

**And a probe that FAILED has not measured anything** (#546). Pi collapsed every failure of
`node --version` into `null` and read that as "no node on your PATH at all", so a call that ran out of
its 3 seconds under load — 12 of 60 while the suite ran — told a user with Node 22 installed to go and
install Node, and held that for five minutes. Two rules come out of it:

- **Absence is the claim that needs the evidence.** Only a spawn that could not find the binary
  (`ENOENT`) proves there is none; a timeout, a kill, a permission error, a non-zero exit, output that
  does not parse — all of those are "could not be answered", and the caller keeps today's behaviour
  rather than asserting a fact. Do NOT invert this into a match on `ETIMEDOUT`: that names the one
  failure someone happened to observe and asserts absence for every other one. `null` means no
  information here, the way it does in `claude/live-agents.js` and `readTurnQueue` (#530).
- **A cache is for an answer.** An unanswered probe is held for seconds, not minutes — long enough that
  the 15-second scan does not shell out on every pass (#155), short enough that one unlucky exec does
  not decide the next five minutes. Pi keeps both numbers side by side with the reason for each.

**A descriptor's `probe()` is asked on every `backends.list()`, which is on the scan path, switched on or
not** — so it stays a PATH walk. **And a stale answer is renewed off the caller's path (#722):** the walk
measured 45-95 ms per backend with 93 PATH entries, and every caller that came less often than the 15 s cache
lifetime paid the whole roster synchronously — the 45 s live-owners poll held the main thread for up to 1.35 s.
`availability()` in `src/backends/index.js` returns the last answer and renews it off the caller's path; only a
backend's first answer is taken synchronously. **The renewals are a queue, one `setImmediate` per backend,
each taken after the last has finished (#750).** A `setTimeout(..., 0)` per backend looked spread out and was
not: the roster goes stale together, and Node runs every expired timer in one timers phase before it polls
I/O, so the whole roster ran back to back (1.1-1.6 s) and Claude Code dropped its 1 s hook request to us.
And `findOnPath` answers from a short-lived listing of the PATH directories (`pathIndex` in `file-store.js`),
not from one stat per directory per PATHEXT extension — ~27 ms for every directory against 45-100 ms per
name. The spawn path drops that listing before `probe({ launch: true })` (`forgetPathListing`), so a CLI
installed a moment before the click is not refused for the listing's lifetime. Do not "simplify" either
back: not to a blocking refresh, not to timers, not to the stat walk. A caller that needs `isLaunchable` for
each row of a `list()` it already holds reads `status` and
`enabled` off those rows instead (`answeringBackends` in `src/app/live-owners.js`). A check that needs a child answers only `probe({ launch: true })`, which
the spawn path passes when a session is about to start, and may return a Promise there (the spawn path
awaits it and re-checks for a quit afterwards). claude-native reads `claude --version` that way (#660);
in `list()` it cost every Claude user a synchronous child on the main thread after each auto-update.

The siblings were swept: agy, Codex and Hermes `probe()` only resolve a path (no child, nothing to
collapse), and the two model probes got the same fix under #540. `src/vcs/git.js`'s provider probe still
has the shape — any failure of `git --version` becomes "git was not found on PATH", cached for the life
of the process — and it is outside this rule's directory.

## `configFields`: a default describes what the CLI does anyway — it is NEVER sent

It is what a control shows when nobody has said otherwise, not a value to put on the command line.
Only what someone actually chose reaches the argv. Every non-empty default used to be seeded into the
launch, so a plain Codex session carried `-a on-request -s workspace-write` although the user had
chosen neither, overruling their own `config.toml` in silence. **Write a default that matches what
that CLI already does** — it is a description of the CLI, not a wish.

A field's `description` is ONE short sentence; the reasons and edge cases go in `more` (plain text, no markup), shown behind
the "?" toggle. `test/settings-short-text.test.js` enforces it (spec 26). The app tool toggle texts live once, in
`src/backends/app-tool-texts.js`.

`test/backend-config-fields.test.js` also refuses a declared option that changes nothing (a control
that lies), unless it says why: `appliesAt: 'spawn'` (`app/terminal/spawn.js` applies it, not the
argv), `requires: '<other>'` (meaningless on its own), or `appliesAt: 'runtime'` (#731: the core reads it
while a runtime-driven session runs, through a key of the `rpc` half that `src/app/agent-rpc.js` reads — the
test checks both). A runtime-read option has no per-session value and says `perSession: false`, which keeps it
out of the Configure dialogs and the template editor. Its field type may be `lines` (a text area, one entry
per line, stored as the text).

**And the mirror of that: an option `buildLaunch` READS must be declared** (#562). Claude honoured
`appendSystemPrompt` for months with no field naming it — no settings page offered it, no scope stored
it, the Configure dialog could not set it, and its one caller (the schedule creator) left with #246. An
argv path nobody can reach states a capability the app does not have, so it goes, unless a caller that
is not the settings screen sets it — and then that caller is the declaration and is named where the
option is read. The guard is a subtraction, not a list: `declaredFlags` (the launch shapes, the
live-binding hook and the declared fields) taken off `managedFlags` (the same, plus an options object
that answers everything), with the core's `SENT_ELSEWHERE` as the one door. What is left is a flag
gated on a key `configFields` never named — `test/backend-launch-flags.test.js`, pinned against a stub
so the check can still fail now that no real backend trips it.

**And the flag has to EXIST — nobody's list can answer that** (#548). Hermes shipped a `checkpoints`
toggle emitting `--checkpoints`, which bare `hermes` does not take (it is a flag of its `chat`
subcommand), so every session launched with it on died at spawn. Nothing caught it because
`scripts/check-*-help.js` compared the CLI's help against a hand-typed `MANAGED` set: a flag can be
missing from the CLI **and** missing from that list at once, and the audit stays green. The set is
derived from the descriptor now — `scripts/managed-flags.js` runs `buildLaunch` at every launch shape,
with every option at a value that reaches the argv (and an options object that answers everything, so a
branch no `configFields` entry declares is still seen), plus every spawn-applied builder a descriptor declares (`buildLiveBinding`,
`buildPromptTemplates`, `buildSessionResources` — the script's header is the list). **Write the flag, and
the audit covers it; write a list, and it does not.** The one hand-written door left is a script's
`SENT_ELSEWHERE`, for a flag the CORE adds outside the descriptor (Claude's `--ide` after the MCP
bridge, Pi's `--list-models` probe) — each entry names where it is sent, and a test checks that file
really sends it. A flag a help line only MENTIONS is not advertised: the extraction reads definition
lines, because scraping every `--word` made four Claude flags "advertised" by other flags' prose.

**And a CLI can retire a VALUE while keeping the flag, which every check above walks straight past** (#617).
Codex dropped `untrusted` and `on-failure` from `--ask-for-approval`; the flag never moved, so
`npm run backends:help-check` stayed green while a session started on either value died at spawn with exit
code 2. Two halves, and both are the backend's:

- **`retiredChoices: { <dead>: <surviving> }` on the select field** says what a setting saved under the dead
  value becomes. The core rewrites the stored value — `app/settings.js`, once at startup over the global
  blob, every project blob AND every template's own options in `profiles.json`, and again at the settings
  BLOBS' write door so an Apply from a stale form cannot put it back. The template editor has no such door:
  its own select offers only live values, but `profiles.save` validates a shape and not a vocabulary, so a
  caller that is not that editor can still store a dead one — and it is the next start that corrects it.
  Never a fallback at launch: a substitution
  the settings screen does not show is a control that lies about what it sends. The MAPPING is a judgement
  and is argued where it is declared — `on-request` is the strictest policy Codex still has and `untrusted`
  was stricter, so the rewrite loosens what the user asked for, and it is taken because the alternative is a
  session that cannot start.
- **The audit compares the choices against the CLI's own declaration** (`auditChoices` in
  `scripts/managed-flags.js`, wired into all five help checks). Which flag and value each choice produces is
  DERIVED by running `buildLaunch`, like the flag set beside it. Only a machine-readable enum is read — clap's
  two spellings and commander's `(choices: …)`; a description SENTENCE is not parsed, because a list scraped
  out of prose either invents a dead value or hides a real one. A field whose CLI only writes prose goes in
  that script's `CHOICES_NOT_ENUMERATED` with its reason, and a stale entry fails.

**Options cascade PER OPTION**, and every level stores only what it marked as set:
`backend default → global → project → template`. Without that marker, "not set" cannot be told from
"deliberately empty / off", and an option whose default is ON could never be switched off. The
Configure dialog sits on top as a per-session override; its markers start ticked, so opening it and
pressing Start changes nothing.

## Adding or changing one → run `npm test`, then check the siblings

`test/backend-parity.test.js` asserts the properties every backend must share (an availability probe;
an honest `supportsFork`; all three identity hooks if it names its own sessions; a versioned
incremental parser). It exists because the same defect got fixed in one backend four separate times
while its siblings quietly kept it — **fix a backend, check its siblings**.

## Session data sources

`~/.claude/projects/**/*.jsonl` via `src/session/derive-project-path.js`,
`src/workers/scan-projects.js`, `src/index/session-cache.js`,
`src/session/session-transitions.js`, and Claude's own readers in `src/backends/claude/`
(`session-reader.js`, `store-indexer.js`).

Store roots are overridable per backend (`SWITCHBOARD_STORE_<BACKEND>`), and where the CLI *writes*
is a separate thing (`cliHomeEnv`) — see `docs/ai/running-and-data.md`.

**A scan reporter feeds `noteStoreProject` both `newestAt` and `startedAt`.** A reader that cannot tell the start
answers `null`, never the recency, or a removed project comes back by itself (#575).
One that passes only a recency makes a removal permanent for its backend. Grep `noteStoreProject` for the reporters.

**Project identity and the acts on a project** (add, hide, remove, delete): `.claude/rules/projects-and-servers.md` and
`docs/specs/10-project-registry.md`.
