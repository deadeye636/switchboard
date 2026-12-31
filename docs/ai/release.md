# Releasing

Read this before building an installer, pushing a tag, or editing a release.

## Release artifacts live in `dist/`

**Every installer** — the ones `build:win` produces and the ones you download from a release. It is
gitignored; `dist/` holds what the last build produced and `dist/previous/` everything older, so the two
together tell you what exists.
Downloading a build into a scratch or temp directory just scatters a 110 MB file somewhere nobody
will remember to delete.

```
gh release download v<version> --pattern "Switchboard.Setup.<version>.exe" --dir dist
```

**A build moves what it did not produce into `dist/previous/`** (#484). `scripts/build-and-verify.js`,
which every build script goes through, treats every FILE in `dist/` older than the run as belonging to an
earlier one and moves it a directory down — so "what is in `dist/`" answers "what this build produced"
and nothing else. Nothing is deleted, and the last line of the build says what moved.

Three consequences worth knowing before a release:

- an installer you downloaded for another platform ends up in `dist/previous/` as soon as you build, so
  download AFTER building or fetch it back from there;
- a build that fails **before** electron-builder starts moves nothing, because the previous installer is
  then still the newest thing anybody built;
- **only files move.** `dist/win-unpacked/` and the mac `.app` trees stay where they are, which matters
  directly for the check below: after a FAILED build the unpacked tree you are told to launch is the
  previous build's, not this one's. That is the same confusion #484 ended for the installer, one
  directory over, and it is a known gap rather than an oversight — a half-written unpacked tree is not
  something to move behind the user's back.

`dist/previous/` has no housekeeping. Nothing prunes it and nothing reads it; empty it by hand when it
gets big.

## Install the build before releasing it

`build.files` in `package.json` is an **allow-list**. It used to name `*.js`, which matches the **top
level only**, so a new directory of modules was silently left out of the package: 0.7.5's first draft
shipped without `backends/` and died on its first `require` — the repo ran, `npm start` ran, the whole
suite was green, and only the installer was missing anything. That exact shape cannot recur, because
#214 moved every module under `src/` and the list is led by `src/**/*`. The allow-list itself is still
the risk: a new directory OUTSIDE `src/` is absent from the installer and nothing at run time says so.
`test/packaged-files.test.js` now walks the real require graph against that allow-list, but a test
is not a substitute for starting the thing you are about to hand someone.

Starting it is not as easy as it sounds: the **single-instance lock** hands your launch of
`dist/win-unpacked/Switchboard.exe` straight to an already-running installed Switchboard, which then
looks like a successful start and is not one. **Close the installed app first**, or you have
verified nothing.

## Pushing a tag ALREADY builds the release — never `gh release create`

`.github/workflows/build.yml` fires on `push` of a `v*` tag and builds **all three platforms**, then
creates the release as a **draft** and uploads 20 assets: the Windows installer, the macOS
`.dmg`/`.zip` (arm64 + x64), the Linux AppImage/`.deb`/pacman (x64 + arm64) — **and the `latest*.yml` files**
electron-builder writes beside them. The app itself has no auto-updater any more (`docs/development.md`
says why), so nothing in it reads those files today; they stay because the workflow uploads them and a
release is expected to carry the same set every time.

The `publish` job fails, naming the files, when two build jobs produced the same file name
(`scripts/collect-release-assets.js`, #993).

It also accepts a **manual run** (`workflow_dispatch`) with a `platform` choice — `all`, `mac`, `win`
or `linux`, defaulting to `mac`. That is the one way to build macOS from a Windows machine, and it is
what `scripts/build-mac.bat` drives.

So after `git push origin refs/tags/v<version>`, the release already exists. Adding your own with
`gh release create` produces a **second** release on the same tag, carrying only whatever you
attached by hand — only the one installer, none of the other platforms' builds and no `latest*.yml` —
and whoever opens the releases page sees the wrong one. It happened in 0.7.6 and it looked exactly like "why is
there only a Windows build?".

```
gh release list                                  # is there already a draft for this tag?
gh release edit v<version> --notes-file <file>   # yes -> only ever EDIT it
gh release edit v<version> --title "<version>"   # the title is 0.7.6; the TAG is v0.7.6
```

Two traps in that edit:

- `gh api -X PATCH …/releases/<id>` without `tag_name` **resets the tag to an `untagged-…`
  placeholder** — pass it, or use `gh release edit`.
- The release **title carries no `v`** (`0.7.6`), while the tag does (`v0.7.6`) — match the ones
  already there.

## Tags: push one at a time

Never `git push --tags` — it pushes the upstream forks' tags along, and GitHub suppresses the build
event when more than three tags arrive at once. Always `git push origin refs/tags/v<version>`.

## Windows build

`npm run build:win` → NSIS installer at `dist/Switchboard Setup <ver>.exe` (spaces — the *download*
pattern for a published release is dotted, `Switchboard.Setup.<version>.exe`). The win target is
**x64-only** (arm64 toolchain not available on this machine). Full procedure + the VS 2026 gotchas: `docs/build-windows.md`.

One workaround is per-shell and not patchable — node-pty's build step fails without it:

```
unset NoDefaultCurrentDirectoryInExePath && npm run build:win
```

The other two are durable in-repo: the `node-gyp` and `tar` entries under `overrides` in
`package.json` (`docs/build-windows.md` says why both; the other pins there are in `docs/development.md`), and `patches/node-pty+1.2.0-beta.18.patch`
(Spectre mitigation off) re-applied by the `postinstall` hook. Don't remove either. The overrides need
Node 22 (tar 8, undici 8), which is why `.github/workflows/build.yml` builds releases on 22.
