# Multi-LLM backends

Switchboard was a Claude Code cockpit. It now runs **several coding CLIs** side by side — Claude Code,
Codex, the Antigravity CLI (`agy`), Hermes and Pi — in one sidebar, one search index, one set of stats,
with one launch menu.

Claude remains the default and behaves exactly as before. Everything else is off until you turn it on.

---

## Turning a backend on

**Settings → Backends.** Every built-in backend has a row: a toggle to enable it, and a **gear** that
opens its own page with that backend's launch defaults. A backend whose binary is not installed says so
(**not installed**, with the reason — what to install, or which version is too old); it can still be
enabled, but a launch is refused with that same sentence instead of dumping a raw shell error into a
terminal tab.

Only an **enabled** backend appears in the launch menu, and only an enabled backend's session store is
read. A backend that is not built yet shows as *Coming soon* and can never be enabled.

## Starting a session

The **+** button on a project opens the launch menu: one row per enabled backend. Clicking the row
launches with your saved defaults; the **gear** on the row opens a Configure dialog for a one-off
override. That dialog is generated from the backend's own options — Claude's permission mode means
nothing to Codex, so Codex is never shown it.

**Resume** keeps the backend the session was started with. There is no chooser: a Codex session resumes
into Codex, a Claude session into Claude. **Fork** appears only on backends that can actually fork
(Claude, Codex and Pi today) — a backend that cannot fork does not offer a button that would silently
start an unrelated empty session instead.

## Reading a mixed sidebar

When more than one backend is in play, each session row carries a small **provider badge** (`C`, `Cx`,
`Ag`, `H`, `Pi` — each backend declares its own monogram, so a new one brings its own). If you only use Claude, no badges appear at all — the app looks exactly as it did.

Sessions from every backend are grouped into the **same project** when they share a working directory,
and all of them are in the same full-text search. Hermes sessions that genuinely have no working
directory (its gateway/cron chats) collect in a backend-scoped bucket rather than being forced under a
project.

### A hollow status dot: the state is unknown

Most rows show a filled dot: green while a session runs, a spinning ring while its CLI is working. A
**hollow, grey dot** means neither. The app cannot tell whether that session is working or idle, and it
says so instead of guessing. Hover the dot, or the session's tab, and the reason is spelled out.

Where the answer comes from is what decides it. Claude states its state in the terminal, so it is always
known. **Codex, Hermes, Pi and the Antigravity CLI take it from their own store**, which means the app has
to pair the running session with the record that backend wrote for it. Until it does, there is nothing to
read. That record normally appears within seconds. Sometimes it never does: Hermes falls back to writing
plain JSON files when it cannot open its own database, and the database is what the app reads. The pairing
then never happens, and no state can be reported for as long as that session lives.

The session itself is fine. It runs and it answers, and the terminal shows everything it always did. What
is missing is the status indicator and nothing else. Nothing flashes, nothing lands in the attention inbox,
nothing counts it as waiting for you: the mark is there to be found, not to interrupt. If the record does
turn up later, the dot fills in and the explanation goes away on its own.

The app deliberately does **not** infer a state from terminal output. Output means a session is alive, not
that it is working. A spinner frame is output, and so is the echo of a key you pressed; guessing from that
would leave a CLI which redraws while idle looking busy forever.

## Cost

Some backends price their own turns. Where they do, the **Stats** page shows it, on the Cost tile, in the Cost column of
its tables (projects, models, backends, sessions) and as a measure of the chart:

- `~$1.23` in amber — an **estimate** the backend computed from its own price table (Hermes, Pi).
- `$1.23` in green — an amount the backend states it actually settled.
- `—` — a token-only backend (Claude, Codex): it reports no cost, and we do not invent one.

An estimate is never displayed as a bill: a sum with any estimated part in it is marked as an estimate. A *zero*
estimate counts as no cost reported, not as `$0.00` — a backend returning zero usually means it
had no price for that model, not that the work was free.

One filter bar (time range, backend, project, model) scopes the figures, the chart, the tables and the Rhythm block, and
every backend is in them ([`specs/48-stats-page.md`](specs/48-stats-page.md)). One
caveat, because it is an honest approximation rather than a measurement: Hermes records no tokens per
message — only per session — so its message counts are per day while its token totals land on the day
the session was last active.

Stats counts by CLI, not by view: a session driven in the GUI is counted under the CLI it ran, beside that
CLI's terminal sessions, and the backend filter offers one entry per CLI. A CLI's filter also takes in the
templates that run on it, a template on its GUI backend included (#752).

## Profiles: Claude Code against another endpoint

A **profile** runs the Claude binary against a different API endpoint (DeepSeek, GLM, OpenRouter, or a
blank one you fill in). Create one from a template in **Settings → Backends → Add from template**. A
profile behaves like its own backend: it has an id, a badge, its own launch defaults (inherited from
Claude, overridable), and its sessions are attributed to it.

**Keys are never stored.** An env value must be a `$VAR` **reference** (e.g. `$DEEPSEEK_API_KEY`), which
is resolved from your environment at launch and never written to disk. Pasting a literal key is refused.
A profile that points at a third-party endpoint while still inheriting your Anthropic key is blocked
outright — that combination would send your key to someone else.

## Claude without a terminal

**Claude (GUI)** drives the same `claude` over its stream-json protocol and draws the conversation in
Switchboard's own view: streamed replies, tool calls with their output, and Claude's permission questions,
its questions to you and its plans as cards. It is off by default; switch it on under **Settings →
Backends**. It needs the native Claude Code build (`claude.exe` on Windows), starts only in a project Claude
trusts, and asks the trust question at launch when there is none. It has no login of its own: it runs the
`claude` you already signed in to. Its sessions are ordinary Claude sessions, so switching the backend off
opens them in the terminal again. Details: [`specs/32-claude-native.md`](specs/32-claude-native.md).

## Codex without a terminal

**Codex (GUI)** drives the same `codex` over its app-server protocol and draws the conversation in Switchboard's
own view: streamed replies, commands and file changes with their output, and Codex' approval questions as cards.
It is off by default; switch it on under **Settings → Backends**. It needs Codex 0.151.0 or newer and starts only in a
project Codex trusts; without a saved answer it asks you at launch. It has no login of its own and runs the `codex` you
already signed in to. Its sessions are ordinary Codex sessions, so switching the backend off opens them in the
terminal again. A session can be open in one program at a time. Shift+Tab, or a click on the mode below the input, switches Codex'
plan mode, in which Codex may ask you questions. A click on the model there switches the model and the effort.
Images you paste or drop go out with your message. Type `/` for the commands this view handles, skills included
([`codex-gui-commands.md`](codex-gui-commands.md)); any other command is refused and your text stays. The `!` line is
not there yet.
Details: [`specs/49-codex-native.md`](specs/49-codex-native.md).

## Pi: without a terminal, and with another CLI's setup

Pi comes as two backends. **Pi** runs Pi's own terminal interface. **Pi (GUI)** drives the same `pi`
over its RPC mode and draws the conversation itself: streamed replies, tool calls with their output and
diffs, and a question before it runs a command, changes a file or delegates to an agent. Its sessions are
ordinary Pi sessions. It has no login of its own, so log in once through the Pi backend (`/login`). Details:
[`specs/30-pi-native.md`](specs/30-pi-native.md).

**Resources from** on either Pi backend brings the setup you keep for another CLI along: its skills, its
slash commands and, with the subagent tool switched on, its agents. Pi's own still come first, and a
project's own directories are passed only when Pi trusts the project. The settings page shows what a
session would take over. Details: [`specs/31-resources-from.md`](specs/31-resources-from.md), and every
option in [`settings-reference.md`](settings-reference.md).

To run a command of your own when a Pi session reaches a moment, write a Pi extension. Switchboard has no
setting for it because Pi loads your extensions on every launch, including the ones Switchboard starts.
Put a file in `~/.pi/agent/extensions/`:

```ts
// ~/.pi/agent/extensions/notify-when-done.ts
import { spawn } from "node:child_process";

export default function (pi: any) {
  pi.on("agent_settled", async () => {
    spawn("my-notify", ["Pi is waiting for you"], { stdio: "ignore", detached: true }).unref();
  });
}
```

It runs in both Pi backends and can use any event Pi offers: `session_start` and `tool_result` as well as
`agent_settled`. Pi's own documentation lists the rest. An extension in a project's `.pi/extensions/` loads
only once Pi trusts that project.

## Handoffs across backends

A **handoff** is a packet that summarises the actual state of the work — written by an agent, reviewed by
you, then either used to seed a fresh lean session or saved as a markdown file in the project
(`docs/handoffs-convention.md`).

**You choose who writes it**, because that is a real trade-off and not something the app should guess:

- **This session's agent.** It summarises what it is already holding, so the content is as good as it
  gets. If the session is not running it is **resumed for a single turn** and closed again — which costs
  tokens, so it is confirmed first, in those words.
- **A new session.** A fresh agent **reads this session's transcript** and writes the packet itself.
  Nothing is resumed and the old session costs nothing; the new one does the reading.

Both routes work on every backend. A backend declares how its transcript can be reached
(`transcriptAccess`): most have a file, and Hermes — whose history lives in SQLite — has it **exported**
for the reader. Any future database-backed backend declares the same and works the same.

There is also a **starter prompt** you can copy to the clipboard. It is *not* a handoff: it holds no
summary, only instructions telling a fresh session to work the state out for itself. It is named for what
it is, and it never enters the library.

**Resuming a saved handoff asks which backend should run it** — and that is not an inconsistency with
"resume keeps its backend". Resuming a *session* continues it, so it must stay on its own binary.
Resuming a *handoff* starts a **new** session seeded with context, so it is free to run anywhere; the
picker defaults to the backend that produced it. If that backend is no longer available, the row says so
instead of quietly running the packet somewhere else.

**The prompts.** There are two, because there are two routes: a *summarise* prompt (asked of this
session's agent) and a *read* prompt (given to the new one, with `{transcript}` pointing at what it should
open). Both have a built-in default, both can be changed globally in *Documents → Handoffs*, and both
can be overridden per backend on that backend's page — so a CLI with its own skill or wording gets exactly
what you write for it. A slash command is that CLI's own; point a backend at a command it has.

If the agent answers nothing at all, you are asked before its **previous** message is offered to you as
the packet — a handoff that silently describes the wrong state is worse than no handoff.

## Turning a backend off

Disabling a backend removes it from the launch menu, stops scanning its store, and stops it counting
toward the mixed-mode badges. It does **not** erase anything: its sessions stay visible and searchable.
One exception: when an update rebuilds the search index, the sessions of a backend that is off at that moment are found again
only once it is switched on.

---

## Guarantees

These hold across the whole system, not per backend:

1. **Claude is unchanged.** Same command line, same environment, same discovery. A Claude-only user sees
   the app they had.
2. **One backend per session, fixed at start.** A session's backend is recorded in the session cache and
   is authoritative; resume reapplies it.
3. **Secrets are `$VAR` references, resolved at spawn, never on disk** — in profiles and in custom
   launchers alike. An unresolved reference is dropped, not defaulted.
4. **Disable is not delete.**
5. **Backends cannot damage each other's data.** Refreshing, hiding or deleting a project only ever
   touches the rows of the backend whose files actually went away.
6. **Project grouping is central and backend-agnostic** — by working directory, for every backend.

---

## Adding a backend, or changing a parser

The contract, the design decisions and the traps live in the spec:
**[`specs/09-multi-llm.md`](specs/09-multi-llm.md)**.

What each backend actually writes on disk (taken from real installs — the published docs were wrong in
three places): **[`backend-formats.md`](backend-formats.md)**.
