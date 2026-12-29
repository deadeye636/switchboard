# CLAUDE.md

Guidance for AI agents working in this repository. Keep changes minimal and match surrounding style.

## What this is

Switchboard — an Electron desktop app to browse, search, launch, and monitor coding-CLI sessions
(Claude, Codex, Hermes, Pi, agy — Claude, Codex and Pi also driven over a pipe, without a terminal) across
projects. `README.md` has the user-facing feature list.

## Read this first

Before you touch an area, read its path-scoped rule file. A large area has more than one: the file named here opens with a table of the narrower ones.

| You are about to touch | Read first |
|---|---|
| `src/main.js`, `src/app/**`, `src/watch/**`, `src/preload.js` | `.claude/rules/main-process.md` |
| `src/renderer/**`, `src/shared/**` | `.claude/rules/renderer.md` |
| `src/db/**`, `src/index/**`, `src/workers/**`, `src/perf.js` | `.claude/rules/db.md` |
| `src/backends/**`, `src/session/**` | `.claude/rules/backends.md` (resource sharing between CLIs: `docs/specs/31-resources-from.md`) |
| `src/backends/*-native/**` | `.claude/rules/backends-native.md` + `docs/specs/32-claude-native.md` (Claude) / `docs/specs/30-pi-native.md` (Pi) / `docs/specs/49-codex-native.md` (Codex) |
| `src/projects/**`, `src/servers/**` | `.claude/rules/projects-and-servers.md` |
| `src/vcs/**` | `.claude/rules/vcs.md` + `docs/specs/15-vcs-status.md` |
| `test/**`, `scripts/**` | `.claude/rules/guards-and-scripts.md` |
| `docs/**`, `README.md`, `CONTRIBUTING.md` | `.claude/rules/docs.md` |
| handoffs / plans | `docs/specs/25-handoffs.md` + `docs/specs/20-plans.md` + `docs/specs/29-agent-side-conventions.md` |
| settings / welcome tour / session health | `docs/specs/26-settings-screen.md`, `27-welcome-tour.md`, `28-session-health.md` |
| document cards in the conversation view | `docs/specs/33-document-preview.md` |
| the session flow (Flow tab, its readers, the exports) | `docs/specs/46-session-flow.md` + the session-flow section of `.claude/rules/backends-sessions.md` |
| a feature with its own spec (MCP server, review, plugins, tasks, sidebar, instructions, idle maintenance, …) | its row in `docs/specs/README.md` |
| driving the app / performance | `docs/ai/driving-the-app.md` + `docs/ai/lessons.md` |
| running, data isolation, release | `docs/ai/running-and-data.md` + `docs/ai/release.md` |
| syncing with upstream / porting a change | `docs/ai/fork-and-porting.md` |

## The reflexes (strictly binding invariants)

1. **Commit after the behaviour is confirmed**, not when tests pass. Green tests are not a green light (`docs/ai/lessons.md`).
2. **On renderer change the click IS the test.** Run `node scripts/drive-app.js console` to catch runtime errors. Note: renderer reload does not reload `src/app/**`, and synthesized events do not match real user interactions.
3. **Migrations are append-only.** `migrations.length` IS the schema version. Parsers modifying stored field semantics must bump `PARSER_SCHEMA_VERSION` across all affected parsers in the same commit (`.claude/rules/db.md`).
4. **No new IPC handler in `src/main.js`** — place it in an `src/app/` module and bind in `src/preload.js` (`test/main-no-new-ipc.test.js`).
5. **No backend id or format outside its own folder.** Capabilities are descriptor hooks; never use `switch (backendId)`. Pre-#161 NULL records defaulting to `|| 'claude'` are grandfathered. Formatting and transcript grammar rules belong in backend descriptors, never renderer/shared helpers. `test/backend-integrations.test.js` finds an id; nothing can find a format, so that half is on you.
6. **No personal or local identifiers anywhere that leaves this machine.** No real names, emails, machines, or local paths (`<drive>:\...`). Use placeholders (`~`, `<project>`, `<user>`). `test/no-local-paths.test.js` catches this machine's account name, home and checkout parent; emails, other names and other paths are on you.
7. **English in every artifact** (code, tests, commits, issues, docs, rules). Sole exception: `docs/customizing-colors.md` (retained third-party guide).
8. **A new renderer control reuses existing styling.** Never ship an unstyled bare `<button>` or input element.
9. **Settings changes go into `docs/settings-reference.md`.** Applies to any added, renamed, or re-defaulted setting, `SWITCHBOARD_*` env var, or script.
10. **Prefer `execFile` and close a probe's stdin.** Avoid shell interpolation. Because `execFile` ignores `stdio: 'ignore'`, use `closeStdin(execFile(...))` from `src/backends/cli-probe.js` in `src/backends/**`, and `closeProbeStdin` from `src/app/terminal/shell-profiles.js` in `src/app/**`. **A bare program name never goes with a project as `cwd`:** Windows looks it up there before `PATH`, so a repository's own `git.exe` would run (`test/no-bare-exe-in-cwd.test.js`).
11. **Never `fs.writeFileSync` a file a CLI reads.** Always use `src/app/safe-write.js` (`writeTextFile`) for baseline checks, atomic rename, and EOL retention. Exemptions: `src/backends/rewrite-cwd.js` (per-line append) and ephemeral per-spawn files.
12. **One answer for where a project keeps its documents.** `src/app/convention-dirs.js` is the sole authority for handoff and plan directories. Lexical fallback rule lives in `src/shared/convention-dir-name.js` (`test/convention-dirs.test.js`, `test/convention-dir-name.test.js`).
13. **Path containment is decided on real paths.** For any answer that guards access, `src/app/path-containment.js` is the only way: checks canonical resolved paths before `fs.stat()`. Never guard with lexical string prefix matching. (A lexical answer as a MATCH, not a guard, is argued where it stands: `src/app/skill-delivery.js`.)
14. **Never strip comments with a pair of regexes.** Always use `test/helpers/strip-comments.js` (`test/strip-comments-shape.test.js`).
15. **Shared working tree: no git stash, reset, checkout -- or branch switch.** Tree is shared across parallel sessions. Inspect past revisions with `git show <ref>:<path>`. Commit only with explicit pathspecs (`git commit <path1> <path2>`), never `git add -A` or `git commit -a`.
16. **An issue is not law — check against concept before building.** Verify whether requirements still fit and confirm root causes independently. If building creates a new user flow or contract, state pros/cons and 2+ alternatives before proceeding.
17. **Never assemble `project:<path>` by hand for a cascading setting.** Use `settingsOwnerPath` (`src/shared/worktree-path.js`); `worktreeRootOf` for ownership; `worktreeLabelOf` for display names. A display name's write keeps the raw path on purpose. `test/worktree-path.test.js` guards the files it names, not all of `src/`.

## Backlog & workflow

Task board is GitHub Issues on `deadeye636/switchboard`:
- **Read:** `gh issue list` / `gh issue view <n>`. Rebuild local gitignored mirror: `node scripts/build-backlog.js`.
- **New task:** `gh issue create`. Issue body = requirement only. Plans, designs, and decisions live in issue comments.
- **Completion:** Comment with `git log main` commit refs + close issue.
- **Repo constraint:** Pinned to `deadeye636/switchboard` (`gh repo set-default`). Guard hook blocks pushing to read-only remotes or targeting `doctly`.

## Architecture map

All app code lives under `src/`, but for one native module:

| Area | What lives there |
|---|---|
| `src/main.js` | Composition root, `DATA_DIR`, module wiring, grandfathered IPC handlers. |
| `src/app/**` | Core subsystems (settings, terminal, vcs, window management, handoffs, safe-write, MCP, plugins and instructions inventory, idle maintenance, session flow and its exports). List the directory; `.claude/rules/main-process.md` maps it. |
| `src/preload.js` | The only IPC surface (`window.api.*`). |
| `src/shared/**` | Modules loaded by both main and renderer processes, with two named exceptions (`.claude/rules/renderer.md`). |
| `src/renderer/**` | Vanilla JS (no framework), morphdom, `@xterm/xterm`, CodeMirror via esbuild. |
| `src/db/**` | SQLite database façade (`db.js`), connection, schema, migrations, and one `*-store.js` per table family. |
| `src/index/**` | Cache layer (`session-cache.js`), `projects-view.js`, `worktree-dirs.js`, index writes and folder state, the step runner for scan writes (`steps.js`), the clients of the two worker threads. |
| `src/workers/**` | Scan, search and session-flow worker threads (`index-worker.js`, `scan-projects.js`, `search-query.js`, `flow-worker.js`) and their pure helpers (`reply-parts.js`, `scan-gate.js`). |
| `src/perf.js` | Timing primitive (`startTimer`). |
| `native/session-job/` | The app's own native module, Windows only (spec 60). The one piece of app code outside `src/`; `npm install` builds it. |
| `src/watch/**` | Store and project filesystem watchers, adoption, trigger watchers. |
| `src/backends/**` | CLI backend descriptors, registry (`index.js`), file-store, probe utilities, the session-flow readers and their shared primitives (`flow-*.js`). |
| `src/session/**` | Session transitions, lineage, clear-claims, project-path derivation, subagent tail and transcript, the launch-time backend overlay, turn view. List the directory. App lifecycle is `src/app/lifecycle.js`. |
| `src/servers/**` | MCP IDE bridge (`mcp-bridge.js`), the app's own HTTP MCP listener (`mcp-http.js`) and its tool groups (the `*-tools.js` files). |
| `src/vcs/**` | VCS provider registry, git provider (including the diff argv), porcelain-v2 status parser. Diff output is not parsed. |
| `src/projects/**` | Backend-neutral project registry and metadata. |

## Commands

- `npm test` — runs recursive suite (`test/**/*.test.js`) with 120s timeout, its temp files in a folder of its own that is removed afterwards. Targeted: `npm test -- test/a.test.js` (a bare `node --test` leaves its temp folders behind, #916).
- `npm run demo:start` — **default for dev/verify**: isolated demo instance against `C:\temp\switchboard`. Clean up after tests (`docs/demo-env.md`).
- `npm start` — bundles CodeMirror/PDF.js and launches Electron against real stores.
- `npm run start:debug` — launch with DevTools port 9222 open (`docs/ai/driving-the-app.md`).
- `npm run stop:dev` — stop this checkout's dev run (guard blocks global `taskkill /IM electron`).
- `npm run build:win` — build NSIS installer (`docs/ai/release.md`).
- `npm run backends:help-check` / `backends:changelog-check` — audit CLI flags and upstream changelogs (per-backend `<id>:help-check` and `backends:changelog-seen` beside them).
- `npm run upstream:check` / `upstream:seen` — compare against the upstream repo (`docs/ai/fork-and-porting.md`).
- `npm run demo:seed` / `demo:auth`, `npm run bundle`, `npm run build` / `build:mac*` / `build:linux` / `release` — the full list with what each does is in `docs/settings-reference.md`.

## Which database

- `npm start` (dev) → `~/.switchboard-dev/switchboard.db`.
- Installed app → `~/.switchboard/switchboard.db`.
- Sandbox / demo → `$SWITCHBOARD_DATA_DIR` (`docs/ai/running-and-data.md`).

## Logging

Three tiers via `electron-log`:
- `log.info`: Lifecycle edges and transitions (session spawn, subagents, hook signals).
- `log.debug`: Per-decision diagnostics while troubleshooting.
- `log.silly`: High-volume raw events (OSC spinner frames). Never put per-frame events in `info`/`debug`.
