---
paths:
  - "src/backends/hermes/**"
---

# Hermes: a store that soft-deletes

The rules for the whole area are in `.claude/rules/backends.md`.

## Hermes reads a store that soft-deletes (#864)

Hermes 0.23 (schema 33) keeps rewound rows (`active = 0`), archives compacted ones (`active = 0, compacted = 1`) and
types scaffolding by `display_kind`. `src/backends/hermes/reader.js` (`rowFilters`) filters on whichever of those
columns the store has, found by `PRAGMA table_info`, never by a version number. **Two filters, deliberately**: content
reads (first prompt, user count, `readMessages` for the viewer) drop soft-deleted and scaffolding rows, and the turns (`turns`: the
digest and `searchTurns`, #951) keep compaction-archived rows (`active = 0, compacted = 1`, real history, as in Hermes' own search),
each message once: a compaction inserts the archived head again as live rows;
busy/idle and the last-activity stamp drop soft-deleted rows and the `model_switch` / `personality_switch` markers
(no turn follows them), keeping the other kinds because a hidden prompt, a notification, a result card or an
`auto_continue` starts a turn; a `failed_turn` notice has no `finish_reason` and `lastMessage` reports it as a finished
turn. The first prompt has its own query (the turns include archived history). A new Hermes query over `messages` goes through `rowFilters`; `ended_at` is written by 0.23 but
stays null on a session left open and is NOT cleared by `-r`, so it reads as "nothing happened since" and never as
live. `docs/backend-formats.md` has the columns and the measured facts.

**Live sessions on 0.23 (#864 part 2).** Ingest and pairing name the terminal surfaces by `created_source IN
('cli', 'tui')` when the column exists — never by `source`, which flips to `local` after the first turn — and leave out
empty launch stubs (no messages, no admission) and delegated children. Pairing offers only open, parentless rows
and compares directories through `pathKey`. Busy/idle is the turn ledger (`session_admissions`, the lease as
corroboration; any queued or started row is an active turn, minus what a later STARTED turn's end supersedes) when the
table exists and the message-row inference otherwise.
`followLiveSession` re-keys a tab onto the child of a branch (`fork`) or a compression continuation (`adopted`; the
compression step copies Hermes' own `_CHAIN_STEP_SQL`); the old row stays listed. A CLI `/new` (#869) is followed
(`clear`) only through the tab's own per-terminal breadcrumb: the spawn gets the terminal's tag in `buildLaunch`
(`terminalTag`), Hermes' `buildLaunch` sets `TERM_SESSION_ID` from it (`hermes/terminal-identity.js`, Windows only — a tty names the
breadcrumb elsewhere), and `followLiveSession(ref, { sinceMs, terminalTag })` reads that file and follows only where the
store agrees. Never by time or directory: the new row names neither. A `/branch` made
before the first pairing tick pairs the tab with the child (its parent was born in the tab's window). The daemon every
client of a home shares is protected by the `sharedDescendants` declaration: in argv mode (where `pty.pid` is the CLI's
launcher) the quit's escalation ends that process, not its tree; through a shell the tree kill stays. Reasoning: spec 09 and the Hermes section of `docs/backend-formats.md`.

**Hermes 1.0 and later states its own state** through OSC 7501 (`programStatus: { app }`, #936, spec 05). From the first report on, that
is the session's busy, idle and waiting, and the ledger above is not asked; a 0.23 that reports nothing stays with it.
