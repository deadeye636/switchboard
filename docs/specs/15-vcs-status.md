# Spec 15 — VCS-aware session cards (chip + changes window)

> Read `docs/specs/README.md` first.

**Status:** Implemented (#277); inline diff added (#285), row height fixed (#284), large diffs expand into a
standalone CodeMirror window (#287) · **Independent:** renderer + a new `src/app/` module + a new `src/vcs/` seam

## Problem

A session's working directory is usually a git repo, but Switchboard showed nothing about its state — you
had to drop to a terminal to see the branch or whether the tree was dirty. The ask: surface live
version-control state on the sidebar project/worktree headers and grid session cards (branch + change
counts, an in-progress badge for rebase/merge), with a click-through to the changed files — and do it so a
non-git VCS (Mercurial, Subversion) can be added later without touching the core.

## The neutral seam — the core never names a VCS

Mirrors the backend registry (Spec 09). `src/vcs/` is a registry of **providers**, each a descriptor with
hooks; the core detects the owning provider for a working directory and drives those hooks. git is the only
shipped provider; hg/svn would be sibling files, registered with one line, no core change.

| Hook | git provider |
|------|--------------|
| `detect(cwd)` | walk up for a `.git` **file or dir** (worktrees write a `.git` file), filesystem only, no spawn |
| `capabilities` | `{ branch, staging, untracked, conflicts, state }` — what this VCS has |
| `statusArgs(opts)` | `['--no-optional-locks','status','--porcelain=v2','--branch','-z', …]`; adds `-uno` when untracked counting is off |
| `parse(raw, opts)` | pure porcelain-v2 parser → normalized summary (`src/vcs/parse-git-status.js`) |
| `diffArgs(opts)` | `['--no-optional-locks','--literal-pathspecs','diff','--no-color', …('--cached' when `staged`), '--', path]` — one tracked file's diff (#285). `rev` (and optional `to`) diffs from a commit instead (#870); `rev` with `staged` throws |
| `showArgs(opts)` | `['--no-optional-locks','show','<ref>:<path>']` — one version's raw content; `ref: ''` is the index (#287); `ref` may be a commit SHA (#870) |
| `numstatArgs({from,to,paths})` | `['--no-optional-locks','--literal-pathspecs','diff','--numstat','-z','--no-renames','--no-color',from,[to],'--',…paths]` — per-file counts to a rev or (`to` null) the working tree (#870, spec 47) |
| `logRangeArgs({from,to,max,firstParent})` | `log --no-color -z --format=%H%x00%at%x00%s -n<max> [--first-parent] from..to --` — NUL fields, so a commit message cannot forge a record (#870) |
| `revExistsArgs(rev)`, `resolveCommitArgs(sha)`, `headArgs()`, `isAncestorArgs(a,b)` | `cat-file -e <rev>^{commit}`; `rev-parse --verify --quiet <sha>^{commit}` (prints the full SHA); `rev-parse HEAD`; `merge-base --is-ancestor a b` (#870) |
| `revBeforeArgs(iso)`, `showCommitArgs(sha)` | `rev-list -1 --first-parent --before=<iso> HEAD`; `show -s -z --format=%H%x00%at%x00%s%x00%b <sha> --` (#870) |
| `parseNumstat(raw)`, `parseLog(raw, fields)` | pure readers of the two outputs above (`src/vcs/parse-git-changes.js`) |
| `detectState(cwd)` | in-progress op from `.git/` markers (MERGE_HEAD → merging, rebase-merge → rebasing, …) — filesystem only, no extra spawn |
| `describeRepo(cwd)` | `{ root, mainRoot }`: the checkout's root, and the main repository's root when it is a linked worktree (git: the gitdir's `commondir`), else `null`. Filesystem only. For a `--separate-git-dir` repository nothing records the working tree, so `mainRoot` is the git directory itself (a bare repository gives `null`; `core.worktree` in that directory's `config` names the tree when present, #858). Optional: the session sidebar's Repository group (#821, spec 43) and the `vcs-describe` IPC behind it; a provider without it shows no repository row |
| `probe()` | is the binary on PATH |
| `netFree` | `true` — the status path must never hit the network (parity-asserted) |

A revision handed to any #870 hook is untrusted (it comes out of a transcript): the argv builder throws unless it
is `^[0-9a-f]{4,64}$` (`HEAD` only where the code itself passes it), and a time unless it is ISO 8601. A path
always follows `--`, and the global `--literal-pathspecs` makes it a file name, not a pathspec. A provider
without these hooks answers `null` for each (parity-asserted).

`test/vcs-parity.test.js` requires every registered provider to answer the contract (even to decline) and
asserts `netFree`. **Not the whole of it:** `diffArgs` and `showArgs` are in the hook table above and are
not pinned there, so a provider can omit them and stay green.

### Normalized form (the contract)

```
summary = { branch: string|null, state: null|'merging'|'rebasing'|'detached'|'cherry-picking'|'reverting',
            staged: n|null, unstaged: n|null, untracked: n|null, conflicted: n|null, files: [...], truncated }
```

`null` ≠ `0`: a segment a VCS does not have (Subversion has no index → `staged: null`) is `null`, and the
chip omits it — never a false `0`. A file staged **and** modified again (`MM`) counts on both sides and
appears once per group, so the chip counts always equal the file list. Counts derive from the file rows.
`--no-optional-locks` is a **global** git flag — it MUST come before `status` (git rejects it as a status
option). The parser caps the file list (memory + CPU) and flags `truncated`.

## The poller — `src/app/vcs.js` (no worker)

git runs via **async `execFile` directly in the main process** — the same pattern the old `worktree-status`
handler used (which moved into this module, gaining `--no-optional-locks`). No worker: the git subprocess is
off the event loop already, and the parse is capped. A dedicated `createScheduler(...)` holds the
dedupe/backoff/concurrency logic and is injected with its deps so it is `node --test`-able
(`test/vcs-scheduler.test.js`); `init`/`registerIpc` wire the real `execFile` + Electron on top (ctx rule).

- **Poll scope (F1):** the renderer reports the repo cwds currently on screen (`vcs-watch`); the poller polls
  exactly those, cached per cwd, with a 4 s timeout, per-cwd exponential backoff, a concurrency cap with
  jitter, and a 1 s heartbeat governed by each cwd's `nextDue`. Open changes-window cwds are unioned in so an
  open window keeps polling.
- **git init detected live:** a non-repo cwd is re-detected on each `watch`, so a project the user just ran
  `git init` on gets a chip on the next render, not only after a restart.
- **H1 (`--no-optional-locks`):** the background poll must never take `index.lock` and fight the session's
  own agent. Non-negotiable — these are the sessions the chip describes.
- **State merge:** a rebase detaches HEAD, so `parse` would say `detached`; `detectState` wins.

## Renderer — the chip

The main-process pushes `vcs-status-changed`; `src/renderer/shell/sidebar-vcs.js` keeps a renderer-side cache
and reads it **synchronously when a header is built** (the `tasksBtn` pattern). The cache is the source of
truth, and that is the whole of the #229 trap: a DOM patch written where the render cannot re-derive it is
wiped by the next morphdom pass and never comes back.

A push therefore updates the cache **first** and only then touches the DOM. `patchSidebarChips` and
`patchCardChips` write what the next render would produce anyway — both paths derive it from the same two
functions, `pillInner` and `isDirty` — so a rebuild is idempotent rather than corrective, and there is no
second copy of the derivation to fall out of step with. A rebuild is asked for only when the chip has to
appear or disappear, because that changes what the row contains rather than what it says (#515). The full
`refreshSidebar()` that every push used to trigger measured 121–157 ms of renderer main thread on a sidebar
of seven projects and 78 sessions; that cost is now paid only for a structural change. The full render that
every other caller pays for was #516, and it is 9–16 ms since: most of that time went on rows behind a
collapsed fold, built and then hidden. `.claude/rules/renderer-sidebar.md` carries what a reader of the sidebar's
DOM now has to know.

- A **git glyph button** sits on every project/worktree header (and grid card) — always present for a repo,
  always opens the changes window. This is the "button suffices" affordance.
- A **branch/counts badge** (pill) is **opt-in** (`vcsShowBadge`, default off): branch + `+staged ●unstaged
  ?untracked`, an amber `rebase`/`merge` badge for in-progress, `✓` for clean. The pill is a header SIBLING,
  so it carries its cwd in `dataset.vcsCwd`, read by a single **top-level `.vcs-open`** delegate in
  `sidebar-events.js` (a header-scoped delegate could never catch a sibling).
- **Grid card chip:** `buildCardChip` renders the full badge when `vcsShowBadge` is on, else a glyph-only
  icon; `patchCardChips` live-updates mounted cards (the grid keeps cards in place). No backend/VCS id in the
  renderer.

## The changes window — one per repo

A standalone `BrowserWindow` per cwd (`Map`, focus-if-exists, **destroy-on-close**; `destroyAllVcsWindows`
is called from the main-window close in `windows.js`, or `window-all-closed` never fires). Loads
`src/renderer/changed-files.html` + `changed-files.js` — an **external** script, because the app enforces a
`script-src 'self'` CSP that blocks inline. It lists the changed files grouped by state (conflicts first),
renames as `old → new`, with **Open** (the existing hardened `open-path`) and **Reveal** — its own
`vcs-reveal` IPC since #477, which asks the same containment question Open does before it reveals
anything, rather than a bare `shell.showItemInFolder` — a Refresh button and live refresh on the same
per-repo poll. Chip counts and the
file list come from one porcelain snapshot, so they never disagree.

## The inline diff (#285)

Clicking a file row in the changes window expands a colored `git diff` for that file underneath the row
(toggle: click again to collapse). Same VCS-neutral shape as the rest of the seam — the renderer names no
git.

- **Tracked files:** the provider's **`diffArgs`** hook builds the argv (`git diff --no-color`, `--cached`
  for a staged change); the **`vcs-diff`** IPC (`src/app/vcs.js`, request `{ cwd, path, kind, staged }`)
  runs it via async `execFile` under the repo cwd, capped and timed like the status poll. `--no-optional-locks`
  again, so a background diff never fights the session's agent for `index.lock`.
- **Untracked files** have no tracked side to diff against, so `readUntrackedDiff` reads the file directly and
  renders it as an all-`+` block. It is **hardened**: path containment (must resolve inside the repo),
  symlink reject, a size cap, binary detection (NUL byte → "use Open"), and a line cap that flags truncation.
  Containment is `src/app/path-containment.js` since #474/#476 — it compares the REAL path of both sides, it
  is asked about the DIRECTORY and **before** the `stat` (this reader answers a missing file with an empty
  side, so a guard placed after the stat never sees a path that escaped and had nothing at the end of it),
  and a refused read is deliberately not the same answer as an absent version.
  Every diff line is HTML-escaped in the renderer before it reaches the DOM.
- The window enforces `script-src 'self'`, so the diff rendering lives in the external `changed-files.js`, not
  inline.

**#284 (as built):** hovering a file row no longer nudges its height — the row has a fixed `min-height` with
`box-sizing: border-box`, so the diff toggle and hover never reflow the list.

## The diff window — expanding a large diff (#287)

A very large diff is awkward in a 420px inline pane. Above `DIFF_WINDOW_THRESHOLD` (200 lines, counted on the
raw diff text) the pane grows a sticky bar with the line count and an **Open in window ⤢** control; below it
nothing changes and the diff stays purely inline. The bar lives in the diff pane, which is a **sibling** of its
file row, so its click is handled before the row-scoped logic in `changed-files.js` — the same sibling trap the
`.vcs-open` delegate hit in #277.

The window is a standalone `BrowserWindow` per **cwd + path + side**, so the staged and unstaged diffs of one
file are two windows, mirroring the two rows. Same pattern as the changes window: focus-if-exists,
destroy-on-close, and destroyed with the main window (`destroyAllVcsWindows` now covers both maps, or
`window-all-closed` never fires). It loads `diff-window.html` + `diff-window.js`, which pulls
`codemirror-bundle.js` in **on demand** — the app's existing lazy-bundle pattern, and the reason the page's
static script list stays a single file. Rendering is CodeMirror's `MergeView` via `createMergeViewer`:
side-by-side, syntax-highlighted, collapsed unchanged regions.

**Getting the two sides is a provider hook, not a git call in the core.** `showArgs({ ref, path })` prints one
version (`git show <ref>:<path>`; `ref: ''` is the index). `fileVersions` in `src/app/vcs.js` then mirrors the
inline diff exactly, or the expanded window would show a different change than the pane it was opened from:

| Row | old (left) | new (right) | matches |
|-----|-----------|-------------|---------|
| untracked | empty | working copy | the all-added inline view |
| staged | `HEAD:<path>` | `:<path>` (index) | `git diff --cached` |
| unstaged / conflicted | `:<path>` (index) | working copy | `git diff` |

The working-copy side goes through `readWorkingFile` — the same hardening as `readUntrackedDiff` (containment,
symlink reject, size cap, NUL binary detection), except it returns raw text and treats a **missing** file as an
empty side, which is what a deletion is. The committed side carries the **same 2 MB ceiling**, and only git's
own "does not exist" answer counts as absence: collapsing every failure into an empty side made a broken read
look exactly like a newly added file. Everything else (timeout, over-cap, a failed command) surfaces as a note,
and the note text is deliberately generic — git's stderr carries absolute paths and this string reaches the UI.

IPC: `open-diff-window` (send), `vcs-file-versions` and `vcs-reveal` (invoke), all in `src/app/vcs.js`.

## List / Tree layout (#894)

A List / Tree switch in the window's head. **List** is the flat list above and the default. **Tree** groups each status
group's files by folder (one tree per group, the groups themselves unchanged). A folder row folds and unfolds what is
under it, and a chain of folders that each hold only one folder is one row (`src/renderer/shell`). The session's Details
window (spec 47 §7) has the same switch, and both share `src/renderer/lib/file-tree.js`: it builds the tree and hands it
back as flat rows, so a file row and its diff pane stay siblings, which the diff toggle above relies on.

- The choice is the `localStorage` key `changedFilesLayout`, one for both windows (`docs/settings-reference.md`).
- Which folders are folded is held by the window alone and is not kept.
- A fold, or a layout change, redraws the last status. An open diff closes with that redraw, as it does on a status push.

## Settings (global)

| Key | Default | Effect |
|-----|---------|--------|
| `vcsChipEnabled` | `true` | master switch; off → no chip, poll cleared |
| `vcsShowBadge` | `false` | show the branch/counts badge; off → glyph button only |
| `vcsPollSeconds` | `20` | poll interval (min 5, clamped) |
| `vcsCountUntracked` | `true` | off → `git -uno`, faster/quieter in huge repos, `untracked: null` |

Under **Settings → Projects & Sidebar → Version control**. Documented in `docs/settings-reference.md`.

## As built / known gaps

- The `worktree-status` handler for the worktree-delete dialog moved out of `main.js` into `src/app/vcs.js`
  (behaviour-identical + `--no-optional-locks`); removed from the `main-no-new-ipc` allow-list.
- A project shown only as a grid card but filtered out of the sidebar is not polled (its cwd never enters the
  watch set) → no chip. Degraded, not broken.
- A null-summary push removes a mounted grid card chip until the next full grid rebuild.
- hg/svn are validated against on paper only; no provider ships. The seam + parity test keep the core honest.

## Files

`src/vcs/{index,git,parse-git-status}.js`; `src/app/vcs.js`; `src/renderer/shell/sidebar-vcs.js`,
`sidebar.js`, `sidebar-events.js`; `src/renderer/views/grid-view.js`; `src/renderer/changed-files.{html,js}`,
`src/renderer/lib/file-tree.js`;
`src/renderer/diff-window.{html,js}`; `src/renderer/panels/settings-global-html.js`, `settings-panel.js`;
`src/renderer/style.css`; `src/main.js`, `src/preload.js`, `src/app/windows.js`.
Tests: `test/vcs-{parse-git-status,parity,scheduler,diff-untracked,file-versions}.test.js`, `test/file-tree.test.js`,
`test/changed-files-page.test.js`.
