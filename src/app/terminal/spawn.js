// The spawn: everything that turns "open a terminal for this session" into a live PTY.
//
// The biggest single thing main.js did, and the last of the nine to move (#213) precisely because it
// touches all the others: it mutates watch/adopt.js's live maps on exit, calls app/variables.js's secret
// cleanup, asks app/settings.js for the cascade, and hands the MCP bridge the window.
//
// WHAT IS ACTUALLY HARD HERE, so nobody "simplifies" it back:
//  - Resume is BACKEND-BOUND (§5.11). Resuming without an explicit choice must keep the session's
//    recorded backend, or it spawns `claude --resume <codex-uuid>` and hands the user a dead tab.
//    session_cache.backendId is the authoritative provenance; the overlay is only the bridge until the
//    first scan (§5.7).
//  - The OSC-0 TITLE heuristic is CLAUDE'S ALONE (#120). Its idle half is the literal character ✳. Run
//    it against a CLI that also spins in its title — Codex does — and the busy latch closes on the first
//    frame and can never open again: the tab reads "working" forever at an idle prompt.
//  - argv mode is not a preference, it is Windows. CreateProcess cannot run the `.cmd` shim an npm CLI
//    installs, so argv is honoured only when the command resolves to a real executable.
//  - The env order is backend → the user's backendEnv → template, and the template's keys are lifted out
//    of launch.env first. Get it backwards and a global variable silently overrides the template the
//    user picked by name.
//
// ctx is large because this handler genuinely is the crossroads. Every entry is either a `const`
// collaborator passed by reference, or a getter for something main.js reassigns — never a captured value.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const pty = require('node-pty');
const { followTerminal } = require('../session-job');
const { resolveShell, isWindows, isWslShell, windowsToWslPath, ptyShellArgs, quoteArgvForShell } = require('./shell-profiles');
const { settingsOwnerPath } = require('../../shared/worktree-path');
const backendModes = require('../../shared/backend-modes');
const { normalizeLauncher } = require('../../shared/custom-launchers');
const { stripTerminalQueries } = require('../../shared/terminal-queries');
// The longest first prompt put on a command line (#888). A Windows command line holds 32 767 UTF-16 units, and the
// launch beside the prompt (MCP overrides, extension paths, flags) needs its share; longer text is kept for the user.
const INITIAL_PROMPT_MAX_CHARS = 16000;
// The longest command line a launch with a first prompt may write (#888), below the 32 767 Windows takes, with room for
// what a shell wrapper adds around it (`bash -l -i -c "…"`, node-pty's own escaping).
const COMMAND_LINE_MAX_CHARS = 30000;
const { classifyAttentionSignal } = require('../../shared/attention-source');
const { appendToOutputBuffer, MAX_BUFFER_SIZE } = require('./output-buffer');
const { decideOsc94, progressRuns } = require('./osc-busy');
const { createProgramStatus } = require('./program-status');
const { afkTimeoutToEnvMs, resolveAfkTimeoutSec } = require('./afk-timeout');
const { encodeProjectPath } = require('../../session/encode-project-path');
const { readableError } = require('../readable-error');
// Only for `stopTargetFor` — the one answer to "may this owner's process be ended" (#607), shared so
// this refusal and the poller's published entries cannot offer different buttons for the same owner.
const liveOwners = require('../live-owners');
// The ONE answer to "where does this project keep its handoffs and its plans" (CLAUDE.md reflex 12).
// Asked here so a backend that offers those conventions inside its own session names the same
// directories the handoff prompt and the plan prompt do — a second reading of the setting is how two
// surfaces start naming different ones.
const conventionDirs = require('../convention-dirs');
const resourceSources = require('../resource-sources');
const { composeMcpInjection, ownServerSource, externalServersSource, externalServersFor } = require('../mcp-inject');
const { createSessionNotice } = require('../session-notice');
const { composeMcpPrune } = require('../mcp-prune');
const { readExternalMcpPrune } = require('../external-mcp');
const { conptyBuildHint } = require('./conpty');
const { ownsId, deleteIfOwner, beginOpen, exitFacts } = require('./session-identity');
const { measured } = require('../../perf');
const { resolveResumeOptions, previewResumeOptions, withoutResumeMark } = require('./resume-options');
const missingCwd = require('./missing-cwd');
// How long a launch waits for "is this another account's session" (#927): a tail and a config read. Past it the
// launch goes ahead as before, and the CLI's own dialog is the fallback.
const ACCOUNT_CHECK_MS = 1500;

let ctx = null;

/**
 * @param {object} context
 * @param {() => Electron.BrowserWindow|null} context.getMainWindow  a GETTER — see the ctx rule.
 * @param {() => boolean} context.getAppQuitting  also a getter: it flips during quit, and the PTY's own
 *   onData/onExit fire AFTER it does (ConPTY flushes asynchronously after kill), when the DB is closed.
 * @param {Map} context.activeSessions
 * @param {Map} context.liveStoreRef  watch/adopt.js's — the exit handler drops this session's claim
 * @param {Map} context.liveBusy
 * @param {object} context.cleanPtyEnv
 */
function init(context) {
  ctx = context;
}

// How long a PLAIN terminal may stay mute before it says so in its own screen (#585). Long enough that
// a shell reading a slow profile is not accused of being broken, short enough that nobody sits in front
// of a black tab wondering. Measured against the shells this picks on Windows: Git Bash's login shell
// prints its prompt in well under a second.
const SILENT_TERMINAL_NOTICE_MS = 6000;

// A session row with a NULL backendId was written before #161, when every session was Claude's. This is
// that legacy default (answer 1 in `.claude/rules/backends.md`), never a live launch target.
const LEGACY_SESSION_BACKEND = 'claude';

/**
 * What that terminal is told. A pure function because it is the only part of the silence path a test can
 * reach — `pty.spawn` is required at module load, so the timer around it has no seam (the same reason
 * `test/spawn-first-resize.test.js` gives for reading this file as text).
 *
 * It names the shell by BASENAME on purpose, and that is a rule rather than a preference: the spawn
 * failure a few hundred lines down keeps the path out of the user's screen for the same reason (#457,
 * `readableError`) — the terminal gets a sentence, the log gets the detail.
 */
function silentTerminalNotice(shellPath, ms) {
  const secs = Math.round(ms / 1000);
  return `\x1b[33m── ${path.basename(String(shellPath || 'the shell'))} has printed nothing in ${secs}s — it may be `
    + 'waiting on something, or it may not run as an interactive shell here. Settings → Terminal shell '
    + 'picks another one. ──\x1b[0m\r\n';
}

const windowLive = () => {
  const w = ctx.getMainWindow();
  return !!w && !w.isDestroyed();
};
const sendToWindow = (channel, ...args) => {
  const w = ctx.getMainWindow();
  if (w && !w.isDestroyed()) w.webContents.send(channel, ...args);
};

// The same status fact, sent onward for RECORDING rather than for raising (#395, #396). Two halves, and
// only one of them is conditional:
//
//   the session's own record   ALWAYS written, by the main process (app/timeline.js)
//   the renderer echo          sent only when the window that RENDERS this session is NOT the main one,
//                              which already heard it on the channel above — so it cannot double-record,
//                              and it can never raise: its receiver writes that window's timeline alone
//
// main.js composes the two; app/detach.js owns the owner-versus-main rule. Both live in one place rather
// than in each of the three producers.
const echoTimeline = (sessionId, kind, source, reason) => {
  if (ctx.sendTimelineSignal) ctx.sendTimelineSignal(sessionId, { kind, source, reason: reason || '' });
};

// The byte stream goes to the window that RENDERS this session — its own, once it was detached (#2),
// otherwise the main window. Only this channel routes: the sidebar, the attention inbox and the badges
// live in the main window and must keep hearing about a detached session, so lifecycle and status
// events keep using sendToWindow above.
const sendTerminalData = (sessionId, data) => {
  const w = ctx.windowForSession ? ctx.windowForSession(sessionId) : ctx.getMainWindow();
  if (w && !w.isDestroyed()) w.webContents.send('terminal-data', sessionId, data);
};

// --- Alternate screen tracking (#561) ---
//
// Which screen buffer the CLI is on. The app ACTS on this on reattach (see `openTerminal`), so a wrong
// answer is not a wrong diagnostic — it puts a freshly mounted xterm into a buffer the CLI never asked
// for, and the scrollback the CLI is writing into goes out of view.
//
// The four sequences that move a terminal between the normal and the alternate buffer. `1049` is the
// modern pair (save cursor + switch + clear), `47` the older one; both are in use.
const ALT_SCREEN_SEQS = [
  { seq: '\x1b[?1049h', on: true },
  { seq: '\x1b[?1049l', on: false },
  { seq: '\x1b[?47h', on: true },
  { seq: '\x1b[?47l', on: false },
];

// How many bytes of the previous chunk ride along into the next scan: one less than the longest
// sequence. With seven carried, every way of cutting an eight-byte sequence in two still leaves the
// whole of it inside `carry + chunk`. Derived rather than typed, so a sequence added above is covered.
const ALT_SCREEN_CARRY = Math.max(...ALT_SCREEN_SEQS.map((s) => s.seq.length)) - 1;

/**
 * What one PTY chunk says about the alternate screen, given the tail of the chunk before it.
 *
 * ConPTY hands a TUI's output over in small reads — 5-56 bytes measured — and cuts them wherever it
 * likes. A substring search over the chunk ALONE therefore matches neither half of a sequence that was
 * split across the boundary, and the transition is simply not seen: the flag then keeps whatever it last
 * said for the life of the session (#561). Carrying the previous chunk's tail fixes exactly that, and
 * the carry rolls forward, so a sequence cut into three or more pieces is matched too.
 *
 * WHAT THIS STILL CANNOT SEE, so nobody reads more into it than it does: this is a substring search, not
 * a parser, and the carry only closes the split-across-a-read case. A private-mode set spelled some
 * other way still matches nothing — most concretely a COMBINED one, `ESC [ ? 1049 ; 1000 h`, which the
 * renderer's `stripMouseReporting` already parses with a regex precisely because that form turns up.
 * Same for a transition whose bytes reach us interleaved with output in an order this search does not
 * expect. Only a real parser closes that class, and xterm already runs one; #561's second option (have
 * the renderer report the buffer type it actually has) is the shape that would use it.
 *
 * Two smaller things it fixes on the way:
 *  - The LAST transition in the scan wins. The predecessor applied "on" and then "off" unconditionally,
 *    so a chunk carrying leave-then-enter came out as `false`.
 *  - A sequence whose last byte sits inside the carry was already answered when that chunk arrived, so
 *    it is skipped. Without that, the same transition would be re-applied a second time and could
 *    overrule a later one.
 *
 * @param {string} carry  what the previous call returned as `carry` ('' for the first chunk)
 * @param {string} chunk  the raw PTY chunk
 * @returns {{ altScreen: boolean|null, carry: string }} `altScreen` is null when this chunk completed no
 *   transition; `carry` is what the next call must be handed.
 */
function scanAltScreen(carry, chunk) {
  // A session that predates this field hands us `undefined` — treat it as "no carry" rather than
  // throwing on the first chunk it ever receives.
  const head = carry || '';
  const scan = head ? head + chunk : chunk;
  let last = -1;
  let altScreen = null;
  for (const { seq, on } of ALT_SCREEN_SEQS) {
    const at = scan.lastIndexOf(seq);
    if (at < 0) continue;
    const end = at + seq.length - 1;
    // Wholly inside the carry: its last byte arrived with the previous chunk and was answered then.
    if (end < head.length) continue;
    if (end > last) { last = end; altScreen = on; }
  }
  return { altScreen, carry: scan.slice(-ALT_SCREEN_CARRY) };
}

/**
 * Where the buffered output ABOUT TO BE REPLAYED will leave xterm's screen buffer, or null when the
 * buffer carries no transition at all.
 *
 * The replay is handed to xterm verbatim and xterm parses it, so a transition still inside the ring
 * buffer happens on reattach whether or not this app injects anything. That makes the buffer the better
 * evidence of the two whenever it has any: it is what the terminal is actually about to be told.
 */
function altScreenFromReplay(chunks) {
  let state = null;
  let carry = '';
  for (const chunk of chunks || []) {
    const r = scanAltScreen(carry, chunk);
    if (r.altScreen !== null) state = r.altScreen;
    carry = r.carry;
  }
  return state;
}

/**
 * What the user is told about a session that is already running somewhere else (#172).
 *
 * IT DOES NOT CLAIM THE RESUME WILL FAIL, and that wording is a measurement, not caution. The first
 * version said the CLI "will not open it twice" — then a background agent listed as `blocked` was
 * resumed successfully while it sat in that list. What the list proves is that a process is associated
 * with the session; whether the CLI refuses depends on what that process is doing, and nothing in the
 * answer says so reliably.
 *
 * So the app reports what it knows and lets the user decide. Being wrong in the other direction — a
 * confident refusal of a session that was free — is the failure this whole path exists to avoid.
 *
 * Backend-neutral by construction: the two kinds read differently because they are different situations,
 * not because one of them is Claude's. A background agent has no window to switch to; an interactive one
 * is a terminal the user can go and find.
 *
 * THE PID IS NAMED WHENEVER THERE IS ONE, on either kind (#606). This used to be gated on the kind,
 * because a background agent was believed to run under a daemon with no pid to name — measured, a
 * background entry can carry one, and it names the process that actually holds the session. Withholding
 * it left the user with a refusal and nothing to look for; the renderer's own dialog was already showing
 * it in a detail row, so the two routes disagreed about the same owner.
 */
function liveOwnerMessage(owner) {
  const pid = owner.pid ? ` (pid ${owner.pid})` : '';
  const where = owner.kind === 'background'
    ? `as a background agent${pid}`
    : `in another terminal${pid}`;
  return `This session is already running ${where}. Opening it a second time can be refused outright, `
    + 'and where it is not, both runs write into one transcript. Fork a copy to branch off from where it '
    + 'is now — or resume anyway if you know it is free.';
}

/**
 * The shell a pasted or dropped path is quoted for, or null when the receiver is not a shell (#700).
 *
 * Only a plain terminal answers. In a CLI session `shellType` is the shell the CLI was launched THROUGH,
 * while the text is read by the CLI itself — so that session keeps the renderer's default quoting.
 */
function pathShellOf(session) {
  return session && session.isPlainTerminal ? (session.shellType || null) : null;
}

/**
 * What a spawn-applied option resolves to for THIS backend, in THIS project (#569).
 *
 * `app tool switches (#970) → global → project → template (#972) → session`, read for whichever backend is being spawned. **The id is not a backend
 * id in the core** — it comes off the descriptor the core was handed, so this file still knows none by
 * name. The hand-spelled `backendDefaults.claude` further down is the older shape and is deliberately
 * NOT migrated here: that would change live Claude launch behaviour inside a change about Pi.
 *
 * **It is a BACKSTOP, not the cascade's main road.** Every in-app launch path resolves the options in
 * the renderer and sends them, so `sessionOptions` normally carries the answer already and wins here.
 * What this covers is the path that sends nothing — a restore whose option lookup failed — where the
 * alternative is a session launched as though nobody had ever set anything. It does not reach a
 * template's own stored options, which is why it cannot replace that resolution.
 *
 * The defaults themselves are not merged in: a `configFields` default describes what the CLI does
 * anyway and is never sent, so "nobody said anything" has to stay distinguishable from "somebody chose
 * this". A backend reading its own option therefore tests for the value it does not want, not for the
 * value it does.
 *
 * The project blob is addressed through `settingsOwnerPath`, so a worktree resolves to its project and
 * gets the same answer every other option does (reflex 17).
 */
function spawnOptionsFor(backend, projectPath, sessionOptions) {
  // An Axis-A template's OWN options live in its template record; its global and project layers live
  // under the BASE's id, because a template borrows the base's binary and the base's settings page. So
  // the id to look under is `baseId` where there is one — reading `backendDefaults[<templateId>]` would
  // answer `{}` for a user who switched the option off for the backend itself.
  const id = backend && (backend.baseId || backend.id);
  if (!id) return { ...(sessionOptions || {}) };
  // Each scope goes through the layering on its own (#761): a driver reads the shared fields from its owner's
  // entry. The map is the FULL registry list, so a value stored under a switched-off owner still reaches it.
  const byId = new Map();
  try { for (const b of (ctx.backends.list() || [])) if (b && b.id) byId.set(b.id, b); } catch { /* the launching descriptor alone */ }
  if (!byId.has(backend.id)) byId.set(backend.id, backend);
  const globalBlob = ctx.getSetting('global') || {};
  const app = backendModes.appToolLayer(globalBlob.appToolDefaults, backend, byId);
  const g = backendModes.launchLayer(globalBlob.backendDefaults, backend, byId);
  const p = projectPath
    ? backendModes.launchLayer((ctx.getSetting('project:' + settingsOwnerPath(projectPath)) || {}).backendDefaults, backend, byId)
    : {};
  // A template's own record on top of both scopes (#972), as the launch dialog layers it. The dialog leaves an empty value
  // out of what it sends, so a template that empties an option would otherwise get its base's stored value back here.
  const own = {};
  for (const [k, v] of Object.entries((backend.isProfile && backend.templateOptions) || {})) if (v !== undefined && v !== null) own[k] = v;
  return { ...app, ...g, ...p, ...own, ...(sessionOptions || {}) };
}

/**
 * The open-terminal handler. Reattaches to a live session, or spawns a new PTY for it. The id counts as
 * being opened until the body is over on any path, so the late exit of a process this open replaces finds
 * the id taken even before the new session is registered (#854, `session-identity.js`).
 */
async function openTerminal(sessionId, projectPath, isNew, sessionOptions) {
  const endOpen = beginOpen(sessionId);
  try {
    return await openTerminalBody(sessionId, projectPath, isNew, sessionOptions);
  } finally {
    endOpen();
  }
}

/** One change of a session's own OSC 7501 state (#936). The end of a turn comes late, so the id is looked up here, after any re-key. */
function tellProgramStatus(session, openedAs, change) {
  if (session.exited || ctx.getAppQuitting()) return;
  const id = session.realSessionId || openedAs;
  ctx.liveBusy.set(id, change.kind === 'busy');
  ctx.log.info(`[OSC 7501] session=${id} → ${change.kind.toUpperCase()}`);
  if (typeof ctx.deliverBindSignal === 'function') ctx.deliverBindSignal(id, { ...change, settled: true });
}

async function openTerminalBody(sessionId, projectPath, isNew, sessionOptions) {
  if (!ctx.getMainWindow()) return { ok: false, error: 'no window' };
  // Spec 39: the caller a review session answers to. The runner's launch names it; a resume of a review row reads the
  // stored link back (owner decision), so a resumed review gets no group of the app's own server either (depth 1).
  // A fork is a new session and reads nothing.
  let spawnParent = (sessionOptions && sessionOptions.spawnedBy) || null;
  // What the child was started for (#804, spec 41): 'review' or 'task'. A launch without a kind is a review, the only
  // kind there was before tasks; a resume reads the stored kind back with the link.
  let spawnKind = spawnParent ? ((sessionOptions && sessionOptions.spawnKind) || 'review') : null;
  if (!spawnParent && !isNew && !(sessionOptions && sessionOptions.forkFrom) && typeof ctx.getSpawnedBy === 'function') {
    try {
      const link = ctx.getSpawnedBy(sessionId);
      spawnParent = (link && link.spawnedBy) || null;
      spawnKind = spawnParent ? (link.spawnKind || 'review') : null;
    } catch { spawnParent = null; spawnKind = null; }
  }

  // Starting a session here is an explicit act, so the project goes on the list — in BOTH modes (#167).
  // The mode governs DISCOVERY (may a session that merely turned up in a store register its project?),
  // not the user. This used to fire in manual mode only, which read the setting as "I cannot start
  // anything anywhere new", and in auto mode the project appeared only once the transcript existed.
  // `fromSession`: a session in a worktree recognised by its `.git` file does not list that checkout (#757).
  if (projectPath) ctx.ensureProjectAdded(projectPath, { fromSession: true });

  // Reattach to existing session. `exited` is set the moment stop-session issues
  // the kill (#130), so between that and ptyProcess.onExit the entry still exists
  // while its PTY is already dead — reattaching there would wire the renderer to a
  // corpse. Fall through to the resume/spawn path instead.
  const existingSession = ctx.activeSessions.get(sessionId);
  if (existingSession && !existingSession.exited) {
    // An explicit view (#670) names the backend this session should open in. A session that is already
    // running in ANOTHER one is not switched by a reattach — that is its own act, with its own gate — so a
    // request that disagrees with the live session is refused rather than silently shown in the old view.
    // Compared by the backend a template runs on, so a session running under a template of the owner is not
    // "the other view" of a request for the owner itself. A driver keeps its own id.
    const requestedView = sessionOptions && sessionOptions.openerChoice;
    const viewOf = (id) => {
      const b = ctx.backends.get(id);
      return b && b.isProfile ? (b.baseId || id) : id;
    };
    if (requestedView && existingSession.launchBackendId && viewOf(requestedView) !== viewOf(existingSession.launchBackendId)) {
      return { ok: false, error: 'This session is already running in the other view. Stop it before opening it in this one.' };
    }
    const session = existingSession;
    // `rendererAttached` means "some window is rendering this session" — not "this window is".
    // Nothing reads it today. Before anything does, read the invariant behind it (#328): a move
    // between windows is two fire-and-forget legs from two different renderers, so `close-terminal`
    // only clears the flag when it comes from the window that CURRENTLY owns the session
    // (`isOwningSender` in io.js). That covers the handover; it does not cover a target window that
    // dies before it attaches, which leaves the flag true until that window closes.
    session.rendererAttached = true;
    session.firstResize = !session.isPlainTerminal;

    // Put a freshly mounted xterm into the alternate screen before the buffered output is replayed
    // into it — but only where nothing better contradicts the flag (#561).
    //
    // WHY THE INJECTION IS STILL HERE. The replay below is the ring buffer, and xterm parses what it is
    // handed, so whenever the buffer still contains the sequence that ENTERED the alternate screen the
    // replay puts xterm there by itself and this line changes nothing. What the buffer cannot do is
    // carry a transition that has scrolled out of it: a CLI that entered the alternate screen and then
    // wrote more than MAX_BUFFER_SIZE while inside it leaves a replay with no enter sequence in it at
    // all, and `output-buffer.js` trims only from the FRONT, so that is the oldest thing to go. That
    // case is what this line is for, and it is MEASURED (#561): a live Claude session on the alternate
    // screen, reattached repeatedly while its output grew, with the replay captured each time. The enter
    // sat at byte 1862 and stayed there — 5 296 bytes, 77 671, 149 715, 221 759 — and at 261 984 it was
    // gone, against a MAX_BUFFER_SIZE of 262 144. So the buffer does run out while a CLI is inside the
    // alternate screen, it does not take long, and past that point this line is the only thing putting
    // xterm where the CLI is. Do not remove it.
    //
    // IT FAILS TOWARD NOT INJECTING. `altScreenFromReplay` is the second opinion, and it is the better
    // one where it has one, because it reads the bytes xterm is about to be given. Where it says the
    // replay ends in the NORMAL buffer, the flag is disbelieved and nothing is sent: forcing the
    // alternate screen on a session that has left it is the worse failure of the two — the terminal ends
    // up in a buffer the application never asked for and the scrollback the CLI is writing goes out of
    // view, with nothing to recover it. Where the buffer is silent (null), the tracked flag is all there
    // is and it decides, as before.
    if (session.altScreen && !session.isPlainTerminal
        // Asked last, and only here: it reads up to MAX_BUFFER_SIZE, which is not worth doing for the
        // sessions the two cheap conditions have already answered.
        && altScreenFromReplay(session.outputBuffer) !== false) {
      sendTerminalData(sessionId, '\x1b[?1049h');
    }

    // Send buffered output for reattach — as one write, without the terminal queries in it (#887): the fresh xterm
    // would answer each old question again, into a CLI that stopped waiting long ago and reads the answer as typed
    // text. Joined first, so a query cut across two chunks is still found.
    const replay = stripTerminalQueries(session.outputBuffer.join(''));
    if (replay) sendTerminalData(sessionId, replay);

    if (!session.isPlainTerminal) {
      // Hide cursor after buffer replay — the live PTY stream or resize nudge
      // will re-show it at the correct position, avoiding a stale cursor artifact
      sendTerminalData(sessionId, '\x1b[?25l');
    }

    return { ok: true, reattached: true, mcpActive: !!session.mcpServer, pathShell: pathShellOf(session) };
  }

  // Spawn new PTY
  if (!fs.existsSync(projectPath)) {
    return { ok: false, error: `project directory no longer exists: ${projectPath}. Use "Change project path" in the "…" menu of the project in the sidebar (Remap in the Projects manager) to point it at the new folder.` };
  }

  const isPlainTerminal = sessionOptions?.type === 'terminal';

  // T-3.10 / T-3.5: a Tier-3 custom launcher (and the ad-hoc "Custom command…") rides on the plain
  // terminal path — the same MONITORED PTY tab, with the user's command typed into the shell once
  // it is up. It stays a terminal session: no backendId, no session file, nothing for the scanner.
  const launcher = isPlainTerminal ? normalizeLauncher(sessionOptions?.launcher) : null;
  const spawnCwd = ctx.resolveLauncherCwd(launcher, projectPath);

  // Resolve shell profile from effective settings.
  // T-3.7 — the shell is split by INTENT: `shellProfile` is the CLI shell (Claude and every backend
  // spawn), `terminalShellProfile` is the Terminal bucket (the in-app plain terminal + the External
  // Terminal action). Its default 'inherit' falls back to the CLI shell, so nothing changes until the
  // user actually sets it.
  const effectiveProfileId = isPlainTerminal
    ? ctx.resolveTerminalShellProfileId(projectPath)
    : ctx.effectiveSettings(projectPath).shellProfile;
  // WSL profiles only work for plain terminals — Claude CLI sessions need the
  // Windows shell because session data lives on the Windows filesystem.
  const requestedProfile = resolveShell(effectiveProfileId);
  const useWslProfile = isWslShell(requestedProfile.path) && isPlainTerminal;
  const shellProfile = (isWslShell(requestedProfile.path) && !isPlainTerminal)
    ? resolveShell('auto')
    : requestedProfile;
  const shell = shellProfile.path;
  const shellExtraArgs = [...(shellProfile.args || [])];
  const isWsl = isWslShell(shell);
  // #977: a command for this machine (a package install) would land in the Linux one. Asked here, where the shell of
  // the project the tab really opened under is known.
  if (isWsl && sessionOptions?.hostShellOnly) {
    return { ok: false, error: 'your terminal shell here is WSL, and this command is for Windows. Choose another terminal shell in the settings, or copy the command and run it yourself.' };
  }
  // For WSL, convert Windows path to /mnt/ path and pass via --cd;
  // the spawn cwd must remain a valid Windows path for wsl.exe itself.
  if (isWsl) {
    const wslCwd = windowsToWslPath(spawnCwd);
    shellExtraArgs.unshift('--cd', wslCwd);
  }
  // `extraArgs`, not `args`, and the name is the whole point (#585). This field has only ever held
  // `shellProfile.args` — the WSL profile's `-d <distro>`, plus the `--cd` pushed in above — so off WSL
  // it is `[]` for every session there has ever been. Spelled `args=[]` it reads as "this shell was
  // started with no arguments at all", and #585 was filed on exactly that reading: a bare MSYS bash was
  // blamed for a terminal that showed nothing, when the argv is `-l -i` and always was. The argv each
  // branch really passes is logged at its own `pty.spawn` below.
  //
  // The session id and the kind are here for the other half of that misreading: the plain terminal and
  // the backend spawn print the SAME line, so a log with several sessions in it cannot be read back to
  // "which of these was the terminal that stayed empty".
  const sessionKind = isPlainTerminal ? (launcher ? 'launcher' : 'terminal') : 'backend';
  ctx.log.info(`[shell] session=${sessionId} kind=${sessionKind} profile=${shellProfile.id} shell=${shell} extraArgs=${JSON.stringify(shellExtraArgs)}`);

  let knownJsonlFiles = new Set();
  let sessionSlug = null;
  let projectFolder = null;

  if (!isPlainTerminal) {
    // Snapshot existing .jsonl files before spawning (for new session + fork/plan detection)
    projectFolder = encodeProjectPath(projectPath);
    const claudeProjectDir = path.join(ctx.projectsDir, projectFolder);
    if (fs.existsSync(claudeProjectDir)) {
      try {
        knownJsonlFiles = new Set(
          fs.readdirSync(claudeProjectDir).filter(f => f.endsWith('.jsonl'))
        );
      } catch {}
    }

    // Read slug from the session's jsonl file (for plan-accept detection)
    if (!isNew) {
      try {
        const jsonlPath = path.join(claudeProjectDir, sessionId + '.jsonl');
        const head = fs.readFileSync(jsonlPath, 'utf8').slice(0, 8000);
        const firstLines = head.split('\n').filter(Boolean);
        for (const line of firstLines) {
          const entry = JSON.parse(line);
          if (entry.slug) { sessionSlug = entry.slug; break; }
        }
      } catch {}
    }
  }

  // #114: prefer node-pty's bundled conpty.dll (Windows Terminal codebase) over the
  // in-box conhost ConPTY. The OS one mis-handles rapid cursor-up + erase-line redraw
  // cycles (Claude CLI's spinner), leaving stale/duplicated rows that only a resize
  // repaint clears. 'system' falls back to the OS ConPTY (the node-pty flag is
  // experimental). No effect on non-Windows platforms.
  const useConptyDll = isWindows && (ctx.effectiveSettings(projectPath) || {}).conptyBackend !== 'system';

  let ptyProcess;
  let mcpServer = null;
  // Set inside the backend branch below (where the descriptor is in scope) and consumed after the
  // session object exists — a backend may warn that it takes a while to become usable.
  let startupHint = null;
  // Did the PTY start the CLI's own executable (argv mode), so that `pty.pid` is the CLI's launcher? Set where
  // the spawn mode is decided; it is what lets a backend's `sharedDescendants` be honoured (see below).
  let spawnedInArgvMode = false;
  // The first prompt on the command line (#888): 'applied' when the backend's `initialPromptArgs` put it there,
  // 'declined' when one was asked for and could not go there (the renderer then keeps it for the user), null when
  // none was asked for. Answered to the renderer, never stored.
  let initialPromptResult = null;
  // Was this meant to be a resume of an id the backend has never heard of (#290)? Set in the backend
  // branch, consumed twice out here: the session records that it is NOT a resume after all, and the
  // user is told in one line why their history is missing. Hoisted for the same reason startupHint is —
  // the label comes along because the descriptor is only in scope inside that branch.
  let resumeUnknown = false;
  let resumeUnknownLabel = '';
  // What a resume says when the backend put it on something the settings would not have (#754): the text comes
  // from `resolveResumeOptions`, which is also what decides there is anything to say.
  let resumeModelNotice = null;
  // The descriptor this session launched under, for the exit handler (#172). Hoisted for the same reason
  // as the two above: the guard on the way IN can only fire from a warm cache, so the cold case is caught
  // on the way OUT — and the exit handler lives outside the branch where the backend is in scope.
  let launchBackend = null;
  // #670: an explicit view the spawn was asked for, written to `session_meta.opener` once the spawn has
  // succeeded — never before, so a refused or failed launch stores nothing.
  let openerToStore = null;
  // Does the OSC-0 TITLE busy heuristic apply to this session? Only for the claude binary — see the
  // session object below. Same reason `isClaudeBinary` exists, hoisted because the session is built out
  // here while the descriptor is only in scope in the branch.
  let oscTitleState = false;
  // #223: the terminal's identity for live re-binding. Minted here — before the backend branch — because
  // it must be STABLE across every re-key this terminal goes through; the session id is not, it is the
  // thing that changes. What the backend built (a temp file, typically) is cleaned up on exit.
  const terminalTag = crypto.randomUUID();
  let liveBindingCleanup = null;
  // Whether this spawn actually got the live-binding argument appended (#305). Declared here beside the
  // cleanup because both are decided inside the backend block below and read when the session is built.
  let liveBound = false;
  let launchOptionsSent = null;   // what `buildLaunch` was handed (#957); null for a plain terminal
  // #935: will the CLI stop at a question before it starts (an untrusted extra directory)? Asked in the backend block
  // with the launch's own options and environment, told once the session exists. A promise of the answer, or null.
  let startupPromptCheck = null;
  // #569: what a backend wrote so this session can offer the app's document conventions as commands of
  // its own. Same lifetime as the binding above — built in the backend block, removed on exit.
  let promptTemplateCleanup = null;
  // #568: what a runtime-driven backend wrote for this spawn (its per-spawn extension). Same lifetime again.
  let runtimeCleanup = null;
  // #632/#634: what a backend wrote so this session gets its resources and tools. Same lifetime again.
  let sessionResourcesCleanup = null;
  // What the resources hook adds to the session's environment (#633: the MCP server list). Merged into the
  // env LAST and unresolved, because it is data for the backend's own extension, not a `$VAR` template.
  let sessionResourcesEnv = null;
  // Spec 34: the release of what the MCP injection composer built, and the env it adds. Same lifetime again.
  let mcpInjectionRelease = null;
  let mcpInjectionEnv = null;
  // Spec 36: the env a prune adds (launch args only otherwise; a prune has no release half).
  let mcpPruneEnv = null;
  // Everything the backend allocated above, released in one place — by the catch below and by the refusals
  // inside the backend branch that return rather than throw.
  const releaseSpawnAllocations = () => {
    try { if (typeof runtimeCleanup === 'function') runtimeCleanup(ctx.log); } catch { /* best effort */ }
    try { if (typeof sessionResourcesCleanup === 'function') sessionResourcesCleanup(ctx.log); } catch { /* best effort */ }
    try { if (typeof mcpInjectionRelease === 'function') mcpInjectionRelease(ctx.log); } catch { /* best effort */ }
    try { if (typeof promptTemplateCleanup === 'function') promptTemplateCleanup(ctx.log); } catch { /* best effort */ }
    try { if (typeof liveBindingCleanup === 'function') liveBindingCleanup(ctx.log); } catch { /* best effort */ }
  };
  try {
    if (isPlainTerminal) {
      // Plain terminal: an interactive login shell, and nothing wrapped inside it (#588).
      //
      // This used to install a `claude` shim — a shell function, a PowerShell function or a doskey
      // macro, written into the PTY 300 ms after the spawn — that printed "use the + button" and
      // refused. It was inherited from the single-backend days and it cost more than it bought:
      //
      //   * `export -f` carried the function into every CHILD process, so a script, an `npm run`
      //     target or a Makefile that shelled out to `claude` got the refusal instead of the CLI;
      //   * an in-app custom launcher runs through this very branch and its command is typed into the
      //     shell at 600 ms — after the shim was in place at 300 ms — so a launcher the user saved as
      //     `claude …` was refused by their own app, with no diagnostic that explained it;
      //   * `ENV` and `BASH_ENV` were set to the shim TEXT, and both name a FILE TO SOURCE: they never
      //     defined anything, and leaked two junk values into every child;
      //   * it had to be written per shell syntax (#23), and "bash-like" meant everything that was not
      //     pwsh or cmd — so fish and nushell were handed bash syntax;
      //   * and it spelled a backend's binary name in `src/app/**`, which CLAUDE.md reflex 5 forbids.
      //
      // The guidance it carried is kept and moved: a single dim line written into the session's buffer
      // when the terminal opens (see the notice below `activeSessions.set`), through the same path the
      // startup hint and the resume notice already use. It reaches the user before they type rather
      // than after, it survives a detach/reattach because it is in the buffer, it names no backend,
      // and it wraps nothing.
      const env = {
        ...ctx.cleanPtyEnv,
        TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.6.6', FORCE_COLOR: '3', ITERM_SESSION_ID: '1',
        CLAUDECODE: '1',
      };

      // A custom launcher's env: `$VAR` refs resolved at spawn (an unresolved one is dropped — never a
      // literal secret on disk, §5.2 — and SAID, #169). It must be in place BEFORE the shell starts.
      if (launcher && launcher.env) {
        Object.assign(env, ctx.resolveSpawnEnv(launcher.env, launcher.name || 'Launcher', sessionId));
      }

      // The argv this terminal really gets. Logged because it is the one thing the `[shell]` line above
      // cannot say (it is resolved per branch), and because it is what #585 guessed wrong about.
      const terminalArgv = ptyShellArgs(shell, undefined, shellExtraArgs);
      ctx.log.info(`[spawn] session=${sessionId} kind=${sessionKind} argv=${JSON.stringify(terminalArgv)}`);
      ptyProcess = pty.spawn(shell, terminalArgv, {
        name: 'xterm-256color',
        cols: 120,
        rows: 30,
        cwd: isWsl ? os.homedir() : spawnCwd,
        env,
        useConptyDll,
      });

      // Nothing is written into this shell any more. The 300 ms init line that installed the shim also
      // ended in `clear` / `Clear-Host` / `cls`, purely to hide the line it had just pasted — so with
      // the shim gone the clear goes too, and a plain terminal now opens on its shell's own first
      // screen instead of a blanked one.

      // Type the launcher's command into the shell. Nothing precedes it in the PTY now, and the delay
      // stays as it was: the shell needs its prompt before a typed line lands somewhere useful.
      // Written into the PTY (not passed as `-c`/`/C` argv) so the interactive shell SURVIVES the
      // command: the tab keeps its output and stays usable, exactly as if the user had typed it.
      const launcherCmd = launcher ? ctx.composeLauncherCommand(shell, launcher) : '';
      if (launcherCmd) {
        ctx.log.info(`[launcher] in-app "${launcher.name}" session=${sessionId} cwd=${spawnCwd}`);
        setTimeout(() => {
          if (!ptyProcess._isDisposed) {
            try { ptyProcess.write(launcherCmd + '\r'); } catch {}
          }
        }, 600);
      }
    } else {
      // Route the launch through the backend registry (Phase 1, T-1.2). `claude` is the default
      // backend and reproduces today's exact argv/command; an Axis-A profile additionally supplies
      // an env bundle (merged into ptyEnv further down). Claude behaviour is byte-identical — the
      // arg logic now lives in backends/claude/index.js buildLaunch.
      // Resume is backend-bound (§5.11): when resuming/forking WITHOUT an explicit backend choice,
      // keep the session's recorded backend/profile from the overlay instead of clobbering it with
      // the `claude` default. In Phase 1 the overlay is empty for pre-existing sessions, so this is
      // byte-identical (recorded == null -> claude); it forecloses the resume-clobber landmine once
      // profiles ship (Phase 2/3). A fork inherits the source session's recorded backend too.
      let recorded = null;
      // An EXPLICIT view (#670, `openerChoice`): which backend of an owner/driver pair opens this session —
      // the owner ("Terminal") or a launchable driver of it ("GUI"). A dedicated key rather than the generic
      // `backendId`, because a fork and the launch-options resolver both set that one, and neither means
      // "the user picked this view". Validated here, in main: the owner comes from the cached row, else from
      // the launch record (`rowOwnerOf`), and anything that is neither the owner nor a launchable driver of
      // it is refused with a sentence. Stored only after the spawn below succeeds (`openerToStore`).
      const lookupId = sessionOptions?.forkFrom || (!isNew ? sessionId : null);
      const openerChoice = (sessionOptions && typeof sessionOptions.openerChoice === 'string' && sessionOptions.openerChoice) || null;
      // One "launchable" for every routing decision below — ready AND enabled AND not known to be missing —
      // the same set the sidebar payload asks, so the view it draws and the backend spawned here agree.
      // Resolved lazily and once per open.
      let launchableSet;
      const launchableNow = () => {
        if (launchableSet === undefined) {
          launchableSet = typeof ctx.backends.launchableIds === 'function' ? ctx.backends.launchableIds() : null;
        }
        return launchableSet || undefined;
      };
      // Whose session is this? The cached row's owner (a NULL backendId is the pre-#161 Claude row the
      // payload also reads as LEGACY_SESSION_BACKEND), else the launch record's, for a session the index has
      // not read yet — Claude writes its transcript only with the first turn. `row` is handed back so the
      // callers route against the same row they took the owner from.
      const ownerOfLookup = () => {
        let row = null;
        try { row = ctx.getCachedSession(lookupId) || null; } catch { /* cache unavailable -> the record */ }
        if (row) return { owner: row.backendId || LEGACY_SESSION_BACKEND, row };
        const rec = ctx.sessionBackends.get(lookupId);
        if (rec && rec.backendId && typeof ctx.backends.rowOwnerOf === 'function') {
          const owner = ctx.backends.rowOwnerOf(rec.backendId);
          if (owner) return { owner, row: null };
        }
        return { owner: null, row: null };
      };
      if (openerChoice) {
        if (!lookupId) return { ok: false, error: 'A view can only be chosen for an existing session.' };
        const { owner } = ownerOfLookup();
        if (!owner) return { ok: false, error: 'Switchboard does not know which backend this session belongs to yet, so its view cannot be chosen.' };
        const accepted = typeof ctx.backends.isOpenerFor === 'function' && ctx.backends.isOpenerFor(owner, openerChoice, launchableNow());
        if (!accepted) {
          const chosen = ctx.backends.get(openerChoice);
          return { ok: false, error: `'${(chosen && chosen.label) || openerChoice}' cannot open this session. Choose Terminal or GUI again.` };
        }
        recorded = { backendId: openerChoice, profileId: null };
        openerToStore = { id: sessionId, backendId: openerChoice };
      }
      if (!openerChoice && !sessionOptions?.backendId) {
        // A STORED view wins over the launch record (#670), as long as its backend can launch — the same
        // answer the sidebar payload carries, from the same function. A stored view that cannot launch right
        // now (its driver switched off or not installed) is left in the database and today's route below
        // applies; it takes effect again once its backend is back.
        const storedView = lookupId && typeof ctx.getOpener === 'function' ? ctx.getOpener(lookupId) : null;
        if (storedView) {
          try {
            const { owner, row } = ownerOfLookup();
            if (owner && typeof ctx.backends.openerFor === 'function') {
              // A row the index has not read yet is routed as its owner's with no marker: the stored view
              // is the only thing that can move it, and `openerFor` answers the same way as for a cached row.
              const routed = row ? { ...row, backendId: owner } : { backendId: owner };
              if (ctx.backends.openerFor(routed, storedView, launchableNow()) === storedView) {
                const rec = ctx.sessionBackends.get(lookupId);
                // Keep the record's template profile when it names the same backend.
                recorded = rec && rec.backendId === storedView ? rec : { backendId: storedView, profileId: null };
              }
            }
          } catch { /* cache unavailable -> today's route */ }
        }
      }
      if (!openerChoice && !sessionOptions?.backendId && !recorded) {
        if (lookupId) {
          recorded = ctx.sessionBackends.get(lookupId);
          // The overlay is only the bridge until the first scan. `session_cache.backendId` is the
          // AUTHORITATIVE provenance (§5.7), so fall back to it — otherwise resuming a session the
          // overlay no longer knows (a scanner-discovered Codex session, or one whose entry aged out)
          // would silently default to `claude` and spawn `claude --resume <codex-uuid>`, which fails.
          //
          // Consult the cache ALSO when the overlay points at a backend that no longer resolves (#196):
          // a session launched under a TEMPLATE records that template's id (session-backends.record gets
          // `backend.id`, which for a profile launch is the profile id), and the template may since have
          // been deleted. The cache's backendId is the BASE backend the transcript was actually written
          // by, so this heals a deleted-template session onto its real base binary instead of Claude.
          //
          // …and ALSO when the overlay names a backend that only DRIVES another's transcripts and is switched
          // off (#568). The launch record keeps `pi-native` for every session it ran, and a record alone would
          // refuse the resume with "disabled" — while the row belongs to Pi, which can open it in a terminal.
          // "Off" in the #670 sense — switched off OR not installed — so a record naming a driver whose binary
          // is missing heals onto the owner here, exactly as the payload already shows it (one "launchable").
          // Asked only for a record that names a driver: `launchableIds()` probes every backend, and a plain
          // resume must not pay for it.
          const recordedBackend = recorded ? ctx.backends.get(recorded.backendId) : null;
          const driverOff = !!(recordedBackend && recordedBackend.transcriptsOf && (() => {
            const set = launchableNow();
            return set ? !set.has(recordedBackend.id)
              : (typeof ctx.backends.isLaunchable === 'function' && !ctx.backends.isLaunchable(recordedBackend.id));
          })());
          if (!recorded || !recordedBackend || driverOff) {
            try {
              const row = ctx.getCachedSession(lookupId);
              // The backend that OPENS the row, which is its owner unless a sibling drove it over another
              // transport (#568) — the same answer the sidebar payload carries, from the same function.
              if (row && row.backendId) {
                const opener = typeof ctx.backends.openerFor === 'function' ? ctx.backends.openerFor(row, null, launchableNow()) : row.backendId;
                recorded = { backendId: opener || row.backendId, profileId: null };
              }
            } catch { /* cache unavailable -> fall through to the claude default */ }
          }
        }
      }
      // A session with no recorded provenance predates the multi-LLM era: it is Claude's, by definition.
      // That inference is still right, and with Claude disableable (#162) it is also the reason such a
      // session cannot be resumed while Claude is off — which the user is owed a sentence about, not a
      // raw failure.
      const requestedId = openerChoice || sessionOptions?.backendId || recorded?.backendId || 'claude';
      const inferredClaude = !openerChoice && !sessionOptions?.backendId && !recorded?.backendId;
      // A recorded provenance that STILL does not resolve (its backend/template was removed from this
      // build, and the cache heal above found nothing) must not silently become a Claude resume of a
      // foreign transcript — `claude --resume <codex-uuid>` gives a dead tab, where every other
      // bad-provenance branch below refuses with a sentence. Only the genuine `inferredClaude` case (no
      // provenance at all → really Claude's) may default to Claude (#196).
      const backend = ctx.backends.get(requestedId) || (inferredClaude ? ctx.backends.get('claude') : null);
      if (!backend) {
        return { ok: false, error: inferredClaude
          ? `Backend '${requestedId}' is not installed in this build.`
          : `The backend or template this session ran under ('${requestedId}') is no longer installed, `
            + `so it cannot be resumed. Re-create it, or start a new session.` };
      }
      startupHint = backend.startupHint || null;
      launchBackend = backend;

      // §5.8 guard: only a `ready` (built) AND `enabled` (user-activated) backend may ever spawn. A
      // `planned` binary or a disabled backend is rejected here, before any PTY exists — the picker
      // never offers them, so reaching this is either a stale renderer or a crafted IPC call.
      if (!ctx.backends.isLaunchable(backend.id)) {
        const label = backend.label || backend.id;
        let error;
        if (backend.status === 'planned') {
          error = `Backend '${label}' is not built yet.`;
        } else if (backend.isProfile) {
          // A template runs its base backend's binary, so a disabled base leaves it nothing to launch.
          error = `'${label}' runs on ${backend.baseLabel || backend.baseId}, which is disabled. `
            + `Enable ${backend.baseLabel || backend.baseId} in Settings → Backends to use it again.`;
        } else if (inferredClaude) {
          error = 'This session was started before Switchboard supported other backends, so it belongs '
            + 'to Claude Code — which is currently disabled. Enable Claude Code in Settings → Backends '
            + 'to resume it. (It stays visible and searchable either way.)';
        } else {
          error = `Backend '${label}' is disabled. Enable it in Settings → Backends.`;
        }
        ctx.log.info(`[spawn] refused: backend=${backend.id} not launchable`);
        return { ok: false, error };
      }

      // Availability: a backend may declare that its binary is missing. Without this the user gets a
      // raw `'hermes' is not recognized...` from the shell inside a terminal tab, with no hint what to
      // install — the descriptor already knows the answer, so say it here instead of spawning.
      //
      // `{ launch: true }` says this probe is about to be acted on. The registry asks the same hook on every
      // `list()`, which is on the scan path, so a probe keeps that answer to what is cheap (a PATH walk) and
      // may do the costlier check only here — Claude (GUI) asks the binary for its version only when a
      // session is about to start, and answers with a Promise for it.
      if (typeof backend.probe === 'function') {
        let avail;
        // A probe that THREW says nothing a user can act on, and its message names the binary it looked
        // for (#457). The line below already reports the descriptor's own reason when there is one.
        try {
          // The PATH listing a probe reads is shared for a few seconds (#750); a CLI installed just before
          // this click must not be refused for that, so a launch reads the directories again.
          if (typeof ctx.backends.forgetPathListing === 'function') ctx.backends.forgetPathListing();
          avail = backend.probe({ launch: true });
          if (avail && typeof avail.then === 'function') {
            avail = await avail;
            // The same re-check as after the session resources below: nothing is allocated yet, but a quit
            // may have begun during the wait, or a second open of this session may have registered it.
            if (ctx.getAppQuitting()) return { ok: false, error: 'The app is quitting.' };
            const raced = ctx.activeSessions.get(sessionId);
            if (raced && !raced.exited) return openTerminal(sessionId, projectPath, isNew, sessionOptions);
          }
        } catch (err) { avail = { ok: false, reason: readableError(err, `${backend.label || backend.id} could not be checked for.`, ctx && ctx.log) }; }
        if (avail && avail.ok === false) {
          ctx.log.info(`[spawn] backend=${backend.id} unavailable: ${avail.reason}`);
          return { ok: false, error: avail.reason || `${backend.label || backend.id} is not available.` };
        }
      }

      // NO TRUST, NO START (#655, #653 E5/E8). A backend that declares `trustBeforeStart` runs its CLI in a way
      // that asks the CLI's own trust question of nobody — driven over a pipe, where a terminal would have
      // shown it — so a checked-out repository's hooks, extensions and settings would run on this machine
      // unasked. So the app asks instead, BEFORE anything is spawned: the backend's own saved answer, for the
      // directory the child starts in (a worktree is asked about itself, since that is what the CLI checks).
      // Anything but a yes refuses — a folder with no answer yet included — and the refusal says which
      // backend and which folder, so the renderer can put the question to the user and start again.
      // A backend that declares the gate but no trust answer to ask fails CLOSED: "no trust" is all it can say.
      if (backend.trustBeforeStart === true) {
        let trusted = null;
        const ask = backend.projectTrust && typeof backend.projectTrust.get === 'function' ? backend.projectTrust.get : null;
        try { trusted = ask ? ask(projectPath) : null; } catch { trusted = null; }
        if (trusted !== true) {
          const label = backend.label || backend.id;
          // Whose answer it is: a backend that drives another's binary keeps its owner's trust (pi-native reads
          // Pi's, and so does a template on it), so the question names the CLI the answer belongs to —
          // granting it trusts the project for that CLI in a terminal as well, and a dialog saying "for this
          // backend alone" would be untrue.
          const owner = typeof ctx.backends.cliOwnerOf === 'function' ? ctx.backends.cliOwnerOf(backend)
            : (backend.transcriptsOf ? ctx.backends.get(backend.transcriptsOf) : null);
          const trustLabel = (owner && owner.label) || label;
          // Where the answer would be kept, when the backend can say and it reaches further than this folder: a
          // repository root every checkout shares (#627). The launch confirm then says what the Projects
          // manager's confirm says, because granting it trusts every checkout of that repository too.
          let sharedGate = null;
          try {
            const describe = backend.projectTrust && typeof backend.projectTrust.describeMany === 'function' ? backend.projectTrust.describeMany : null;
            const d = describe ? describe([projectPath]).get(projectPath) : null;
            sharedGate = d && d.scope === 'shared' && d.gate ? String(d.gate) : null;
          } catch { sharedGate = null; }
          ctx.log.info(`[spawn] refused: backend=${backend.id} does not trust the project (${trusted === false ? 'untrusted' : 'no answer'})`);
          return {
            ok: false,
            error: `${label} starts only in a project ${trustLabel} trusts, and this one is not trusted yet. `
              + `Grant it trust for ${trustLabel} to start the session.`,
            untrusted: { backendId: backend.id, backendLabel: label, trustLabel, projectPath, sharedGate },
          };
        }
      }

      // Forking an id the backend never issued produces a dead tab ("No session found"). It happens with
      // every backend that names its own sessions: until it has written its store record we only hold OUR
      // id, which means nothing to it. Refuse with a sentence instead of spawning.
      // Asked of the descriptor that keeps the RECORD — the backend itself, or the owner of the transcripts a
      // driving backend runs (#568); without that a native Pi session could be forked before Pi named it.
      const recordOwner = typeof ctx.backends.recordOwnerOf === 'function' ? ctx.backends.recordOwnerOf(backend) : backend;
      if (sessionOptions?.forkFrom && recordOwner && typeof recordOwner.liveRefFor === 'function') {
        let known = null;
        try { known = recordOwner.liveRefFor(sessionOptions.forkFrom); } catch { known = null; }
        if (!known) {
          return {
            ok: false,
            error: `${backend.label || backend.id} does not know this session yet — it names its own `
              + 'sessions and records one only after the agent has answered. Send a message first, then fork.',
          };
        }
      }

      // RESUMING an id the backend never issued is the same defect as forking one, one door along (#290),
      // and it is the commoner of the two: until a backend that names its own sessions has written its
      // store record, the only id we hold is the one WE minted, and `<cli> -r <our-uuid>` matches nothing.
      // The session then starts empty (or dies), while our row keeps pointing at a record that will never
      // exist.
      //
      // Unlike fork, this must NOT refuse. `liveRefFor` answers "is this id in the store I am reading
      // right now", and a store that a CLI update moved or rewrote answers "no" for sessions that were
      // perfectly real — refusing there would lock the user out of every session of that backend at once.
      // So drop the `-r` and let it start fresh, with a sentence saying so.
      if (!isNew && !sessionOptions?.forkFrom && recordOwner && typeof recordOwner.liveRefFor === 'function') {
        let known = null;
        try { known = recordOwner.liveRefFor(sessionId); } catch { known = null; }
        if (!known) {
          resumeUnknown = true;
          resumeUnknownLabel = backend.label || backend.id;
          ctx.log.info(`[spawn] backend=${backend.id} does not know session ${sessionId} — starting a new session instead of resuming`);
        }
      }

      // A session a LIVE process already holds cannot be resumed — the CLI refuses to open one twice and
      // says so by dying, which arrives as a tab that flashes up and exits 1 (#172). The backend answers
      // whether that is the case; a backend that cannot answer does not declare the hook and keeps
      // today's behaviour.
      //
      // FROM THE CACHE ONLY. Asking the CLI here would put a child process on the click path, and the
      // click is the one moment the app must not think. So this fires when the answer happens to be fresh
      // — which, with the poller running, is nearly always — and stays silent otherwise. The net for the
      // cold case is the exit handler, which asks after the fact and offers the same choice.
      //
      // A session THIS app is already running is not this defect: the renderer never offers a resume for
      // a tab it holds, and reporting one as "held elsewhere" would be a lie about our own window.
      if (!isNew && !sessionOptions?.forkFrom && !sessionOptions?.ignoreLiveOwner
          && typeof backend.liveOwnersCached === 'function' && !ctx.activeSessions.has(sessionId)) {
        let owner = null;
        try {
          const owners = backend.liveOwnersCached();
          owner = Array.isArray(owners) ? owners.find((o) => o && o.sessionId === sessionId) || null : null;
        } catch { owner = null; }
        if (owner) {
          ctx.log.info(`[spawn] held back: session ${sessionId} is already running as a ${owner.kind} process`);
          // `canStop` through the same function the poller uses (#607) — this refusal opens the same
          // dialog the poller's own entries open, and a second reading here is how the two routes would
          // start offering different buttons for one owner.
          return {
            ok: false,
            error: liveOwnerMessage(owner),
            liveOwner: {
              ...owner,
              backendId: backend.id,
              canStop: liveOwners.stopTargetFor(backend, owner) !== null,
            },
          };
        }
      }

      // A session whose working directory is gone (#862). Some CLIs ask what to do about it (Pi: Continue, Fork or
      // Cancel), and a terminal stops at the question while a piped session has nobody to answer. So the app
      // asks first, from the transcript's own record of the folder (`resumeCwd.read`, the backend's format),
      // and launches the CLI in a way that never asks. A fork is not decided here: the renderer starts the
      // backend's ordinary fork, which runs in this project's folder. `missingCwd: 'continue'` is the user's
      // answer, carried through this guard like `ignoreLiveOwner`; a stale renderer that sends nothing gets
      // the question back as a refusal with the same payload.
      let resumeRef = null;
      if (!isNew && !resumeUnknown && !sessionOptions?.forkFrom && backend.resumeCwd) {
        let cwdRow = null;
        try { cwdRow = ownerOfLookup().row; } catch { cwdRow = null; }
        const found = missingCwd.assess({
          backend, row: cwdRow, projectPath,
          knownPaths: typeof ctx.knownProjectPaths === 'function' ? ctx.knownProjectPaths() : [],
        });
        if (found.state === 'gone') {
          if (sessionOptions?.missingCwd === 'continue') {
            const moved = missingCwd.continueHere({ backend, file: found.file, storedCwd: found.storedCwd, cwd: projectPath });
            if (!moved.ok) return { ok: false, error: moved.error };
            resumeRef = moved.ref;
            ctx.log.info(`[spawn] backend=${backend.id} session ${sessionId} continued in the project folder (its own folder is gone)`);
          } else {
            ctx.log.info(`[spawn] held back: session ${sessionId} ran in a folder that no longer exists`);
            return {
              ok: false,
              error: missingCwd.goneMessage(backend.label || backend.id, found.storedCwd),
              cwdGone: { backendId: backend.id, label: backend.label || backend.id, storedCwd: found.storedCwd, canFork: backend.supportsFork === true, canContinue: typeof backend.resumeCwd.continueIn === 'function' },
            };
          }
        } else if (found.state === 'ok' && found.file && found.storedCwd) {
          // The transcript was read, so it is there. Resuming by FILE keeps a session that was continued here
          // resumable: its backend may look an id up by the folder the file lies in, which is no longer this one.
          resumeRef = found.file;
        }
      }

      // A session of another account (#927). The CLI asks itself whether to exit, change login or continue in a copy,
      // and in a terminal that dialog fires no hook, so the tab just says Running; over a pipe the same stop is
      // rolling out. So the app asks first (`resumeAccount.check`, the backend's format) and launches with the
      // backend's `launchEnv` only once the user chose, for this launch (#927 E4): `accountChoice: 'continue'` on a
      // resume, `'fork'` on a fork. A check that cannot answer in time, or at all, lets the launch go ahead as before.
      // The check is handed the environment the CLI will see from the app and the backend (`cleanPtyEnv` and
      // `cliHomeEnv`), so a Claude home set there is the one whose login is compared.
      let accountEnv = null;
      if (!resumeUnknown && (!isNew || sessionOptions?.forkFrom) && backend.resumeAccount && typeof backend.resumeAccount.check === 'function') {
        let accountRow = null;
        try { accountRow = ownerOfLookup().row; } catch { accountRow = null; }
        let file = null;
        try { file = typeof backend.transcriptPathFor === 'function' ? backend.transcriptPathFor(accountRow) : null; } catch { file = null; }
        let verdict = null;
        if (file) {
          let timer = null;
          try {
            verdict = await Promise.race([
              Promise.resolve(backend.resumeAccount.check({
                file,
                env: { ...(ctx.cleanPtyEnv || {}), ...(typeof backend.cliHomeEnv === 'function' ? (backend.cliHomeEnv() || {}) : {}) },
              })),
              new Promise((resolve) => { timer = setTimeout(() => resolve(null), ACCOUNT_CHECK_MS); }),
            ]);
          } catch { verdict = null; } finally { clearTimeout(timer); }
          // The same re-check as after the probe above: the await may have outlived a quit or a second open.
          if (ctx.getAppQuitting()) return { ok: false, error: 'The app is quitting.' };
          const racedOpen = ctx.activeSessions.get(sessionId);
          if (racedOpen && !racedOpen.exited) return openTerminal(sessionId, projectPath, isNew, sessionOptions);
        }
        if (verdict && verdict.foreign) {
          const fork = !!sessionOptions?.forkFrom;
          const chosen = sessionOptions?.accountChoice === (fork ? 'fork' : 'continue');
          if (chosen) {
            accountEnv = backend.resumeAccount.launchEnv || null;
            ctx.log.info(`[spawn] backend=${backend.id} session ${sessionOptions?.forkFrom || sessionId} belongs to another account; ${fork ? 'forked' : 'continued'} on this login by the user's choice`);
          } else {
            ctx.log.info(`[spawn] held back: ${fork ? 'a fork of ' : ''}session ${sessionOptions?.forkFrom || sessionId} belongs to another account than the one logged in`);
            return {
              ok: false,
              error: `${backend.label || backend.id} started this session under another account than the one logged in now. `
                + (fork ? 'A fork makes a copy on this account.' : 'Continue it on this account, or fork a copy.'),
              accountMismatch: { backendId: backend.id, label: backend.label || backend.id, canFork: backend.supportsFork === true, fork },
            };
          }
        }
      }

      // What a RESUME launches on (#754): the backend may say which option the session last ran on, and that
      // replaces the settings the renderer resolved — unless the user chose explicitly for this launch. Asked
      // once, here, on the resume of one session and nowhere else; a fork is not a resume. Always passes
      // through, so the renderer's `resumeOverride` mark is stripped even when nothing is asked.
      const resumeOnly = !isNew && !resumeUnknown && !sessionOptions?.forkFrom;
      let launchOptions = withoutResumeMark(sessionOptions);
      // A first prompt is not a launch option (#888): it reaches the argv only through the backend's own hook below,
      // and it must not reach `buildLaunch` or anything that reads the options as settings.
      if (launchOptions && Object.prototype.hasOwnProperty.call(launchOptions, 'initialPrompt')) {
        launchOptions = { ...launchOptions };
        delete launchOptions.initialPrompt;
      }
      // The user's own variables for this backend and the template's bundle: the layers the launch adds over
      // the process environment. Read once, here, and used by the hook and by `envLayers` below, so a settings
      // save during the hook's wait cannot give the two different answers.
      let envLayerParts = null;
      const userEnvLayers = () => {
        if (!envLayerParts) envLayerParts = envLayersOf(backend);
        return envLayerParts;
      };
      if (resumeOnly && typeof backend.resumeLaunchOptions === 'function') {
        let resumeRow = null;
        try { resumeRow = ownerOfLookup().row; } catch { resumeRow = null; }
        // `env` is the layered ADDITIONS (the `contextWindow` contract), resolved and without a word — the spawn
        // below says what is missing. The backend's own bundle is not in it: it comes out of `buildLaunch`,
        // which needs the answer of this very call.
        const hookEnv = resumeHookEnv(backend, userEnvLayers(), sessionId);
        const resumed = await resolveResumeOptions({
          backend, resume: true, row: resumeRow, projectPath, sessionOptions, env: hookEnv, log: ctx.log,
        });
        launchOptions = resumed.options;
        resumeModelNotice = resumed.notice;
        // The same re-check as after the probe above: the await may have outlived a quit or a second open.
        if (ctx.getAppQuitting()) return { ok: false, error: 'The app is quitting.' };
        const racedOpen = ctx.activeSessions.get(sessionId);
        if (racedOpen && !racedOpen.exited) return openTerminal(sessionId, projectPath, isNew, sessionOptions);
      }

      launchOptionsSent = launchOptions || {};
      const launch = backend.buildLaunch({
        cwd: projectPath,
        resume: !isNew && !resumeUnknown,
        sessionId,
        resumeRef,
        forkFrom: sessionOptions?.forkFrom,
        // The last message of the parent's the fork keeps (#924); a backend that cannot cut a fork ignores it.
        forkAt: sessionOptions?.forkFrom ? sessionOptions.forkAt : undefined,
        // What the app started this session for, 'review' or 'task', read back on a resume (#939): a thread may have kept the
        // permissions that kind started with, which only its backend knows. Null for a session of the user's.
        startedAs: spawnKind,
        options: launchOptions,
        // The terminal's tag, which outlives every re-key: a backend may name the terminal by it (Hermes' breadcrumb
        // identity, #869). A backend that does not ask for it ignores it.
        terminalTag,
      });
      // An isolated instance's CLI home may be given something of the user's before the CLI reads it (#938). The hook does
      // nothing in a normal instance, takes the global settings blob and names its own key there; it never fails a launch.
      if (typeof backend.prepareIsolatedHome === 'function') {
        try {
          const prepared = backend.prepareIsolatedHome({ settings: ctx.getSetting('global') || {}, log: ctx.log });
          if (prepared && prepared !== 'off') ctx.log.info(`[isolated-home] session=${sessionId} ${backend.id}: ${prepared}`);
        } catch (err) {
          ctx.log.warn(`[isolated-home] session=${sessionId} could not be prepared: ${err.message}`);
        }
      }
      // LIVE RE-IDENTIFICATION (#223). A backend that can tell us mid-flight that this terminal moved to
      // a new session id gets the chance to set that up now: it receives the terminal's tag and the URL
      // our ingest listens on, and answers with whatever its launch needs. Claude writes a per-spawn hook
      // settings file and asks for `--settings <file>`.
      //
      // The tag identifies the TERMINAL and must outlive every re-key — the session id will not.
      // Everything here is best-effort: no URL (server not up), no hook (backend declines), or a failed
      // write all mean the same thing, which is today's behaviour — the conservative single-live-session
      // rule, and a bail when it is ambiguous. A binding never becomes a launch failure.
      if (backend.supportsLiveRebinding === true && typeof backend.buildLiveBinding === 'function') {
        try {
          const url = ctx.clearBindUrl ? ctx.clearBindUrl(terminalTag) : null;
          // #303: the second URL — "this terminal is on that session, now". Optional on purpose: the
          // binding still works without it, it just goes back to only knowing about clears.
          const sessionUrl = ctx.sessionBindUrl ? ctx.sessionBindUrl(terminalTag) : null;
          const binding = url ? await backend.buildLiveBinding({ dir: ctx.bindingDir, tag: terminalTag, url, sessionUrl, log: ctx.log }) : null;
          if (binding && Array.isArray(binding.args) && binding.args.length) {
            launch.args = [...launch.args, ...binding.args];
            // Keep the RELEASE, not the descriptor: the exit handler runs far from here, where `backend`
            // is out of scope, and a re-lookup there could pick a different descriptor than the one that
            // created this. The backend decides what "release" means; the core only calls it.
            const release = binding.cleanup && typeof backend.releaseLiveBinding === 'function'
              ? (log) => backend.releaseLiveBinding(binding.cleanup, log)
              : null;
            liveBindingCleanup = release;
            // The binding ARRIVED (#305). Declaring `supportsLiveRebinding` says a backend CAN report;
            // it does not say this spawn was given the argument that makes it. Everything that can go
            // wrong here is swallowed on purpose — a hook server that is not listening returns no URL,
            // a backend may decline, the whole block is wrapped in a catch — and afterwards a session
            // that will never say a word is indistinguishable from one that simply has nothing to say.
            // `liveBindingCleanup` cannot answer it either: it stays null both when the binding failed
            // and when it succeeded without needing a release.
            liveBound = true;
            ctx.log.info(`[clear-bind] session=${sessionId} terminal=${terminalTag.slice(0, 8)} bound via ${backend.id}`);
          }
        } catch (err) {
          ctx.log.warn(`[clear-bind] session=${sessionId} could not set up: ${err.message}`);
        }
      }

      // #632 + #634: what the session is given beyond its own setup — another backend's skills and commands
      // ("Resources from") and the subagent tool — through ONE backend hook, so it is one per-spawn file and
      // one release (owner decision O5). The core resolves what the chosen source offers for THIS launch
      // (`../resource-sources.js`) and hands the resolver to the backend, which reads its own options to learn
      // the source and whether the tool is wanted, and decides how its CLI is given all of it — so nothing
      // here names a backend or an option key. `projectPath` is the session's working directory, which is
      // also where the CLI checks trust: for a worktree that is the worktree itself, not the project whose
      // settings apply, and the two must not be mixed.
      //
      // Placed BEFORE the #569 templates so any flag it adds precedes theirs on the command line — Pi keeps
      // the first of two equal names. Best-effort: a failure means the session starts without these, which
      // is what every session did before they existed.
      //
      // The session's env layers, least specific first: the backend's own bundle with the template's keys
      // lifted out, the user's variables for that backend, the template's bundle (the long comment where the
      // PTY env is assembled below says why in that order). One function, because the resources hook needs
      // the same env before the spawn assembles it: a source expands `${VAR}` in an MCP server against it
      // (#633), and a second copy of this layering is how the two would drift.
      const envLayers = () => {
        const { userEnv, templateEnv } = userEnvLayers();
        const baseEnv = { ...(launch.env || {}) };
        for (const key of Object.keys(templateEnv)) delete baseEnv[key];
        return { baseEnv, userEnv, templateEnv };
      };
      // The same env, resolved and without a word: its missing references are said once, by the spawn below.
      const quietSessionEnv = () => {
        const { baseEnv, userEnv, templateEnv } = envLayers();
        const quiet = (env) => ctx.resolveSpawnEnv(env, backend.label || backend.id, sessionId, { noticeMissing: false });
        return { ...process.env, ...quiet({ ...quiet(baseEnv), ...userEnv, ...templateEnv }) };
      };
      if (backend.providesSessionResources === true && typeof backend.buildSessionResources === 'function') {
        try {
          const options = spawnOptionsFor(backend, projectPath, launchOptions);
          const built = await backend.buildSessionResources({
            dir: ctx.bindingDir,
            tag: terminalTag,
            options,
            // The env a source expands its definitions against (`${VAR}` in an MCP server): the session's own,
            // resolved — an unresolved `$OPENAI_API_KEY` reference would otherwise stand in for the key.
            resolveSource: (sourceId) => resourceSources.resolve({ target: backend, sourceId, projectPath: projectPath || null, options, env: quietSessionEnv() }),
            // The project's external MCP servers (spec 36) as neutral rows; the backend takes what its channel can.
            externalServers: externalServersSource({ backend, getSetting: ctx.getSetting, projectPath, getEnv: quietSessionEnv, log: ctx.log }),
            log: ctx.log,
          });
          if (built && Array.isArray(built.args) && built.args.length) {
            launch.args = [...launch.args, ...built.args];
          }
          sessionResourcesEnv = built && built.env && typeof built.env === 'object' ? built.env : null;
          // Keep the RELEASE, not the descriptor — the exit handler runs where `backend` is out of scope.
          sessionResourcesCleanup = built && built.cleanup && typeof backend.releaseSessionResources === 'function'
            ? (log) => backend.releaseSessionResources(built.cleanup, log)
            : null;
          if (built && built.source) {
            ctx.log.info(`[session-resources] session=${sessionId} from ${built.source}: ${(built.skills || []).length} skill dir(s), ${(built.commands || []).length} command dir(s), ${(built.agents || []).length} agent dir(s), ${(built.mcpServers || []).length} MCP server(s), ${(built.hooks || []).length} hook(s), ${(built.dropped || []).length} dropped`);
            for (const d of built.dropped || []) ctx.log.debug(`[session-resources] session=${sessionId} dropped ${d.kind} (${d.scope}, ${d.reason})`);
          }
          if (built && built.subagent) ctx.log.info(`[session-resources] session=${sessionId} subagent tool offered via ${backend.id}`);
        } catch (err) {
          ctx.log.warn(`[session-resources] session=${sessionId} could not set up: ${err.message}`);
        }
        // The await above can take real disk time, and the world may have moved meanwhile. A quit that
        // began has already collected the pids it will stop, so a process spawned now would outlive the
        // app; and a second open of this same session may have registered it, so spawning again would
        // give it two processes. Either way, give back what this call allocated — and in the second case
        // take the reattach path the other open already made possible.
        if (ctx.getAppQuitting()) {
          releaseSpawnAllocations();
          return { ok: false, error: 'The app is quitting.' };
        }
        const raced = ctx.activeSessions.get(sessionId);
        if (raced && !raced.exited) {
          releaseSpawnAllocations();
          return openTerminal(sessionId, projectPath, isNew, sessionOptions);
        }
      }

      // Spec 34: the MCP servers this launch is given, through ONE core composer (`../mcp-inject.js`) that
      // asks the descriptor's `buildMcpInjection`. A session driven over a pipe takes part when its backend
      // declares the quartet: the injected args join `launch.args`, which the argv spawn path consumes the same
      // way. The sources are the app's own HTTP endpoint, registered only for a launch whose backend option asked
      // for it, and the project's external servers; the own-server registration is released by the composer's
      // `release`, which the paths below and the exit handler already call.
      // Best-effort like the blocks around it: null means the session starts without.
      let mcpInjectedNames = [];
      let mcpExternalInjectedNames = [];
      // The project's rows the injection handed the backend: a live reload's baseline (#910). `null` for a backend with no
      // injection, where the reload module reads the list itself.
      let mcpLaunchRows = null;
      // Where the injected args sit in `launch.args` (only ever appended to afterwards): a value among them can carry a
      // stdio server's own arguments or a URL, so the argv log lines name their count, never the values.
      let mcpArgsRange = null;
      const argsForLog = (args) => (mcpArgsRange
        ? [...args.slice(0, mcpArgsRange[0]), `<${mcpArgsRange[1] - mcpArgsRange[0]} MCP injection args, servers offered: ${mcpInjectedNames.join(', ')}>`, ...args.slice(mcpArgsRange[1])]
        : args);
      if (backend.providesMcpInjection === true) {
        const mcpOptions = spawnOptionsFor(backend, projectPath, launchOptions);
        // The tool groups this launch's toggles turn on (spec 35, D7); none on means no registration. The
        // discovery reader is built here, from the caller's own session and project, and handed over.
        // A toggle counts only where the backend declares it: a stored value it never offers (an imported blob, a
        // template on a base that lacks it) must not open a group, e.g. `diff` beside Claude's `--ide` (spec 37, O9).
        const declares = (id) => Array.isArray(backend.configFields) && backend.configFields.some((f) => f && f.id === id);
        const mcpGroups = [];
        // A session a review or a task started (`spawnParent`, spec 39 and 41: the runner's launch, or a resume of its row)
        // gets no group of the app's own server at all: depth 1, so a task cannot start a task,
        // and a reviewer has no use for the diff or discovery tools either (A4/O12). Its project's external servers
        // below are not the app's and stay.
        // The session a project check runs in (#964, spec 57), new from its page or resumed, gets the check tools and no
        // other group, whatever the toggles say (#970): a check only reads until the user applies a finding.
        const isCheckSession = !spawnParent && typeof ctx.isCheckSession === 'function'
          && ctx.isCheckSession({ projectPath, sessionId, isNew, options: launchOptions });
        if (isCheckSession) mcpGroups.push('check');
        else if (!spawnParent) {
          if (mcpOptions.diffTool === true && declares('diffTool')) mcpGroups.push('diff');
          if (mcpOptions.discoveryTools === true && declares('discoveryTools')) mcpGroups.push('discovery');
          if (mcpOptions.reviewTools === true && declares('reviewTools')) mcpGroups.push('review');
          if (mcpOptions.taskTools === true && declares('taskTools')) mcpGroups.push('tasks');
          if (mcpOptions.browserTools === true && declares('browserTools')) mcpGroups.push('browser');
          if (mcpOptions.sshTools === true && declares('sshTools')) mcpGroups.push('ssh');
          if (mcpOptions.contextTools === true && declares('contextTools')) mcpGroups.push('context');
          if (mcpOptions.docsTools === true && declares('docsTools')) mcpGroups.push('docs');
        }
        // Cross-project access (#918, spec 51): one check per registration that has a group which uses it, none for a
        // session a review or task started (it has no groups at all), released with the registration. A throw or a
        // missing factory leaves the groups without it: a `project` argument is then refused, the own project works.
        let access = null;
        if (mcpGroups.some((g) => g === 'discovery' || g === 'review' || g === 'tasks') && typeof ctx.projectAccessFor === 'function' && typeof backend.buildMcpInjection === 'function') {
          try {
            access = ctx.projectAccessFor({
              sourceProjectPath: projectPath,
              callerTag: terminalTag,
              getWindow: () => {
                let sid;
                try { sid = (session && session.realSessionId) || sessionId; } catch { sid = sessionId; }
                return ctx.windowForSession ? ctx.windowForSession(sid) : ctx.getMainWindow();
              },
            }) || null;
          } catch (err) {
            ctx.log.warn(`[spawn] the project access could not be built: ${err && err.name}`);
          }
        }
        const discovery = mcpGroups.includes('discovery') && typeof ctx.createDiscoveryReader === 'function'
          ? ctx.createDiscoveryReader({
            ...(access ? { access } : {}),
            // A getter: a backend that names its own session after the launch (a new Codex thread) re-keys the session,
            // and the list marks the caller by the id it has NOW (`realSessionId`, set by the shared re-key).
            projectPath, callerSessionId: () => { try { return (session && session.realSessionId) || sessionId; } catch { return sessionId; } },
          })
          : null;
        // The review runner (spec 39): one per registration, keyed on this terminal's tag, which survives a re-key.
        // Built only where the injection can run (the composer releases it on every path after that), and
        // best-effort: a factory that throws starts the session without the group.
        // #941: the caller is told when a child ends, where it asked for that (a pipe-driven backend's own field).
        const notifyCaller = mcpOptions.runEndMessages === true && declares('runEndMessages');
        let review = null;
        if (mcpGroups.includes('review') && typeof ctx.createReviewRunner === 'function' && typeof backend.buildMcpInjection === 'function') {
          try { review = ctx.createReviewRunner({ projectPath, callerTag: terminalTag, notifyCaller, ...(access ? { access } : {}) }); } catch (err) {
            ctx.log.warn(`[spawn] the review runner could not be built: ${err && err.name}`);
          }
        }
        if (mcpGroups.includes('review') && !review) mcpGroups.splice(mcpGroups.indexOf('review'), 1);
        // The task runner (spec 41) the same way: one per registration, built only where the injection can run.
        let tasks = null;
        if (mcpGroups.includes('tasks') && typeof ctx.createTaskRunner === 'function' && typeof backend.buildMcpInjection === 'function') {
          try { tasks = ctx.createTaskRunner({ projectPath, callerTag: terminalTag, notifyCaller, ...(access ? { access } : {}) }); } catch (err) {
            ctx.log.warn(`[spawn] the task runner could not be built: ${err && err.name}`);
          }
        }
        if (mcpGroups.includes('tasks') && !tasks) mcpGroups.splice(mcpGroups.indexOf('tasks'), 1);
        // The session's browser (#952, spec 52) the same way. The id is a getter: a re-key must not lose the page.
        // So are its SSH hosts (#954, spec 53).
        const ownPart = (group, factory) => {
          let part = null;
          if (mcpGroups.includes(group) && typeof factory === 'function' && typeof backend.buildMcpInjection === 'function') {
            const currentId = () => { try { return (session && session.realSessionId) || sessionId; } catch { return sessionId; } };
            try {
              part = factory({
                tag: terminalTag, projectPath, sessionId: currentId, backendId: backend.id,
                getWindow: () => (ctx.windowForSession ? ctx.windowForSession(currentId()) : ctx.getMainWindow()),
              });
            } catch (err) { ctx.log.warn(`[spawn] the ${group} tools could not be built: ${err && err.name}`); }
          }
          if (mcpGroups.includes(group) && !part) mcpGroups.splice(mcpGroups.indexOf(group), 1);
          return part;
        };
        const browser = ownPart('browser', ctx.createBrowser);
        const ssh = ownPart('ssh', ctx.createSsh);
        const context = ownPart('context', ctx.createSessionContext); // #963, spec 56
        // #973, spec 59: the reader of the Markdown files below the folder this session is started in (`projectPath` is the
        // process's cwd, so a session in a git worktree reads that checkout).
        const docs = ownPart('docs', ctx.createDocsReader);
        const check = ownPart('check', ctx.createCheck && ((scope) => ctx.createCheck({ ...scope, isNew }))); // #964, spec 57
        // #912: how the session is told that a diff was decided after its call was answered; null where there is no way in.
        const notifySession = mcpGroups.includes('diff')
          ? createSessionNotice({
            backend, agentRpc: ctx.agentRpc, quitting: () => ctx.getAppQuitting(), log: ctx.log,
            // The CLI's own home as the session has it: the isolated one, unless the user or the template names another.
            getEnv: () => {
              const env = quietSessionEnv();
              const home = (typeof backend.cliHomeEnv === 'function' && backend.cliHomeEnv()) || {};
              for (const [k, v] of Object.entries(home)) if (env[k] === process.env[k]) env[k] = v;
              return env;
            },
            getSessionId: () => { try { return (session && session.realSessionId) || sessionId; } catch { return sessionId; } },
          })
          : null;
        const injection = await composeMcpInjection({
          backend, ctx, dir: ctx.bindingDir, tag: terminalTag, cwd: projectPath, options: mcpOptions,
          sources: [ownServerSource({
            backend, groups: mcpGroups, discovery, review, tasks, browser, ssh, context, check, docs, access, notifySession, registerSession: ctx.registerMcpHttpSession, sessionId, projectPath,
            // Honour the id the bridge passes (`entry.getWindow(entry.sessionId)`): a backend that adopts
            // its own session id re-keys the registration, and a closure over the launch-time id would then
            // resolve a window that no longer exists — the diff is sent nowhere, silently (#330).
            getWindow: (sid) => (ctx.windowForSession ? ctx.windowForSession(sid || sessionId) : ctx.getMainWindow()),
            log: ctx.log,
          }), externalServersSource({
            // The project's own list (spec 36), expanded against the session's resolved env; not gated by the toggles.
            backend, getSetting: ctx.getSetting, projectPath, getEnv: quietSessionEnv, log: ctx.log,
          })],
        });
        if (injection) {
          mcpInjectionRelease = injection.release;
          if (injection.args.length) {
            mcpArgsRange = [launch.args.length, launch.args.length + injection.args.length];
            launch.args = [...launch.args, ...injection.args];
          }
          mcpInjectionEnv = injection.env;
          mcpInjectedNames = Array.isArray(injection.names) ? injection.names : [];
          mcpExternalInjectedNames = Array.isArray(injection.externalNames) ? injection.externalNames : [];
        }
        // #996: the session line shows the documentation only where the launch really carries the app's server.
        if (docs && typeof docs.offered === 'function' && mcpInjectedNames.includes('switchboard')) docs.offered();
        mcpLaunchRows = injection && Array.isArray(injection.externalRows) ? injection.externalRows : [];
        // The same re-check as after the resources hook above, for the same reason: the await can straddle a
        // quit or a second open of this session. Give back what was built and do not use it.
        if (ctx.getAppQuitting()) {
          releaseSpawnAllocations();
          return { ok: false, error: 'The app is quitting.' };
        }
        const racedInjection = ctx.activeSessions.get(sessionId);
        if (racedInjection && !racedInjection.exited) {
          releaseSpawnAllocations();
          return openTerminal(sessionId, projectPath, isNew, sessionOptions);
        }
      }

      // Spec 36: a project that asked for it sees ONLY the servers Switchboard gives it. After the injection (a file
      // it wrote already exists) and outside its gate: a project with no servers for the backend can still prune. The
      // composer asks the descriptor; a backend that declines costs one log line. A prune is launch args and env
      // only, so there is nothing to release. Best-effort: any failure starts the session without it. The flag is
      // read first, so a launch without the switch resolves no env and no options for it. `wantedServers` is counted
      // here rather than by the injection, so an injection that failed before reading the list still counts as one.
      try {
        if (readExternalMcpPrune(ctx.getSetting, projectPath)) {
          const wantedServers = externalServersFor({ backend, getSetting: ctx.getSetting, projectPath }).length;
          const prune = composeMcpPrune({
            backend, enabled: true, injectedNames: mcpInjectedNames, externalInjectedNames: mcpExternalInjectedNames, wantedServers,
            env: quietSessionEnv(), cwd: projectPath, options: spawnOptionsFor(backend, projectPath, launchOptions), log: ctx.log,
          });
          if (prune) {
            if (prune.args.length) launch.args = [...launch.args, ...prune.args];
            mcpPruneEnv = prune.env;
          }
        }
      } catch (err) {
        ctx.log.warn(`[mcp-prune] could not set up: ${err && err.message}`);
      }

      // #569: the app's document conventions, offered as commands inside the session itself.
      //
      // The same neutral shape as the block above, for the same reason: the core says WHERE a
      // per-spawn file may go and WHICH directories this project uses, and the backend decides what to
      // write, what to call it and which flag carries it. Nothing here names a backend or an option
      // key — a spawn-applied option is read inside the backend that declared it, which is what lets
      // `appliedBy` on the field be the truthful declaration rather than a way around the guard.
      //
      // Best-effort throughout, and a failure is never a launch failure: a backend may decline, the
      // convention directories may be unusable, the write may fail. All of them mean the session
      // starts without the commands, which is exactly what every session did before this existed.
      if (backend.providesPromptTemplates === true && typeof backend.buildPromptTemplates === 'function') {
        try {
          const dirs = conventionDirs.dirsFor(projectPath || null);
          const built = backend.buildPromptTemplates({
            dir: ctx.promptTemplateDir,
            tag: terminalTag,
            dirs,
            options: spawnOptionsFor(backend, projectPath, launchOptions),
            log: ctx.log,
          });
          if (built && Array.isArray(built.args) && built.args.length) {
            launch.args = [...launch.args, ...built.args];
            // Keep the RELEASE, not the descriptor — the exit handler runs where `backend` is out of
            // scope, and the reasoning at the live-binding block above applies here unchanged.
            promptTemplateCleanup = built.cleanup && typeof backend.releasePromptTemplates === 'function'
              ? (log) => backend.releasePromptTemplates(built.cleanup, log)
              : null;
          }
        } catch (err) {
          ctx.log.warn(`[prompt-templates] session=${sessionId} could not set up: ${err.message}`);
        }
      }

      // How this backend wants to be spawned (00 §4). Claude runs as a shell-quoted command string
      // (today's path). An Axis-B binary may ask for ARGV mode instead: Codex is happiest with clean
      // execFile-style argv, and Windows shell quoting mangles it.
      //
      // Windows caveat: argv mode spawns through CreateProcess, which can only execute a real binary.
      // A CLI installed via npm is usually a `.cmd` shim on PATH (that is what `codex` resolves to),
      // and CreateProcess cannot run one. So argv mode is honoured only when the command resolves to
      // an actual executable; otherwise we fall back to the shell path, which resolves the shim fine.
      const argvExe = launch.spawnMode === 'argv' ? ctx.resolveArgvExecutable(launch.command) : null;

      // A pre-launch command is a raw SHELL prefix (`nvm use 20 &&`, `aws-vault exec profile --`), so
      // there has to be a shell — and a command line — for it to sit in front of. Argv mode has neither.
      //
      // That is the entire reason this option was Claude's: Claude spawns through a shell, the Axis-B
      // backends spawn argv (Windows shell quoting mangles their arguments). It was never a statement
      // about Claude. So: keep argv as the default for everyone, and drop to the shell path for the one
      // session where somebody actually set a prefix. They asked for a shell; they get one, quoted by
      // the same `quoteArgvForShell` Claude has always used.
      const preLaunchCmd = String(sessionOptions?.preLaunchCmd || '').trim();
      if (preLaunchCmd && /[\r\n]/.test(preLaunchCmd)) {
        releaseSpawnAllocations();
        return { ok: false, error: 'The pre-launch command must not contain newlines.' };
      }
      // A backend driven over a pipe has no shell to put a prefix in front of (#568), and silently dropping
      // one the user set would start the CLI without the environment they asked for.
      if (backend.transport && preLaunchCmd) {
        releaseSpawnAllocations();
        return { ok: false, error: `${backend.label || backend.id} runs without a terminal, so a pre-launch `
          + "command has nowhere to run. Clear it in this backend's launch options." };
      }

      const useArgvSpawn = !!argvExe && !preLaunchCmd;
      spawnedInArgvMode = useArgvSpawn;
      if (launch.spawnMode === 'argv' && !argvExe) {
        ctx.log.info(`[spawn] backend=${backend.id} wanted argv mode but '${launch.command}' is not a directly-executable binary here — using the shell path`);
      } else if (launch.spawnMode === 'argv' && preLaunchCmd) {
        ctx.log.info(`[spawn] backend=${backend.id} has a pre-launch command — starting through the shell instead of argv`);
      }

      // The MCP IDE bridge stays CLAUDE's: `--ide` is a claude flag and the bridge speaks Claude's own
      // protocol. Handing it to Codex would be a flag it does not know. (`preLaunchCmd` used to be gated
      // here too, for a reason that turned out to be about the spawn mode — see above.)
      // All three that hang off this — the bridge, `--ide` and the OSC-title heuristic — are about a TERMINAL,
      // so a backend driven over a pipe has none of them however its binary is called (#660): there is no
      // title to read, and a diff the bridge opened would wait on a review nobody is shown.
      const isClaudeBinary = launch.command === 'claude' && !backend.transport;
      oscTitleState = isClaudeBinary;

      // The first prompt on the command line (#888). A CLI that takes one shows its own start-up screens (an update
      // offer, a trust question, a sign-in) and sends the prompt only after them, so nothing typed can answer one of
      // them. Only for a fresh terminal session, never a resume or a fork (the prompt belongs to a NEW conversation),
      // never over a pipe (the pipe sends it as a turn), never through cmd.exe (it expands `%VAR%` inside quotes and
      // its quoting collides with node-pty's), and never past the length a Windows command line can carry beside the
      // rest of the launch. Declined, the renderer keeps the text for the user instead of typing it.
      //
      // Through a shell the prompt has to survive that shell's quoting, and two do not keep every text as written
      // (#888 verifier, measured with `quoteArgvForShell`): Windows PowerShell 5.1 drops every double quote from an
      // argument (pwsh 7 keeps them), and fish and nushell read the POSIX single quotes differently (a backslash
      // inside them, a single quote that nushell cannot escape at all). A text that would arrive altered is declined.
      const wantedPrompt = typeof sessionOptions?.initialPrompt === 'string' ? sessionOptions.initialPrompt : '';
      let promptArgCount = 0;
      // Kept apart and appended LAST, after everything the spawn adds to the command (Claude's `--ide` below): a flag
      // after the prompt's `--` would be read as more prompt, and the CLI would start without it (measured: the IDE
      // bridge was off). The length check below counts it on the line all the same.
      let firstPromptArgs = null;
      if (wantedPrompt.trim()) {
        const shellBase = useArgvSpawn ? '' : path.basename(String(shell || '')).toLowerCase();
        const cmdShell = /^cmd(\.exe)?$/.test(shellBase);
        const alteredByShell = (/^powershell(\.exe)?$/.test(shellBase) && wantedPrompt.includes('"'))
          || (/^(fish|nu)(\.exe)?$/.test(shellBase) && /['\\]/.test(wantedPrompt));
        let promptArgs = null;
        if (isNew && !sessionOptions?.forkFrom && !backend.transport && !cmdShell && !alteredByShell
            && wantedPrompt.length <= INITIAL_PROMPT_MAX_CHARS && !wantedPrompt.includes(String.fromCharCode(0))
            && typeof backend.initialPromptArgs === 'function') {
          try { promptArgs = backend.initialPromptArgs(wantedPrompt); } catch { promptArgs = null; }
        }
        // The command line as it will be written, quoting included: a text full of quotes can double in length, and a
        // line past what Windows takes would fail the whole spawn instead of declining the prompt.
        if (Array.isArray(promptArgs) && promptArgs.length) {
          const all = [...launch.args, ...promptArgs].map(String);
          // node-pty quotes each argument and escapes a quote or a backslash with one more character; through a shell
          // that happens to the whole command string the shell is handed, after the shell's own quoting.
          const escaped = (s) => s.length + (s.match(/["\\]/g) || []).length + 3;
          const lineLength = useArgvSpawn
            ? all.reduce((n, a) => n + escaped(a), launch.command.length)
            // ` --ide`, which Claude's binary gets after this point, is counted too.
            : escaped((preLaunchCmd ? preLaunchCmd + ' ' : '') + launch.command + ' ' + quoteArgvForShell(shell, all)) + 6;
          if (lineLength > COMMAND_LINE_MAX_CHARS) promptArgs = null;
        }
        if (Array.isArray(promptArgs) && promptArgs.length && promptArgs.every((a) => typeof a === 'string')) {
          promptArgCount = promptArgs.length;
          firstPromptArgs = promptArgs;
          initialPromptResult = 'applied';
        } else {
          initialPromptResult = 'declined';
        }
        ctx.log.info(`[spawn] session=${sessionId} first prompt ${initialPromptResult} (${wantedPrompt.length} chars)`);
      }

      let claudeCmd = null;
      if (!useArgvSpawn) {
        claudeCmd = launch.command + ' ' + quoteArgvForShell(shell, launch.args);
        if (preLaunchCmd) claudeCmd = preLaunchCmd + ' ' + claudeCmd;
      }

      // Start MCP server for this session so Claude CLI sends diffs/file opens to Switchboard
      // (skip if user disabled IDE emulation in global settings)
      if (isClaudeBinary && sessionOptions?.mcpEmulation !== false) {
        try {
          // A getter, not a window: the bridge outlives a window reopen, and a captured one it cannot
          // notice has died (#392). It resolves the window that RENDERS the session (#393), so a review
          // opens on the monitor the user is watching rather than on the one the app started on.
          mcpServer = await ctx.startMcpServer(
            sessionId, [projectPath], (id) => ctx.windowForSession(id), ctx.log,
          );
          claudeCmd += ' --ide';
        } catch (err) {
          ctx.log.error(`[mcp] Failed to start MCP server for ${sessionId}: ${err.message}`);
        }
      }
      // The first prompt goes last (#888), after `--ide` and every other flag.
      if (firstPromptArgs) {
        if (claudeCmd != null) claudeCmd += ' ' + quoteArgvForShell(shell, firstPromptArgs);
        else launch.args = [...launch.args, ...firstPromptArgs];
      }

      // Core terminal env comes from the backend layer (single source of truth): iTerm identity so
      // Claude emits OSC 9, plus the MCP IDE-bridge port when one was started. Byte-identical to the
      // former inline block; shared with every backend spawn (T-1.2).
      const ptyEnv = {
        ...ctx.cleanPtyEnv,
        ...ctx.backends.backendCoreEnv({ mcpPort: mcpServer ? mcpServer.port : undefined }),
        // ISOLATED STORES (#241): a SWITCHBOARD_STORE_* override moves where Switchboard LOOKS, never
        // where the CLI WRITES — so a demo/sandbox session used to land in the user's real store and stay
        // invisible to the instance that launched it. The backend declares its own home variable
        // (CLAUDE_CONFIG_DIR, CODEX_HOME, …) and returns null when it isn't isolated, or has no such
        // variable at all (agy). Placed here, before the user's and the template's env, so an explicit
        // variable of theirs still wins.
        ...(typeof backend.cliHomeEnv === 'function' ? (backend.cliHomeEnv() || {}) : {}),
        // The user's answer to "this session belongs to another account" (#927), for this launch only.
        ...(accountEnv || {}),
      };

      // Per-session AskUserQuestion timeout (#51): cascade session > project >
      // global, empty = inherit, `0` = off at that scope. Only inject when a POSITIVE value was chosen:
      // the CLI's default is not to auto-continue at all (#559 — it was 60 s when this was written), and
      // the mere presence of the variable switches its timer on, so sending anything for "off" would
      // turn on what it was asked to turn off.
      // The project/global halves now come from backendDefaults.claude (§4a), where every backend's
      // launch options live; the session half still overrides both.
      // Not for a session driven over a pipe (#653 E11): the variable answers a question on the TERMINAL's
      // behalf, and the setting it reads is the terminal backend's.
      if (!backend.transport) {
        const g = ((ctx.getSetting('global') || {}).backendDefaults || {}).claude || {};
        // Through the same owner resolution `effectiveSettings` uses — this reads the project blob by
        // hand rather than going through the cascade, so it has to ask the same question or a worktree
        // would get this one option from global while every other option came from its project.
        const p = projectPath
          ? (((ctx.getSetting('project:' + settingsOwnerPath(projectPath)) || {}).backendDefaults || {}).claude || {})
          : {};
        const sec = resolveAfkTimeoutSec(sessionOptions?.afkTimeoutSec, p.afkTimeoutSec, g.afkTimeoutSec);
        const afkMs = afkTimeoutToEnvMs(sec);
        if (afkMs != null) {
          ptyEnv.CLAUDE_AFK_TIMEOUT_MS = afkMs;
          ctx.log.info(`[afk] session=${sessionId} CLAUDE_AFK_TIMEOUT_MS=${afkMs} (from sec=${sec})`);
        }
      }

      // Axis-A profile env bundle: resolve `$VAR` refs at spawn (never on disk, §5.2) and merge
      // over the base env — the profile OVERRIDES base. Empty for the Claude default, so this is a
      // no-op there (byte-identical). Then record the launch-time backend/profile OVERLAY (§5.7):
      // the scanner later merges it into the authoritative session_cache.backendId.
      // The env a session actually gets, least specific first:
      //   1. the BACKEND's own bundle — its `$VAR` auth refs, from buildLaunch
      //   2. the USER's variables for that backend (`backendEnv.<id>`). New: a plain backend could not
      //      carry any, so the only way to hand Codex a variable was to wrap it in a whole template
      //   3. the TEMPLATE's bundle, when this launch is a template — the most specific thing there is
      //
      // `launch.env` already has (1) ⊕ (3) merged, because a template's descriptor merges its bundle over
      // its base's. So lift the template's own keys back out first, or the user's backend variables would
      // land ON TOP of the template — the wrong way round, and silently.
      //
      // `$VAR` refs are resolved here, at spawn, and never written to disk (§5.2).
      // The MCP injection's env (spec 34) goes in first, so the layers assigned just below — the user's and the
      // template's — still win over it. Unresolved, like the resources env: it is data, not a `$VAR` template.
      if (mcpInjectionEnv) Object.assign(ptyEnv, mcpInjectionEnv);
      if (mcpPruneEnv) Object.assign(ptyEnv, mcpPruneEnv);
      {
        const { baseEnv, userEnv, templateEnv } = envLayers();

        // Backend-owned default auth refs are opportunistic: Codex/Pi may already be logged in through
        // their own stores, so a missing host key must not raise a session warning. User backendEnv and
        // template refs still resolve in the speaking path below, because those were explicit choices.
        const resolvedBaseEnv = ctx.resolveSpawnEnv(baseEnv, backend.label || backend.id, sessionId, {
          noticeMissing: false,
        });

        // The template's name, not the backend's: three templates can reference three different keys,
        // and "OPENAI_API_KEY is not set" without saying WHOSE is a riddle (#169).
        Object.assign(ptyEnv, ctx.resolveSpawnEnv({
          ...resolvedBaseEnv,
          ...userEnv,
          ...templateEnv,
        }, backend.label || backend.id, sessionId));
      }
      if (sessionResourcesEnv) Object.assign(ptyEnv, sessionResourcesEnv);
      // #935: will the CLI stop at a question first? A terminal only — a pipe has no screen to wait at. Asked here,
      // where the environment is final (the user's and a template's layers included, so a Claude home they name is
      // the one read), with a frozen copy of it; never awaited on the spawn path, and a failure is no answer.
      if (!backend.transport && typeof backend.startupPrompt === 'function') {
        const promptEnv = Object.freeze({ ...ptyEnv });
        startupPromptCheck = Promise.resolve()
          .then(() => backend.startupPrompt({ options: launchOptions, env: promptEnv, cwd: projectPath }))
          .catch(() => null);
      }
      const effectiveProfileId = sessionOptions?.profileId != null ? sessionOptions.profileId : (recorded?.profileId || null);
      ctx.sessionBackends.record(sessionId, backend.id, effectiveProfileId);

      const ptyOpts = {
        name: 'xterm-256color',
        cols: 120,
        rows: 30,
        cwd: isWsl ? os.homedir() : projectPath,
        // TERM_PROGRAM=iTerm.app: Claude Code checks this to decide whether to emit
        // OSC 9 notifications (e.g. "needs your attention"). Without it, the packaged
        // app's minimal Electron environment won't trigger those sequences.
        env: ptyEnv,
        useConptyDll,
      };

      if (backend.transport && backend.rpc) {
        // #568: a backend that is DRIVEN rather than watched. No PTY — a child process on a pipe, wrapped by
        // `src/app/agent-rpc.js` to answer what `session.pty` is asked, so the stop, the quit, the re-key and
        // the exit handler below run unchanged. It has to be a real executable: there is no shell to resolve
        // an npm shim, which is why the backend's launch names one.
        if (!argvExe) {
          releaseSpawnAllocations();
          return { ok: false, error: `${backend.label || backend.id} could not be started: its executable was not found.` };
        }
        // The backend's per-spawn extension, where it has one — the same shape as the binding and the
        // templates above, with the same rule: best-effort, and never a launch failure.
        try {
          const built = backend.providesRuntimeExtension === true && typeof backend.buildRuntimeExtension === 'function'
            ? backend.buildRuntimeExtension({ dir: ctx.bindingDir, tag: terminalTag, options: spawnOptionsFor(backend, projectPath, launchOptions), log: ctx.log })
            : null;
          if (built && Array.isArray(built.args) && built.args.length) {
            launch.args = [...launch.args, ...built.args];
            runtimeCleanup = built.cleanup && typeof backend.releaseRuntimeExtension === 'function'
              ? (log) => backend.releaseRuntimeExtension(built.cleanup, log)
              : null;
          }
        } catch (err) {
          ctx.log.warn(`[agent-rpc] session=${sessionId} runtime extension not set up: ${err.message}`);
        }
        ctx.log.info(`[spawn] backend=${backend.id} mode=${backend.transport} cmd=${argvExe} args=${JSON.stringify(argsForLog(launch.args))}`);
        ptyProcess = ctx.startAgentProcess({
          tag: terminalTag,
          rpc: backend.rpc,
          command: argvExe,
          args: launch.args,
          cwd: projectPath,
          env: ptyEnv,
          label: backend.label || backend.id,
          forkFrom: sessionOptions?.forkFrom || null,
          forkAt: (sessionOptions?.forkFrom && sessionOptions.forkAt) || null,
          // The options `buildLaunch` was handed, for a mode the launch set before the runtime names one (#730).
          options: launchOptions,
          // …and the options the spawn-applied hooks were handed (the per-spawn extension above), for a backend
          // whose modes follow one of those (#731: pi-native offers modes only with its approval gate on).
          appliedOptions: spawnOptionsFor(backend, projectPath, launchOptions),
          // Whose approvals the app remembers for this session (#731, `app/approval-memory.js`).
          backendId: backend.id,
          // What the project's MCP rows the launch gave the backend were (#910): the reload's baseline, never logged.
          mcpLaunchRows,
          // What `buildLaunch` left for the backend's per-session protocol (#734): passed through, never read here.
          init: launch.init,
          // A helper that every client of the machine shares must not end with this session (#864, #986).
          sharedDescendants: !!backend.sharedDescendants,
          isSharedHelper: ctx.backends.isSharedHelper,
        });
      } else if (useArgvSpawn) {
        // ARGV mode: spawn the binary directly, no shell in between, so nothing re-interprets the
        // arguments. Codex asks for this because Windows shell quoting mangles its argv.
        // A first prompt is a whole handoff packet (#888): the line names that it is there, never what it says.
        const loggedArgs = promptArgCount ? [...argsForLog(launch.args.slice(0, -promptArgCount)), `<first prompt, ${wantedPrompt.length} chars>`] : argsForLog(launch.args);
        ctx.log.info(`[spawn] backend=${backend.id} mode=argv cmd=${argvExe} args=${JSON.stringify(loggedArgs)}`);
        ptyProcess = pty.spawn(argvExe, launch.args, ptyOpts);
      } else {
        ptyProcess = pty.spawn(shell, ptyShellArgs(shell, claudeCmd, shellExtraArgs), ptyOpts);
      }

    }
  } catch (err) {
    // Whatever the backend allocated for this spawn is released HERE, because nothing else will: the
    // session object below is never built, so the PTY-exit handler that normally releases them has no
    // session to run against. The boot sweep would eventually collect the leftovers, but "eventually,
    // at the next start" is not cleanup for a failure the user can repeat by pressing the button again.
    releaseSpawnAllocations();
    // The message names the shell and its arguments, which is a path under the user's home as often
    // as not (#457). The detail goes to the log; the terminal gets a sentence.
    return { ok: false, error: readableError(err, 'The terminal could not be started.', ctx && ctx.log) };
  }

  const session = {
    pty: ptyProcess, rendererAttached: true, exited: false,
    // `_altScreenCarry` is the tail of the last PTY chunk, kept so a screen-buffer sequence cut across a
    // ConPTY read boundary is still matched (#561).
    outputBuffer: [], outputBufferSize: 0, altScreen: false, _altScreenCarry: '',
    // NOT armed on a fresh spawn (#560). The nudge in io.js exists to force a TUI that is ALREADY
    // drawing to repaint after a reattach; a CLI that started three milliseconds ago has drawn
    // nothing to repaint. What it does instead is hand that CLI two more geometry changes inside its
    // first 150 ms — the PTY spawns at 120x30, `syncPtySize` pushes the real size, and the nudge then
    // adds cols+1 and cols back. Claude Code counts a fullscreen session as started only once it has
    // drawn a frame and survived, so resizing underneath its first frame is the opposite of free.
    // The reattach path arms it (see the `existingSession` branch above), which is what it was for.
    projectPath, firstResize: false,
    // What this process was started with: a setting changed since does not move where it compacts (#957).
    _launchOptions: launchOptionsSent,
    projectFolder, knownJsonlFiles, sessionSlug,
    isPlainTerminal, forkFrom: sessionOptions?.forkFrom || null,
    // The shell family THIS session resolved to. Recorded here because this is the only place that knows
    // it: `shellProfile` (the CLI shell) and `terminalShellProfile` (the Terminal bucket) are different
    // settings, so asking the PROJECT afterwards can answer for the wrong one — and a variable insert that
    // builds `$(cat …)` for a pwsh session, or `(Get-Content …)` for a bash one, silently emits literal text
    // and puts the secret's temp-file path in the transcript. `resolve-variable-insert` reads it from here
    // instead of being told by the renderer.
    shellType: ctx.classifyShellType(shell),
    mcpServer, _openedAt: Date.now(),
    // Did this session already exist in the backend's store before we spawned it? Only then can our id
    // be an id the backend knows — which is the one case where `liveRefFor` has anything to find
    // (claimLiveRecord). A fork is NOT a resume: the backend names the child itself.
    //
    // A resume the backend could not place (#290) is not a resume either — we just spawned it WITHOUT
    // `-r`, so it is about to name a fresh session of its own. Saying so here is what puts adoption on
    // the `matchLiveSession` path, which is the only one that can find that new record and re-key the
    // row onto it. Left at `true`, claimLiveRecord would ask `liveRefFor` for our id on every flush,
    // for ever, and the row would keep the id nothing will ever write.
    _resumed: !isNew && !resumeUnknown,
    // Whether the OSC-0 TITLE heuristic applies to this session. It is Claude's, and only Claude's:
    // busy = a Braille spinner glyph, idle = the ✳ character. Run it against another CLI whose TUI also
    // spins in the title — Codex does — and the busy latch closes on the first spinner frame and can
    // NEVER open again, because that CLI has no reason to ever write a ✳. The session then reads
    // "working" forever while it sits at its prompt. Every other backend reports its own state through
    // `liveState`; this heuristic exists precisely because Claude does not.
    _oscTitleState: oscTitleState,
    // #936: a CLI whose backend declares `programStatus` may state its own busy, idle and waiting through OSC 7501. From its first
    // report on, that is this session's state and the store is no longer asked for it (`src/watch/adopt.js`).
    _programStatus: launchBackend && launchBackend.programStatus && !launchBackend.transport
      ? createProgramStatus(launchBackend.programStatus, (change) => tellProgramStatus(session, sessionId, change)) : null,
    // #223: this terminal's stable identity for live re-binding, and whatever the backend created for it.
    // On the session (not in a side map) so a re-key carries them along for free — the record moves to
    // the new id, and the terminal keeps the same tag through every clear.
    _terminalTag: terminalTag,
    _liveBindingCleanup: liveBindingCleanup,
    // #569: and whatever the backend wrote so this session could offer the document conventions.
    _promptTemplateCleanup: promptTemplateCleanup,
    // #568: and what a runtime-driven backend wrote for this spawn.
    _runtimeCleanup: runtimeCleanup,
    // #632/#634: and what a backend wrote so this session has its resources and the subagent tool.
    _sessionResourcesCleanup: sessionResourcesCleanup,
    // Spec 34: and the release of the MCP servers injected for this spawn.
    _mcpInjectionRelease: mcpInjectionRelease,
    // Spec 39: a session a review started, and the caller it answers to (the stored link; no attention for `_review`).
    // `_review` (no attention) only for the runner's own launch: a resume is the user opening the row, in whichever
    // view, and the user is told about it like any session. The link (`_spawnedBy`) holds for both.
    // A TASK the runner starts is not silenced (spec 41 E3): its asks are the user's to answer, so they raise attention.
    _review: !!(sessionOptions && sessionOptions.spawnedBy) && spawnKind === 'review',
    _spawnedBy: spawnParent,
    _spawnKind: spawnKind,
    // #568: driven over a pipe rather than a PTY. Recorded so nothing downstream has to ask the descriptor.
    transport: (launchBackend && launchBackend.transport) || null,
    // #864: the CLI starts a helper that every client of its home shares, so the quit's escalation ends this
    // process and not its tree (`app/session-shutdown.js`). The backend's declaration, honoured ONLY when the
    // PTY's process is the CLI's own launcher (argv mode): through a shell, `pty.pid` is the shell, and ending
    // it alone would leave the CLI itself running. Measured for Hermes in argv mode: ending the launcher alone
    // also ended its python children within a second (the console closed with it) and left only the detached
    // daemon chain.
    sharedDescendants: spawnedInArgvMode && !!(launchBackend && launchBackend.sharedDescendants),
    // #670: which backend this session was launched with, so a reattach can refuse a request for the other
    // view instead of showing the old one.
    launchBackendId: (launchBackend && launchBackend.id) || null,
    // #305: did the live binding reach this spawn's argv? A backend that CANNOT report is answered by
    // its `supportsLiveRebinding` capability; this answers the other half — one that can, and did not.
    _liveBound: liveBound,
  };
  // What this CLI starts ends with it (#986). One on a pipe has its job in `agent-rpc.js`; a plain terminal gets none.
  if (launchBackend && !launchBackend.transport && !launchBackend.sharedDescendants) session._job = followTerminal(ptyProcess, { log: ctx.log, isSharedHelper: ctx.backends.isSharedHelper });
  ctx.activeSessions.set(sessionId, session);

  // The CLI will stop at a question before anything else (#935): no hook reports it, so the session is reported as
  // waiting for the user, through the same path a binding's `waiting` edge takes. Only while this is still the session
  // that was started; the user's view of it clears the mark, as for any other question.
  if (startupPromptCheck && typeof ctx.deliverBindSignal === 'function') {
    startupPromptCheck.then((answer) => {
      if (!answer || ctx.activeSessions.get(sessionId) !== session || session.exited) return;
      ctx.log.info(`[spawn] session ${sessionId} starts at a question of its CLI (${(answer.folders || []).length} untrusted extra folder(s)); reported as waiting`);
      try { ctx.deliverBindSignal(sessionId, { kind: 'waiting', prompt_kind: answer.promptKind || 'custom' }); } catch { /* no window yet */ }
    });
  }

  // A backend may warn that it takes a while to become usable (Hermes needs ~12s to load its Python
  // stack). Without a word the tab just sits black and reads as broken. Write the hint straight into
  // the session's buffer, so it also survives a detach/reattach — the binary's own output scrolls it
  // away the moment it starts talking.
  if (startupHint) {
    const hint = `\x1b[2m${String(startupHint).replace(/[\r\n]+/g, ' ')}\x1b[0m\r\n`;
    session.outputBuffer.push(hint);
    session.outputBufferSize += hint.length;
    if (windowLive()) {
      sendTerminalData(sessionId, hint);
    }
  }

  // The user clicked a session and got a fresh one (#290). Say it here, in the tab it happened in, or an
  // empty prompt where a conversation was expected reads as the app having lost their history. Yellow,
  // not dim: this is a thing that happened TO them, unlike the startup hint above. It goes through the
  // buffer for the same reason — a detach/reattach must not lose it.
  if (resumeUnknown && typeof ptyProcess.notice === 'function') {
    // A session without a terminal (#568) says it in its conversation view; there is no buffer to write.
    ptyProcess.notice('warning', `${resumeUnknownLabel} has no record of this session — started a new one instead`);
  } else if (resumeUnknown) {
    const notice = `\x1b[33m── ${resumeUnknownLabel} has no record of this session — started a new one instead ──\x1b[0m\r\n`;
    session.outputBuffer.push(notice);
    session.outputBufferSize += notice.length;
    if (windowLive()) {
      sendTerminalData(sessionId, notice);
    }
  }

  // The resume went onto a model the settings would not have chosen (#754). Said once, dim, in the session's
  // own output: the conversation view through its notice op, a terminal through the buffer like the hint above.
  if (resumeModelNotice && typeof ptyProcess.notice === 'function') {
    ptyProcess.notice('info', resumeModelNotice);
  } else if (resumeModelNotice) {
    const line = `\x1b[2m── ${resumeModelNotice} ──\x1b[0m\r\n`;
    session.outputBuffer.push(line);
    session.outputBufferSize += line.length;
    if (windowLive()) {
      sendTerminalData(sessionId, line);
    }
  }

  // This terminal is not monitored, and the user has no other way to find that out (#588). A CLI
  // started in here is a real, running session that the app cannot follow: no busy/ready edge, no
  // inbox entry, no chime — its transcript is picked up by the scanner afterwards like any other row,
  // so nothing is lost, but nothing announces itself either.
  //
  // This replaces the `claude` shim that used to say it by refusing the command. Three differences,
  // and each of them is why the shim went: it arrives BEFORE the user types rather than after they
  // guessed wrong; it names no backend, so it is true for all five rather than for the one the shim
  // happened to know; and it wraps nothing, so a script's child process and the user's own saved
  // launcher are untouched.
  //
  // Not shown for a LAUNCHER: that terminal was opened to run one specific command the user saved,
  // and telling them it is unmonitored answers a question they did not ask.
  // Sent once the shell has gone QUIET, not at open and not on its first byte. Both were measured and
  // both are wiped: a Git Bash login shell under ConPTY sends `ESC[?9001h ESC[?1004h` at 267 ms, and
  // its `ESC[2J` clear lands at 268 ms — one millisecond later — with the prompt at 645 ms and a
  // repaint at 1049 ms. So the notice waits for a gap in the output instead of racing a redraw it
  // cannot see coming.
  //
  // The settle timer is armed only while the notice is still owed, so a terminal that has shown it
  // does no per-chunk work at all for the rest of its life. A shell that never prints anything never
  // shows it, which is right: the silence notice below covers that case and says something more useful.
  const NOTICE_SETTLE_MS = 250;
  const sendUnmonitoredNotice = () => {
    if (session._unmonitoredNoticeSent) return;
    session._unmonitoredNoticeSent = true;
    const notice = `\x1b[2m── this terminal is not monitored — the + button in the sidebar starts a tracked session ──\x1b[0m\r\n`;
    session.outputBuffer.push(notice);
    session.outputBufferSize += notice.length;
    if (windowLive()) {
      sendTerminalData(session.realSessionId || sessionId, notice);
    }
  };

  // A terminal whose shell never says anything (#585). Running and silent looks exactly like running
  // and working: the tab reads `status-running`, the session is in `activePtyIds`, and the screen is
  // black — so the user has no way to tell a shell that is thinking from one that came up mute. Say it
  // in the terminal itself, once, and only for a PLAIN terminal: a backend CLI is expected to be quiet
  // while it boots (Hermes takes about twelve seconds, and `startupHint` above is what covers that).
  //
  // Cancelled by the first byte and by the exit, so it can only ever be seen where it is true. Through
  // the buffer like the two notices above, so a detach/reattach keeps it. `unref` because a pending
  // timer must not be a reason the app stays alive.
  if (isPlainTerminal) {
    session._silenceTimer = setTimeout(() => {
      session._silenceTimer = null;
      if (session.exited || session._sawOutput) return;
      const notice = silentTerminalNotice(shell, SILENT_TERMINAL_NOTICE_MS);
      session.outputBuffer.push(notice);
      session.outputBufferSize += notice.length;
      if (windowLive()) {
        sendTerminalData(session.realSessionId || sessionId, notice);
      }
      // The same id the notice was ADDRESSED to, not the id this terminal opened with. A plain terminal
      // is never re-keyed today (`src/watch/adopt.js`, `src/session/session-transitions.js`), so the two
      // are the same string — which is exactly why the difference would go unnoticed if that ever
      // stopped being true, and why the log must not be the one place that keeps the old id.
      ctx.log.info(`[terminal] session=${session.realSessionId || sessionId} shell=${shell} produced no output in ${SILENT_TERMINAL_NOTICE_MS} ms`);
    }, SILENT_TERMINAL_NOTICE_MS);
    if (typeof session._silenceTimer.unref === 'function') session._silenceTimer.unref();
  }

  // Measured (#707): a terminal's output is scanned and buffered here, on main, per chunk.
  ptyProcess.onData(measured('pty:output', data => {
    // ConPTY flushes buffered output asynchronously after pty.kill(), so a last
    // chunk can arrive after will-quit closed the DB — the OSC 9;4 path below
    // calls ctx.getSetting() and would throw "The database connection is not open"
    // in an uncaught-exception dialog (#90 class, PTY edition).
    if (ctx.getAppQuitting()) {
      // Said once per session, because this guard is indistinguishable from a mute CLI from the
      // outside: the bytes are gone, `_sawOutput` never turns true, so the silence notice below is
      // cancelled by nothing and the screen stays black. #585 spent a session on a terminal that
      // showed nothing while its shell was demonstrably talking, and this branch could not be told
      // apart from the shell having said nothing at all. Once per session and only while quitting,
      // so it cannot become a per-frame line.
      if (!session._quittingDropLogged) {
        session._quittingDropLogged = true;
        ctx.log.info(`[terminal] session=${session.realSessionId || sessionId} output dropped: the app is quitting`);
      }
      return;
    }
    const currentId = session.realSessionId || sessionId;

    // LIVENESS, not state. A backend whose busy/idle comes from its store (Codex/Hermes/Pi) has one
    // blind spot: a turn that runs long without writing anything looks finished. The PTY stream closes
    // it — "the process is still talking" — so state derivation can refuse to call such a turn idle.
    // It is deliberately NOT a busy signal: a spinner frame is output, and so is an echoed keystroke.
    session._lastOutputAt = Date.now();

    // The shell has spoken — the silence notice above has nothing left to report (#585).
    if (!session._sawOutput) {
      session._sawOutput = true;
      clearTimeout(session._silenceTimer);
      session._silenceTimer = null;
    }

    // The CLI's own word about its state (#936). Read before the test below, because a report can be cut between two chunks.
    if (session._programStatus) {
      session._programStatus.read(data, { busy: ctx.liveBusy.get(currentId) === true });
      // "No state can be shown" was said before the first report (a slow start): wrong from here on.
      if (session._noRecordNoticed && session._programStatus.reporting && ctx.clearMissingStoreRecord) ctx.clearMissingStoreRecord(currentId);
    }

    // Parse OSC sequences (title changes, progress, notifications, etc.)
    if (data.includes('\x1b]')) {
      const oscMatches = data.matchAll(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g);
      for (const m of oscMatches) {
        const code = m[1];
        const payload = m[2].slice(0, 120);
        // Detect Claude CLI busy state from OSC 0 title (spinner chars = busy, ✳ = idle).
        //
        // CLAUDE ONLY. The idle half of this test is the literal character ✳, which no other CLI has any
        // reason to write — so on a backend whose TUI also spins in the window title (Codex), the busy
        // latch closes on the first spinner frame and never opens again. The session reads "working"
        // forever while it sits at its prompt. Every other backend reports its own state through
        // `liveState`; this heuristic exists precisely because Claude does not.
        if (code === '0' && session._oscTitleState) {
          const firstChar = payload.charAt(0);
          // Claude Code 2.1.357 spins with half circles (U+25D0, U+25D1), so for it this latch stays shut, on purpose (#937, spec 05):
          // 9;4 and the hooks say the same, and its \u2733 also shows while a question is open in the middle of a turn.
          const isBusy = firstChar.charCodeAt(0) >= 0x2800 && firstChar.charCodeAt(0) <= 0x28FF;
          const isIdle = firstChar === '\u2733'; // ✳
          // One line per title change — the CLI retitles on every spinner frame.
          ctx.log.silly(`[OSC 0] session=${currentId} char=U+${firstChar.charCodeAt(0).toString(16).toUpperCase()} busy=${isBusy} idle=${isIdle} wasBusy=${!!session._cliBusy}`);
          if (isBusy && !session._cliBusy) {
            session._cliBusy = true;
            session._oscIdle = false;
            // Marks the flag as OSC-0-owned so a stray `9;4;0` can't clear it (#120).
            session._busySource = 'osc0';
            ctx.log.info(`[OSC 0] session=${currentId} → BUSY`);
            if (windowLive()) {
              sendToWindow('cli-busy-state', currentId, true);
            }
            echoTimeline(currentId, 'busy', 'osc0');
          } else if (isIdle && session._cliBusy) {
            session._cliBusy = false;
            session._oscIdle = true;
            session._busySource = null;
            ctx.log.info(`[OSC 0] session=${currentId} → IDLE`);
            if (windowLive()) {
              sendToWindow('cli-busy-state', currentId, false);
            }
            echoTimeline(currentId, 'idle', 'osc0');
          }
        }
      }
      // Parse iTerm2 OSC 9 sequences (terminated by BEL \x07 or ST \x1b\\)
      const osc9Matches = data.matchAll(/\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g);
      for (const osc9 of osc9Matches) {
        const payload = osc9[1];
        // OSC 9;4 progress: 4;0; = clear/done, 4;1;N = running at N%, 4;2;N = error, 4;3; = indeterminate
        if (payload.startsWith('4;')) {
          const level = payload.split(';')[1];
          session._progressRuns = progressRuns(level, session._progressRuns);
          const decision = decideOsc94(level, {
            cliBusy: !!session._cliBusy,
            busySource: session._busySource || null,
            hooksEnabled: ctx.attentionHooksEnabled(),
          });
          // Progress sequences repeat while a task runs — raw line stays at silly.
          ctx.log.silly(`[OSC 9;4] session=${currentId} level=${level} payload="${payload}" wasBusy=${!!session._cliBusy} → ${decision}`);
          if (decision === 'set') {
            session._cliBusy = true;
            session._oscIdle = false;
            session._busySource = 'osc94';
            ctx.log.info(`[OSC 9;4] session=${currentId} → BUSY`);
            if (windowLive()) {
              sendToWindow('cli-busy-state', currentId, true);
            }
            echoTimeline(currentId, 'busy', 'osc94');
          } else if (decision === 'clear') {
            // Release the latch this path set — otherwise a TUI dialog leaves the
            // session on "Working" forever (#120).
            session._cliBusy = false;
            session._oscIdle = true;
            session._busySource = null;
            ctx.log.info(`[OSC 9;4] session=${currentId} → IDLE (latch released)`);
            if (windowLive()) {
              sendToWindow('cli-busy-state', currentId, false);
            }
            echoTimeline(currentId, 'idle', 'osc94');
          }
        } else {
          // Regular notification (attention, permission, etc.)
          ctx.log.info(`[OSC 9] session=${currentId} message="${payload}"`);
          if (windowLive()) {
            sendToWindow('terminal-notification', currentId, payload);
          }
          // Classified HERE rather than relayed raw, with the same module the renderer uses, so both
          // processes read one message the same way (#395).
          const osc9Signal = classifyAttentionSignal({ source: 'osc9', payload });
          if (osc9Signal) {
            echoTimeline(currentId, osc9Signal.kind, 'osc9', osc9Signal.reason);
          }
        }
      }
    }

    // Standalone BEL (not part of an OSC sequence)
    if (data.includes('\x07') && !data.includes('\x1b]')) {
      ctx.log.info(`[BEL] session=${currentId}`);
    }

    // Track the alternate screen buffer. The chunk on its own is not enough — ConPTY cuts its reads
    // wherever it likes, so the tail of the previous one rides along (#561, `scanAltScreen`).
    const alt = scanAltScreen(session._altScreenCarry, data);
    session._altScreenCarry = alt.carry;
    if (alt.altScreen !== null && alt.altScreen !== session.altScreen) {
      // The state CHANGE, at info. The raw chunk that carried it is a per-frame event and is not logged
      // here at all: a TUI re-asserts private modes far too often for that to be readable.
      session.altScreen = alt.altScreen;
      ctx.log.info(`[altscreen] session=${currentId} ${alt.altScreen ? 'ON' : 'OFF'}`);
    }

    // The unmonitored notice waits for the shell to stop drawing (#588). Every chunk pushes the
    // deadline out; the whole branch is dead the moment the notice has been sent, so a long-lived
    // terminal pays nothing for it.
    if (isPlainTerminal && !launcher && !session._unmonitoredNoticeSent) {
      clearTimeout(session._noticeTimer);
      session._noticeTimer = setTimeout(sendUnmonitoredNotice, NOTICE_SETTLE_MS);
      if (typeof session._noticeTimer.unref === 'function') session._noticeTimer.unref();
    }

    // Buffer output (skip resize-triggered redraws for plain terminals)
    if (!session._suppressBuffer) {
      appendToOutputBuffer(session, data, MAX_BUFFER_SIZE);
    }

    if (windowLive()) {
      sendTerminalData(currentId, data);
    }
  }));

  ptyProcess.onExit(({ exitCode }) => {
    const stopped = session.exited === true; // `stopSession` marks it before it kills
    session.exited = true;
    clearTimeout(session._silenceTimer);
    session._silenceTimer = null;
    if (session._job) session._job.release(); // it ended by itself: its programs run on (#986)
    clearTimeout(session._noticeTimer);
    session._noticeTimer = null;
    if (session._programStatus) session._programStatus.stop();
    // During quit the DB is already closed (getSetting below would throw) and
    // before-quit has shut down MCP + killed the PTYs — skip the cleanup.
    if (ctx.getAppQuitting()) return;
    // An exit had no line of its own until #585, and its absence was read as evidence: the report said
    // "nothing is logged about an exit", which is true of a session that exited and of one that did not,
    // so the log could not tell the two apart. It can now — one line, at the transition, with how long
    // the process lived, because a shell that dies in 40 ms and one that dies after a minute are
    // different faults.
    ctx.log.info(`[exit] session=${session.realSessionId || sessionId} kind=${sessionKind} code=${exitCode} `
      + `after=${Date.now() - (session._openedAt || 0)}ms output=${session._sawOutput ? 'yes' : 'none'}`);
    const realId = session.realSessionId || sessionId;
    // A late exit of a stopped process can land after the id was taken again (#854): a replacement is
    // registered under it, or one is being opened (`session-identity.js`). Everything below that is KEYED
    // BY THE ID (the MCP server, the secret refs, the maps, the activeSessions entry, the exit push) would
    // hit the replacement, so it is skipped. What belongs to this process alone (its own handles and
    // templates) still runs, and so does the timeline's "exited", which is true of the process.
    // Decided PER ID: after a re-key the original id is a stored session the user may open again, and its
    // replacement must not stop this process from cleaning up under the id it ended up with.
    const ownsReal = ownsId(ctx.activeSessions, realId, session);
    const ownsOrig = realId === sessionId ? ownsReal : ownsId(ctx.activeSessions, sessionId, session);
    const owns = (id) => (id === realId ? ownsReal : ownsOrig);
    // Clean up MCP server. It answers and clears whatever reviews this session still had open (#405),
    // so the log line belongs to this exit rather than to nowhere.
    if (ownsReal) ctx.shutdownMcpServer(realId, ctx.log);
    session.mcpServer = null;

    const agent = session.pty && session.pty._agent;
    const how = exitFacts(session, { stopped, exitCode, aliveMs: Date.now() - (session._openedAt || 0), bootError: agent && (agent.bootError || agent.boot) });
    // The window that RENDERS this session also needs the exit, or a detached terminal simply freezes
    // with no explanation while its exit banner is written into a window that no longer holds it (#2).
    // Main keeps getting it regardless — the sidebar, the badges and the relaunch hint live there.
    for (const id of realId !== sessionId ? [realId, sessionId] : [realId]) {
      const owner = ctx.windowForSession ? ctx.windowForSession(id) : null;
      const main = ctx.getMainWindow();
      if (owns(id) && owner && owner !== main && !owner.isDestroyed()) owner.webContents.send('process-exited', id, exitCode, how);
    }
    if (windowLive()) {
      if (ownsReal) sendToWindow('process-exited', realId, exitCode, how);
      // If a fork/plan-accept transition re-keyed this session under realId
      // but the PTY exited before transition detection ran, also notify the
      // renderer for the original sessionId so it doesn't stay stuck as "Running".
      if (ownsOrig && realId !== sessionId && ctx.activeSessions.has(sessionId)) {
        sendToWindow('process-exited', sessionId, exitCode, how);
      }
    }
    // THE NET UNDER THE GUARD (#172). The refusal on the way in can only fire from a warm cache, so a
    // resume that dies immediately might be exactly the conflict the guard could not see yet. Ask the CLI
    // NOW — the tab is already gone, so the ~0.4 s costs the user nothing — and if the session really is
    // held elsewhere, offer the fork here instead of leaving a tab that exited 1 with a raw CLI line.
    //
    // Narrow on purpose: a resume, a non-zero exit, and only within the first ten seconds. A session that
    // ran for an hour and then failed is not this defect, and asking about it would put a child process
    // behind an ordinary exit.
    const diedFast = Date.now() - (session._openedAt || 0) < 10000;
    if (!isNew && !sessionOptions?.forkFrom && exitCode !== 0 && diedFast
        && launchBackend && typeof launchBackend.refreshLiveOwners === 'function') {
      Promise.resolve()
        .then(() => launchBackend.refreshLiveOwners())
        .then((owners) => {
          const owner = Array.isArray(owners) ? owners.find((o) => o && o.sessionId === realId) : null;
          if (!owner) return;
          ctx.log.info(`[spawn] session=${realId} exited ${exitCode}: it is held by a live ${owner.kind} process`);
          const payload = {
            sessionId: realId,
            projectPath,
            backendId: launchBackend.id,
            // `canStop` through the same function the pre-spawn guard and the poller use (#607). This is
            // the route where the answer matters MOST and it was the one that shipped without it: the
            // pre-spawn guard fires off a warm cache, and this net exists for the case where the cache
            // was cold — which is exactly how a foreign owner nobody has polled yet is first met. Left
            // undefined it reads as false in the renderer, so the button was silently absent and the
            // user got the two answers they had before the feature.
            owner: {
              ...owner,
              backendId: launchBackend.id,
              canStop: liveOwners.stopTargetFor(launchBackend, owner) !== null,
            },
            message: liveOwnerMessage(owner),
          };
          const w = ctx.windowForSession ? ctx.windowForSession(realId) : null;
          const target = w && !w.isDestroyed() ? w : ctx.getMainWindow();
          if (target && !target.isDestroyed()) target.webContents.send('resume-conflict', payload);
        })
        .catch(() => { /* the CLI could not answer — the exit banner stands on its own */ });
    }

    // The process is gone, recorded under the id the session ended up with (#396). Before the latch is
    // dropped below, and deliberately NOT through the signal path: an exit is not the end of a turn.
    if (ctx.recordTimelineLifecycle) {
      ctx.recordTimelineLifecycle(realId, 'exited', 'Process exited', `Exit code ${exitCode}.`);
    }
    deleteIfOwner(ctx.activeSessions, realId, session);
    // Clean up the original key too in case transition detection hasn't run yet
    deleteIfOwner(ctx.activeSessions, sessionId, session);
    // Release the Codex rollout claim + busy latch for this session (T-4.5), so the file can be
    // re-claimed and the maps don't grow for the life of the app.
    for (const id of [realId, sessionId]) {
      // A replacement's own claim, latch and timeline state live under the same id.
      if (!owns(id)) continue;
      ctx.liveStoreRef.delete(id);
      ctx.liveBusy.delete(id);
      // The timeline's own busy latch (#396) — same reason, same place: it exists to tell a busy→idle
      // edge from a repeated report, and a dead session has neither.
      if (ctx.forgetTimelineSession) ctx.forgetTimelineSession(id);
      // The "this backend has no record of the session" marker (#460) — a session that has exited
      // explains nothing, and the marker would otherwise outlive the row it hangs on.
      if (ctx.clearStoreRecordNotice) ctx.clearStoreRecordNotice(id);
    }
    // #223: this terminal is gone. Drop any clear claim it left behind — a claim from a dead terminal
    // can never be paired with a child, and leaving it would let it win a pairing that is not its own.
    // Then remove whatever the backend wrote for the binding.
    try {
      ctx.forgetClearClaims(session._terminalTag);
      if (typeof session._liveBindingCleanup === 'function') session._liveBindingCleanup(ctx.log);
    } catch (err) {
      ctx.log.debug(`[clear-bind] cleanup failed for session=${realId}: ${err.message}`);
    }
    // #569: and the per-spawn prompt templates. Its own try, because a failure here must not stop the
    // binding's cleanup from having run — they are two independent things the backend allocated.
    try {
      if (typeof session._promptTemplateCleanup === 'function') session._promptTemplateCleanup(ctx.log);
    } catch (err) {
      ctx.log.debug(`[prompt-templates] cleanup failed for session=${realId}: ${err.message}`);
    }
    // #632/#634: and the session-resources extension, on its own try for the same reason.
    try {
      if (typeof session._sessionResourcesCleanup === 'function') session._sessionResourcesCleanup(ctx.log);
    } catch (err) {
      ctx.log.debug(`[session-resources] cleanup failed for session=${realId}: ${err.message}`);
    }
    // Spec 34: and the injected MCP servers, on their own try for the same reason.
    try {
      if (typeof session._mcpInjectionRelease === 'function') session._mcpInjectionRelease(ctx.log);
    } catch (err) {
      ctx.log.debug(`[mcp-inject] release failed for session=${realId}: ${err.message}`);
    }
    // #568: and the runtime-driven backend's extension, on its own try for the same reason.
    try {
      if (typeof session._runtimeCleanup === 'function') session._runtimeCleanup(ctx.log);
    } catch (err) {
      ctx.log.debug(`[agent-rpc] cleanup failed for session=${realId}: ${err.message}`);
    }
    // Wipe this session's secret-ref temp files (default on; the prompt that used
    // them is done). Quit/startup wipe still covers the setting-off case.
    if ((ownsReal || ownsOrig) && ctx.getSetting('global')?.secretRefCleanupOnSessionStop !== false) {
      if (ownsReal) ctx.cleanupSecretRefsForSession(realId);
      if (ownsOrig && realId !== sessionId) ctx.cleanupSecretRefsForSession(sessionId);
    }
  });

  if (sessionOptions?.forkFrom) {
    ctx.log.info(`[fork-spawn] tempId=${sessionId} forkFrom=${sessionOptions.forkFrom} folder=${projectFolder} knownFiles=${knownJsonlFiles.size}`);
  }

  // The session's own record starts here (#396) — after the PTY exists, so a spawn that threw never
  // claims to have started anything.
  if (ctx.recordTimelineLifecycle) {
    ctx.recordTimelineLifecycle(
      sessionId,
      'started',
      sessionOptions?.forkFrom ? 'Fork requested' : 'Session started',
      sessionOptions?.forkFrom ? `Forking from ${sessionOptions.forkFrom}.` : 'Created from Switchboard.',
    );
  }

  // #670: the explicit view, stored now that the session exists. Only a choice that differs from the
  // automatic route reaches here at all — the renderer sends the option only when the user changed it.
  if (openerToStore && typeof ctx.setOpener === 'function') {
    // Under the id the session holds NOW: a CLI that renamed itself between the spawn and this line has
    // already been re-keyed, and the re-key's copy found nothing to move yet.
    const storeId = session.realSessionId || openerToStore.id;
    try { ctx.setOpener(storeId, openerToStore.backendId); } catch (err) {
      ctx.log.debug(`[opener] could not store the view for session=${storeId}: ${err.message}`);
    }
  }

  return { ok: true, reattached: false, mcpActive: !!mcpServer, pathShell: pathShellOf(session), initialPrompt: initialPromptResult };
}

// The user's own variables for a backend and a template's bundle: the layers a launch adds over the process
// environment. A template reads its base's variables (a NULL base is the pre-#161 Claude template).
function envLayersOf(backend) {
  const allEnv = (ctx.getSetting('global') || {}).backendEnv || {};
  const baseId = backend.isProfile ? (backend.baseId || 'claude') : backend.id;
  return { userEnv: allEnv[baseId] || {}, templateEnv: backend.isProfile ? (backend.templateEnv || {}) : {} };
}

// The environment `resumeLaunchOptions` is asked with: the layered additions, resolved and without a word.
function resumeHookEnv(backend, layers, sessionId) {
  try {
    const { userEnv, templateEnv } = layers;
    return ctx.resolveSpawnEnv({ ...userEnv, ...templateEnv }, backend.label || backend.id, sessionId, { noticeMissing: false });
  } catch { return {}; }
}

/**
 * What a resume of this session would carry from its backend (#760): the same `resumeLaunchOptions` answer the
 * spawn path applies, for the Resume-with-config dialog to show as the session's last options. Asked once, when
 * that dialog opens for one session (and again only if the user switches its view) — never per row, never in a
 * scan. `{ options: { <key>: value|null }, label } | null`; `null` when the backend cannot say.
 */
async function resumeLaunchPreview(sessionId, projectPath, backendId, sentOptions) {
  const backend = backendId ? ctx.backends.get(backendId) : null;
  if (!sessionId || !backend || typeof backend.resumeLaunchOptions !== 'function') return null;
  let row = null;
  try { row = ctx.getCachedSession(sessionId) || null; } catch { row = null; }
  // `sentOptions` are what a plain resume of this session would send from settings, so the answer is the one
  // that resume would apply.
  return previewResumeOptions({
    backend, row, projectPath, sessionOptions: sentOptions,
    env: resumeHookEnv(backend, envLayersOf(backend), sessionId), log: ctx.log,
  });
}

/**
 * @param {Electron.IpcMain} ipc  passed in, not required — this module needs no electron of its own.
 */
function registerIpc(ipc) {
  ipc.handle('open-terminal', (_event, sessionId, projectPath, isNew, sessionOptions) =>
    openTerminal(sessionId, projectPath, isNew, sessionOptions));
  ipc.handle('resume-launch-preview', (_event, sessionId, projectPath, backendId, sentOptions) =>
    resumeLaunchPreview(sessionId, projectPath, backendId, sentOptions));
  // Synchronous: the renderer needs the ConPTY build hint BEFORE it constructs the
  // xterm Terminal (windowsPty is a constructor option), which happens before
  // open-terminal returns. Resolved per project (project → global conptyBackend
  // cascade), matching useConptyDll above so the wrapping hint and the actual ConPTY
  // backend never disagree (#268).
  ipc.on('get-windows-build', (event, projectPath) => {
    event.returnValue = conptyBuildHint({
      platform: process.platform,
      release: os.release(),
      conptyBackend: (ctx.effectiveSettings(projectPath) || {}).conptyBackend,
    });
  });
}

// `scanAltScreen` / `altScreenFromReplay` are exported for `test/alt-screen-tracking.test.js`: the PTY
// itself has no seam a test can reach (node-pty is required at module load), so the chunk-boundary cases
// are exercised on the pure function the onData handler calls.
module.exports = {
  init, registerIpc, openTerminal, scanAltScreen, altScreenFromReplay,
  // #760: what the Resume-with-config dialog shows as the session's last options; exported for its test.
  resumeLaunchPreview,
  // #585: the silence notice's text and its deadline. Exported for the same reason the two above are —
  // the timer that uses them sits behind `pty.spawn`, which no test can reach.
  silentTerminalNotice, SILENT_TERMINAL_NOTICE_MS,
  // Spec 39: the review runner's read-only profile is a session option, and its test pins that it wins over a
  // stored default through this merge.
  spawnOptionsFor,
};
