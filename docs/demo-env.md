# Demo environment

A permanent, fully isolated demo you can relaunch at any time — realistic-but-fake sessions the app can be
shown against without ever touching real data.

```
npm run demo:start          # seed (idempotent) + launch, isolated
npm run demo:start -- --debug   # same, with DevTools on port 9222 (mirrors start:debug)
npm run demo:seed           # just (re)seed the stores, no launch
npm run demo:auth           # which CLIs are logged in in the demo home, and how to log one in for a LIVE session
```

`demo:start` also **enables every ready backend** in the demo's own settings (`scripts/demo-settings.js`,
run under Electron-as-node, the runtime the app opens the database with). A fresh install enables **Claude
only** — anything else is opt-in (#162) — which meant the seeded Codex and Pi sessions parsed fine and were
never scanned: `demo-beta` sat empty and `demo-mixed` showed one row of three (#244). The script is
idempotent and refuses to run unless `SWITCHBOARD_DATA_DIR` points inside the demo tree, so it can never
touch a real install's settings.

## What is isolated

Everything the demo run reads or writes lives under `SWITCHBOARD_DEMO_DIR` (default `C:/temp/switchboard`).
`demo:start` sets **seven** env vars before boot:

| Env var | Points at | Isolates |
|---|---|---|
| `SWITCHBOARD_DATA_DIR` | `<demo>/data` | the app's own `switchboard.db` |
| `SWITCHBOARD_USER_DATA` | `<demo>/userData` | Electron userData / Chromium cache — and its **own** single-instance lock, so the demo coexists with a normal `npm start` dev run instead of being refused by it |
| `SWITCHBOARD_STORE_CLAUDE` | `<demo>/stores/claude/projects` | Claude's projects store |
| `SWITCHBOARD_STORE_CODEX` | `<demo>/stores/codex/sessions` | Codex' date-bucketed rollouts |
| `SWITCHBOARD_STORE_PI` | `<demo>/stores/pi` | Pi's sessions, plus an isolated Pi agent config/trust dir at `<demo>/stores/pi-agent` |
| `SWITCHBOARD_STORE_HERMES` | `<demo>/stores/hermes` | Hermes' `state.db` home |
| `SWITCHBOARD_STORE_AGY` | `<demo>/stores/agy` | agy's conversations |

So the demo never reads or writes `~/.claude`, `~/.codex`, `~/.pi`, or the real `~/.switchboard` /
`~/.switchboard-dev`. Point the base elsewhere with `SWITCHBOARD_DEMO_DIR=<path>`.

## Live sessions in the demo (#241)

Those seven variables move where **Switchboard looks**. They do not move where **a CLI writes** — each CLI
resolves its own store from its own variable — so a session actually *launched* from the demo used to land
in the user's real store, invisible to the instance that started it. That is fixed by a descriptor hook:
each backend declares its CLI home variable (`cliHomeEnv()`), and the spawn path merges the answer into the
session's environment. It sits **below** the user's and a template's env, so an explicit variable of yours
still wins.

| Backend | Variable the demo sets | Effect |
|---|---|---|
| Claude | `CLAUDE_CONFIG_DIR` = `<demo>/stores/claude` | transcripts, plans and global memory land in the demo |
| Codex | `CODEX_HOME` = `<demo>/stores/codex` | rollouts, `session_index.jsonl`, `config.toml` |
| Hermes | `HERMES_HOME` = `<demo>/stores/hermes` | its `state.db` home |
| Pi | `PI_CODING_AGENT_SESSION_DIR` = `<demo>/stores/pi`, `PI_CODING_AGENT_DIR` = `<demo>/stores/pi-agent` | sessions plus Pi config/trust land in the demo |
| agy | *(none)* | agy has **no** env var for its store, so its writes cannot be isolated — an honest gap, not a silent one |

**Which instructions a demo Claude session reads (#926).** Only the demo store's own: `<demo>/stores/claude/CLAUDE.md`
and what it imports, plus the project's files. Your global `~/.claude/CLAUDE.md` and `~/.claude/rules` are **not**
loaded once `CLAUDE_CONFIG_DIR` is set, on every Claude version measured (2.1.340 and 2.1.352), because the demo
projects lie outside your home. For an isolated instance whose project lies **inside** your home the versions differ:
2.1.340 walks up from the project, reaches your home and loads `~/.claude/CLAUDE.md` and `~/.claude/rules` as the
memory of a parent folder (without the files those import); 2.1.352 skips your home's `.claude` there too. The
changelog puts that change in 2.1.347 and calls it breaking. `docs/backend-formats.md` (Claude) has the
measurement.

**Giving a demo session your global instructions (#938).** Settings → Backends → Claude → Integrations has "Your global
Claude instructions". The field is there only in an isolated instance, and it applies from the next session start:

| Level | What the session reads | Where Claude's edits land |
|---|---|---|
| **Off** (default) | only the demo store's own instructions | the demo store |
| **Read** | also your `~/.claude/CLAUDE.md` and rules | Claude's edit tools are refused under `~/.claude` |
| **Shared** | the same as Read | your real files, the rules folder included |

Before each Claude launch Switchboard brings the store to that level:

- `CLAUDE.md` gets a marked block with the import lines. Text of your own around it stays.
- `rules/switchboard-global` holds copies of the rules an import would change (one with a `paths:` header loads always
  once it is imported). An edit Claude makes there is lost at the next launch. Under Shared the same name is a link to
  your real rules folder.
- `settings.json` gets the entry `Edit(~/.claude/**)` under `permissions.deny`, for Read only.
- A store whose `rules` folder is a link of your own is left as it is, and a `CLAUDE.md` or `settings.json` that is a
  link is not replaced. The log says so (`[global-instructions]`); remove the link to use the setting.
- `.switchboard-global-instructions.json` records which of these Switchboard added. Off takes back those and nothing else.

A rule file you add or change while a session runs reaches it with the next launch. Under Shared, new rule files are in
the linked folder at once, and Claude decides when it reads them.

Read stops the edit tools, not a shell command, and a session in Restricted mode ignores `settings.json` and so the
refusal. Shared means a test in the demo can change the instructions every Claude session on your machine reads. Set it
back to Off and start one session before you delete a demo store by hand: that removes the link to your real rules.

**The login.** Credentials live in the CLI's home, so an isolated home starts out logged out. The demo gets a login of
its own, made once per CLI and kept until that home is deleted:

- `npm run demo:auth` lists which CLIs are logged in in the demo home.
- `npm run demo:auth -- claude` (or `codex`, `hermes`, `pi <provider>`) runs that CLI's own login there, in your
  terminal. Claude, Codex and Pi open the browser; Hermes asks for its provider and model (`hermes model`),
  after the script has set `auth.adopt_external_logins` to `false` in the demo's Hermes config: by default Hermes borrows
  and refreshes the logins of Claude Code and Codex when it has none of its own. For Claude
  the script also marks the first-run wizard as done, or the first session would wait at the theme question.

**Never copy a credential file into the demo.** The script did that until December 2026. A login holds a refresh token
that the CLI exchanges for a new one, so the copy and the original log each other out: a turn in the demo can end the
login you work with. If a copy is still in a demo home, delete the file. Do not run the CLI's logout on it, because that
may end the original's login too.

**Hermes writes an `auth.json` of its own on first start** (#427), with the right shape and no `active_provider`, so the
report reads that field and not whether the file is there. A demo Hermes that never went through `demo:auth -- hermes`
still borrows your real Claude Code and Codex logins, so do that before a live Hermes session.

**Hermes also starts SLOWLY in a cold home** — minutes, not the ten to fifteen seconds the terminal's own
startup hint promises: a fresh home downloads model caches and runs plugin discovery before the TUI
appears at all. Hermes 0.23 measured **~5.5 minutes, once per home**, even with a pre-copied `installs/`
folder (611 MB) — it builds its own dependency environment — and it then asks a first-run telemetry
question the first session has to answer. Nothing here copies those dependency folders: the wait is the
price of an isolated home, and the 10-15 second hint describes a home that has already run. Hermes 0.23 also
starts one gateway daemon per home, which idles out about 10 minutes after its last client, so a demo home
leaves a process behind for that long. See `docs/ai/driving-the-app.md`; a check taken too early reads exactly like a session
that will never come up, and that mistake has been made here twice.

**Everything that writes into Claude's home follows the override too** — it is not only the transcripts.
The MCP IDE bridge's lock files, the attention hook's `settings.json` patch and the Projects
admin's `.claude.json` reader/writer all resolve their paths from `SWITCHBOARD_STORE_CLAUDE`. Before #241
each of those still pointed at the real home, so a demo instance scanned the user's real projects, wrote
into their real `~/.claude/commands`, and showed their real project catalogue in a window that promises it
touches nothing real. `test/store-isolation.test.js` is the guard.

**Known gaps, on purpose:**

- **Usage/quota is the real account's.** `src/backends/claude/usage.js` reads the CLI home from Switchboard's
  OWN environment, and the isolated home is only ever handed to the spawned session — so the status bar and
  the Usage panel show real quota even in the demo. Read-only, and the alternative (an isolated home with no
  usage history) shows nothing at all.
- **The demo never starts an AGY usage probe.** `SWITCHBOARD_STORE_AGY` isolates Switchboard's scanner but
  cannot move agy's own home, so a background probe would escape the sandbox. It also skips the legacy
  Google fallback: AGY usage is neutral “limits unavailable” in an isolated run, never a live-account test.
- **agy cannot be isolated.** Its CLI has no env var for its store, so a demo-launched agy session writes to
  the real `~/.gemini/antigravity-cli`. Its descriptor declines the hook rather than pretending.
- **…and in the demo agy's RESOURCE list is empty — that is the isolation, not agy.**
  `SWITCHBOARD_STORE_AGY` names the *conversations* directory, and `src/backends/agy/resources.js` derives
  agy's home and Gemini's home from it by going two levels up. Under the real layout those two levels land
  exactly right; under the override they land on the shared store folder and the demo root, where none of
  the files it looks for exist. Measured against the real stores it lists the global instructions, both
  `settings.json`, `builtin/`, `implicit/` and `knowledge/`; in the demo it lists nothing at all. So a check
  run there answers "agy exposes no resources", which is wrong about agy and right about the sandbox — and
  it has already been reported once as a defect in the resource list. Nothing leaks either way: the only
  failure direction is showing too little, and `openResource` opens only what was listed.
- **One shipped DB migration reads the real `~/.claude/projects`** (`src/db/migrations.js`) to backfill
  project paths. A migration is append-only and must never be edited once shipped, so it stays as it is —
  read-only, and its result is dominated by the `session_cache` rows it seeds from.
- **A `/model` confirmed in a demo session changes the demo's default.** The CLI saves the choice as `model`
  in `<demo>/stores/claude/settings.json`, so later demo sessions and the context-fill resolver read it.
  Remove the key after a measurement.

## Leave the demo clean after a test

Every click test leaves something behind, and the next test inherits it. Tabs and running sessions are
saved for a restart, so a demo that was not cleaned up relaunches every session the last test opened —
seven CLI processes at one start is what that looked like — and each of them writes its transcript, raises
attention and moves the sidebar while you are trying to test something else. A rule or a setting written
for one measurement keeps shaping every later one: an `ask: ["Bash"]` rule left in the demo's Claude
settings made every Bash call ask with no "for this session" button, which then read like a defect of the
approval card.

So at the end of every test run, and before handing the demo to the next one:

1. **Stop every running session and close every tab.** In the renderer (`node scripts/drive-app.js eval`):
   for each id in `activePtyIds`, add it to `userStoppedSessions` and call `window.api.stopSession(id)`; then
   `destroySession(id)` for each key of `openSessions`. Clear the pane layout too
   (`localStorage.removeItem('paneTree')`), or its dormant tabs come back.
2. **Quit cleanly, not with `npm run stop:dev`.** Closing the main window (`window.close()`) runs the unload
   that saves the now empty set of open sessions; a kill keeps the old one. Start once more and check the log:
   no `[spawn]` line after the boot means nothing was restored.
3. **Take back what the test wrote into the demo's CLI homes:** permission rules and a `model` key in
   `<demo>/stores/claude/settings.json`, a trust entry added for a scratch folder. A measurement
   that needed its own home deletes that home afterwards.
4. **Remove scratch folders the test created** under the demo directory (a repro copy of the app, a
   measurement working directory). The sessions a test wrote into the stores may stay: they are ordinary demo
   history, and the sidebar is meant to hold plenty of it.

A test agent's prompt says this too — an agent that finishes without cleaning up leaves the mess to the next
run, which is where it was found.

## What is seeded

`scripts/seed-demo.js` writes valid, minimal transcripts for the **file** backends (Claude, Codex, Pi).
Each project is a working dir under `<demo>/projects/<name>/` with a `README.md` + `CLAUDE.md` + `AGENTS.md`
(so the project's Instructions page has content), plus its sessions in the backend stores. The **standard test projects** —
a fixed base so a scenario is always reproducible:

Where the order or the age of sessions is part of the scenario, the seed also stamps each file's
**mtime** from that same fixed base — the sidebar sorts and ages on the mtime, not on the timestamps
inside the transcript, so seeding content alone leaves the order down to whatever the copy did.

| Project | Sessions | What it exercises |
|---|---|---|
| **demo-alpha** | Claude ×2 (the 2nd a **fork** of the 1st) + Pi ×1 + the **showcase** session; the 1st Claude session has **3 subagents** (general-purpose, explore, review) | the lineage "▶ earlier" thread; a Claude+Pi project; the **subagent** rows, their type colours and the row-layout setting (#230/#231) |
| **demo-beta** | Codex ×1 | a single-backend, non-Claude project (badge + provenance) |
| **demo-mixed** | Claude + Codex + Pi (one each, same project) | multi-backend badges + mixed provenance in ONE sidebar group |
| **demo-chain** | Claude ×3, a three-deep fork chain (C forks B forks A) | a **deeper** lineage thread — the head folds "2 earlier" |
| **demo-older** | Claude ×18, one per hour walking backwards; ranks 11, 13 and 15 carry 2 subagents each | the **"+ N older"** fold — more sessions than the visible limit, with subagents BELOW the fold (#249). Set "Hide sessions older than (days)" to 0, or all 18 fold at once: they are older than the 3-day default |

To add a standard project, extend `IDS` and the seed blocks in `scripts/seed-demo.js` and add a row here.
Keep transcripts valid against the real parsers — seed to a scratch dir (`SWITCHBOARD_DEMO_DIR=<tmp>
node scripts/seed-demo.js`) and parse the result through `src/backends/<id>/` before relying on it.

- **Hermes and agy stores are created empty on purpose** — no `state.db`, no `.db` files. An absent/empty
  store must degrade gracefully; the seed does not fabricate a SQLite schema for them.
- **Idempotent.** Timestamps come from a fixed base constant and ids are fixed, so every run lands on the
  same paths — an existing file is never overwritten. Rerun `demo:seed` freely; hand-edits to the demo
  transcripts survive.

### The showcase session

Every seeded transcript above is two lines long: enough to be indexed, nothing to read. `demo-alpha`
therefore also gets **one** full Claude turn sequence — thinking blocks, `tool_use`/`tool_result` pairs,
a multi-turn exchange and a closing summary — so the transcript viewer has something to render. It is
the newest session in the project, so it sorts to the top of the sidebar.

The work it describes is the same work the seeded git repository is left in the middle of, so the
transcript, the changes window and the task list all tell one story.

### Git repositories

`demo-alpha` and `demo-mixed` are real git repositories with a first commit and then a deliberately
dirty working tree — modified, staged, untracked, renamed and deleted files — because the VCS glyph,
the branch badge and the changes window (#277) have nothing to show without one. The commit is made
with an explicit demo identity (`Switchboard Demo`), never the machine's git config: the demo tree is
screenshot material for a public README, and the committer is the one piece of personal data git
would otherwise put there without being asked.

A project that already has a `.git` is left alone, like every other file in the seed. To rebuild one,
delete its `.git` and rerun `demo:seed`.

### Worktrees

A worktree is a sub-unit of its project — it inherits the project's settings (#593) and is visible whether
or not it has sessions (#594). Both shipped; `demo-idle` below is the fixture for the second.
The model is in `docs/specs/10-project-registry.md`. None of that could be looked at here,
because the seed built five projects and no worktree at all: every question about nesting, inheritance
and visibility had to be asked against somebody's own development checkout. `demo-alpha` now carries
five shapes.

| Shape | Where | What it is for |
|---|---|---|
| **demo-feature** | `<alpha>/.claude/worktrees/demo-feature` | the ordinary case — a worktree with sessions, nested under its project |
| **demo-hotfix** | inside `demo-feature`'s own worktrees directory | a worktree of a worktree; it hangs from the project beside its own parent and reads `demo-feature / demo-hotfix` (#586) |
| **demo-idle** | `<alpha>/.claude/worktrees/demo-idle` | a worktree with **no** sessions — it gets its row from the disk pass (#594), carrying the header's new-session, hide and delete buttons and the VCS glyph, with an empty session list under it |
| **demo-stale** | `<alpha>/.claude/worktrees/demo-stale` | a plain directory git has never heard of — only the path spelling calls it a worktree, and #594's walk therefore gives it no row |
| **demo-alpha-detached** | `<demo>/projects/demo-alpha-detached` | a real worktree outside the conventional layout: git calls it one, the spelling does not |

The last two are a pair on purpose. They disagree in opposite directions, which is what makes them the
test of whether the app should keep answering "is this a worktree" from the path alone.

`demo-alpha` also carries a project-level override — `planDir` and `handoffDir`, written by
`scripts/demo-settings.js` — which runs as part of `demo:start`, **not** `demo:seed`: that one writes files and
never touches the database. Inheritance is invisible when the parent overrides nothing, so open the plan or
handoff prompt in the project, then in `demo-feature`, and compare the directory each one names.

`.claude/` goes into the repository's shared `info/exclude` rather than a committed `.gitignore`. The
seed leaves an existing repo alone, so a tracked ignore file would never reach a demo tree that is
already seeded, and the untracked worktree directories would then turn up as rows in the changes window.

All five need `git` on PATH. Without it `seedRepo` builds no repository and the worktree block returns
nothing — the rest of the seed still stands.

## What is seeded into the DATABASE

Tags, tasks, project display names and the activity history are rows in `switchboard.db`, not files,
so `seed-demo.js` cannot write them. `scripts/demo-content.js` does, on the same Electron-as-node trip
`demo-settings.js` takes, and with the same guard:
it refuses unless `SWITCHBOARD_DATA_DIR` points inside the demo tree.

| What | Why it is there |
|---|---|
| **Display names** — *Alpha Service*, *Beta API*, *Mixed Stack*, *Chain Migration*, *Legacy Archive* | without one, a project renders as its full working directory, so the sidebar is five truncated paths that all begin with the same prefix |
| **Project and session tags** | the filter bar needs both namespaces to show what the two glyphs mean. `demo` is deliberately *both* a project tag and a session tag — the same word in two vocabularies is two tags |
| **Tasks** | one of each scope (project, session, message) and each status, so the list, the badges and the captured quote all have something to render |
| **Activity metrics** | the Stats page reads `session_metrics`, which the scanner derives from a transcript — two-line transcripts left every chart an empty grid with a legend under it |

The metrics are synthetic but deterministic: every number comes from a hash of the session id and the
bucket index, and the buckets cluster into runs of nearby weekdays rather than scattering, because
scattered buckets produce the heatmap of a cron job rather than of somebody working. Unlike the file
seed they are relative to **today** — a heatmap seeded to a fixed date drifts out of its own window
within weeks and shows nothing again.

**Idempotency is per block**, not for the script as a whole: display names, tags, tasks and metrics
each test for themselves. A single "did this ever run" flag meant a block added later never ran at all
on an already-seeded demo. The metrics block needs its own marker setting (`demo:metricsSeeded`),
because the scanner writes to that table too — "the table is empty" is only true before the first scan.
