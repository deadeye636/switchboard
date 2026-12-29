---
paths:
  - "src/session/**"
  - "src/backends/*/index.js"
  - "src/backends/parse.js"
  - "src/backends/scan.js"
  - "src/backends/turn-text.js"
  - "src/backends/flow-*.js"
  - "src/backends/*change-events.js"
  - "src/backends/git-command-events.js"
  - "src/backends/*/flow-*.js"
  - "src/backends/*/change-events.js"
  - "src/backends/*/turn-digest.js"
  - "src/backends/*/parser.js"
  - "src/backends/*/reader.js"
  - "src/backends/claude/*-reader.js"
  - "src/backends/claude/folder-parse.js"
  - "src/backends/claude/store-indexer.js"
  - "src/backends/claude/live-agents.js"
  - "src/backends/claude/session-owner.js"
  - "src/backends/claude/startup-prompt.js"
  - "src/backends/pi/resume-cwd.js"
  - "src/app/live-owners.js"
  - "src/app/session-changes*.js"
  - "src/app/session-flow.js"
  - "src/app/terminal/missing-cwd.js"
  - "src/app/terminal/spawn.js"
  - "src/shared/flow-*.js"
  - "src/workers/flow-worker.js"
  - "src/backends/index.js"
  - "src/backends/capabilities.js"
  - "src/backends/codex/thread-names.js"
  - "src/backends/codex/shell-calls.js"
  - "src/backends/pi/active-branch.js"
  - "src/backends/claude/config.js"
  - "src/db/session-name.js"
---

# What a backend reports about a session

The rules for the whole area are in `.claude/rules/backends.md`.

## The session flow is a hook PAIR, and its reader runs in a worker (#826, spec 46)

`sessionFlow(row)` + `readSessionFlow(sources, opts)`, answered by every backend (`() => null` to decline: Hermes and agy;
`test/backend-parity.test.js` pins the pair and the `sessionFlow` capability row). The two halves live in different processes,
and that split is the rule:

- **`sessionFlow(row)` runs in main, on demand** (only when a Flow tab opens, never from the scan, the watcher or a list
  projection), so it does **no filesystem work**: it joins the transcript path through `transcriptPathFor` and answers the
  capabilities, the limitations and the `sources` a worker needs (`singleFileFlowAnswer` in `src/backends/flow-hook.js`). A
  backend whose answer would need a stat or a readdir makes the hook async instead. `flow-hook.js` requires nothing.
- **`readSessionFlow` is the reader, required LAZILY inside the hook** and run in `src/workers/flow-worker.js`: no Electron,
  no database, no synchronous fs, and the registry must not load a reader (`test/flow-snapshot.test.js`). It answers one
  neutral `FlowSnapshot` (`src/shared/flow-snapshot.js`), bounded by the shared primitives in `src/backends/flow-lines.js`.
- **The capability and limitation data is a module of its own per backend** (`<backend>/flow-capabilities.js`), read by both
  halves, so the descriptor and the reader cannot disagree.
- **What is shared, and what stays in the folder.** The matcher (`src/backends/flow-patterns.js`) and the destructive-command
  list (`src/backends/flow-command-patterns.js`) are shared: `rm` and `git` are command-line language, not a transcript format.
  How a backend FINDS a command, and every flag it derives from its own format (a hook block, a guardian verdict, a gate
  refusal), stays in `<backend>/flow-flags.js` (reflex 5).
- **A driver and a template forward the pair** (`profileToDescriptor`; claude-native and pi-native resolve through their
  owner's reader). A profile reaches the worker by its BASE backend's id, because the worker's registry holds the built-ins only.

## What a session changed: `reportsChanges` and a neutral accumulator (#870, spec 47)

A descriptor declares `reportsChanges` (`true`, or `false` with a comment naming why; the capability row `sessionChanges` says
`yes`, `limited` or `no`, and a `limited` answer says which half is missing). `test/backend-parity.test.js` pins every backend; a
driver and a template forward their owner's / base's answer. The core never calls a hook per transcript line: it reads
`row.changes`, which a parser fills or leaves absent.

- **`src/backends/change-events.js` is the shared accumulator** (requires nothing): edits per path, commits, pushes, a bounded
  pending-call map so a call counts only when its result arrives without an error, and the caps with `truncated`.
- **`src/backends/git-command-events.js` is git's own language**, shared for the same reason as `flow-command-patterns.js`: it finds
  `git commit` / `git push` in a command string (through `splitSegments`) and reads the SHA, subject and push outcome from the
  output. A Codex `bash -lc` payload goes in as the script itself, not the joined argv.
- **`<backend>/change-events.js` is the only place that knows the backend's tool names and result shape** (Claude, Codex, Pi).
  Hermes and agy decline. A shape nobody measured is not guessed (`docs/backend-formats.md`, "File edits, commits and pushes").
- **`position` is the one ordering key:** a byte offset of the transcript line for file backends, the message id for a store
  backend. It is comparable only inside one session id. The Claude loops take it from the buffer, not from a per-line
  `Buffer.byteLength`.
- **A parser that starts or changes what it emits is bumped with the other reporting parsers** (`.claude/rules/db.md`).

## A session's name: `customTitle` or `aiTitle`

A parser puts a title into `customTitle` only if it may compete with the name given in the app: Claude's `/rename`, Pi's `/name`. The scan
weighs the two (`src/db/session-name.js`, #961). A generated one goes into `aiTitle`, which never becomes the name. Two titles go into the
summary on purpose and claim no name: a Codex thread name, although the user gave it, and Hermes' `title`.

## The session's text per turn: `reportsTurns` and `row.searchTurns` (#951)

A descriptor declares `reportsTurns` (`true`, or `false` with a comment naming why; pinned in `test/backend-parity.test.js`, a
driver forwards its owner's answer and a template its base's). A reporting parser (all five) puts
`searchTurns: { from, base, through, turns }` on **every** row: **replace every turn numbered `from` or higher with these**. `from: 0,
base: 0` is a full report and always applies. Any other applies only if `base` is the stored `through`; if not, a report was missed and
a full read is due. So a row with nothing new carries an EMPTY report (`turns: []`), never no field. It is the only text the search has of a
session (`.claude/rules/db.md`, "A scan's writes"): what a parser leaves out of it nobody finds.

- **`keepOldSearchText(text)`** says what to keep of the search text an older version stored, for a session whose transcript is gone; every backend
  answers it (`''` where tool output cannot be told apart).
- **`src/backends/turn-text.js` is the shared accumulator** and knows no format. The parser feeds it each complete line through the
  `messageOf` of its own `turn-digest.js`, required on first use because the digest requires the parser. Do not read the format a second time.
- **A digest says how many turns open before its first message** (`digestOf` / `digestOfTail` there): `opened`, counted from the session's start or from the turn at
  `since`, or `null` when no prompt was read. `readSession` numbers its turns by it and answers `n: null` for `null`; never put a guess there (spec 35).
- **It keeps the open turn and what closed since the last report, nothing older.** So `forceChanges` reads the file in full once
  turns were reported. A row the store never takes (removed project, two files of one id) would cost that on every scan:
  `createFullReadGate` lets it happen once and then passes `turnsAsDelta`. Keep both in a new scan loop, and ask the gate only for a
  file that is read: asked before the unchanged-file skip, two files of one id are read in full on every scan.
- **Call `report()` only for a row that is handed on**, it counts as sent.
- **A change to `messageOf` or to the turn rule bumps the parser** (`.claude/rules/db.md`, "Bump a parser").
- **A long report is stored in pieces** (`splitReport`); `to` names a piece's last turn, and `through` is empty until the last one.
- **A Claude row names its transcript in `source`** (not stored), the others in `filePath`: that is whose text the index holds.
- **Where the past can change (Pi, Hermes, agy) `diffTurns` compares** the turns with a hash per turn sent before. `through` is then a
  hash over all turns (a string), not a place: a rewind or an answer rewritten in place can leave the place as it was. Such a report
  may have no turns and still take some away; "nothing new" is `through === base`, never `turns.length === 0`.
- **A store without byte offsets goes through `readStoreTurns`**: it reads from the open turn on, if count, last id and size of the
  lines before it are unchanged. A read that failed answers a gap by itself (`base: 'unread'`), never an empty session.
- **A db store's memo and gate** are `_dbReadState` and `dbFullReadGate` in `src/backends/parse.js`, bounded like the files' own.

## A session whose folder is gone: `resumeCwd` (#862)

A CLI that asks its own question about it (Pi 1.5.2: Continue, Fork or Cancel) cannot be answered by a terminal that is not looking or a pipe. The descriptor
declares `resumeCwd: { read(file), continueIn({ file, storedCwd, cwd }) }`; `app/terminal/missing-cwd.js` decides "gone" (network paths of unknown shares are never touched) and runs the
continue, the spawn path refuses with `cwdGone` and the renderer asks. A fork is the backend's ordinary `supportsFork` path. A backend that declares nothing is not asked; a template forwards it. Spec 30 has the measurements.

## A session of another account: `resumeAccount` (#927)

The same shape for a CLI that stops at "this session belongs to another account" (Claude: a terminal dialog that fires
no hook and no OSC 9, so the tab only says Running; over a pipe the same stop is rolling out). The descriptor declares
`resumeAccount: { async check({ file }) → { foreign } | null, launchEnv }`. `app/terminal/spawn.js` asks it on a resume
and on a fork, bounded by `ACCOUNT_CHECK_MS`, with the environment the app and the backend give the CLI (so a
`CLAUDE_CONFIG_DIR` there names the login compared), and treats a throw, a timeout or `null` as "launch as before". A
foreign launch is refused with `accountMismatch` (`fork` says which kind) and the renderer asks: a resume through
`showAccountMismatchChoice` (Continue retries with `accountChoice: 'continue'`, Fork forks with `accountChoice:
'fork'`), a fork through `confirmForeignFork` in `launchNewSession`. Only a launch with the matching answer carries
`launchEnv`: the owner's decision is that the switch is sent on an explicit choice per launch, never as a default and
never silently (#927 E4), and that holds for a fork too, although the copy is what the CLI itself would offer. The
check reads on the launch path, so it is async-only and bounded. Left unasked: a login the check cannot read (an API
key, a timeout, a template's own `CLAUDE_CONFIG_DIR`), where the CLI's own dialog still waits and the tab says Running.
Claude's reading and the measurements are in `src/backends/claude/session-owner.js` and `docs/backend-formats.md`;
claude-native and a template forward the hook.

## A question the CLI asks at start that nothing reports: `startupPrompt` (#935)

When the app cannot answer a start question for the user (Claude's "Adding a new directory" for an untrusted
`--add-dir`: no variable or flag answers it, and trusting the folder on the user's behalf was ruled out), it says the
session waits. The descriptor declares `async startupPrompt({ options, env, cwd }) → { promptKind, folders } | null`;
`app/terminal/spawn.js` asks it for a TERMINAL launch only, with the launch's own options, folder and FINAL
environment (a frozen copy taken after the user's and a template's layers, so a Claude home they name is the one read),
never awaits it on the spawn path, and once the session exists delivers `{ kind: 'waiting', prompt_kind }` through
`ctx.deliverBindSignal`, the path a binding's `waiting` edge takes. So the attention rules hold as they are: a focused
tab gets the caption across its terminal (#615), a tab the user is not looking at gets "Needs you" in the inbox, and
looking at it settles the flag. Claude answers it from the trust rule of `describeProjectTrust` (`claude/startup-prompt.js`);
claude-native declares nothing, because `-p` starts with the folder. A template forwards the hook. A wrong "waiting"
on a running session is worse than a missed one, so the hook fails toward silence: it answers nothing off Windows (only
measured there, and the rule has no parents elsewhere) and nothing for a network path, which the rule's synchronous
real-path walk would otherwise touch on the main thread (#780).

## "Is something else already running this session?" is THREE hooks (#172, #607)

`liveOwnersCached()` reads a cache and **never spawns**; `refreshLiveOwners()` is the one that costs a
child process. The split is what lets the spawn path ask on the click for free — only Claude declares
them (`claude agents --json`, ~0.4 s), and a backend that cannot answer declares neither and keeps
today's behaviour. `app/live-owners.js` polls, filters out sessions **this app** is running (ours is not
"elsewhere") and broadcasts; the sidebar marks the row, the spawn path asks before opening a tab.

**The third is `liveOwnerStopTarget(owner)` (#607): WHICH process may be ended to free this session.** It
answers a pid or `null`; the core does the killing (`sessionShutdown.stopForeignPid`, the same
`taskkill /T` the quit uses), so no part of how a process dies lives in a backend folder and no part of
which process may die lives in the core. A backend that does not declare it offers no button, which is
every backend but Claude today.

Three things about it that were paid for:

- **It is the REPORTED pid and nothing else.** That pid is the leaf of a chain — `claude daemon run`
  spawns a `--bg-pty-host`, which spawns the process holding the session — and walking up it to take the
  daemon is the obvious next thought. Measured: killing the leaf took the host and the daemon with it (a
  `--origin transient` daemon belongs to one agent and exits when it has none), the session left
  `claude agents --json` at once, and the other background agents were untouched. Walking parents would
  in another shape have found a daemon hosting sessions nobody asked about.
- **`stopTargetFor` in `app/live-owners.js` is the ONE asker**, and the poller and the spawn guard both
  go through it. They stamp `canStop` onto the same owner from two different modules, and the dialog they
  both open would otherwise offer different buttons depending on which route caught the conflict — which
  is exactly the defect #606 had just finished fixing one field along.
  **It also asks whether the process still EXISTS** (`process.kill(pid, 0)`, one syscall), because a pid
  out of that list can be a minute and a half old — a 45 s poll over a 60 s cache — and a button offering
  to end a process that exited yesterday describes nothing. That is not a guarantee and is not treated as
  one: `stopOwner` asks the question again at the press, and there it deliberately asks only whether the
  backend can NAME a process (`requireAlive: false`), because "names nobody" and "names one that has
  since exited" are a refusal and a success and a helper collapsing both to `null` reports the first for
  the second.
- **The renderer names a SESSION, never a pid.** `live-owners:stop` looks the owner up in main's own
  published snapshot and asks the descriptor for the pid. A window that could name one would make the
  IPC surface "kill anything you like".

Three things that were paid for once each:

- **The cache TTL must be LONGER than the poll interval.** At 15 s against a 45 s poll the guard was
  unreachable for two thirds of every interval — measured, with a real resume spawning anyway. Both
  constants carry a note pointing at the other.
- **The list is not a verdict.** A background agent listed as `blocked` resumed perfectly well. It says a
  process is *associated* with the session, so the app asks (fork / resume anyway / cancel) instead of
  refusing — a confident refusal of a session that was free is the worse failure.
- **The two entry shapes differ**: a background agent reports `state`, an interactive one has a pid and
  reports `status`. Normalise in the backend folder, never at the reader.
- **A kind says which keys an entry ALWAYS carries, not which it can only carry (#606).** A background
  entry turned up with a pid, a `status` AND a `state` — an agent this app had launched and left running,
  hosted under a `claude daemon run` process. So nothing reads the kind to decide whether to look for a
  pid, and the pid is named wherever there is one: the main process was withholding it while the
  renderer's own dialog showed it, which is two answers about one owner. Measured: killing that pid took
  the daemon chain behind it with it and freed the session, and left the other agents alone.
