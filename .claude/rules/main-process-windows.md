---
paths:
  - "src/app/detach.js"
  - "src/app/windows.js"
  - "src/app/hooks.js"
  - "src/app/notifications.js"
  - "src/app/agent-rpc.js"
  - "src/app/terminal/spawn.js"
  - "src/app/terminal/io.js"
  - "src/servers/mcp-bridge.js"
  - "src/servers/diff-tools.js"
  - "src/main.js"
  - "src/watch/adopt.js"
  - "src/app/timeline.js"
  - "src/app/lifecycle.js"
---

# Main process: which window gets what, and the attention hook

The rules for the whole area are in `.claude/rules/main-process.md`.

## What routes per session, and what stays in main (#2, #393, #395)

A session can live in a window of its own. `app/detach.js` owns the map and answers
`windowForSession(id)`. What follows the session:

| Routed to the window that renders the session | Why |
|---|---|
| `terminal-data` | the bytes belong to the terminal showing them |
| `mcp-open-diff` / `mcp-open-file` / `mcp-diff-expired` (to the window that shows it, #912) / `mcp-close-tab` / `mcp-close-all-diffs` (#393) | a review opens where the user is looking and is answered in the terminal underneath it |
| `timeline-signal` (#395) | that window's own timeline and status — **record-only by contract** |
| `agent-event` (#568) | a runtime-driven session's ops are its conversation — the same bytes-belong-to-the-view reason as `terminal-data` |

Everything else — `cli-busy-state`, `terminal-notification`, `attention-signal`, `session-forked`,
`process-exited` for the sidebar's copy, `agent-background` (#691, the sidebar's count of a session's
background tasks) — goes to the **main window**, because that is where the
sidebar, the attention inbox and the badges live. Route those too and the badges stop appearing for
exactly the session the user pushed onto the other monitor.

**The one-inbox rule has three layers, and only two are structural.** `timeline-signal`'s handler
(`recordAttentionSignal`) has no path to the attention sets, the chime or the notification, so what
arrives there *cannot* raise — that holds whoever calls it. `raisesAttention` (#390) gates the four
OS-facing surfaces on top. What is **convention** is the third: that the raising channels above are
addressed to `getMainWindow()` at their producers. Nothing enforces it. Parameterising one of those
sends is a change to this rule, not a refactor.

**Routing a review costs an obligation (#393).** A diff can now live in a window whose ordinary
lifecycle ends while the CLI's `tools/call` is still open, so each pending diff records the window its
view was **sent** to — deliberately not "the window that renders the session", because the view does not
follow a session that moves. `detach.js`'s `closed` handler calls `rejectPendingDiffsForWindow` **first**,
before the session handover the CLI would otherwise wait through; `did-start-navigation` does the same
for a reload; and `hasPendingDiffsForWindow` stops the auto-close from taking a window down under an
open review (grid mode reports no views, so nothing else would notice one).

The corollary bites in the renderer: **nothing may mount a session that is detached**, and there are
more mount paths than `openSession` (`attachRunningSession`, the grid's auto-open). Two xterms on one
PTY echo every keystroke twice and fight over the size — the failure is loud but its cause is not.

**A window owns a SET of sessions (#316).** The map is keyed by session, so several keys may point at
one window, and `move-session-to-window` moves one in any direction — main → detached, detached → main,
detached → detached. Four things follow, and `docs/specs/17-detached-windows.md` §2b is the long form:

- The order inside that handler is load-bearing: **release, re-register, adopt.** The giving window is
  told to let go first, or two renderers hold one PTY for an IPC round trip; the re-registration sits
  in the middle because `windowForSession` decides where the replay the target is about to ask for goes.
- `session-detached` / `session-reattached` are addressed to a **specific window**, not always main.
- `session-reattached` carries a `running` flag from `activeSessions`. The renderer must not answer
  that question itself — its `activePtyIds` is a poll that backs off to 30 s in an idle window, and
  adopting a dead session resumes its CLI.
- …and a `busy` flag beside it (#395). A session that is busy and *stays* busy sends no new edge, so a
  window taking one mid-turn would draw a visibly working session as idle until the turn happened to
  end. The renderer applies it through `setActivity`, never the record half: that file runs in the main
  window too, and the carried flag comes from the title-spinner latch the ready-guard exists to
  disbelieve (#252).
- **`reattach-session` no longer exists.** It was `move-session-to-window(id, 'main')` with a window
  destroy hard-coded, which is wrong for a window holding more than one session.
- **A move does NOT require a live process, and do not put that guard back (#332).** It was there, it
  predated #319, and by the time it was removed it stranded a dormant session in a window it shared —
  the only exit was closing the window, which handed back the live sessions too. The rule it protected
  ("a window change never resumes a CLI") belongs where the mount happens: the renderer gates on it in
  three places from the `running` flag above. Which window can *show* a dormant session is a renderer
  question too — `docs/specs/17-detached-windows.md` §2b has the three answers.

## The attention hook stays quiet for a session driven over a pipe (#659)

The hooks in the CLI's global settings fire in a piped child too, and that session already reports busy and
ready from its own stream (`agent-rpc.js` → `deliverBindSignal`). `hooks.js` therefore drops the attention
delivery for a session whose active entry carries `transport` and keeps the transcript refresh beside it.
Keyed on `sess.transport`, never on a backend id. Spec 05 has the reasoning.

## The attention hook is OFF in a dev build (#219)

`~/.claude/settings.json` is a shared, CLI-owned file, and `src/app/hooks.js` writes an HTTP entry
into it. A dev run is force-killed by `npm run stop:dev` (no `before-quit`), so a written hook would
be left behind on a dead port — and because the sentinel carries no instance marker, a dev
enable/quit also strips the **installed** app's live hook. So an **unpackaged** build makes the whole
write/strip path a no-op: enabling returns `{ devBlocked: true }` and writes nothing, disabling
strips nothing, attention falls back to the OSC-9 heuristic.

To work on the hook itself: `SWITCHBOARD_DEV_ATTENTION_HOOK=1 npm run start:debug`.
`test/hook-ingest.test.js` pins both states.

**And `{ devBlocked: true }` is now SHOWN, on both surfaces that can set the toggle (#146).** The handler
returned it from the day it was written, with a comment saying the renderer could note why the toggle did
not take effect — and for as long as that comment stood, nobody did: the settings screen discarded the
answer, so the switch read as on with no hook behind it, which is the one failure a hook-based feature
must not have silently. The welcome tour says it inline; the settings screen says it in a dialog, because
Save closes that panel and Apply rebuilds it 600 ms later, so anything written into its DOM is gone before
it can be read. A refused write (`{ ok: false, error }`) takes the same path.
