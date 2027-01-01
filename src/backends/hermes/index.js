// backends/hermes/index.js — the Hermes backend descriptor (Axis B, and the FIRST non-file backend).
//
// Hermes is the reason the discovery seam is dual-mode: its history lives in SQLite, not in files. All
// the db-specific work sits in reader.js; this file is the thin descriptor over it.
//
// Recon (docs/plans/multi_llm/research/hermes-format.md — from a REAL install, not web inference):
//   - Store: %LOCALAPPDATA%\hermes (HERMES_HOME overrides; ~/.hermes only on Linux/WSL). state.db is WAL.
//   - The binary is a real .exe (not an npm shim), so argv-mode spawn genuinely applies here.
//   - The TUI drives fine in our node-pty/ConPTY stack (smoke-tested) — BUT it takes ~12s to become
//     usable (heavy Python import). A freshly launched tab looks dead for ~10s; that is not a failure.
//
// Auth: Hermes self-authenticates from its OWN ~/.hermes/.env or OAuth. We inject NOTHING and we never
// read its credential files — the same stance we take with Codex's auth.json.
'use strict';

const fs = require('fs');
const path = require('path');

const reader = require('./reader');
const resources = require('./resources');
const { findOnPath } = require('../file-store');
const { deriveState } = require('./state');
const { changelogSource } = require('./changelog');
// The app's path identity (#563) — the same import direction `claude/plugins.js` and `codex/plugins.js` take.
const { pathKey } = require('../../app/path-containment');

// Hermes' own launch options — taken from its real `--help` (#160), not from its docs.
//
// The old comment here claimed the list was "deliberately small" because Hermes' config lives in its own
// config.yaml. That was half true and wholly misleading: Hermes self-authenticates and we inject no env,
// but it takes a dozen meaningful FLAGS, and declaring one of them meant a user could not configure it
// from Switchboard at all. Everything below is a top-level flag Hermes accepts on the interactive path.
//
// Deliberately NOT here: `--cli` / `--tui` (we run it in a PTY — its interactive mode is the whole
// point), `-z <prompt>` (the non-interactive one-shot; an earlier note here called it `-q/--query`, which
// its real `--help` does not have), and anything that moves its session store (we would then be watching
// the wrong place).
const configFields = [
  { id: 'model', label: 'Model', type: 'text', default: '',
    description: 'Model to use, e.g. anthropic/claude-sonnet-4; empty lets Hermes decide.',
    more: 'Hermes decides from its config.yaml.' },
  { id: 'provider', label: 'Provider', type: 'text', default: '',
    description: 'Inference provider; empty picks one automatically.',
    more: 'A built-in provider, or a name you defined under providers: in Hermes\' config.yaml.' },
  { id: 'toolsets', label: 'Toolsets', type: 'text', default: '',
    description: 'Comma-separated toolsets to enable for the session.' },
  { id: 'skills', label: 'Skills', type: 'text', default: '',
    description: 'Preload one or more skills, comma-separated.' },
  { id: 'worktree', label: 'Git worktree', type: 'toggle', default: false,
    description: 'Run in an isolated git worktree — for several agents on the same repo at once.' },
  { id: 'safeMode', label: 'Safe mode', type: 'toggle', default: false,
    description: 'Hermes\' own restricted mode.' },
  { id: 'acceptHooks', label: 'Auto-accept hooks', type: 'toggle', default: false,
    description: 'Approves unseen shell hooks from config.yaml without prompting; only for hooks you trust.' },
  { id: 'yolo', label: 'Bypass approvals (yolo)', type: 'toggle', default: false,
    description: 'Runs dangerous commands without asking.',
    more: 'Hermes calls this "at your own risk", and so do we.' },
  { id: 'passSessionId', label: 'Pass session id to agent', type: 'toggle', default: false,
    description: 'Include the Hermes session ID in the agent\'s system prompt.' },
  { id: 'ignoreUserConfig', label: 'Ignore user config', type: 'toggle', default: false,
    description: 'Ignores Hermes\' config.yaml for this run.',
    more: 'Credentials in .env are still loaded.' },
  { id: 'ignoreRules', label: 'Ignore rules and memory', type: 'toggle', default: false,
    description: 'Skip AGENTS.md, SOUL.md, memory and preloaded skills for this run.' },
];

// NOT an option YET, and this one shipped as one (#548). `checkpoints` was declared here and emitted
// `--checkpoints`, which bare `hermes` refused in 0.21.0: the flag then belonged to the `chat` SUBCOMMAND, and
// `checkpoints` at the top level is a subcommand of its own (inspect/prune the snapshot store). The toggle
// produced `hermes --checkpoints …` and argparse killed the session before the TUI started. It was removed
// rather than re-routed, because reaching the flag meant spawning `hermes chat` instead of `hermes`.
// Hermes 0.23 lists `--checkpoints` among its TOP-LEVEL options (and in `_CHAT_PASSTHROUGH`, so the TUI gets
// it), which removes that obstacle. It stays off the list until a real launch with it has been run — a session
// that dies at spawn is what #548 was — and `scripts/check-hermes-help.js` holds it as audited-excluded with
// that reason. #864 part 2 did not run that launch (it would write a session row into the user's own store),
// so it is still off: re-offer it after one real `hermes --checkpoints` start in a scratch directory.

// NOT an option, and the reason is worth keeping (#537). `--reasoning` looks like the obvious launch
// control this backend was missing, and it is parsed — but in the modern TUI it is then DROPPED:
// `_CHAT_PASSTHROUGH` in hermes 0.21.0's own `main.py` lists provider, toolsets, skills, worktree,
// checkpoints and the rest, and `reasoning` is not among them, so `_launch_tui` never receives it. Only
// the classic REPL branch below reads it. Switchboard passes neither `--tui` nor `--cli`, so which branch
// runs is the user's `display.interface` — and for anyone on the TUI the control would do nothing.
//
// The tell was in the help text and it reads backwards: `--model`, `--provider` and `--toolsets` all say
// "Applies to -z/--oneshot and --tui" precisely BECAUSE they are wired through the passthrough.
// `--reasoning` omits that sentence because it is not. An absent restriction is not universality.
//
// Since 0.23.1 it is worse than a dead control (#878, measured): the TUI REFUSES the flag
// (`_refuse_unforwarded_tui_flags`, exit 2, "No session was started."), so for a TUI user the launch itself
// would fail. `_CHAT_PASSTHROUGH` still does not carry it; Hermes points at `agent.reasoning_effort` in its
// config.yaml instead. `docs/backend-formats.md` ("Choosing a model and an effort at launch") has the details.

/**
 * Is Hermes actually installed? The recon showed it ships its OWN venv + uv, so probing for a system
 * Python/git would give a false negative — the honest probe is simply "does the executable resolve?".
 */
function findExecutable() {
  // 1. A hermes on PATH (any platform).
  const onPath = findOnPath('hermes');
  if (onPath) return onPath;
  // 2. The install's own venv, which is where the Windows installer puts it. Hermes is a db backend, so
  //    it composes nothing else from file-store.js — but PATH resolution is PATH resolution.
  const venv = path.join(reader.hermesHome(), 'hermes-agent', 'venv', 'Scripts',
    process.platform === 'win32' ? 'hermes.exe' : 'hermes');
  try { if (fs.statSync(venv).isFile()) return venv; } catch { /* not there */ }
  return null;
}

/** { ok, reason } — gates whether we offer Hermes for launch at all. */
function probe() {
  const exe = findExecutable();
  if (!exe) return { ok: false, reason: 'The hermes executable was not found. Install Hermes, or add it to PATH.' };
  return { ok: true, exe };
}

/**
 * Hermes launch. It is a real executable, so we ask for argv-mode spawn (no shell in between).
 * Resume: `hermes -r <id>` continues a specific session (`-c` continues the last one).
 * We inject NO auth env — see the note at the top of this file.
 */
// The tab's terminal identity for Hermes' breadcrumb (#869): `./terminal-identity.js`.
const { terminalEnv, terminalIdFor } = require('./terminal-identity');

function buildLaunch({ cwd, resume, sessionId, options, terminalTag } = {}) {
  const opts = options || {};
  const args = [];

  if (resume && sessionId) args.push('-r', String(sessionId));
  if (opts.model) args.push('--model', String(opts.model));
  if (opts.provider) args.push('--provider', String(opts.provider));
  if (opts.toolsets) args.push('--toolsets', String(opts.toolsets));
  if (opts.skills) args.push('--skills', String(opts.skills));
  if (opts.worktree) args.push('--worktree');
  if (opts.safeMode) args.push('--safe-mode');
  if (opts.acceptHooks) args.push('--accept-hooks');
  if (opts.yolo) args.push('--yolo');
  if (opts.passSessionId) args.push('--pass-session-id');
  if (opts.ignoreUserConfig) args.push('--ignore-user-config');
  if (opts.ignoreRules) args.push('--ignore-rules');

  const exe = findExecutable();

  return {
    command: exe || 'hermes',
    args,
    // No auth: Hermes self-auths from its own .env/OAuth. Only the tab's terminal identity (#869).
    env: terminalEnv(terminalTag),
    cwd,
    spawnMode: 'argv',
  };
}

// --- LIVE-session hooks (the identity seam) ---
//
// Same problem Codex has, one layer down: Hermes creates its own session id in its DB, so the id we
// launched under is not the id it records. The main process uses these two hooks to find the store
// record for a session it just spawned, adopt that id, and then read busy/idle from it. Correlating by
// EARLIEST start (not latest activity) pairs sessions with their records in launch order.
function matchLiveSession({ cwd, sinceMs, claimed } = {}) {
  const claimedSet = claimed instanceof Set ? claimed : new Set(claimed || []);
  let best = null;
  let bestStart = Infinity;
  // #283: three-column candidates from `sessions`, not a discoverSessions() marker GROUP BY + a full
  // parseSession per candidate. Same correlation (earliest start, matching cwd), a fraction of the read.
  for (const c of reader.listLiveCandidates({ sinceMs })) {
    if (claimedSet.has(c.sessionId)) continue;
    // A branch child whose parent a tab already holds is that tab's move to make (`followLiveSession`), not a
    // new session for this one.
    if (c.parentId && claimedSet.has(c.parentId)) continue;
    if (!Number.isFinite(c.startedMs)) continue;
    if (sinceMs != null && c.startedMs < sinceMs) continue;
    // A cwd-less session, or one in a different cwd, is not the one we just launched in this project. The
    // compare is the app's own path identity (`pathKey`, memoised): Hermes spells the cwd the way the shell
    // did, so a branch child may come back with a directory differing from its parent's in case only (measured).
    if (cwd && (!c.cwd || pathKey(c.cwd) !== pathKey(cwd))) continue;
    // `bornMs` — see file-store.js: the core needs it to tell two unpaired sessions apart (#527).
    if (c.startedMs < bestStart) { best = { sessionId: c.sessionId, ref: c.sessionId, bornMs: c.startedMs }; bestStart = c.startedMs; }
  }
  return best;
}

/**
 * The RESUME half of the identity seam. `matchLiveSession` looks for a record that appeared AFTER we
 * spawned — which is right for a new session and impossible for a resumed one: `hermes -r <id>`
 * continues an existing row whose `started_at` long predates the relaunch. Without this hook a resumed
 * session would never find its record (so busy/idle would never fire, and the search would be re-run on
 * every watcher flush), and worse: the next NEW session in the same cwd is "newer than our launch", so
 * the stale claim would adopt ITS id and collapse two tabs onto one identity.
 *
 * On resume we already hold the backend's own id, so no correlation is needed — just confirm the store
 * really has that record.
 */
function liveRefFor(sessionId) {
  if (!sessionId) return null;
  // #283: confirm the row exists with one indexed lookup — resume already holds the id, so the old full
  // parseSession (500-message pull, metrics GROUP BY) here bought nothing but ran on every flush.
  return reader.sessionExists(sessionId) ? String(sessionId) : null;
}

/**
 * The FOLLOW half of the identity seam (#864). A session the tab already tracks can move to a new row: a
 * branch or a fork from a rewind, or a compression continuation. The old row stays in the store; the process
 * carries on in the child. Answers `{ sessionId, ref, reason }` (`reason`: 'fork' or 'adopted', the two words
 * the re-key's Events record has) or null. `sinceMs` is the tab's own start, so a branch somebody made before
 * this tab opened is not its move.
 */
function followLiveSession(ref, { sinceMs = null, terminalTag = null } = {}) {
  // A CLI `/new` (#869) ends the row as `new_session` and opens a PARENTLESS one that names neither the old row
  // nor, on a gateway store, a directory (`record_cwd=False`), so the store alone cannot tie it to this tab and a
  // guess by time could pull the tab onto a session started in another terminal. The tab's own breadcrumb can: it
  // is written under the identity this tab's spawn set (`terminalEnv`), and the reader follows it only where the
  // store agrees. With no breadcrumb under the tab's tag (a tty platform, a spawn from before this change) a tab
  // stays on the ended row, as before.
  return reader.followTarget(ref, { sinceMs })
    || (terminalTag ? reader.followNewSession(ref, { sinceMs, terminalId: terminalIdFor(terminalTag) }) : null);
}

/**
 * Busy/idle for a live session: re-read its row (the watcher fires on every WAL commit).
 *
 * `ctx.lastOutputMs` matters here too (D21). Hermes states only that a session ENDED (`ended_at`); it
 * never says "I am working". Busy is inferred from "no end + recent messages", so a turn that thinks or
 * runs a tool for longer than the activity window without writing a message would read as idle while it
 * works. The PTY stream says whether the process is still talking — used only to keep such a turn out of
 * idle, never to declare one busy.
 */
function liveState(ref, ctx = {}) {
  // `readLiveStateGated`, not `parseSession`: this fires on every WAL commit, and busy/idle needs two
  // columns — not the 500-message text pull and the metrics GROUP BY a full parse does (#155). The gate
  // (#282 lever 1) skips even those two reads when state.db has not moved since the last flush.
  const row = reader.readLiveStateGated(ref);
  if (!row) return null;
  return deriveState(row, Date.now(), ctx);
}

// Where the CLI ITSELF writes (#241). Our scan override and the CLI's own env name the same thing here
// (the home dir holding state.db), so isolation is a straight hand-over. Null unless isolated.
function cliHomeEnv() {
  const store = process.env.SWITCHBOARD_STORE_HERMES;
  if (!store) return null;
  return { HERMES_HOME: store };
}

module.exports = {
  id: 'hermes',
  // Where this CLI publishes what changed (#528). The core knows none of these pages; it asks each
  // backend, and a backend without a public changelog simply declares nothing.
  changelogSource,
  cliHomeEnv,
  prepareIsolatedHome: null,   // #938: declined, only Claude has the setting
  label: 'Hermes',
  description: 'General AI agent with its own session store.',   // shown in the Backends settings list (#212)
  tier: 1,
  axis: 'B',
  status: 'ready',
  monogram: 'H',
  colour: 'hermes',
  // MEASURED in a live session, which is the only way this line is allowed to be written: the bare keys
  // do NOTHING in Hermes — the history only pages under Shift, which is xterm's own scrollback. So the
  // TUI is not using them and xterm holds the transcript. What stood here before ("Hermes scrolls its
  // transcript and overlays on PageUp/PageDown") was read off a keymap and was wrong.
  pageKeyTarget: 'viewport',
  // MEASURED in a real pty: Hermes' composer inserts a newline on the kitty protocol's CSI 13;2u, so
  // Shift+Enter already worked here before #493 and keeps the sequence it was measured on.
  newlineKeySequence: '\x1b[13;2u',
  supportsFork: false,   // no confirmed fork flag — do not offer what we cannot do (see codex/index.js)
  // False by DECISION, not by absence — and NOT because Hermes lacks the concept. An earlier version of
  // this comment said there is no child session; that was wrong, and the correction is worth more than
  // the claim was (#535). What follows is the state of the store; the decision is at the end (#553).
  //
  // Hermes writes a full session row per delegated child: `delegate_tool.py` builds the child with
  // `platform="subagent"` and a `parent_session_id`, `run_agent.py` creates the row, and it lands in the
  // SAME `state.db` this backend already reads — Hermes' own comment says it must, or "lineage /
  // session_search break". So there is a transcript for `listSubagents` to name.
  //
  // **The discriminator is `model_config._delegate_from`, not `source`.** A child under a CLI turn gets
  // `source: 'subagent'`, but one spawned under a gateway turn INHERITS the gateway's source while still
  // carrying the marker — that is spelled out in Hermes' own test fixture. And `parent_session_id` alone
  // is not enough either: a conversation-compression continuation has one and no marker, which is lineage
  // rather than delegation, and this backend already declares `resolveLineage` for that case.
  //
  // `async_delegations` is the async queue beside it (state, task_json, result_json), not the register.
  //
  // **The decision (#553): a delegated child belongs to its parent's turn, and this app does not surface
  // it.** Hermes takes the same line — its own session search hides these, and it excludes their
  // transcripts from its trigram index because on a fan-out-heavy install they are ~70 % of all message
  // bytes. Nothing here shows them either, and that is already consistent rather than accidental: the
  // reader's `INGEST_SOURCES` allow-list holds them out both ways round, `source: 'subagent'` under a CLI
  // turn and an inherited gateway source under a gateway turn.
  //
  // Three hooks would not have been the work. The SEAM has a fourth part nobody declares: the drive.
  // `detectSubagentTransitions` (`src/session/session-transitions.js`) is only ever called from Claude's
  // store — `PROJECTS_DIR` plus the session's folder — and its own comment names generalising that watch
  // as #235's sibling rather than part of this seam. And completion there is decided by 30 s of unchanged
  // MTIME, which is a property of a growing file and not of a row somebody updates.
  //
  // **If this becomes real, reopen #553 with the numbers.** What would make it real: Hermes actually in
  // use here with `delegate` turns in its store. Then the cheap half is the listing alone — the JSONL
  // viewer asks `listSubagents` directly, so the children become readable without the drive — and it is
  // declared `limited` with a note, never a bare `yes` the live half does not honour.
  supportsSubagents: false,
  // Lineage (#193): Hermes records a real parent in its store (`parent_session_id`), which the reader
  // surfaces as `lineageParentRef`. A hard link.
  resolveLineage: (row) => (row && row.lineageParentRef ? { lineageParentId: row.lineageParentRef, lineageKind: 'parent' } : null),
  // A session's opening slash command (#229): Hermes stores messages as SQLite rows, and no measured
  // session opens with command markup in the message text. Declines until one does.
  openedWithCommand: () => null,
  // How full the context window is (#620): Hermes stores token TOTALS per session, and `messages.token_count`
  // was empty in every measured row, so the last turn's input is not in its store. Declines.
  compactionPoint: () => null,   // #957: no launch option of this CLI fixes a compaction size
  contextWindow: () => null,
  // The launch option a resume should carry (#754): `sessions.model` is readable, but whether it follows a
  // mid-session switch and whether `-r <id> --model` is honoured were not measured. Declines on purpose.
  resumeLaunchOptions: () => null,
  // The recent turns as neutral messages (#507), through the same reader the viewer uses.
  readTurnDigest: (row, opts) => (row ? require('./turn-digest').readTurnDigest(row.sessionId || null, opts) : null),
  // Hermes sessions are rows in state.db, not files — there is no transcript path (#211).
  transcriptPathFor: (row) => (row && row.filePath) || null,
  // Hermes keeps no plans store (#227).
  plansDir: () => null,
  /**
   * The instruction files Hermes reads (#451).
   *
   * This said `[]` and "no per-project instruction files", while the `ignoreRules` launch option fifty
   * lines up offers to "skip AGENTS.md, SOUL.md, memory and preloaded skills for this run" — an option
   * that only makes sense if they are read otherwise. The launch option was right. Hermes' own
   * `coding_context` names the set: `AGENTS.md`, `CLAUDE.md`, `.cursorrules` as project context files,
   * with `SOUL.md` and `.hermes.md` alongside them, taken from the working directory or from HERMES_HOME.
   *
   * So a project's `AGENTS.md` is Codex', Pi's AND Hermes' — the row wears all three badges — and a
   * Hermes-only project now shows its instruction files instead of nothing.
   *
   * `SOUL.md` at the home is also in `listResources`; the tab dedupes by path, so it appears once with
   * both claims recorded rather than twice.
   */
  memorySources: (scope) => {
    const files = ['AGENTS.md', 'CLAUDE.md', '.hermes.md', 'SOUL.md', '.cursorrules'];
    const root = (scope && scope.projectPath) ? scope.projectPath : reader.hermesHome();
    if (!root) return [];
    const displayPath = (scope && scope.projectPath)
      ? require('../../session/derive-project-path').projectShortName(scope.projectPath) + '/'
      : '';
    return files.map(name => ({ kind: 'file', path: path.join(root, name), displayPath, source: scope && scope.projectPath ? 'project' : 'home' }));
  },
  // No `deleteSessions` and no `rewriteProjectPath`: its sessions are rows in a database Switchboard
  // opens read-only and may never write (#2914). The Remove dialog offers no switch for Hermes and shows
  // this sentence instead of a control that could not do anything.
  deleteBlockedReason: 'its history lives in a database Switchboard may only read',
  // Its history is in SQLite: there IS no file another agent could open. Switchboard exports the
  // messages to a temp file when a fresh agent is asked to read this session. Any future db-backed
  // backend declares the same and gets the same treatment.
  transcriptAccess: 'export',
  // Hermes loads a heavy Python stack before its TUI paints — measured at ~12s on a warm machine
  // (T-5.0). Said out loud, because a silent black tab for 12 seconds reads as a crash.
  //
  // On a HERMES_HOME that has never run, the first launch also builds its own dependency environment, which
  // measured ~5.5 minutes once (and asks a first-run telemetry question). That is a fresh or isolated home,
  // not a normal start; the hint is one static line, so it says both (#864, docs/demo-env.md).
  startupHint: 'Starting Hermes — its TUI takes about 10-15 seconds to appear (minutes on its very first start in a new home).',
  // Hermes 0.23 runs ONE gateway daemon per HERMES_HOME. The first CLI starts it as its own descendant and
  // every later CLI, the TUI, editors and bots attach to it (measured: it idles out ~600 s after the last
  // client). A `taskkill /T` of one CLI's tree therefore stopped it for everyone, and the others paid up to ~18 s
  // to respawn it. So the quit's escalation ends only the CLI's own process (in argv mode, where the pty's
  // process is its launcher; ending it also ended its python children, measured); a plain pty close leaves the
  // daemon alone (measured), which is what the user's Stop does (#864).
  sharedDescendants: true,
  // The same daemon when another CLI's session has started it: a Hermes run by an agent (#986).
  // Each part of this pattern matches in one way only: two ways per option double the time with every option (#1006).
  isSharedHelper: (commandLine) => /^(?:"[^"]*pythonw?[\d.]*(?:\.exe)?"|\S*pythonw?[\d.]*(?:\.exe)?)\s+(?:-\w+\s+)*-m\s+hermes_cli\.main\s+(?:-[\w-]+(?:=[\w./\\:-]+|\s(?!-)[\w./\\:-]+)?\s+)*gateway\s+run\b/i.test(commandLine),
  // ...and until it HAS appeared it cannot take input. A handoff packet pasted into a Python process
  // that has not built its input loop yet is simply lost, so the seeding path waits this long before it
  // even starts looking for the terminal to settle (#148). Our own startup hint counts as output, so
  // "the terminal went quiet" is not a usable readiness signal here on its own.
  seedGraceMs: 20000,
  // Per-spawn MCP injection (spec 34): declines for now — no per-spawn MCP channel is wired for Hermes yet.
  providesMcpInjection: false,
  // Per-spawn MCP prune (spec 36): declines for now; no `buildMcpPrune` until a step wires one.
  providesMcpPrune: false,
  // Live MCP reload (spec 50): null declines; a backend that can answers { manual, auto, when, removes } and fills the rpc hooks.
  mcpReload: () => null,
  // Not a review target (spec 39): a review runs on a pipe, and Hermes has no pipe driver here.
  reviewProfile: () => null,
  // Not a task target (spec 41 E4): a task runs on a pipe, and Hermes has no pipe driver here.
  taskProfile: () => null,
  // No idle maintenance (spec 45 E2): its `/compress` would have to be typed into the terminal, which can race the composer.
  idleMaintenance: () => null,
  // No session flow (spec 46, #826): the history is rows in a SQLite database, not a transcript file a reader can stream
  // line by line, and nothing in it was measured for steps, checkpoints or compaction. An honest decline, not a fake read.
  sessionFlow: () => null,
  readSessionFlow: () => null,
  // External MCP servers (spec 36): no channel for them at all.
  externalMcpTakes: null,
  // The capability matrix's answers for Hermes (#439) — declared, not derived from hook presence; see
  // `src/backends/capabilities.js` for why, and for the catalog these ids come from.
  // Spec 47 (#870): declines, the signal could not be verified in its store (docs/backend-formats.md, File edits, commits and pushes).
  reportsChanges: false,
  // The reader reports the session's text per turn into `row.searchTurns` (#951, `../turn-text.js`), compaction-archived turns included.
  reportsTurns: true,
  // What to keep of the search text from before #951 where only that is left (the transcript is gone). Hermes's held tool output, unmarked: nothing.
  keepOldSearchText: () => '',
  // Spec 48 (#877): measured (T1) Hermes' own normaliser keeps the cache apart from input. `costStatus` is the store's
  // `cost_status` verbatim (reader.js), whose enum is undocumented: only these words count as settled, anything else is an estimate.
  // This is the list that used to sit in the renderer (`SETTLED_COST_STATUS`).
  cacheAccounting: 'additive',
  costSettled: (status) => ['actual', 'settled', 'final', 'confirmed', 'billed'].includes(String(status || '').toLowerCase()),
  // Spec 48 V11 (#883): declines. Hermes has no usage reading, so there is no window to project.
  reportsUsageWindows: false,
  capabilities: {
    fork: { state: 'no', note: 'no confirmed fork flag' },
    deleteSessions: { state: 'no', note: 'its history is in a database Switchboard may only read' },
    moveProject: { state: 'no', note: 'the working directory is a column in that read-only database' },
    transcriptHandoff: { state: 'yes', note: 'exported to a temporary markdown file first' },
    lineage: 'yes',
    modelList: 'no',
    endpoint: 'no',
    projectTrust: { state: 'no', note: 'no per-project trust gate' },
    subagentSessions: { state: 'no', note: 'it has delegated child sessions; they belong to their parent\'s turn and are not surfaced, as Hermes itself hides them' },
    liveOwners: { state: 'no', note: 'unmeasured for this CLI' },
    stopLiveOwner: { state: 'no', note: 'it reports no live owners, so there is no process to name' },
    liveRebinding: 'no',
    queuedTurn: { state: 'no', note: 'it records no prompt queue, and fires no turn-boundary hooks' },
    contextFill: { state: 'no', note: 'its store keeps token totals per session, not what the last turn sent' },
    turnDigest: 'yes',
    resumeModel: { state: 'no', note: 'whether its stored model follows a mid-session switch and whether resume honours --model is unmeasured' },
    quota: { state: 'no', note: 'reports no plan allowance' },
    mcpInject: { state: 'no', note: 'declines for now; no per-spawn MCP channel is wired for it yet' },
    mcpPrune: { state: 'no', note: 'declines; Hermes has no per-launch channel to hide the servers it loads itself' },
    mcpReload: { state: 'no', note: 'declines; a session of this CLI has no channel to add or drop servers while it runs' },
    review: { state: 'no', note: 'a review runs on a pipe, and Hermes has no pipe driver here' },
    task: { state: 'no', note: 'a task runs on a pipe, and Hermes has no pipe driver here' },
    idleMaintenance: { state: 'no', note: 'it needs a pipe, and Hermes has no pipe driver here' },
    sessionFlow: 'no',
    restoreFiles: { state: 'no', note: 'not measured for this CLI' },
    sessionChanges: 'no',
    usageWindows: { state: 'no', note: 'reports no usage reading' },
    resourceDiscovery: { state: 'limited', note: 'global only — it keeps no per-project configuration' },
    contextFiles: { state: 'no', note: 'which files it loads, and when, is not worked out yet' },
    resourceDepth: 'yes',
    resourceWrite: 'yes',
    skillInvoke: 'yes',
    resourcesFrom: { state: 'no', note: 'it neither offers its resources to another CLI nor takes any over' },
    planDirSetting: { state: 'no', note: 'writes no plan documents at all' },
    plans: { state: 'no', note: 'keeps no plans store' },
    projectConfig: 'no',
    viewportPaging: 'yes',
  },
  configFields,
  buildLaunch,
  // No first prompt on the command line (#888): only the `chat` subcommand takes one (`-q`), and this backend
  // launches bare `hermes`. The renderer keeps a first prompt for the user to insert.
  initialPromptArgs: null,
  probe,
  findExecutable,
  /**
   * How Hermes is asked to run one of its skills (#462). Measured in a running session: typing `/air`
   * offers `/airtable` with the skill's own description, so the command is the skill's directory name.
   *
   * Not to be confused with the `--skills` LAUNCH flag above, which preloads skills for a whole run and
   * says nothing about what a session already at its prompt accepts.
   */
  skillInvocation: ({ name }) => (name ? '/' + name : null),
  listResources: resources.listResources,
  contextFiles: null, // #964: declines until its load rules are worked out
  // #803: Hermes declares no plugin state; the core lists its plugin directory from `listResources`.
  listPlugins: null,
  listApps: null,
  // #632 offers another backend's resources to Pi, and the owner named Claude, Codex and Antigravity as
  // the sources. Hermes has skills too; it declines until somebody asks for it, rather than by accident.
  sharedResources: null,
  expandResource: resources.expandResource,   // one level into a listed directory (#440)
  // Hermes' own settings are `config.yaml` (#441). Its hooks are arbitrary files and stay out — a hook
  // is something that RUNS, and this is an editor for what a CLI reads.
  resourceEditing: { extensions: ['.md', '.markdown', '.yaml', '.yml', '.json'] },
  // Hermes' skills are directories; its bundles and hooks are not offered (#441).
  resourceScaffolds: [
    { kind: 'skill', layout: 'dir', entryFile: 'SKILL.md', sources: ['skills-directory'],
      // #708: the first skill when the skills directory is not there yet.
      dirFor: (q) => resources.dirFor({ ...q, kind: 'skill' }),
      template: (name) => `---
name: ${name}
description: 
---

` },
  ],

  // --- the dual-mode seam, db side ---
  discoverSessions: reader.discoverSessions,
  parseSession: reader.parseSession,
  parseSessionIncremental: reader.parseSessionIncremental,
  watchTargets: reader.watchTargets,
  // A db-store backend has no transcript file, so it supplies its messages directly — this is what
  // makes "View messages" and the handoff pre-fill work for it (#148).
  readMessages: reader.readMessages,
  deriveState,
  matchLiveSession,
  liveRefFor,
  followLiveSession,
  liveState,
  // Hermes 1.0 states idle, working, blocked, done and error through OSC 7501, unasked and through ConPTY (#936, measured on 1.1.1;
  // `display.program_status`, on by default). 0.23 sends nothing, and `liveState` above answers as before.
  programStatus: { app: 'hermes' },
  // MEASURED on 0.23.1 (#864): the row is created when the CLI or TUI launches (message_count 0), ~4 s after
  // the spawn with a warm gateway daemon and 14-18 s cold. 'spawn' is therefore right, and the 60 s grace of
  // the missing-record notice covers the cold start.
  recordAppearsAt: 'spawn',
  PARSER_SCHEMA_VERSION: reader.PARSER_SCHEMA_VERSION,

  // No `projectTrust` (its config.yaml has no per-project trust gate — `trust_recent_files` is about
  // files, not projects) and no `rewriteProjectPath`: a Hermes session's cwd is a COLUMN in state.db,
  // which we open read-only and may never write (#2914). A remap therefore cannot move its sessions, and
  // the project manager says so instead of silently leaving them behind (#171).

  // Sessions with no cwd (gateway/cron chats — a general agent genuinely has no working dir) group into
  // a backend-scoped bucket rather than being forced under a project (§5.9). The store root is a real
  // path, so the Projects view handles it like any other.
  sessionBucketPath: () => reader.hermesHome(),

  setHome: reader.setHome,
  dbPath: reader.dbPath,
};
