# Windows build (NSIS installer)

How to build Switchboard's Windows installer with VS 2026 / Visual Studio Build Tools, x64.
As of 2026-09-07 (the node-pty pin last moved on 2026-09-06, #498).

## TL;DR

```bash
unset NoDefaultCurrentDirectoryInExePath && npm run build:win
```

Result: `dist/Switchboard Setup <version>.exe` (NSIS) plus the unpacked `dist/win-unpacked/`.

The `unset` is the **only** manual step, once per shell. The other two historical stumbling blocks
(the node-gyp version, node-pty's Spectre mitigation) are pinned in the repo and need no hand-holding
any more.

## Prerequisites

- **Node.js** — the same major as `package.json`/CI. The app runs on Electron 45 (#843).
- **Visual Studio 2026 Build Tools** with the C++ desktop workload, for the native modules
  `better-sqlite3` and `node-pty`.
- **The Spectre-mitigated MSVC libraries** (component `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre`,
  "MSVC … x64/x86 Spectre-mitigated libs (Latest)"), for `@vscode/windows-process-tree` (#834, the session sidebar's
  Processes group). It is an `optionalDependencies` entry: without the libraries its build stops at **MSB8040**, npm
  drops the package without a word, and the app runs with the Processes group saying the module is not installed.
  The node-pty way below (a patch that turns the mitigation off) does not work for it: npm removes a failed optional
  package before `patch-package` runs. `npm run build:win` checks that
  `node_modules/@vscode/windows-process-tree/build/Release/windows_process_tree.node` exists and stops with
  `[build] FAILED` when it does not (`missingWindowsNative` in `scripts/build-and-verify.js`). On macOS and Linux the
  package's build is attempted and dropped by npm, which is expected: those platforms measure through `ps`.
- **The app's own native module** `native/session-job` (#986, [spec 60](specs/60-session-programs.md)) needs the same C++ workload and
  nothing else. `npm install` builds it through `scripts/build-session-job.js`, in about half a minute, and only when a source is newer than the
  module. A failed build is a warning there, because the app runs without it. `npm run build:win` stops when it is missing, through the same check
  as above. It uses Node-API, so one build serves Node and every Electron version, and electron-builder's rebuild does not touch it.
- **Python**, which node-gyp needs.
- Target architecture: **x64**. No arm64 toolchain is set up.

## The three stumbling blocks — cause and cure

### 1. node-gyp >= 13 (VS 2026 is MSVC major 18)

An older node-gyp does not recognise VS 2026 (toolset major 18) and aborts the native compilation.

**Durable fix** — in `package.json`, beside the pins that [`development.md`](development.md) explains:
```json
"overrides": { "node-gyp": "13.2.0", "tar": "8.2.3" }
```
That forces node-gyp 13 for every transitive dependency. **Do not remove it.** node-gyp 13.2.0 is the
first that takes tar 8; 13.0.0 piped into `tar.extract()`, which is no stream in tar 8. The `tar`
override lifts the copy `app-builder-lib` asks for (`^7.5.7`) to 8 as well, which clears the tar
advisories up to 8.2.0 (#991).

### 2. node-pty's Spectre mitigation (MSB8040)

node-pty's `binding.gyp` asks for `SpectreMitigation: 'Spectre'`. Without the Spectre-hardened MSVC
runtime libraries installed, the build stops at **MSB8040**. We build node-pty without the mitigation: this is
a desktop app with a local PTY, and there is no Spectre attack model here worth the dependency. (Since #834 the
libraries are installed anyway, for `@vscode/windows-process-tree` — see Prerequisites; node-pty keeps its patch.)

**Durable fix** — `patches/node-pty+1.2.0-beta.18.patch` sets `SpectreMitigation: 'false'` in exactly
**one** place:
- `node_modules/node-pty/binding.gyp` (once)

Since node-pty 1.2.x **winpty is gone from the package**, so the two former patch sites in
`deps/winpty/src/winpty.gyp` no longer exist.

**The patch is keyed to the file name and therefore to the exact version.** `package.json` pins a
caret on a prerelease, which npm also satisfies with a final `1.2.0`. So a casual `npm update` can
un-patch the Windows build **silently**, and it comes back as MSB8040. After any version change:
regenerate the patch (below) and delete the old file — read the pin in `package.json` rather than this
sentence, which named beta.14 for a day after the bump to beta.15 (#498).

**And that day is a worked example of the failure being quieter than expected.** The pin moved and the
patch file did not, so `patches/` held a beta.14 file through beta.15 and the Dependabot bump to
beta.18. patch-package v8 applied it anyway, with only a version-mismatch warning — the built
`binding.gyp` did carry `SpectreMitigation: 'false'` — so nothing broke and nothing said anything. The
file was renamed to beta.18 before 0.8.5-rc4 (checked: it applies without a warning). Do not read a
working build as evidence that the patch name matches the pin.

The `postinstall` hook re-applies it:
```json
"scripts": { "postinstall": "patch-package && node scripts/postinstall.js && node scripts/ensure-conpty-dll.js && node scripts/build-session-job.js" }
```
(`ensure-conpty-dll.js` copies node-pty's bundled `conpty.dll` into place; it also runs as an
electron-builder `beforePack` hook — see below.) So it survives every `npm install`. **Do not remove
the patch or the postinstall hook.**

To check that `node_modules` is currently patched:
```bash
grep -c "false" node_modules/node-pty/binding.gyp
# expected: 1
```

### 2b. Why node-pty runs on a beta channel

node-pty 1.1.0 touches its global handle table from every PTY's watcher thread **without a lock**
while the JS thread is appending to it. The vector can be reallocated mid-iteration — and the removal,
which asserts its own success, then fails: a native **`Assertion failed!`** dialog with
Abort/Retry/Ignore, on top of the use-after-free it is warning about.

Upstream fixed it in **1.2.0-beta.13** (a mutex around the table, `std::erase_if` instead of the
asserting removal). `latest` is still 1.1.0 and predates that, so the fix exists only on the beta
channel — VS Code ships from there for the same reason (`"node-pty": "^1.2.0-beta.13"`).

**`NDEBUG` is not a way out**: the assert carries the removal as its argument, so the call would go
with it, turning a loud crash into a silent use-after-free plus a handle leak.

Regenerating the patch after a node-pty update (a version change means a new patch file name,
`node-pty+<new-version>.patch`):
```bash
# set SpectreMitigation:'false' by hand in node_modules/node-pty/*.gyp, then:
npx patch-package node-pty
git add patches/ && # commit
```

### 3. `NoDefaultCurrentDirectoryInExePath` (per shell, not patchable)

With this environment variable set, winpty's gyp `.bat` intermediate step used to fail — it could not
find relatively invoked tools in the working directory. It is a runtime environment variable rather
than a file, so it has to be cleared per shell before the build:

> **Unverified since node-pty 1.2.x:** the cause named above — winpty's `.bat` step — **no longer
> exists**. winpty is gone from the package and `binding.gyp` has no such intermediate step. Whether
> the workaround is still needed can only be answered by a build with the variable set. Until then it
> stays: a false positive costs one `unset`, a false negative costs a baffling build failure.

```bash
unset NoDefaultCurrentDirectoryInExePath && npm run build:win
```

(Deliberately **not** folded into the `build:win` script: `unset` is bash syntax, and npm runs scripts
on Windows in cmd or sh depending on configuration, so the wrapper would not be portable. Prefixing it
by hand is the more robust answer.)

## What `build:win` actually does

It is `node scripts/build-and-verify.js --win`, and that script runs the steps itself rather than
chaining them with `&&` — a chain cannot report on the step that killed it (#484).

1. `node scripts/gen-build-info.js` — stamps `build-info.json` (branch, commit, dirty flag, date) for
   the About screen. Gitignored.
2. `node scripts/bundle.js` — esbuild's JS API builds all three renderer bundles: CodeMirror into
   `src/renderer/codemirror-bundle.js`, the PDF viewer into `src/renderer/pdf-bundle.js`, and
   pdfjs-dist's worker into `src/renderer/pdf-worker.js`. All gitignored.
3. `electron-builder --win` — rebuilds the native modules against the Electron ABI (node-gyp 13 plus
   the patched node-pty gyp), then packs the NSIS installer. The `beforePack` hook
   `scripts/ensure-conpty-dll.js` copies node-pty's bundled `conpty.dll` next to the local node-pty
   build: the rebuild during packing wipes `build/Release`, so the postinstall run alone is not
   enough (#114).
4. The wrapper then checks every `dist/win*-unpacked` tree this run wrote (an older one is another architecture's leftover): a packaged `node-pty` with a local
   `build/Release/conpty.node` and no `conpty/conpty.dll` beside it fails the build, because terminals use the DLL
   by default and could not start (#889: one such installer once passed as `[build] OK`). After every Windows
   build, failed or not, it also runs `scripts/ensure-conpty-dll.js` once more, because the builder's native
   rebuild can leave the dev tree without the DLL, and the next dev run then fails with "Cannot find conpty.dll".

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `MSB8040`, Spectre libs | the node-pty patch is not applied | `npx patch-package`, or `npm install` for the postinstall |
| the gyp `.bat` step fails with a path error | `NoDefaultCurrentDirectoryInExePath` is set | `unset …` before the build |
| node-gyp does not find VS, or a toolset error | node-gyp older than 13 | check the `overrides` entry, then `npm install` |
| `[build] FAILED` names `session_job.node` | the module was not built at `npm install` | `node scripts/build-session-job.js --force`, and read node-gyp's error |
| the patch does not apply (version mismatch) | node-pty's version no longer matches the patch file name | regenerate the patch, above |

## Open / not done

- **Code signing**: the Windows installer is **not signed** — there is no certificate.
- **CI**: builds Windows on every `v*` tag and on a manual dispatch with `platform: win`
  (`.github/workflows/build.yml`). This line said there was no automated Windows build long after there
  was one.
