# Development

Everything you need to build, run and package Switchboard from source. The [README](../README.md)
covers what the app *does*; this page covers working on it.

## Prerequisites

- **Node.js** 22.22.2 or newer in the 22 line, or 24.15.0 or newer (node-gyp 13, which `package.json` pins, asks for it; CI
  uses 22)
- **npm** 10+
- Platform build tools for the native modules (`node-pty`, `better-sqlite3`):
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`)
  - **Linux**: `build-essential`, `python3` (`sudo apt install build-essential python3`)
  - **Windows**: Visual Studio Build Tools with the Spectre-mitigated MSVC libraries — [`build-windows.md`](build-windows.md)
    has the current toolchain notes (node-gyp override, node-pty patch, the optional process-tree module)
- The app runs on **macOS 13 (Ventura)** or later: Electron dropped macOS 12 in Electron 44 (Electron's breaking-changes
  document, "Removed: macOS 12 support"), and Switchboard is on 45.
  `package.json` sets no `minimumSystemVersion` of its own; Electron's floor is the one that applies.

## Pinned packages below our own

`overrides` in `package.json` lifts packages that arrive through another one. The advisory pins can go when
`npm audit` stays clean without them; `node-gyp` stays.

| Pin | Why |
|---|---|
| `node-gyp`, `tar` | [`build-windows.md`](build-windows.md), section 1 |
| `brace-expansion@1`, `brace-expansion@2` | denial-of-service advisories, the last one GHSA-q2hr-2g5m-vwhr; it comes in through `minimatch` under electron-builder, whose packages pin the old lines |
| `js-yaml@4` | GHSA-2883-xcg3-v3hh; electron-builder uses it as well, and the app parses with the same version. Version 5 is its own question (#609) |
| `minimatch@9`, `minimatch@10` | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 and GHSA-p9q2-3w37-w9wr, all fixed only in the 11 line; it comes in through electron-builder and eslint |
| `semver@7` | GHSA-rfgr-cjwv-66j6, fixed in 7.8.6; electron-builder asks for `~7.7.3` and would hold it back (#991) |

## CI traps

- **CI checks out ONE commit.** A test that reads an older revision with `git show <sha>:<path>` fails there while it passes
  locally. Keep such an oracle as a fixture in the tree (pinned by its hash) and compare with the commit only where the
  history has it, as the transport-neutral golden test does (`0fc5c9ca`).
- **A Windows path spelling means something else on Linux.** `\\host\share\x` is a network path on Windows and a relative
  name on POSIX, so a check that only Windows can trip passes on the Linux runner. A value spelled as a network path is kept
  as spelled and refused on every platform, through one helper.

## Setup

```bash
git clone https://github.com/deadeye636/switchboard.git
cd switchboard
npm install          # runs postinstall automatically
```

Since Electron 42 the `electron` package no longer downloads its binary during the install: the first
`npm start`, `npm run demo:start` or `npx electron` fetches it. A script that names
`node_modules/electron/dist/electron` directly needs one of those to have run first (or `npx install-electron`).

## Running

| Command | What it does |
|---|---|
| `npm run demo:start` | **The default for development.** A fully isolated instance against seeded demo stores — never touches your real sessions. See [`demo-env.md`](demo-env.md). |
| `npm start` | Bundles CodeMirror **and PDF.js**, then launches Electron against your **real** stores. |
| `npm run start:debug` | The same with DevTools on port 9222, so the app can be driven from the command line. |
| `npm run electron` | Skips the bundle step — faster iteration once you have run one of the above. |
| `npm run stop:dev` | Stops **this checkout's** dev run (never a different one, never an installed build). |

Both start commands can refuse on purpose — a single-instance lock, or an occupied debug port. That
is the guard working, not a bug.

A dev or demo run follows your edits (#665): saving a file under `src/renderer/` reloads the windows, and
saving anything else under `src/` restarts the app through a normal quit, so its sessions are stopped and
its shutdown runs. `src/app/dev-reload.js` does it; the log says `[dev-reload] <file> changed — restarting
the app` when it does. While a session of this app is working (a turn, an agent beside it, an open question, or
a project check that is not through), the restart waits until it is done (#975): the
window says so and offers *Restart now*, and until then the running code is not the code on disk.

### Which database

| How you started it | Database |
|---|---|
| `npm start` (dev) | `~/.switchboard-dev/switchboard.db` |
| The installed app | `~/.switchboard/switchboard.db` |
| `npm run demo:start` | `<demo dir>/data/switchboard.db` — see `SWITCHBOARD_DEMO_DIR` |
| A sandbox | `$SWITCHBOARD_DATA_DIR` |

A fix confirmed under `npm start` is confirmed in the **dev** database only.

## Tests

```bash
npm test             # node --test over test/**/*.test.js — no Electron needed; temp files in a folder of the run's own
npm test -- test/a.test.js   # a targeted run, same isolation (a bare `node --test` leaves its temp folders behind)
```

Takes about a minute, and that is the whole suite rather than one slow file.
`trigger-watcher.test.js` uses real `fs.watch` and timers and is the slowest single file at roughly
twenty seconds, but the rest of the suite now outlasts it. Time your own run instead of trusting the
number here — it is only meant to tell you that several minutes means something is stuck.

Green tests are not the same as a working app. On any renderer change, drive the running app and
look at what the browser console says:

```bash
npm run start:debug
node scripts/drive-app.js console            # what the renderer logged, incl. failed loads
node scripts/drive-app.js shot out.png       # a screenshot of the window
node scripts/drive-app.js click "<selector>" # click something
```

Any command takes `--target=<substring>` to address a second window (the settings window, a
changes window) instead of the main one.

## The demo environment

`npm run demo:start` seeds and launches a permanent, isolated demo: five projects, ~40 sessions
across Claude, Codex and Pi, two of the projects are real git repositories with a deliberately dirty
working tree, plus tags, tasks and a synthetic activity history for the Stats page. It writes only
under `SWITCHBOARD_DEMO_DIR` and never reads `~/.claude`, `~/.codex`, `~/.pi` or the real
`~/.switchboard`.

```bash
npm run demo:start            # seed (idempotent) + launch
npm run demo:start -- --debug # the same, with DevTools on port 9222
npm run demo:seed             # just (re)seed the stores, no launch
npm run demo:auth             # which CLIs are logged in in the demo home; `-- <backend>` logs one in
```

Full details, including what each isolation variable covers: [`demo-env.md`](demo-env.md).

The demo is also where the README screenshots come from — it is the only place the app can be
photographed without photographing someone's real projects.

## Building

All build commands run `scripts/build-and-verify.js`, which stamps `build-info.json`, bundles
**CodeMirror and PDF.js** (three outputs — the viewer bundle, the PDF.js worker, and CodeMirror), and
then invokes electron-builder. Output goes to `dist/`.

The wrapper exists so a build says how it ended (#484). A failed one prints a line naming the failure
after the builder's own output; a successful one prints the artifact path and the commit it was built
from.

Either way it **moves** everything in `dist/` that is older than the run into `dist/previous/` — the
previous installer, an installer from an earlier version, the manifests beside them. Nothing is deleted,
and only files move: `win-unpacked/` and the mac `.app` trees stay where they are. A failure **before**
electron-builder starts moves nothing, because the previous installer is then still the newest thing
anybody built.

```bash
npm run build         # current platform
npm run build:mac     # DMG + zip (arm64 + x64)
npm run build:win     # NSIS installer (x64)
npm run build:linux   # AppImage + deb + pacman (host arch; arm64 is built in CI)
```

### Building on Arch / Manjaro

The `deb` and `pacman` targets go through the `fpm` binary bundled by electron-builder, which links
against `libcrypt.so.1`. Arch ships `libxcrypt` without that legacy ABI, so install the compat shim
once:

```bash
sudo pacman -S libxcrypt-compat
```

`AppImage` builds without it.

The pacman package is published as **`switchboard-doctly`** rather than `switchboard`, because the
Arch `extra` repo already ships a package by that name (elementary OS's Pantheon Control Center).
Renaming avoids the file conflict that would block installing both. Only the package identity
changes — the app is called Switchboard everywhere a user sees it. Uninstall with
`sudo pacman -R switchboard-doctly`.

The file is `switchboard-doctly-<version>-x64.pacman` or `switchboard-doctly-<version>-aarch64.pacman`.

### Code signing

Releases from this repository are **unsigned**. To sign your own build, set:

- **macOS**: `CSC_LINK` (p12 certificate) and `CSC_KEY_PASSWORD`, or sign via Keychain
- **Windows**: `CSC_LINK` and `CSC_KEY_PASSWORD` for EV/OV code signing
- `CSC_IDENTITY_AUTO_DISCOVERY=false` skips signing entirely (CI artifact builds)

The macOS build uses custom entitlements (`build/entitlements.mac.plist`) to allow JIT and unsigned
memory execution, which the native modules require.

## Releasing

Releases are driven by git tags:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The GitHub Actions workflow builds every platform and publishes a **draft** release, which is then
published by hand. A local release is possible too — `npm run release` builds and publishes, with
`GH_TOKEN` set to a personal access token with `repo` scope.

There is **no auto-update mechanism**: the upstream `electron-updater` integration was removed on
purpose, because an unsigned build cannot verify an update signature. Updating means downloading the
next release and installing it over the previous one.

## Project structure

All application code lives under `src/`; the repository root holds only project metadata and
tooling. `build.files` in `package.json` is an **allow-list** of `src/**/*` — a new directory
outside `src/` is silently absent from the installer.

```
src/
  main.js          Electron main process — a composition root: requires, DATA_DIR, wiring
  preload.js       Context bridge — the only IPC surface
  app/             Main-process areas: lifecycle, windows, notifications, settings, VCS,
                   variables (+ secrets), hooks, quit guard, terminal/ (spawn, I/O, PTY logic)
  watch/           File watching: Claude's projects dir, the other backends' stores, adoption
  db/              SQLite session cache, metadata, stats, tags, tasks & search queries
  index/           Scan/index layer; session-cache.js is a façade over it
  session/         Transcript reading & session identity
  projects/        The project registry
  vcs/             The version-control seam: provider registry, git provider, porcelain parser
  servers/         MCP IDE bridge, the app's own HTTP MCP server and its tool groups (*-tools.js)
  backends/        One folder per coding CLI (Claude, Codex, Hermes, Pi, agy), plus claude-native, codex-native and pi-native, which drive Claude, Codex and Pi over a pipe
  workers/         Off-thread scanning, indexing, search
  renderer/        HTML/CSS/JS, in folders (shell/, session/, terminal/, views/, …)
  shared/          The few modules BOTH processes load

test/              Unit tests (node --test) for the pure modules
docs/              Feature docs, specs, references
scripts/           Build, demo, and app-driving scripts
build/             Icons, entitlements, builder resources
.github/workflows/ CI/CD
```

## Working on the code

`CLAUDE.md` in the repository root is written for AI agents but describes the same rules a human
contributor follows — where a module goes, why migrations are append-only, why no new IPC handler
belongs in `main.js`, and which document to read before touching an area. The path-scoped rules in
`.claude/rules/` go into more detail per area.

The task board is **GitHub Issues**. `node scripts/build-backlog.js` generates `docs/BACKLOG.md` and
`docs/BACKLOG.jsonl` from it — both are **gitignored**, so a fresh clone has to run the script once;
neither is ever hand-edited.
