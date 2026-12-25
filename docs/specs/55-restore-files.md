# 55 — Files back to before a prompt

Issue #924. Status: **built** for Claude (GUI). The owner chose the way on 2026-12-17 (the CLI's own rewind, a backend without
one says so) and the three points below on 2026-12-25. What the CLIs offer, measured, is in `docs/backend-formats.md`, "Going back
to a turn".

## What the user sees

A prompt in the conversation view has a small button at its top right, shown when the prompt is pointed at or tabbed to:
**Restore files to before this prompt**. It opens a question that lists the files that will change, marks the ones changed after
the session's last edit of them, and says that changes by the user or another session go too. The answers:

- **Files only** puts the files back. The conversation stays, and Claude is told by its own reminder that files changed.
- **Files and conversation** also opens a fork that ends before the prompt, with the prompt's words in its input, unsent. The original
  session stays as it is. A fork that had no turn yet has no transcript, so its parent is copied instead. Before the first prompt there is nothing to keep, so a new session with the same options is started.
- **Cancel**, where the caret starts.

Then a line in the conversation says how many files went back and offers **Undo restore**. The offer comes back when the view is
mounted again, for seven days, and until the next restore in the same session.

It is a button and not a right click, because a right click in the log copies and pastes (#690).

## Decided by the owner (2026-12-25)

- **E1, undo: the app's own copies.** Right before the restore the files it will touch are copied to the data folder, and the undo
  writes them back. Claude's checkpoints cannot do it: they know nothing of a change made by hand, and the last one is the start of
  the last turn, so what that turn did has none.
- **E2, conversation: a fork that ends before the prompt.** Not `rewind_conversation`, which cut the last prompt only and is not in the
  documentation read.
- **E3, checkpoints are always on** for a Claude (GUI) session. As a setting it would be off for the person who needs it. The price is
  Claude's copies of edited files in its own store, as a terminal session has them.

The restore is an explicit action the CLI carries out. The Changes group (spec 47) stays review only and offers none of this.

## How it works

| Part | Where |
|---|---|
| The request, its answer, which entry is a prompt to go back to, what the transcript says around it | `src/backends/claude-native/rewind.js`, declared on the `rpc` half as `restoreFilesCommand`, `restoreFilesResult`, `restorePointOf`, `restoreContext` (all four or none) |
| The gate, the request over the pipe, the `restorePoint` stamped on a prompt | `src/app/agent-rpc.js` |
| The list, the copies, the restore, the undo, the IPC | `src/app/file-restore.js` |
| The fork's end | `forkAt` in the session options, through `spawn.js` to `buildLaunch` (`--resume-session-at`) and to `entriesFromTranscript`, which shows the parent up to there while the fork has no file of its own |
| The button, the question, the undo line | `src/renderer/session/file-restore.js`; `forkSessionBefore` in `dialogs.js` |

Rules it holds to:

- **A yes is good for the list it was given to.** The preview answers a token over the content of every listed file. The restore
  looks again before the copies are made and once more after them, right before it asks Claude; if anything moved, it answers
  the new list and the question is asked again. The undo does the same: it names every file that is neither as the restore left it nor as
  before it, and overwrites them only on the token of that list. What is left is a moment on
  either side of Claude's write: a save right before it is overwritten, and one right after it is taken for Claude's own.
- **The user's prompts wait** while files are put back or an undo runs, and go out afterwards. A `!` shell line is refused meanwhile.
- **No path comes from a window**, only the ids of a session, a prompt and a restore. A file on a network share of no known project
  stops the whole restore before it is touched (#780). So does a list with a path that is not absolute: it could not be shown.
- **Copies first.** If they cannot be written, or the files are larger than 256 MB together, nothing is restored.
- **Copies go only when they are certainly not needed:** Claude refused and nothing changed, the undo is done, a newer restore of the
  session is complete, or seven days are over. What counts is what changed on disk, so a restore that broke off halfway keeps its undo.
- **No answer is not a refusal.** Claude gets five minutes. After that the request is still in the pipe and may be carried out later, so
  the user is told that the outcome is not known, and the copies stay even after an undo.
- **Only plain files.** A symbolic or hard link is listed as left alone. Claude skipped a hard link too (measured).
- **Only at rest:** no running turn, open question, housekeeping turn or shell line. A background task does not stop it, because it can
  run for days; the question says that one is running.

"Changed after the session's last edit" compares the file's time with the time of the session's last edit of it in the transcript
(two seconds of slack). A formatter that runs after the edit therefore marks the file too.

## The copies

`<data folder>/file-restores/<id of the restore>/`: one file per copy and a `manifest.json`, written before Claude is asked (`started`) and
again when it is known what changed (`done`). No folder is renamed. The undo is offered for the newest restore of a session; the
folders of older ones are removed with it, and any folder at the first start after seven days. They are plain copies, so a secret in a
project file is in the data folder for as long as its copy is kept.

## Backends

The capability row `restoreFiles` is answered by every backend. Claude (GUI) says `limited`. Terminal Claude has `/rewind` of its own.
Codex can cut the conversation back but puts no files back; Pi keeps no copies; Hermes and agy were not measured.

## Known gaps

- A file only a shell command changed stays as it is. So does one a subagent changed, by Claude's documentation (not measured).
- A prompt sent before this was built, or from a terminal launch, may have no checkpoint; the question then says so. A prompt sent
  into a running turn is no checkpoint either.
- The dry run gives a list and totals, so the question shows no diff and no figures per file.
- A change by hand between two edits of the session is not marked, because the later edit is newer. The sentence about other
  people's changes stands in every question for that reason.
- A prompt from before a compaction can have its files put back, but no fork.
- A restore Claude never answered can still be carried out after a later one was undone, whose copies are gone by then. Its own are kept.
- After a `/clear` the line with the undo still works as long as it is on screen. It is not offered again after the view was closed,
  because the session has another id then.
- Images of the prompt are not carried into the fork's input.
